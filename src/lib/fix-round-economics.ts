/**
 * W1-T15388 (stuck-PR plan WP7c): WHETHER ANOTHER FIX ROUND IS WORTH ITS COST, MEASURED. PURE: rows in, numbers out.
 *
 * Fix rounds have no fixed ceiling (W1-T7096). This module estimates, from the ledger, the expected worker time to
 * merge by another fix round against the expected worker time to merge by restructuring (rebuilding) the task:
 *
 *   E[fix]         = (round cost) / P(the next round is the PR's last before it merges | its stall depth)
 *   E[restructure] = (build cost + review cost) / P(a build attempt merges) + (a fresh PR's expected fix time)
 *
 * The hazard is keyed on STALL DEPTH, not on the round index: how many rounds in a row the PR has already spent on
 * the red it is red on now. A round index is a round count in disguise, and a host replay of v1 (keyed on the index)
 * flagged 60 PRs of which 52 merged after a median of two more rounds (OBSERVED 2026-11-30). A PR whose red keeps
 * changing is making progress; one whose red does not is stuck. A rebuild is not free of fix rounds either: the fresh
 * PR pays the lane's mean fix rounds per merged PR, so that cost is on the restructure side.
 *
 * Both paths deliver the same PR, so the PR's value cancels out of the comparison. Worker time is the unit, because
 * subscription rounds report cost_usd 0 (OBSERVED 2026-11-30: codex fix.done cost_usd sums to $0). The decision is
 * `continue` while E[fix] <= E[restructure], else `restructure`. Every number is measured, and none is a round count.
 * SHADOW ONLY in W1-T15388: the caller records the row and acts on nothing.
 */
import { redSet, rowPrNumber, type FixProgressResult } from "./fix-progress-judge.js";
import { PR_TERMINAL_STEP, prUrlKey } from "./ledger-carry.js";
import { isQueueDispatchRunStart } from "./ledger.js";
import { isMergeCreditLine } from "./status.js";

type Row = Record<string, unknown>;

export const FIX_ROUND_ECONOMICS = "fix-round-economics/v2";

/** Pseudo-observations of the lane-wide hazard each stall depth starts from (the dispatch-value pooled-prior weight). */
export const ECONOMICS_PRIOR_WEIGHT = 2;

/** At stall depth `stall`: rounds that were the PR's last before it merged, and rounds that were not. */
export interface HazardCell { stall: number; merged: number; failed: number }

export interface RoundEconomics {
  learner: typeof FIX_ROUND_ECONOMICS;
  /** The round being decided: completed fix rounds on this PR plus one. Recorded, never read by the decision. */
  nextRound: number;
  /** Rounds in a row this PR has already spent on its current red. */
  stallDepth: number;
  /** Posterior mean that the next round is this PR's last before it merges. */
  pNext: number;
  /** The hazard cell the estimate read for `stallDepth`, and the pooled lane hazard it was shrunk toward. */
  cell: HazardCell;
  laneHazard: number;
  roundCostMs: number;
  buildCostMs: number;
  buildMergeRate: number;
  /** Mean fix rounds a merged PR took, counting merged PRs that took none. */
  roundsPerMergedPr: number;
  freshFixMs: number;
  expectedFixMs: number;
  expectedRestructureMs: number;
  decision: "continue" | "restructure";
  /** What could not be measured and what stood in for it. */
  substitutions: string[];
}

const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const sameRed = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Ledger rows can carry evidence from another gate. Compare only the red the round was dispatched to fix. */
export function economicsRedSet(row: Row): string[] {
  if (Array.isArray(row.dispatched_red) && row.dispatched_red.every(value => typeof value === "string"))
    return [...new Set(row.dispatched_red as string[])].sort();
  switch (row.mode) {
    case "ci-log": {
      const checks = redSet({ ci_failures: row.ci_failures });
      return checks.length > 1 ? checks.filter(check => check !== "ci") : checks;
    }
    case "reviewer-unmet":
    case "body-coverage":
    case "gate-fix":
    case "proof-discrimination":
    case "plan-gate": return redSet({ unmet_claims: row.unmet_claims });
    default: return redSet(row);
  }
}

