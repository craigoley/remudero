import { readFile } from "node:fs/promises";
import { fixedClock } from "./clock.js";
import { readReviewClaimHeartbeats, type ReviewClaimHeartbeats } from "./review.js";

// W1-T18594 — A DUE RESTART IS NOT PUT OFF FOR GOOD BY ONE REVIEW AFTER ANOTHER. 2026-12-23 23:16Z..04:43Z a daemon whose
// reviews run inside it, with no standby to hand over to, put off a due restart at 226 of 227 decisions: each time one
// review ended, another had been admitted. Once a due restart has waited `limitMs`, no new review starts; the running
// ones finish and the restart follows. A review that shows no sign of life ends the hold, so a hung one never stops reviewing.

/** PRIMARY CONTROL: how long a due restart waits for reviews before no new one is admitted. */
export const OVERDUE_RESTART_LIMIT_MS = 30 * 60_000;
/** BACKSTOP: the silence that ends the hold while too few heartbeat gaps are on record to measure a bound. */
export const OVERDUE_RESTART_SILENCE_MS = 30 * 60_000;
/** How often the hold looks for signs of life. */
const LOOK_MS = 60_000;

export interface RunningReview { prNumber?: number; heads: readonly string[]; admittedAtMs: number }

export interface OverdueRestartHoldPorts {
  nowMs: () => number;
  reviews: () => readonly RunningReview[];
  /** A standby can take over: then the restart waits for no review, and nothing is held. Asked each time, because an operator can
   *  turn the hand-over on while a restart waits. */
  standby: () => boolean;
  /** The reviews' signs of life; undefined or a throw when they are unread. */
  heartbeats: () => Promise<ReviewClaimHeartbeats | undefined>;
  log: (step: string, extra: Record<string, unknown>) => void;
  limitMs?: number;
}

/** The review heartbeats beside `ledgerPath`, archives included: a rotation takes a beat, and the gaps the bound is measured from,
 *  out of the live file. */
export async function readRunningReviewHeartbeats(ledgerPath: string, readAtMs: number): Promise<ReviewClaimHeartbeats | undefined> {
  const rows: Array<Record<string, unknown>> = [];
  let live = "";
  try {
    live = await readFile(ledgerPath, "utf8");
  } catch (error) {
    // Between a rotation's rename and the next write there is no live file, and its rows are in the archives read below.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const line of live.split("\n")) {
    if (!line.includes('"step":"review.')) continue;
    try {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    } catch (error) {
      // A torn row is no sign of life: at worst the hold ends early and reviews start again.
      void error;
    }
  }
  return readReviewClaimHeartbeats(ledgerPath, rows, readAtMs);
}

