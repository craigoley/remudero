import { dirname } from "node:path";
import { ledgerLineDigests, ledgerRowsFor } from "./ledger-union.js";

/**
 * W1-T4069: confirm a page, and its close, against the class's own past episodes. A condition is paged once it has lasted
 * longer than most past episodes took to clear, and closed once the clear has lasted longer than any past false clear.
 * INVARIANT: every doubt escalates. Too few episodes, an unreadable history or a clock that ran backwards confirms at once.
 */

/** One row per judged tick whose page or close is still waiting. */
export const ESCALATION_CONFIRMATION_PENDING_STEP = "escalation.confirmation_pending";

export type ConfirmedEscalationClass = "dispatch-starvation" | "main-health";

/** A class's past episodes, and the one still open. Times are epoch milliseconds, lengths are milliseconds. */
export interface EpisodeHistory {
  /** How long each ended episode took to clear. */
  recoveries: number[];
  /** How long each clear lasted before the condition came back. */
  gaps: number[];
  endedAtMs?: number;
  openedAtMs?: number;
  pagedAtMs?: number;
  /** The start of a clear that is not confirmed yet. */
  clearedAtMs?: number;
  /** A build started after the open episode's newest row: its clear was never recorded. */
  dispatchedAtMs?: number;
  /** The open episode's issues; null means the delivery failed. */
  pageUrl?: string | null;
  noticeUrl?: string | null;
}

export type EpisodeEvent = "opened" | "paged" | "cleared" | "reopened" | "ended";

export function noteEpisode(history: EpisodeHistory, event: EpisodeEvent, atMs: number): void {
  if (event === "opened" || event === "paged") {
    if (history.openedAtMs === undefined) {
      if (history.endedAtMs !== undefined && atMs > history.endedAtMs) history.gaps.push(atMs - history.endedAtMs);
      history.openedAtMs = atMs;
    }
    if (event === "paged") history.pagedAtMs ??= atMs;
  } else if (event === "cleared") {
    if (history.openedAtMs !== undefined) history.clearedAtMs ??= atMs;
  } else if (event === "reopened") {
    if (history.clearedAtMs !== undefined && atMs > history.clearedAtMs) history.gaps.push(atMs - history.clearedAtMs);
    history.clearedAtMs = undefined;
  } else {
    const { openedAtMs, pagedAtMs, recoveries, gaps } = history;
    const endedAtMs = history.clearedAtMs ?? atMs;
    if (openedAtMs !== undefined && endedAtMs > openedAtMs) {
      const length = endedAtMs - openedAtMs;
      // After a late page a person may have ended the episode, so it counts only up to that page. Counted in full, slow
      // human answers would lengthen the wait before the next page.
      recoveries.push(pagedAtMs !== undefined && pagedAtMs > openedAtMs ? Math.min(length, pagedAtMs - openedAtMs) : length);
    }
    for (const key of Object.keys(history) as Array<keyof EpisodeHistory>) delete history[key];
    Object.assign(history, { recoveries, gaps, endedAtMs });
  }
}

/** Fewer ended episodes than this cannot show what most of them do, so they are no history. */
export const CONFIRMATION_MIN_EPISODES = 5;

/** The shortest length that more than half of `lengths` stay within. */
function majorityLength(lengths: readonly number[]): number | undefined {
  return [...lengths].sort((a, b) => a - b)[Math.floor(lengths.length / 2)];
}

/** The verdict, in the fields its ledger row carries. */
export interface EscalationConfirmation {
  escalation_class: ConfirmedEscalationClass;
  edge: "open" | "close";
  confirmed: boolean;
  basis: "learned" | "no-history" | "unreadable-history";
  since_ms: number;
  held_ms: number;
  bound_ms?: number;
  samples: number;
}

/** Has this condition (`open`) or its clear (`close`), seen since `sinceMs`, lasted long enough to act on? */
export function confirmEscalation(
  escalationClass: ConfirmedEscalationClass,
  observed: { edge: "open" | "close"; sinceMs: number; nowMs: number; history: EpisodeHistory | undefined },
): EscalationConfirmation {
  const { edge, sinceMs, nowMs, history } = observed;
  const held = nowMs - sinceMs;
  const verdict = { escalation_class: escalationClass, edge, since_ms: sinceMs, held_ms: held, samples: history?.recoveries.length ?? 0 };
  if (history === undefined || !(held >= 0)) return { ...verdict, confirmed: true, basis: "unreadable-history" };
  if (history.recoveries.length < CONFIRMATION_MIN_EPISODES) return { ...verdict, confirmed: true, basis: "no-history" };
  const recovery = majorityLength(history.recoveries)!;
  // A clear longer than a usual episode was a real one, so it is not a flap and never lengthens the wait to close.
  const flaps = history.gaps.filter((gap) => gap <= recovery);
  if (edge === "close" && flaps.length === 0) return { ...verdict, confirmed: true, basis: "no-history", samples: 0 };
  const bound = edge === "open" ? recovery : Math.max(...flaps);
  return { ...verdict, confirmed: held > bound, basis: "learned", bound_ms: bound, samples: edge === "open" ? verdict.samples : flaps.length };
}

/** The last finished try to page, or to close, what is held. */
export interface HeldAttempt {
  startedAtMs: number;
  endedAtMs: number;
}

