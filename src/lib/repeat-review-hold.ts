/**
 * W1-T18830: a failed commit whose reviewer code has moved on is judged again once. That repeat ran before the repair of the
 * same commit and the repair waited for it, although a repair that pushes a new commit makes the repeat worthless.
 * The repair now goes first. The hold rests on what runs in this process: a queued or running repair, or the pass that is
 * offering the commit to the repair lane right now. Ledger rows only end a hold early, so a restart never prolongs one.
 *
 * W1-T19026: one hold does rest on ledger rows. A repair that needs files outside its task saves its work, asks for them in an
 * amendment and resumes on the same commit once that lands, so its wait outlives its process and any restart.
 */

import { prUrlKey } from "./ledger-carry.js";

type Row = Readonly<Record<string, unknown>>;
type EventRow = Record<string, unknown> & { step: string };

/** One row per failed verdict whose repeat review waits for a repair. */
export const REPEAT_REVIEW_HELD_STEP = "sweep.repeat_review_held";
/** One row per held repeat that ended: `outcome` is `new-commit` (the repeat fell away) or `run` (it was let through). */
export const REPEAT_REVIEW_HOLD_ENDED_STEP = "sweep.repeat_review_hold_ended";

export interface RepeatReviewSubject {
  /** The fix lane's own key for this commit: task and head sha. */
  fixKey: string;
  fixTaskId: string;
  prNumber: number;
  headSha: string;
  /** The delivered failure the repeat would judge again. */
  delivered: Row;
}

export interface RepairLaneView {
  /** Why a repair of this commit is queued or running in this process now; undefined when none is. */
  live: () => string | undefined;
  /** Whether this pass may start a repair of this commit. */
  admits: boolean;
  /** Whether the commit's failure is the repair lane's now, even when this pass may start no repair. */
  owns?: boolean;
}

export type RepeatReviewHold = { cause: "repair-live" | "repair-turn" | "repair-widening"; reason: string };

/** Commits a running pass is offering to the repair lane. Process memory on purpose: a restart empties it. */
const openTurns = new Set<string>();

/** A repair gets one turn before the repeat: it is spent once a hold was recorded or a repair of this commit was dispatched. */
function turnSpent(subject: RepeatReviewSubject, lines: readonly Row[]): boolean {
  const deliveredAt = lines.lastIndexOf(subject.delivered);
  return lines.some((row, index) => index > deliveredAt && row.head_sha === subject.headSha && (
    (row.step === REPEAT_REVIEW_HELD_STEP && row.delivered_run_id === subject.delivered.run_id) ||
    (row.step === "fix.dispatch" && row.task_id === subject.fixTaskId)));
}

const AMENDMENT_ASKED: ReadonlySet<unknown> = new Set(["created", "resumed", "branch_update_requested"]);

/** The amendment a stopped repair of this commit waits for, or undefined: none was asked for, a later repair started or took it
 *  in, or it was closed unmerged. A merged one still counts, since the repair it lets resume has not started. */
function awaitedAmendment(subject: RepeatReviewSubject, lines: readonly Row[]): string | undefined {
  let asked: string | undefined;
  for (const row of lines) {
    if (row.step === "pr.terminal" && row.state === "closed" && asked !== undefined && prUrlKey(row.pr_url) === prUrlKey(asked)) asked = undefined;
    if (row.head_sha !== subject.headSha || row.task_id !== subject.fixTaskId) continue;
    if (row.step === "fix.dispatch") asked = undefined;
    else if (row.step === "fix.scope_amendment" && AMENDMENT_ASKED.has(row.outcome) && typeof row.amendment_url === "string") asked = row.amendment_url;
    else if (row.step === "fix.scope_amendment" && row.outcome === "amendment_merged") asked = undefined;
  }
  return asked;
}

/** Whether the repeat waits. A turn it opens is added to `turns`; the pass closes it with {@link closeRepairTurn}. */
export function repeatReviewHold(subject: RepeatReviewSubject, lane: RepairLaneView, lines: readonly Row[],
  turns: Set<string>): RepeatReviewHold | undefined {
  const live = lane.live();
  if (live !== undefined) return { cause: "repair-live", reason: live };
  if (openTurns.has(subject.fixKey)) {
    return { cause: "repair-turn", reason: `another pass is offering ${subject.headSha.slice(0, 7)} to the repair lane` };
  }
  const amendment = lane.owns === true ? awaitedAmendment(subject, lines) : undefined;
  if (amendment !== undefined) return { cause: "repair-widening", reason: `the repair of ${subject.headSha.slice(0, 7)} resumes once ${amendment} lands` };
  if (!lane.admits || turnSpent(subject, lines)) return undefined;
  openTurns.add(subject.fixKey);
  turns.add(subject.fixKey);
  return { cause: "repair-turn", reason: `this pass offers ${subject.headSha.slice(0, 7)} to the repair lane first` };
}

/** Ends a turn this pass opened. A repair it started holds the repeat itself from here on. */
export function closeRepairTurn(fixKey: string, turns: Set<string>): void {
  if (turns.delete(fixKey)) openTurns.delete(fixKey);
}

/** The newest hold of a pull request that no row has ended yet. */
export function openRepeatReviewHold(prNumber: number, lines: readonly Row[]): Row | undefined {
  let held: Row | undefined;
  for (const row of lines) {
    if (row.pr_number !== prNumber) continue;
    if (row.step === REPEAT_REVIEW_HELD_STEP) held = row;
    else if (row.step === REPEAT_REVIEW_HOLD_ENDED_STEP) held = undefined;
  }
  return held;
}

export function repeatReviewHeldRow(subject: RepeatReviewSubject, hold: RepeatReviewHold): EventRow {
  return { step: REPEAT_REVIEW_HELD_STEP, pr_number: subject.prNumber, head_sha: subject.headSha,
    delivered_run_id: subject.delivered.run_id, cause: hold.cause, reason: hold.reason };
}

export function repeatReviewEndedRow(held: Row, outcome: "new-commit" | "run", nowMs: number, newHead?: string): EventRow {
  const since = Date.parse(String(held.ts));
  return { step: REPEAT_REVIEW_HOLD_ENDED_STEP, pr_number: held.pr_number, head_sha: held.head_sha,
    delivered_run_id: held.delivered_run_id, outcome, ...(newHead === undefined ? {} : { new_head_sha: newHead }),
    ...(Number.isNaN(since) ? {} : { held_ms: Math.max(0, nowMs - since) }) };
}
