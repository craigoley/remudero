/**
 * W1-T15388 (stuck-PR plan WP7c): WHETHER ANOTHER FIX ROUND IS WORTH ITS COST, MEASURED. PURE: rows in, numbers out.
 *
 * Fix rounds have no fixed ceiling (W1-T7096). This module estimates, from the ledger, the expected worker time to
 * merge by another fix round against the expected worker time to merge by restructuring (rebuilding) the task:
 *
 *   E[fix]         = (round cost) / P(the next round is the PR's last before it merges | the PR reached that round)
 *   E[restructure] = (build cost + review cost) / P(a build attempt merges)
 *
 * Both paths deliver the same PR, so the PR's value cancels out of the comparison. Worker time is the unit, because
 * subscription rounds report cost_usd 0 (OBSERVED 2026-11-30: codex fix.done cost_usd sums to $0). The decision is
 * `continue` while E[fix] <= E[restructure], else `restructure`. Every number is measured, and none is a round count.
 * SHADOW ONLY in W1-T15388: the caller records the row and acts on nothing.
 */
import { rowPrNumber } from "./fix-progress-judge.js";
import { PR_TERMINAL_STEP } from "./ledger-carry.js";

type Row = Record<string, unknown>;

export const FIX_ROUND_ECONOMICS = "fix-round-economics/v1";

/** Pseudo-observations of the lane-wide hazard each round index starts from (the dispatch-value pooled-prior weight). */
export const ECONOMICS_PRIOR_WEIGHT = 2;

export interface HazardCell { k: number; merged: number; failed: number }

export interface RoundEconomics {
  learner: typeof FIX_ROUND_ECONOMICS;
  /** The round being decided: completed fix rounds on this PR plus one. */
  nextRound: number;
  /** Posterior mean that the next round is this PR's last before it merges. */
  pNext: number;
  /** The hazard cell the estimate read for `nextRound`, and the pooled lane hazard it was shrunk toward. */
  cell: HazardCell;
  laneHazard: number;
  roundCostMs: number;
  buildCostMs: number;
  buildMergeRate: number;
  expectedFixMs: number;
  expectedRestructureMs: number;
  decision: "continue" | "restructure";
  /** What could not be measured and what stood in for it. */
  substitutions: string[];
}

const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;

/** The median of a non-empty list; undefined for an empty one. */
export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * The fix-round hazard table: for each round index k, how many PRs that reached round k merged with no round k+1
 * (`merged`), and how many went on to round k+1 or closed unmerged (`failed`). An open PR's last round is censored:
 * it is neither, since its outcome is not known yet. Rounds are counted from `fix.done` rows by PR number.
 */
export function fixRoundHazard(rows: readonly Row[]): HazardCell[] {
  const rounds = new Map<number, Set<string>>();
  const terminal = new Map<number, string>();
  for (const row of rows) {
    const pr = rowPrNumber(row);
    if (pr === undefined) continue;
    if (row.step === "fix.done") {
      const id = text(row.round_id) ?? `${text(row.ts) ?? ""}:${String(row.strike ?? "")}`;
      const set = rounds.get(pr) ?? new Set<string>();
      set.add(id);
      rounds.set(pr, set);
    } else if (row.step === PR_TERMINAL_STEP && (row.state === "merged" || row.state === "closed")) {
      terminal.set(pr, row.state);
    }
  }
  const cells = new Map<number, HazardCell>();
  const cell = (k: number) => cells.get(k) ?? cells.set(k, { k, merged: 0, failed: 0 }).get(k)!;
  for (const [pr, ids] of rounds) {
    const n = ids.size;
    const state = terminal.get(pr);
    for (let k = 1; k < n; k += 1) cell(k).failed += 1;
    if (state === "merged") cell(n).merged += 1;
    else if (state === "closed") cell(n).failed += 1;
  }
  return [...cells.values()].sort((a, b) => a.k - b.k);
}