/** When a hold next needs a running daemon: at its due time, `nowMs` until one try has been made since then, and after a
 *  try that settled nothing one more bound later. So a hold never keeps a daemon up for more than one try. */
export function heldDueAtMs(verdict: EscalationConfirmation, attempt: HeldAttempt | undefined, nowMs: number, minRetryMs: number): number {
  const dueAtMs = verdict.bound_ms === undefined ? -Infinity : verdict.since_ms + verdict.bound_ms + 1;
  if (!verdict.confirmed) return dueAtMs;
  return attempt === undefined || attempt.startedAtMs < dueAtMs ? nowMs : attempt.endedAtMs + Math.max(verdict.bound_ms ?? 0, minRetryMs);
}

/** The first comment of the notice that stands in for a page while `held` waits. */
export function heldNoticeReason(held: EscalationConfirmation): string {
  return `Held as a fleet notice: most of the last ${held.samples} episodes of this condition cleared on their own within ` +
    `${Math.ceil(held.bound_ms! / 60_000)} min. It becomes a page if this one lasts longer.`;
}

type Row = Record<string, unknown>;
const timeOf = (row: Row, field = "at_ms"): number => (typeof row[field] === "number" ? row[field] : Date.parse(String(row.ts)));
const urlOf = (row: Row): string | null => (typeof row.issue_url === "string" ? row.issue_url : null);

/** Starvation's episodes. Rotation keeps each step read here in the live file, and sheds the oldest rows only when the file
 *  is still too big, so the open episode is there; {@link readStarvationEpisodes} finds the shed ones. */
export function starvationEpisodes(rows: readonly Row[]): EpisodeHistory {
  const history: EpisodeHistory = { recoveries: [], gaps: [] };
  for (const row of rows) {
    if (row.step === "run.start") {
      if (history.openedAtMs !== undefined) history.dispatchedAtMs = timeOf(row);
    } else if (row.step === "dispatch.starvation.escalated") {
      // A page row without a stage is a page on first observation; a second one means the clear between them was lost.
      if (row.stage === undefined && history.openedAtMs !== undefined) history.openedAtMs = history.pagedAtMs = undefined;
      history.dispatchedAtMs = undefined;
      noteEpisode(history, "opened", timeOf(row, "started_at_ms"));
      if (row.stage === "reopened") noteEpisode(history, "reopened", timeOf(row));
      else if (row.stage === "notice") history.noticeUrl = urlOf(row);
      else {
        noteEpisode(history, "paged", timeOf(row));
        history.pageUrl = urlOf(row);
        if (row.notice_closed === true) history.noticeUrl = undefined;
      }
    } else if (row.step === "dispatch.starvation.cleared") {
      noteEpisode(history, "cleared", timeOf(row, "cleared_at_ms"));
      if (row.stage !== "pending") noteEpisode(history, "ended", timeOf(row));
    }
  }
  return history;
}

/** Main-health's episodes, from its page rows, its close rows and its waiting ticks. */
export function mainHealthEpisodes(rows: readonly Row[]): EpisodeHistory {
  const history: EpisodeHistory = { recoveries: [], gaps: [] };
  for (const row of rows) {
    if (row.step === "main.health.escalated") {
      noteEpisode(history, "paged", timeOf(row));
      if (row.notice_closed === true) history.noticeUrl = undefined;
    } else if (row.step === "main.health.resolved") {
      if (history.openedAtMs !== undefined) noteEpisode(history, "ended", timeOf(row));
    } else if (row.step === ESCALATION_CONFIRMATION_PENDING_STEP && row.escalation_class === "main-health") {
      if (row.edge === "close") {
        noteEpisode(history, "cleared", Number(row.since_ms));
        continue;
      }
      noteEpisode(history, "opened", Number(row.since_ms));
      if (typeof row.reopened_at_ms === "number") noteEpisode(history, "reopened", row.reopened_at_ms);
      if (typeof row.notice_url === "string") history.noticeUrl = row.notice_url;
    }
  }
  return history;
}

/** The rows of `steps` in the live file and every archive, opening each archive once per host. Throws when a source is
 *  unread, because a partial history would teach a wrong bound. */
async function episodeRows(ledgerPath: string, holder: string, steps: readonly string[]): Promise<Row[]> {
  const stateDir = dirname(ledgerPath);
  const read = await ledgerRowsFor(stateDir, { steps: [...steps] },
    { refuseIncomplete: true, rotationLines: ledgerLineDigests(stateDir, { holder, version: "1", steps }) });
  if (!read.ok) throw new Error(`${holder} history is incomplete: ${read.unread.join(", ")}`);
  return read.rows;
}

/** Rotation archives main-health's steps, so its history is read from the archives too. */
export async function readMainHealthEpisodes(ledgerPath: string): Promise<EpisodeHistory> {
  return mainHealthEpisodes(await episodeRows(ledgerPath, "main-health-episodes",
    ["main.health.escalated", "main.health.resolved", ESCALATION_CONFIRMATION_PENDING_STEP]));
}

/** Every past starvation. `run.start` is not asked for: it is one of the ledger's commonest rows. */
export async function readStarvationEpisodes(ledgerPath: string): Promise<EpisodeHistory> {
  return starvationEpisodes(await episodeRows(ledgerPath, "starvation-episodes", ["dispatch.starvation.escalated", "dispatch.starvation.cleared"]));
}
