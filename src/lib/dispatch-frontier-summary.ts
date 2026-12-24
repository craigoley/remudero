/**
 * W1-T17269 — every task the dispatcher leaves unpicked or filters is named, with why, once per UTC day.
 *
 * INVARIANT every-unpicked-task-is-named: after a tick's pick is final, the first tick of each UTC day writes one
 * `dispatch.frontier_summary` row for the eligible tasks it left unpicked (each with its rank in the selector's own
 * order, its wait and its priority) and one row per filter reason naming every task that reason declined. No id cap:
 * `daemon.idle_reasons` names at most 8 ids per reason and only on an idle tick, and `dispatch.starved` skips a task
 * whose wait is under the learned bound or cannot be dated, so an eligible, outranked task wrote nothing (2026-12-17:
 * W1-T17164, a critical security fix at priority 0.02, was named by no row for 19 h).
 *
 * OBSERVATION ONLY: everything here reads the pick after it is final and returns rows. It never reorders, filters or
 * adds to what the pick starts.
 */
import { utcDayOf } from "./dispatch-starvation.js";
import type { DispatchValueContext } from "./dispatch-value.js";
import type { Task } from "./plan.js";

export const DISPATCH_FRONTIER_SUMMARY_STEP = "dispatch.frontier_summary";
/** The `reason` of the row that names eligible tasks the pick left unpicked. Filter rows carry the filter's reason. */
export const UNPICKED_REASON = "eligible-unpicked";
/** W1-T18606: the `reason` of the row that names retired records whose status on disk is still open. The plan reader reads them as
 *  `blocked`, so none starts or counts as waiting; the row only shows which records say two things. */
export const RETIRED_STILL_OPEN_REASON = "retired-still-open";
export const retiredStillOpenIds = (tasks: readonly Task[]): string[] =>
  tasks.filter(task => task.retired_status !== undefined).map(task => task.id);

export interface UnpickedEntry {
  readonly id: string;
  /** 1-based, in the selector's own ordered eligible set. */
  readonly rank: number;
  readonly priority: number | null;
  /** Null when the task's ready time cannot be dated. */
  readonly wait_ms: number | null;
  /** The measured wait of the task's priority tier, when the dispatch context states one. */
  readonly tier_wait_ms: number | null;
  /** True for a task above priority 1 (a number below 1) whose wait already exceeds its tier's wait. */
  readonly past_tier_wait: boolean;
}

export interface FrontierSummaryRow {
  readonly reason: string;
  readonly count: number;
  readonly eligible_count: number;
  readonly unpicked?: readonly UnpickedEntry[];
  readonly ids?: readonly string[];
}

export interface FrontierSummaryInput {
  readonly eligible: readonly Task[];
  readonly picked: readonly Pick<Task, "id">[];
  /** Every id each filter reason declined this tick, uncapped. */
  readonly filtered: Readonly<Record<string, readonly string[]>>;
  readonly readySinceById: ReadonlyMap<string, number>;
  readonly context: Pick<DispatchValueContext, "costOfDelayTierWaits"> | undefined;
  readonly nowMs: number;
  /** The UTC day (YYYY-MM-DD) of each reason's newest prior summary row. */
  readonly lastRowDayByReason: ReadonlyMap<string, string>;
}

/** The rows this tick owes: one per reason not already summarised today, each split by reason, never by task. Pure. */
export function observeDispatchFrontier(input: FrontierSummaryInput): FrontierSummaryRow[] {
  const today = utcDayOf(input.nowMs);
  const due = (reason: string): boolean => input.lastRowDayByReason.get(reason) !== today;
  const rows: FrontierSummaryRow[] = [];
  if (due(UNPICKED_REASON)) {
    const picked = new Set(input.picked.map(task => task.id));
    const tierWait = new Map((input.context?.costOfDelayTierWaits ?? []).map(tier => [tier.priority, tier.wait_ms]));
    const unpicked: UnpickedEntry[] = [];
    input.eligible.forEach((task, index) => {
      if (picked.has(task.id)) return;
      const priority = typeof task.priority === "number" && Number.isFinite(task.priority) ? task.priority : null;
      const readySince = input.readySinceById.get(task.id);
      const wait = readySince !== undefined && Number.isFinite(readySince) ? Math.max(0, input.nowMs - readySince) : null;
      const tier = tierWait.get(priority) ?? null;
      unpicked.push({
        id: task.id, rank: index + 1, priority, wait_ms: wait, tier_wait_ms: tier,
        past_tier_wait: priority !== null && priority < 1 && wait !== null && tier !== null && wait > tier,
      });
    });
    // An empty list claims no day: a forced or idle first tick must not hide the day's real list.
    if (unpicked.length > 0) rows.push({ reason: UNPICKED_REASON, count: unpicked.length, eligible_count: input.eligible.length, unpicked });
  }
  for (const [reason, ids] of Object.entries(input.filtered)) {
    if (ids.length === 0 || !due(reason)) continue;
    rows.push({ reason, count: ids.length, eligible_count: input.eligible.length, ids: [...ids] });
  }
  return rows;
}

/** Fold raw ledger lines into each reason's newest summary day, so a restart does not repeat today's rows. */
export function indexFrontierSummaryDays(lines: readonly string[], days: Map<string, string> = new Map()): Map<string, string> {
  for (const raw of lines) {
    if (!raw.includes(DISPATCH_FRONTIER_SUMMARY_STEP)) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(raw) as Record<string, unknown>; } catch (error) { void error; continue; /* deliberate: a torn line names no reason */ }
    if (row?.step !== DISPATCH_FRONTIER_SUMMARY_STEP || typeof row.reason !== "string" || typeof row.ts !== "string") continue;
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at)) continue;
    const day = utcDayOf(at);
    const prior = days.get(row.reason);
    if (prior === undefined || day > prior) days.set(row.reason, day);
  }
  return days;
}