/** The median of a non-empty list; undefined for an empty one. */
export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** A different or unrecorded red breaks the streak of rounds at the same stall depth. */
export function stallDepths(reds: readonly (readonly string[] | undefined)[]): number[] {
  const depths: number[] = [];
  reds.forEach((red, i) => {
    const previous = reds[i - 1];
    depths.push(red !== undefined && previous !== undefined && sameRed(red, previous) ? depths[i - 1]! + 1 : 0);
  });
  return depths;
}

/** The stall depth of the round about to run: completed rounds in a row, newest first, dispatched against `currentRed`. */
export function currentStallDepth(rounds: readonly { redBefore: readonly string[]; completed: boolean }[], currentRed: readonly string[]): number {
  const red = [...new Set(currentRed)].sort();
  if (red.length === 0) return 0;
  let depth = 0;
  for (let i = rounds.length - 1; i >= 0 && rounds[i]!.completed && sameRed(rounds[i]!.redBefore, red); i -= 1) depth += 1;
  return depth;
}

interface PrRoundHistory { reds: (string[] | undefined)[]; ids: Set<string>; state?: "merged" | "closed" }

/** Each PR's fix rounds in dispatch order, and the terminal state of its latest open period. */
function prRounds(rows: readonly Row[]): Map<number, PrRoundHistory> {
  const prs = new Map<number, PrRoundHistory>();
  const completions = new Map<string, Map<number, boolean>>();
  for (const row of rows) {
    if (row.step !== "fix.done") continue;
    const pr = rowPrNumber(row);
    const id = text(row.round_id);
    if (pr === undefined || id === undefined) continue;
    const prsForRound = completions.get(id) ?? completions.set(id, new Map()).get(id)!;
    prsForRound.set(pr, prsForRound.get(pr) === true || num(row.worker_duration_ms) !== undefined);
  }
  for (const [index, row] of rows.entries()) {
    const retrigger = row.step === "fix.retrigger";
    const dispatch = row.step === "fix.dispatch" && row.kind !== "proof_amendment";
    const id = text(row.round_id) ?? `legacy:${index}`;
    // Run-task can name the PR only on completion. An ambiguous round ID is insufficient to infer it.
    const done = retrigger || dispatch ? completions.get(id) : undefined;
    const pr = rowPrNumber(row) ?? (done?.size === 1 ? done.keys().next().value : undefined);
    if (pr === undefined) continue;
    const entry = prs.get(pr) ?? prs.set(pr, { reds: [], ids: new Set() }).get(pr)!;
    // A proof-amendment dispatch row is an idempotency identity, not a worker round (W1-T5032).
    if (retrigger || dispatch) {
      if (entry.ids.has(id)) continue;
      if (retrigger && done?.get(pr) !== true) continue;
      entry.ids.add(id);
      // Older retrigger receipts lack a red; newer ones carry the exact red they were dispatched against.
      entry.reds.push(retrigger && !Array.isArray(row.dispatched_red) ? undefined : economicsRedSet(row));
      if (entry.state === "closed") delete entry.state;
    } else if (row.step === PR_TERMINAL_STEP && (row.state === "merged" || row.state === "closed")) {
      entry.state = row.state;
    } else if (row.step === "sweep.disposed" && row.dry_run !== true && entry.state !== "merged") {
      // The sweep enumerates open PRs, including ones it closes or directly merges during the pass.
      if (row.arm_outcome === "direct-merged") entry.state = "merged";
      else if (row.disposition === "stale" && row.acted === true) entry.state = "closed";
      else delete entry.state;
    } else if (entry.state === "closed" && (row.step === "sweep.resequence_close_reversed" ||
      (row.step === "sweep.resequence_close.dropped" && row.reason === "the pull request is open"))) {
      delete entry.state;
    }
  }
  return prs;
}

/**
 * The fix-round hazard table by stall depth: for each depth, how many rounds at that depth were the PR's last before
 * it merged (`merged`), and how many were followed by another round or by the PR closing unmerged (`failed`). An open
 * PR's last round is censored: its outcome is not known yet.
 */
export function fixRoundHazard(rows: readonly Row[]): HazardCell[] {
  return hazardCells(prRounds(rows).values());
}

function hazardCells(prs: Iterable<PrRoundHistory>): HazardCell[] {
  const cells = new Map<number, HazardCell>();
  const cell = (stall: number) => cells.get(stall) ?? cells.set(stall, { stall, merged: 0, failed: 0 }).get(stall)!;
  for (const { reds, state } of prs) {
    const depths = stallDepths(reds);
    depths.forEach((stall, i) => {
      if (reds[i] === undefined) return;
      if (i < depths.length - 1) cell(stall).failed += 1;
      else if (state === "merged") cell(stall).merged += 1;
      else if (state === "closed") cell(stall).failed += 1;
    });
  }
  return [...cells.values()].sort((a, b) => a.stall - b.stall);
}