export function overdueRestartHold(ports: OverdueRestartHoldPorts): {
  /** A freshness decision found the restart onto `newSha` due, and held only by work in flight. `builds`: how many run.
   *  One build gives way to the restart once the reviews are over (W1-T18536); two do not, so holding reviews gains nothing. */
  due: (newSha: string, builds: number) => void;
  /** No newer commit waits any more. */
  clear: (reason: string) => void;
  /** Whether a new review must wait for the restart. */
  holds: () => boolean;
} {
  const limitMs = ports.limitMs ?? OVERDUE_RESTART_LIMIT_MS;
  let waiting: { newSha: string; sinceMs: number; builds: number } | undefined;
  // Doubled each time a hold ends without its restart, so work that never ends costs reviewing less and less.
  let waitMs = limitMs;
  let hold: { startedAtMs: number; lastReviewAtMs: number } | undefined;
  let nextLookMs = Number.NEGATIVE_INFINITY;
  let looking = false;
  /** Whether a look has finished since this wait passed its limit. Until then a review that asks waits for that first answer. */
  let answered = false;

  const end = (nowMs: number, reason: string, reviews: Array<Record<string, unknown>>): void => {
    ports.log("daemon.overdue_restart.hold_ended", { new_sha: waiting!.newSha, due_since: fixedClock(waiting!.sinceMs).iso(),
      held_ms: nowMs - hold!.startedAtMs, reason, reviews });
    hold = undefined;
    answered = false;
    waitMs *= 2;
    waiting = { ...waiting!, sinceMs: nowMs };
  };
  const clear = (reason: string): void => {
    if (hold) end(ports.nowMs(), reason, []);
    waiting = undefined;
    answered = false;
  };
  /** A wait that still counts and has passed its limit, or is being held. Ends one that a standby made pointless. */
  const overdue = (): boolean => {
    if (waiting === undefined) return false;
    if (ports.standby()) {
      clear("a standby can take over");
      return false;
    }
    return waiting.builds <= 1 && (hold !== undefined || ports.nowMs() - waiting.sinceMs >= waitMs);
  };

  const judge = (beats: ReviewClaimHeartbeats | undefined, unread?: string): void => {
    if (!overdue()) return;
    answered = true;
    // Silence is measured to the read, never past it: a later beat is not in it.
    const nowMs = Math.min(ports.nowMs(), beats?.readAtMs ?? Infinity);
    if (beats === undefined) {
      // Unread is not "alive": without its signs of life no review may hold the others back, and the row says why.
      if (hold) end(nowMs, `the review heartbeats are unread${unread === undefined ? "" : `: ${unread}`}`, []);
      return;
    }
    const boundMs = beats.boundMs ?? OVERDUE_RESTART_SILENCE_MS;
    const newestBeat = (head: string): number => Math.max(0, ...[...beats.newest].filter(([claim]) => claim.endsWith(`|${head}`)).map(([, at]) => at));
    const reviews = ports.reviews().map((review) => ({ pr_number: review.prNumber, head_sha: review.heads[0],
      age_ms: Math.max(0, nowMs - review.admittedAtMs),
      silent_ms: Math.max(0, nowMs - Math.max(review.admittedAtMs, ...review.heads.map(newestBeat))) }));
    const silent = reviews.some((review) => review.silent_ms >= boundMs);
    if (hold) {
      if (reviews.length > 0) hold.lastReviewAtMs = nowMs;
      if (silent) end(nowMs, "a running review shows no progress", reviews);
      else if (nowMs - hold.lastReviewAtMs >= boundMs) end(nowMs, "the reviews ended, and other work still holds the restart", reviews);
    } else if (!silent && reviews.length > 0) {
      hold = { startedAtMs: nowMs, lastReviewAtMs: nowMs };
      ports.log("daemon.overdue_restart.hold_started", { new_sha: waiting!.newSha,
        due_since: fixedClock(waiting!.sinceMs).iso(), waited_ms: nowMs - waiting!.sinceMs, waits_for: reviews });
    }
  };

  /** Looks for signs of life at most once per {@link LOOK_MS}, off the caller's turn; the answer stands until the next look. */
  const look = (): void => {
    if (looking || !overdue() || ports.nowMs() < nextLookMs) return;
    nextLookMs = ports.nowMs() + LOOK_MS;
    looking = true;
    void ports.heartbeats().then((beats) => judge(beats), (error: unknown) => judge(undefined, String((error as Error)?.message ?? error)))
      .finally(() => { looking = false; });
  };

  return {
    // A newer commit joins the same wait: a steady stream of merges must not start it over.
    due: (newSha, builds) => {
      waiting = { newSha, builds, sinceMs: waiting?.sinceMs ?? ports.nowMs() };
      if (hold && builds > 1) end(ports.nowMs(), "more than one build holds the restart", []);
      look();
    },
    clear,
    holds: () => {
      look();
      // The first answer takes a file read, so it is waited for, but never longer than one look: a read that hangs holds nothing.
      const firstAnswerDue = !answered && looking && ports.nowMs() < nextLookMs && ports.reviews().length > 0;
      return overdue() && (hold !== undefined || firstAnswerDue);
    },
  };
}