/** Posterior mean hazard at round k: the cell's own counts over the pooled lane hazard at ECONOMICS_PRIOR_WEIGHT. */
export function hazardAt(cells: readonly HazardCell[], k: number): { p: number; cell: HazardCell; lane: number } {
  const merged = cells.reduce((sum, c) => sum + c.merged, 0);
  const total = cells.reduce((sum, c) => sum + c.merged + c.failed, 0);
  const lane = total > 0 ? merged / total : 0.5;
  // Past the deepest observed round, the deepest cell stands in: its PRs are the nearest evidence.
  const own = cells.find(c => c.k === k) ?? (cells.length > 0 && k > cells.at(-1)!.k ? { ...cells.at(-1)!, k } : { k, merged: 0, failed: 0 });
  const p = (ECONOMICS_PRIOR_WEIGHT * lane + own.merged) / (ECONOMICS_PRIOR_WEIGHT + own.merged + own.failed);
  return { p, cell: own, lane };
}

/** The medians of worker time per fix round, per review, and per build run, and the share of build runs that merged. */
export function laneCosts(rows: readonly Row[]): { roundMs?: number; reviewMs?: number; buildMs?: number; buildMergeRate?: number } {
  const fix: number[] = [], review: number[] = [], build: number[] = [];
  const runs = new Map<string, string | undefined>();
  const merged = new Set<string>();
  for (const row of rows) {
    const ms = num(row.worker_duration_ms);
    if (row.step === "fix.done" && ms !== undefined) fix.push(ms);
    else if (row.step === "review.reviewer" && ms !== undefined) review.push(ms);
    else if (row.step === "run.start" && text(row.run_id)) runs.set(text(row.run_id)!, text(row.task_id));
    else if (row.step === "verdict.merged" && text(row.task_id)) merged.add(text(row.task_id)!);
    if (row.step === "verdict" && ms !== undefined && text(row.run_id) && runs.has(text(row.run_id)!)) build.push(ms);
  }
  const attempts = [...runs.values()].filter(task => task !== undefined);
  return {
    roundMs: median(fix), reviewMs: median(review), buildMs: median(build),
    buildMergeRate: attempts.length > 0 ? attempts.filter(task => merged.has(task!)).length / attempts.length : undefined,
  };
}

/**
 * The economics of PR `prNumber`'s next fix round over `rows`. Undefined when the ledger holds no fix round, no
 * build run or no round duration at all: then nothing is measured and the caller records nothing.
 */
export function fixRoundEconomics(rows: readonly Row[], completedRounds: number): RoundEconomics | undefined {
  const cells = fixRoundHazard(rows);
  const costs = laneCosts(rows);
  if (cells.length === 0 || costs.roundMs === undefined || costs.buildMs === undefined || !costs.buildMergeRate) return undefined;
  const substitutions: string[] = [];
  const reviewMs = costs.reviewMs ?? 0;
  if (costs.reviewMs === undefined) substitutions.push("review-duration-unmeasured:0");
  const nextRound = completedRounds + 1;
  const { p, cell, lane } = hazardAt(cells, nextRound);
  if (cell.merged + cell.failed === 0) substitutions.push(`round-${nextRound}-unobserved:lane-hazard`);
  const roundCostMs = costs.roundMs + reviewMs;
  const buildCostMs = costs.buildMs + reviewMs;
  const expectedFixMs = roundCostMs / p;
  const expectedRestructureMs = buildCostMs / costs.buildMergeRate;
  return { learner: FIX_ROUND_ECONOMICS, nextRound, pNext: p, cell, laneHazard: lane, roundCostMs, buildCostMs,
    buildMergeRate: costs.buildMergeRate, expectedFixMs, expectedRestructureMs,
    decision: expectedFixMs <= expectedRestructureMs ? "continue" : "restructure", substitutions };
}

/** The `fix.round_economics` shadow row's fields, beside the verdict the judge actually returned. */
export function roundEconomicsFields(economics: RoundEconomics, judged: string): Record<string, unknown> {
  return {
    learner: economics.learner, shadow: true, next_round: economics.nextRound, p_next: economics.pNext,
    hazard_cell: economics.cell, lane_hazard: economics.laneHazard, round_cost_ms: economics.roundCostMs,
    build_cost_ms: economics.buildCostMs, build_merge_rate: economics.buildMergeRate,
    expected_fix_ms: economics.expectedFixMs, expected_restructure_ms: economics.expectedRestructureMs,
    decision: economics.decision, judged_verdict: judged,
    // The judge stops a round only by escalating; any other verdict runs it.
    would_override: (economics.decision === "restructure") !== (judged === "escalate"),
    ...(economics.substitutions.length > 0 ? { substitutions: economics.substitutions } : {}),
  };
}
