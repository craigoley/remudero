import { fixedClock } from "./clock.js";
import { REVIEW_HEARTBEAT_STEP, reviewClaimHeartbeats } from "./review.js";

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
  /** The ledger, whose `review.heartbeat` rows are the signs of life; throws when it is unread. */
  ledgerLines: () => readonly string[];
  log: (step: string, extra: Record<string, unknown>) => void;
  limitMs?: number;
}

/** Each head's newest heartbeat, and how long a healthy review stays silent between two. */
function readHeartbeats(lines: readonly string[]): { newest: Map<string, number>; boundMs: number } {
  const rows: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    if (!line.includes('"step":"review.')) continue;
    try {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    } catch (error) {
      // A torn row is no sign of life: at worst the hold ends early and reviews start again.
      void error;
    }
  }
  const newest = new Map<string, number>();
  for (const row of rows) {
    const at = Date.parse(String(row.ts ?? ""));
    if (row.step === REVIEW_HEARTBEAT_STEP && Number.isFinite(at)) newest.set(String(row.head_sha), Math.max(newest.get(String(row.head_sha)) ?? at, at));
  }
  return { newest, boundMs: reviewClaimHeartbeats(rows).boundMs ?? OVERDUE_RESTART_SILENCE_MS };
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

  const look = (nowMs: number): { silent?: string; reviews: Array<Record<string, unknown>> } => {
    const running = ports.reviews();
    let beats: ReturnType<typeof readHeartbeats>;
    try {
      beats = readHeartbeats(ports.ledgerLines());
    } catch (error) {
      // Unread is not "alive": without its signs of life no review may hold the others back, and the row says why.
      return { silent: `the review heartbeats are unread: ${String((error as Error)?.message ?? error)}`, reviews: [] };
    }
    const reviews = running.map((review) => ({ pr_number: review.prNumber, head_sha: review.heads[0],
      age_ms: Math.max(0, nowMs - review.admittedAtMs),
      silent_ms: Math.max(0, nowMs - Math.max(review.admittedAtMs, ...review.heads.map((head) => beats.newest.get(head) ?? 0))) }));
    if (reviews.length > 0 && hold) hold.lastReviewAtMs = nowMs;
    if (reviews.some((review) => review.silent_ms >= beats.boundMs)) return { silent: "a running review shows no progress", reviews };
    if (hold && nowMs - hold.lastReviewAtMs >= beats.boundMs) return { silent: "the reviews ended, and other work still holds the restart", reviews };
    return { reviews };
  };

  const end = (nowMs: number, reason: string, reviews: Array<Record<string, unknown>>): void => {
    ports.log("daemon.overdue_restart.hold_ended", { new_sha: waiting!.newSha, due_since: fixedClock(waiting!.sinceMs).iso(),
      held_ms: nowMs - hold!.startedAtMs, reason, reviews });
    hold = undefined;
    waitMs *= 2;
    waiting = { ...waiting!, sinceMs: nowMs };
  };

  return {
    // A newer commit joins the same wait: a steady stream of merges must not start it over.
    due: (newSha, builds) => {
      waiting = { newSha, builds, sinceMs: waiting?.sinceMs ?? ports.nowMs() };
      if (hold && builds > 1) end(ports.nowMs(), "more than one build holds the restart", []);
    },
    clear: (reason) => {
      if (hold) end(ports.nowMs(), reason, []);
      waiting = undefined;
    },
    holds: () => {
      if (waiting === undefined || waiting.builds > 1) return false;
      const nowMs = ports.nowMs();
      if (!hold && nowMs - waiting.sinceMs < waitMs) return false;
      if (nowMs < nextLookMs) return hold !== undefined;
      nextLookMs = nowMs + LOOK_MS;
      const seen = look(nowMs);
      if (hold) {
        if (seen.silent !== undefined) end(nowMs, seen.silent, seen.reviews);
      } else if (seen.silent === undefined && seen.reviews.length > 0) {
        hold = { startedAtMs: nowMs, lastReviewAtMs: nowMs };
        ports.log("daemon.overdue_restart.hold_started", { new_sha: waiting.newSha,
          due_since: fixedClock(waiting.sinceMs).iso(), waited_ms: nowMs - waiting.sinceMs, waits_for: seen.reviews });
      }
      return hold !== undefined;
    },
  };
}