/** Posterior mean hazard at a stall depth: the cell's own counts over the pooled lane hazard at ECONOMICS_PRIOR_WEIGHT. */
export function hazardAt(cells: readonly HazardCell[], stall: number): { p: number; cell: HazardCell; lane: number } {
  const merged = cells.reduce((sum, c) => sum + c.merged, 0);
  const total = cells.reduce((sum, c) => sum + c.merged + c.failed, 0);
  // The neutral two-observation prior gives a finite estimate in a window with zero successes.
  const lane = merged > 0 ? merged / total : 1 / (total + ECONOMICS_PRIOR_WEIGHT);
  // Past the deepest observed stall, the deepest cell stands in: its PRs are the nearest evidence.
  const own = cells.find(c => c.stall === stall)
    ?? (cells.length > 0 && stall > cells.at(-1)!.stall ? { ...cells.at(-1)!, stall } : { stall, merged: 0, failed: 0 });
  const p = (ECONOMICS_PRIOR_WEIGHT * lane + own.merged) / (ECONOMICS_PRIOR_WEIGHT + own.merged + own.failed);
  return { p, cell: own, lane };
}

/** Mean fix rounds per merged PR, a merged PR with no fix round counting 0; undefined when no PR merged. */
export function roundsPerMergedPr(rows: readonly Row[]): number | undefined {
  return meanMergedRounds(prRounds(rows).values());
}

function meanMergedRounds(prs: Iterable<PrRoundHistory>): number | undefined {
  const merged = [...prs].filter(pr => pr.state === "merged");
  return merged.length > 0 ? merged.reduce((sum, pr) => sum + pr.reds.length, 0) / merged.length : undefined;
}

function receiptRepository(row: Row): string | undefined {
  const key = prUrlKey(row.pr_url);
  return key?.slice(0, key.lastIndexOf("#")).toLowerCase();
}

