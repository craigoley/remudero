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
import { isMergedLedgerRow, PR_TERMINAL_STEP, prUrlKey } from "./ledger-carry.js";
import { isQueueDispatchRunStart, MAX_RETAINED_LINES_PER_STEP } from "./ledger.js";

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
// An empty red is unrecorded (a plan-gate dispatch names no preflight finding, a gate-fix none of its gate reasons), so
// it never shows the red unchanged: two such rounds may target different findings.
const sameRed = (a: readonly string[], b: readonly string[]) => a.length > 0 && a.length === b.length && a.every((v, i) => v === b[i]);

/** Ledger rows can carry evidence from another gate. Compare only the red the round was dispatched to fix. */
export function economicsRedSet(row: Row): string[] {
  if (Array.isArray(row.dispatch_red)) {
    return [...new Set(row.dispatch_red.filter((red): red is string => typeof red === "string"))].sort();
  }
  switch (row.mode) {
    case "ci-log": return redSet({ ci_failures: row.ci_failures });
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
  let depth = 0;
  for (let i = rounds.length - 1; i >= 0 && rounds[i]!.completed && sameRed(rounds[i]!.redBefore, red); i -= 1) depth += 1;
  return depth;
}

interface PrRoundHistory { reds: (string[] | undefined)[]; ids: Set<string>; state?: "merged" | "closed" }

/** The repository-qualified PR a row names (`owner/repo#n`, lowercase), from its PR URL or its `repo` and number. */
function urlPrKey(row: Row): string | undefined {
  const url = prUrlKey(row.round_pr_url) ?? prUrlKey(row.repair_pr_url) ?? prUrlKey(row.pr_url);
  if (url !== undefined) return url.toLowerCase();
  const repo = text(row.repo);
  const pr = rowPrNumber(row);
  return repo?.includes("/") && pr !== undefined ? `${repo.toLowerCase()}#${pr}` : undefined;
}

/**
 * `rmd fix --repo` and `rmd sweep --repo` share one ledger across repositories, so a PR number alone names more than
 * one PR. A row is keyed by its repository-qualified PR; a row naming only a number takes the one qualified PR the
 * window holds with that number, or the one its round_id's qualified rows name; it stays a bare `#n` when none does,
 * and reads `?#n` when several do, so it never joins another repository's PR.
 */
export function economicsPrKeys(rows: readonly Row[]): (row: Row) => string | undefined {
  const byNumber = new Map<number, Set<string>>();
  // A round's rows share its round_id: a number-only retrigger joins the qualified PR its own fix.done names.
  const byRound = new Map<string, Set<string>>();
  for (const row of rows) {
    const key = urlPrKey(row);
    const pr = rowPrNumber(row);
    if (key === undefined || pr === undefined) continue;
    (byNumber.get(pr) ?? byNumber.set(pr, new Set()).get(pr)!).add(key);
    const round = text(row.round_id);
    if (round !== undefined) (byRound.get(round) ?? byRound.set(round, new Set()).get(round)!).add(key);
  }
  return (row) => {
    const key = urlPrKey(row);
    if (key !== undefined) return key;
    const pr = rowPrNumber(row);
    const round = byRound.get(text(row.round_id) ?? "");
    const joined = round?.size === 1 ? round.values().next().value! : undefined;
    // A retrigger written before the shadow names no PR at all: its round's one qualified completion names it.
    if (pr === undefined) return joined;
    if (joined !== undefined && joined.endsWith(`#${pr}`)) return joined;
    const keys = byNumber.get(pr);
    // `?#n`: several repositories' PRs carry this number, and the row cannot say which it belongs to.
    return keys === undefined ? `#${pr}` : keys.size === 1 ? keys.values().next().value : `?#${pr}`;
  };
}

/**
 * The rows that can belong to the PR at `prUrl`: a row whose qualified PR is another one is dropped, so a task key
 * shared across repositories (taskless `PR-<n>` keys, `unfiled`) never lends this PR another repository's rounds.
 */
export function rowsOfPr(rows: readonly Row[], prUrl: string): Row[] {
  const target = prUrlKey(prUrl)?.toLowerCase();
  if (target === undefined) return [...rows];
  const prKey = economicsPrKeys(rows);
  return rows.filter(row => {
    const key = prKey(row);
    return key === undefined || key === target || key.startsWith("#");
  });
}

/**
 * The shadow's view of the PR at `prUrl`, keyed by the PR, not the task: a task key can change under an open PR (a
 * `Remudero-Task:` trailer added later turns `PR-<n>` into a filed id), so every round a row of this PR names, and
 * every row under a task key this PR's rows carried, is read under `taskId`. Another PR's rows stay out (rowsOfPr).
 */
export function shadowRowsOfPr(rows: readonly Row[], prUrl: string, taskId: string): Row[] {
  const target = prUrlKey(prUrl)?.toLowerCase();
  const own = rowsOfPr(rows, prUrl);
  if (target === undefined) return own;
  const prKey = economicsPrKeys(rows);
  const rounds = new Set<string>(), tasks = new Set<string>();
  for (const row of own) {
    if (prKey(row) !== target) continue;
    const round = text(row.round_id), task = text(row.task_id);
    if (round !== undefined) rounds.add(round);
    // `unfiled` is shared by every taskless PR: it names no one PR's history.
    if (task !== undefined && task !== "unfiled") tasks.add(task);
  }
  // A round no worker ran for is no round of the shadow's either: its dispatch, refusal and completion leave together.
  const spawned = workerRoundIds(rows);
  const roundRows = new Set(["fix.dispatch", "fix.retrigger", "fix.done", "fix.commit_refused"]);
  return own.filter(row => !(typeof row.step === "string" && roundRows.has(row.step) && text(row.round_id) !== undefined
    && !spawned.has(text(row.round_id)!)))
    .map(row => rounds.has(text(row.round_id) ?? "") || tasks.has(text(row.task_id) ?? "") ? { ...row, task_id: taskId } : row);
}

/**
 * The rounds a worker ran for, keyed on evidence of the spawn itself, never on a refusal or completion receipt alone (a
 * pre-spawn failure writes the same refusal and `fix.done` a worker's refusal does):
 * - a `fix.done` with a measured `worker_duration_ms` (worker.ts writes it only for a call that ran),
 * - a `fix.done` of subtype `success` (a plan round succeeds only on its worker's report; it carries no timing),
 * - a plan round's dispatch followed, at the same PR and head, by the sweep's `sweep.plan_round.worker` row, which the
 *   plan round's spawn writes once its worker returns.
 * A receipt saying no worker ran (`worker_exit: "not_spawned"`, an abandoned admission, a merge of current main that
 * never started, W1-T5864) overrides all of these. A merge the worker ran whose commit was refused
 * (`merge_commit_refused`) is a worker round.
 */
export function workerRoundIds(rows: readonly Row[]): Set<string> {
  const ran = new Set<string>(), notSpawned = new Set<string>();
  const openPlanRound = new Map<string, string>();
  const planKey = (row: Row) => rowPrNumber(row) === undefined || text(row.head_sha) === undefined ? undefined
    : `${rowPrNumber(row)}\u0000${text(row.head_sha)}`;
  for (const row of rows) {
    const id = text(row.round_id);
    if (row.step === "sweep.plan_round.worker") {
      const key = planKey(row);
      const round = key === undefined ? undefined : openPlanRound.get(key);
      if (round !== undefined) { ran.add(round); openPlanRound.delete(key!); }
      continue;
    }
    if (id === undefined) continue;
    if (row.step === "fix.dispatch" && (row.mode === "plan-gate" || row.mode === "plan-conflict")) {
      const key = planKey(row);
      if (key !== undefined) openPlanRound.set(key, id);
    } else if (row.step === "fix.done") {
      if (row.worker_exit === "not_spawned" || row.subtype === "admission_abandoned") notSpawned.add(id);
      else if (num(row.worker_duration_ms) !== undefined || row.subtype === "success") ran.add(id);
    } else if (row.step === "fix.commit_refused" && row.merge_start_failed === true) notSpawned.add(id);
  }
  return new Set([...ran].filter(id => !notSpawned.has(id)));
}

/** Each PR's fix rounds in dispatch order, and the terminal state of its latest open period. */
function prRounds(rows: readonly Row[]): Map<string, PrRoundHistory> {
  const prKey = economicsPrKeys(rows);
  const prs = new Map<string, PrRoundHistory>();
  const completions = new Map<string, Set<string>>();
  const spawned = workerRoundIds(rows);
  for (const row of rows) {
    if (row.step !== "fix.done") continue;
    const pr = prKey(row);
    const id = text(row.round_id);
    if (pr === undefined || id === undefined || !spawned.has(id)) continue;
    (completions.get(id) ?? completions.set(id, new Set()).get(id)!).add(pr);
  }
  for (const [index, row] of rows.entries()) {
    const retrigger = row.step === "fix.retrigger";
    // A dispatch is a round when its receipts say a worker ran (workerRoundIds). A proof-amendment dispatch is an idempotency
    // identity (W1-T5032), and a body-only repair rewrites the PR body with no worker.
    const dispatch = row.step === "fix.dispatch" && row.kind !== "proof_amendment" && row.mode !== "body-repair"
      && spawned.has(text(row.round_id) ?? "");
    const id = text(row.round_id) ?? `legacy:${index}`;
    // Run-task can name the PR only on completion. An ambiguous round ID is insufficient to infer it.
    const done = retrigger || dispatch ? completions.get(id) : undefined;
    const pr = prKey(row) ?? (done?.size === 1 ? done.values().next().value : undefined);
    if (pr === undefined) continue;
    const entry = prs.get(pr) ?? prs.set(pr, { reds: [], ids: new Set() }).get(pr)!;
    if (retrigger || dispatch) {
      if (entry.ids.has(id)) continue;
      if (retrigger && done?.has(pr) !== true) continue;
      entry.ids.add(id);
      // A retrigger written before dispatch_red spent worker time without recording which red it targeted: its red is
      // unmeasured, which breaks the streak like any changed red (stallDepths).
      entry.reds.push(retrigger && Array.isArray(row.dispatch_red) === false ? undefined : economicsRedSet(row));
      if (entry.state === "closed") delete entry.state;
    } else if (row.step === PR_TERMINAL_STEP && (row.state === "merged" || row.state === "closed")) {
      entry.state = row.state;
    } else if (entry.state === "closed" && (row.step === "sweep.resequence_close_reversed" ||
      (row.step === "sweep.resequence_close.dropped" && row.reason === "the pull request is open") ||
      (row.step === "sweep.disposed" && row.dry_run !== true && (row.disposition !== "stale" || row.acted !== true)))) {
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
    // Every round counts, an unmeasured red at stall 0: a merged PR's last round is a merge whatever wrote it.
    depths.forEach((stall, i) => {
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

/** Exactly `owner/name` in GitHub's alphabet; a dot-only segment is a relative path. */
const OWNER_NAME = /^(?!\.+\/)[\w.-]+\/(?!\.+$)[\w.-]+$/;

/** The medians of worker time per fix round, per review, and per build run, and the share of build runs that merged. A
 *  review is added to a fix round and to a build, so its median counts the newest reviews only, as many as the live log
 *  keeps of those two steps: since #21768 it keeps that many of each reviewer model, for the reviewer's time limit, and
 *  models no longer in use then set the price (W1-T20062). */
export function laneCosts(rows: readonly Row[]): { roundMs?: number; reviewMs?: number; buildMs?: number; buildMergeRate?: number } {
  const fix: number[] = [];
  const reviews: Row[] = [];
  const builds = new Map<string, { taskId: string; repo?: string }>();
  const verdictDurations = new Map<string, number>();
  const mergeCredits: { taskId: string; repo?: string; runId?: string }[] = [];
  const ownersBySlug = new Map<string, Set<string>>();
  for (const row of rows) {
    const ms = num(row.worker_duration_ms);
    const runId = text(row.run_id);
    const taskId = text(row.task_id);
    const named = prUrlKey(row.pr_url)?.split("#", 1)[0] ?? text(row.repo);
    // A bare name stays a name to join on; a folder path or URL names no repository.
    const repo = named?.includes("/") && !OWNER_NAME.test(named) ? undefined : named?.toLowerCase();
    if (repo?.includes("/")) {
      const slug = repo.split("/").at(-1)!;
      const owners = ownersBySlug.get(slug) ?? ownersBySlug.set(slug, new Set()).get(slug)!;
      owners.add(repo);
    }
    if (row.step === "fix.done" && ms !== undefined) fix.push(ms);
    else if (row.step === "review.reviewer") reviews.push(row);
    // The lane also runs review tasks. The queue predicate distinguishes them from builds.
    else if (runId && taskId && (row.lane === "run-task" || row.lane === undefined) && isQueueDispatchRunStart(row)) builds.set(runId, { taskId, repo });
    if (row.step === "verdict" && runId && ms !== undefined) verdictDurations.set(runId, ms);
    if (taskId && isMergedLedgerRow(row)) mergeCredits.push({ taskId, repo, runId });
  }
  const taskKey = (taskId: string, repo: string | undefined) => {
    const owners = repo === undefined ? undefined : ownersBySlug.get(repo);
    if (owners !== undefined && owners.size > 1) return undefined;
    return JSON.stringify([owners?.values().next().value ?? repo, taskId]);
  };
  const merged = new Set<string>();
  for (const credit of mergeCredits) {
    const origin = builds.get(credit.runId ?? "");
    const repo = credit.repo ?? (origin?.taskId === credit.taskId ? origin.repo : undefined);
    const key = taskKey(credit.taskId, repo);
    if (key !== undefined) merged.add(key);
  }
  const review = reviews.slice(-MAX_RETAINED_LINES_PER_STEP).flatMap(row => num(row.worker_duration_ms) ?? []);
  const build: number[] = [];
  let mergedAttempts = 0;
  for (const [runId, { taskId, repo }] of builds) {
    const duration = verdictDurations.get(runId);
    if (duration !== undefined) build.push(duration);
    const key = taskKey(taskId, repo);
    if (key !== undefined && merged.has(key)) mergedAttempts += 1;
  }
  return {
    roundMs: median(fix), reviewMs: median(review), buildMs: median(build),
    buildMergeRate: builds.size > 0 ? mergedAttempts / builds.size : undefined,
  };
}

/**
 * W1-T16369: the measures {@link fixRoundEconomics} needs that `rows` lack, in its own order: a PR round with a known red,
 * a fix round duration, a build duration and a non-zero build merge share. Empty exactly when it prices.
 */
export function economicsGaps(rows: readonly Row[]): string[] {
  const gaps: string[] = [];
  if (![...prRounds(rows).values()].some(({ reds }) => reds.length > 0)) gaps.push("no-red-round");
  const costs = laneCosts(rows);
  if (costs.roundMs === undefined) gaps.push("round-ms");
  if (costs.buildMs === undefined) gaps.push("build-ms");
  if (!costs.buildMergeRate) gaps.push("build-merge-rate");
  return gaps;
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