function repositoryName(row: Row): string | undefined {
  return text(row.repo)?.replace(/^https?:\/\/[^/]+\//i, "").replace(/\.git$/i, "").toLowerCase();
}

/** The medians of worker time per fix round, per review, and per build run, and the share of build runs that merged. */
export function laneCosts(rows: readonly Row[]): { roundMs?: number; reviewMs?: number; buildMs?: number; buildMergeRate?: number } {
  const fix: number[] = [], review: number[] = [];
  const builds = new Map<string, string>();
  const buildRepos = new Map<string, string>();
  const verdictDurations = new Map<string, number>();
  const verdictRepos = new Map<string, { taskId: string; repo: string }>();
  const creditRows: Row[] = [];
  const merged = new Set<string>();
  const repoTask = (repo: string | undefined, taskId: string) => JSON.stringify([repo, taskId]);
  for (const row of rows) {
    const ms = num(row.worker_duration_ms);
    const runId = text(row.run_id);
    const taskId = text(row.task_id);
    if (row.step === "fix.done" && ms !== undefined) fix.push(ms);
    else if (row.step === "review.reviewer" && ms !== undefined) review.push(ms);
    // The lane also runs review tasks. The queue predicate distinguishes them from builds.
    else if (runId && taskId && (row.lane === "run-task" || row.lane === undefined) && isQueueDispatchRunStart(row)) {
      builds.set(runId, taskId);
      const repo = repositoryName(row);
      if (repo !== undefined) buildRepos.set(runId, repo);
    }
    if (row.step === "verdict" && runId) {
      if (ms !== undefined) verdictDurations.set(runId, ms);
      const repo = receiptRepository(row);
      if (taskId && repo) verdictRepos.set(runId, { taskId, repo });
    }
    if (isMergeCreditLine(row)) creditRows.push(row);
  }
  const buildRepository = (runId: string, taskId: string): string | undefined => {
    const repo = buildRepos.get(runId);
    const verdict = verdictRepos.get(runId);
    // Run-task names the bare repository on start and the qualified repository in the PR URL.
    if (verdict?.taskId === taskId && (repo === undefined || verdict.repo.endsWith(`/${repo}`))) return verdict.repo;
    return repo;
  };
  for (const row of creditRows) {
    const taskId = text(row.task_id);
    if (taskId === undefined) continue;
    const runId = text(row.run_id);
    const repo = receiptRepository(row) ?? repositoryName(row) ??
      (row.step === "verdict" && runId !== undefined && builds.get(runId) === taskId ? buildRepository(runId, taskId) : undefined);
    merged.add(repoTask(repo, taskId));
  }
  const build: number[] = [];
  let mergedAttempts = 0;
  for (const [runId, taskId] of builds) {
    const duration = verdictDurations.get(runId);
    if (duration !== undefined) build.push(duration);
    if (merged.has(repoTask(buildRepository(runId, taskId), taskId))) mergedAttempts += 1;
  }
  return {
    roundMs: median(fix), reviewMs: median(review), buildMs: median(build),
    buildMergeRate: builds.size > 0 ? mergedAttempts / builds.size : undefined,
  };
}

/**
 * The economics of a PR's next fix round over the lane's `rows`, given its completed rounds and its stall depth.
 * Undefined when the ledger holds no fix round, no build run, no round duration or no merged build: then nothing is
 * measured and the caller records nothing.
 */
export function fixRoundEconomics(rows: readonly Row[], pr: { completedRounds: number; stallDepth: number }): RoundEconomics | undefined {
  const prs = prRounds(rows);
  if (![...prs.values()].some(({ reds }) => reds.length > 0)) return undefined;
  const cells = hazardCells(prs.values());
  const costs = laneCosts(rows);
  if (costs.roundMs === undefined || costs.buildMs === undefined || !costs.buildMergeRate) return undefined;
  const substitutions: string[] = [];
  const reviewMs = costs.reviewMs ?? 0;
  if (costs.reviewMs === undefined) substitutions.push("review-duration-unmeasured:0");
  const { p, cell, lane } = hazardAt(cells, pr.stallDepth);
  if (cell.merged + cell.failed === 0) substitutions.push(`stall-${pr.stallDepth}-unobserved:lane-hazard`);
  const measuredRounds = meanMergedRounds(prs.values());
  // No merged PR in the window: a fresh PR is priced at the lane hazard's expected rounds.
  const rounds = measuredRounds ?? 1 / lane;
  if (measuredRounds === undefined) substitutions.push("rounds-per-merged-pr-unmeasured:1/lane-hazard");
  const roundCostMs = costs.roundMs + reviewMs;
  const buildCostMs = costs.buildMs + reviewMs;
  const freshFixMs = rounds * roundCostMs;
  const expectedFixMs = roundCostMs / p;
  const expectedRestructureMs = buildCostMs / costs.buildMergeRate + freshFixMs;
  return { learner: FIX_ROUND_ECONOMICS, nextRound: pr.completedRounds + 1, stallDepth: pr.stallDepth, pNext: p, cell,
    laneHazard: lane, roundCostMs, buildCostMs, buildMergeRate: costs.buildMergeRate, roundsPerMergedPr: rounds, freshFixMs,
    expectedFixMs, expectedRestructureMs,
    decision: expectedFixMs <= expectedRestructureMs ? "continue" : "restructure", substitutions };
}

/** The `fix.round_economics` shadow row's fields, beside the verdict the judge actually returned. */
export function roundEconomicsFields(economics: RoundEconomics, judged: FixProgressResult["verdict"]): Record<string, unknown> {
  return {
    learner: economics.learner, shadow: true, next_round: economics.nextRound, stall_depth: economics.stallDepth,
    p_next: economics.pNext, hazard_cell: economics.cell, lane_hazard: economics.laneHazard,
    round_cost_ms: economics.roundCostMs, build_cost_ms: economics.buildCostMs, build_merge_rate: economics.buildMergeRate,
    rounds_per_merged_pr: economics.roundsPerMergedPr, fresh_fix_ms: economics.freshFixMs,
    expected_fix_ms: economics.expectedFixMs, expected_restructure_ms: economics.expectedRestructureMs,
    decision: economics.decision, judged_verdict: judged,
    // A handoff leaves no judgment to compare against the shadow recommendation.
    would_override: judged === "unavailable" ? null : (economics.decision === "restructure") !== (judged === "escalate"),
    ...(economics.substitutions.length > 0 ? { substitutions: economics.substitutions } : {}),
  };
}
