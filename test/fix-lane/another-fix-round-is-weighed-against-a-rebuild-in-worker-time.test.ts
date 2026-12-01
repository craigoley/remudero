import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { currentStallDepth, economicsRedSet, fixRoundEconomics, fixRoundHazard, hazardAt, laneCosts, roundEconomicsFields, rowsOfPr, roundsPerMergedPr, shadowRowsOfPr, stallDepths } from "#src/lib/fix-round-economics.js";
import { withTempDir } from "#src/lib/tmp.js";
import { appendFileSync, readFileSync } from "node:fs";
import { rotateLedger } from "#src/lib/ledger.js";
import { runFixRung } from "#test/helpers/run-task-test.js";
import { retriggerShadowPrFields } from "#src/cli/commands/fix.js";
import { buildFixProgressInput, rowPrNumber } from "#src/lib/fix-progress-judge.js";

// W1-T15388 (stuck-PR plan WP7c): another fix round is weighed, in worker time, against rebuilding the task.
// OBSERVED 2026-11-30 (host replay of v1, keyed on the round index): 60 PRs decided restructure, 52 of which merged
// after a median of two more rounds. v2 keys the hazard on stall depth and charges a rebuild its fresh fix rounds.

const MIN = 60_000;
let n = 0;
const ts = () => new Date(Date.parse("2026-11-30T00:00:00.000Z") + ++n * 1000).toISOString();
/** PR `pr` with one fix round per entry of `reds` (each a failing check name), ending `state` (or open). */
function pr(pr: number, reds: string[], state: "merged" | "closed" | "open", ms = 6 * MIN) {
  const rows: Record<string, unknown>[] = reds.flatMap((check, i) => [
    { ts: ts(), step: "fix.dispatch", pr_number: pr, round_id: `p${pr}r${i + 1}`, ci_failures: [{ check }] },
    { ts: ts(), step: "fix.done", pr_number: pr, round_id: `p${pr}r${i + 1}`, worker_duration_ms: ms },
  ]);
  if (state !== "open") rows.push({ ts: ts(), step: "pr.terminal", pr_number: pr, state });
  return rows;
}
const same = (k: number, check = "test") => Array.from({ length: k }, () => check);
const ALPHA17 = "https://github.com/acme/alpha/pull/17";
/** A timed retrigger as the sweep writes it (number only), completed by a fix.done that names the full repair URL. */
const timedRetrigger = (red = "a", round = "alpha-retrigger") => [
  { ts: ts(), step: "fix.retrigger", pr_number: 17, round_id: round, dispatch_red: [red] },
  { ts: ts(), step: "fix.done", repair_pr_url: ALPHA17, round_id: round, worker_duration_ms: 6 * MIN },
];
/** acme/alpha#17: one dispatched round, then a timed retrigger on the same red, then merged; acme/beta#17 stays open. */
const alphaRetriggered = () => {
  const [dispatch, done, merged] = repoPr("acme/alpha", 17, ["a"], "merged");
  return [dispatch!, done!, ...timedRetrigger(), merged!, ...repoPr("acme/beta", 17, ["b"], "open")];
};
/** {@link pr}, but every row names its PR the way the fix lane and the sweep write it: the full repair or PR URL. */
function repoPr(repo: string, number: number, reds: string[], state: "merged" | "closed" | "open"): Record<string, unknown>[] {
  const url = `https://github.com/${repo}/pull/${number}`;
  return pr(number, reds, state).map(({ pr_number: _, round_id, ...row }) => row.step === "pr.terminal"
    ? { ...row, pr_url: url } : { ...row, round_id: `${repo}:${String(round_id)}`, repair_pr_url: url, task_id: `PR-${number}` });
}
/** `runs` build runs of `ms` each, `merged` of which merged, plus one `ms`-long review. */
function builds(runs: number, merged: number, ms = 40 * MIN, reviewMs = 10 * MIN) {
  return [
    ...Array.from({ length: runs }, (_, i) => [
      { ts: ts(), step: "run.start", run_id: `b${i}`, task_id: `W1-T${i}` },
      { ts: ts(), step: "verdict", run_id: `b${i}`, task_id: `W1-T${i}`, worker_duration_ms: ms },
      ...(i < merged ? [{ ts: ts(), step: "verdict.merged", task_id: `W1-T${i}` }] : []),
    ]).flat(),
    { ts: ts(), step: "review.reviewer", run_id: "rv", worker_duration_ms: reviewMs },
  ];
}

test("W1-T15388 criterion 1: the hazard table is keyed on stall depth, counts a merged PR's last round as merged, earlier rounds and a closed PR's last as failed, and censors an open PR's last", () => {
  assert.deepEqual(stallDepths([["a"], ["a"], ["b"], ["b"], ["b"]]), [0, 1, 0, 1, 2]);
  const cells = fixRoundHazard([...pr(1, ["a"], "merged"), ...pr(2, ["a", "b", "b"], "merged"), ...pr(3, ["a", "a"], "closed"), ...pr(4, ["a", "a"], "open")]);
  assert.deepEqual(cells, [{ stall: 0, merged: 1, failed: 4 }, { stall: 1, merged: 1, failed: 1 }]);
  // A changing red is progress: a PR that moved on to a new red every round reads stall 0 each time.
  assert.deepEqual(fixRoundHazard(pr(5, ["a", "b", "c", "d"], "merged")), [{ stall: 0, merged: 1, failed: 3 }]);
  const closed = pr(6, ["a"], "closed");
  // A reopened PR's next round: its dispatch, and the completion that shows a worker ran for it.
  const reopenedDispatch = { ...closed[0], round_id: "p6r2" };
  const reopened = [reopenedDispatch, { ...closed[1], round_id: "p6r2" }];
  assert.deepEqual(fixRoundHazard([...closed, ...reopened]), [{ stall: 0, merged: 0, failed: 1 }]);
  assert.deepEqual(fixRoundHazard([...closed, closed[0]!]), [{ stall: 0, merged: 0, failed: 1 }], "a duplicate dispatch is not a reopen");
  assert.deepEqual(fixRoundHazard([...closed, { step: "sweep.resequence_close_reversed", pr_number: 6 }]), []);
  const dropped = { step: "sweep.resequence_close.dropped", pr_number: 6 };
  assert.deepEqual(fixRoundHazard([...closed, { ...dropped, reason: "the pull request is open" }]), []);
  assert.deepEqual(fixRoundHazard([...closed, { ...dropped, reason: "its events exceed one page" }]), [{ stall: 0, merged: 0, failed: 1 }]);
  const observedOpen = { step: "sweep.disposed", pr_number: 6, disposition: "wait", acted: false };
  assert.deepEqual(fixRoundHazard([...closed, observedOpen]), []);
  assert.deepEqual(fixRoundHazard([...closed, { ...observedOpen, disposition: "stale", acted: true }]),
    [{ stall: 0, merged: 0, failed: 1 }]);
  assert.deepEqual(fixRoundHazard([...closed, reopenedDispatch, { step: "pr.terminal", pr_number: 6, state: "closed" }]),
    [{ stall: 0, merged: 0, failed: 1 }], "a dispatch no worker ran for is no round");
  assert.deepEqual(fixRoundHazard([...closed, ...reopened, { step: "pr.terminal", pr_number: 6, state: "closed" }]), [
    { stall: 0, merged: 0, failed: 1 }, { stall: 1, merged: 0, failed: 1 },
  ]);
  // A ledger shared across repositories: PR #17 in acme/alpha merged after one round, PR #17 in acme/beta is open.
  const twoRepos = [...repoPr("acme/alpha", 17, ["a"], "merged"), ...repoPr("acme/beta", 17, ["a"], "open")];
  assert.deepEqual(fixRoundHazard(twoRepos), [{ stall: 0, merged: 1, failed: 0 }], "another repository's open PR #17 is censored, not credited");
  assert.deepEqual(fixRoundHazard([...repoPr("acme/beta", 17, ["a"], "open"), ...repoPr("acme/alpha", 17, ["a"], "merged")]),
    [{ stall: 0, merged: 1, failed: 0 }], "the merged PR's own last round counts as merged whichever repository's rows come first");
  const bareTerminal = { step: "pr.terminal", pr_number: 17, state: "merged" };
  assert.deepEqual(fixRoundHazard([...repoPr("acme/beta", 17, ["a"], "open"), bareTerminal]), [{ stall: 0, merged: 1, failed: 0 }],
    "a number-only row joins the one qualified PR the window holds with that number");
  assert.deepEqual(fixRoundHazard([...twoRepos.filter(r => r.step !== "pr.terminal"), bareTerminal]), [],
    "a number-only row two repositories could own joins neither");
  assert.deepEqual(fixRoundHazard(alphaRetriggered()), [{ stall: 0, merged: 0, failed: 1 }, { stall: 1, merged: 1, failed: 0 }],
    "a number-only timed retrigger joins the PR its own fix.done names, and is the merged PR's last round");
});

test("W1-T15388 criterion 2: a stall depth's hazard shrinks its own cell toward the lane hazard, and a depth past the deepest observed reads the deepest cell", () => {
  const cells = [{ stall: 0, merged: 8, failed: 2 }, { stall: 1, merged: 0, failed: 10 }];
  const lane = 8 / 20;
  assert.equal(hazardAt(cells, 0).p, (2 * lane + 8) / 12);
  assert.equal(hazardAt(cells, 1).p, (2 * lane) / 12);
  assert.equal(hazardAt(cells, 5).p, (2 * lane) / 12);
  assert.equal(hazardAt([], 0).p, 0.5);
  const rounds = [{ redBefore: ["x"], completed: true }, { redBefore: ["a", "b"], completed: true }, { redBefore: ["a", "b"], completed: true }];
  assert.equal(currentStallDepth(rounds, ["b", "a"]), 2);
  assert.equal(currentStallDepth(rounds, ["c"]), 0);
  assert.equal(currentStallDepth([...rounds, { redBefore: ["a", "b"], completed: false }], ["a", "b"]), 0, "an incomplete newest round breaks the run");
  // Taskless PRs share the `PR-17` key across repositories; the shadow call reads only this PR's repository's rows.
  const ledger = [...repoPr("acme/alpha", 17, ["a"], "open"), ...repoPr("acme/beta", 17, ["a"], "open")];
  const depthOf = (rows: Record<string, unknown>[]) =>
    currentStallDepth(buildFixProgressInput({ taskId: "PR-17", prNumber: 17, headSha: "h", currentRed: ["a"], ledger: rows }).rounds, ["a"]);
  assert.equal(depthOf(ledger), 2, "the unfiltered ledger lends PR #17 another repository's round");
  assert.equal(depthOf(rowsOfPr(ledger, "https://github.com/acme/beta/pull/17")), 1);
  const retriggered = [...repoPr("acme/alpha", 17, ["a"], "open"), ...timedRetrigger().map(row => ({ ...row, task_id: "PR-17" })),
    ...repoPr("acme/beta", 17, ["b"], "open")];
  assert.equal(currentStallDepth(buildFixProgressInput({ taskId: "PR-17", prNumber: 17, headSha: "h", currentRed: ["a"],
    ledger: rowsOfPr(retriggered, ALPHA17) }, economicsRedSet).rounds, ["a"]), 2,
    "the number-only retrigger is kept for the PR its completion names");
  assert.equal(depthOf(rowsOfPr(pr(17, ["a", "a"], "open").map(row => ({ ...row, task_id: "PR-17" })), "https://github.com/acme/beta/pull/17")), 2, "a single-repository ledger with number-only rows is kept");
});

test("W1-T15388 criterion 3: worker time is the cost unit — medians of fix.done, review.reviewer and build verdict durations, the build merge share, and fix rounds per merged PR", () => {
  const costs = laneCosts([
    ...pr(1, ["a"], "merged", 20 * MIN), ...pr(2, ["b"], "closed", 2 * MIN), ...pr(3, ["c"], "open", 4 * MIN),
    { step: "review.reviewer", worker_duration_ms: 6 * MIN },
    { step: "review.reviewer", worker_duration_ms: 20 * MIN },
    { step: "review.reviewer", worker_duration_ms: 10 * MIN },
    { step: "run.start", lane: "run-task", run_id: "direct", task_id: "W1-T1" },
    { step: "verdict", lane: "run-task", run_id: "direct", task_id: "W1-T1", verdict: "merged", worker_duration_ms: 20 * MIN },
    { step: "run.start", lane: "run-task", run_id: "credited", task_id: "W1-T2" },
    { step: "verdict", lane: "run-task", run_id: "credited", task_id: "W1-T2", verdict: "awaiting_merge", worker_duration_ms: 40 * MIN },
    { step: "verdict.merged", run_id: "sweep", task_id: "W1-T2" },
    { step: "run.start", lane: "run-task", run_id: "failed", task_id: "W1-T3" },
    { step: "verdict", lane: "run-task", run_id: "failed", task_id: "W1-T3", verdict: "failed", worker_duration_ms: 100 * MIN },
    { step: "run.start", lane: "retro", run_id: "retro", task_id: "RETRO" },
    { step: "verdict", lane: "retro", run_id: "retro", task_id: "RETRO", worker_duration_ms: 200 * MIN },
    { step: "run.start", lane: "run-task", type: "review", run_id: "review-task", task_id: "W1-T4" },
    { step: "verdict", lane: "run-task", run_id: "review-task", task_id: "W1-T4", worker_duration_ms: 300 * MIN },
  ]);
  assert.deepEqual(costs, { roundMs: 4 * MIN, reviewMs: 10 * MIN, buildMs: 40 * MIN, buildMergeRate: 2 / 3 });
  const merged0 = { ts: ts(), step: "pr.terminal", pr_number: 9, state: "merged" };
  assert.equal(roundsPerMergedPr([...pr(1, same(3), "merged"), ...pr(2, same(4), "closed"), merged0]), 1.5, "a merged PR with no round counts 0");
  assert.equal(roundsPerMergedPr(pr(2, same(4), "closed")), undefined);
  assert.equal(roundsPerMergedPr([...repoPr("acme/alpha", 17, ["a"], "merged"), ...repoPr("acme/beta", 17, ["a"], "open")]), 1,
    "another repository's open PR with the same number lends the merged PR no round");
  assert.equal(roundsPerMergedPr(alphaRetriggered()), 2, "the merged PR's timed retrigger is one of its rounds");
  const [dispatch, done, merged] = pr(1, ["a"], "merged");
  const retrigger = { step: "fix.retrigger", round_id: "retry" };
  const retriggerDone = { ...retrigger, step: "fix.done", repair_pr_url: "https://github.com/acme/remudero/pull/1", worker_duration_ms: MIN };
  assert.equal(roundsPerMergedPr([dispatch!, done!, retrigger, retriggerDone, retriggerDone, merged!]), 2);
  assert.equal(roundsPerMergedPr([dispatch!, done!, { ...retrigger, pr_number: 1 }, retriggerDone, merged!]), 2);
  assert.equal(roundsPerMergedPr([dispatch!, done!, retrigger, merged!]), 1, "an unfinished retrigger adds no worker round");
  assert.deepEqual(fixRoundHazard([dispatch!, done!, retrigger, retriggerDone, merged!]), [{ stall: 0, merged: 1, failed: 1 }],
    "a retrigger written before dispatch_red is the merged PR's last round, at stall 0");
  assert.deepEqual(fixRoundHazard([dispatch!, done!, { ...retrigger, dispatch_red: ["a", "a", null] }, retriggerDone, merged!]),
    [{ stall: 0, merged: 0, failed: 1 }, { stall: 1, merged: 1, failed: 0 }]);
  const sameTask = { step: "run.start", lane: "run-task", task_id: "W1-T7" };
  const credit = { step: "verdict.merged", task_id: sameTask.task_id, pr_url: "https://github.com/acme/alpha/pull/1" };
  assert.equal(laneCosts([{ ...sameTask, run_id: "alpha", repo: "alpha" },
    { ...sameTask, run_id: "beta", repo: "beta" }, credit]).buildMergeRate, 0.5);
  assert.equal(laneCosts([{ ...sameTask, run_id: "other", repo: "other/alpha" },
    { ...sameTask, run_id: "ambiguous", repo: "alpha" }, credit]).buildMergeRate, 0);
});

test("W1-T15388 criterion 4: a deep stall whose expected cost exceeds a rebuild plus its fresh fix rounds decides restructure; a PR whose red keeps changing decides continue at the same round", () => {
  // Rounds on a new red often end in a merge; a red repeated three times almost never does.
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => pr(100 + i, ["a", "b"], "merged")).flat(),
    ...Array.from({ length: 10 }, (_, i) => pr(200 + i, same(6), "closed")).flat(),
    ...builds(4, 3),
  ];
  const moving = fixRoundEconomics(rows, { completedRounds: 4, stallDepth: 0 })!;
  assert.equal(moving.decision, "continue");
  assert.ok(moving.expectedFixMs < moving.expectedRestructureMs);
  const stuck = fixRoundEconomics(rows, { completedRounds: 4, stallDepth: 4 })!;
  assert.equal(stuck.decision, "restructure");
  assert.equal(stuck.nextRound, 5);
  assert.ok(stuck.expectedFixMs > stuck.expectedRestructureMs);
  assert.equal(stuck.roundsPerMergedPr, 2);
  assert.equal(stuck.freshFixMs, 2 * (6 * MIN + 10 * MIN));
  assert.equal(stuck.expectedRestructureMs, (40 * MIN + 10 * MIN) / 0.75 + 2 * (6 * MIN + 10 * MIN));
});

test("W1-T15388 criterion 5: invariant:no-measure-no-row — with no fix round, no build run, no round duration or no merged build nothing is decided", () => {
  const at = { completedRounds: 1, stallDepth: 1 };
  assert.equal(fixRoundEconomics(builds(3, 2), at), undefined);
  assert.equal(fixRoundEconomics(pr(1, same(2), "merged"), at), undefined);
  assert.equal(fixRoundEconomics([...pr(1, same(2), "merged").map(r => ({ ...r, worker_duration_ms: undefined })), ...builds(2, 1)], at), undefined);
  assert.equal(fixRoundEconomics([...pr(1, same(2), "merged"), ...builds(2, 0)], at), undefined, "a zero merge rate prices a rebuild at nothing measurable");
  const unmerged = fixRoundEconomics([...pr(1, same(2), "closed"), ...builds(2, 1)], at)!;
  assert.ok(unmerged.substitutions.includes("rounds-per-merged-pr-unmeasured:1/lane-hazard"), "no merged PR prices fresh rounds at the lane hazard and says so");
  assert.equal(unmerged.laneHazard, 1 / 4, "one virtual success and one virtual failure regularize two observed failures");
  assert.equal(unmerged.roundsPerMergedPr, 4);
  assert.equal(unmerged.freshFixMs, 4 * (6 * MIN + 10 * MIN));
  const otherRepo17 = { ts: ts(), step: "review.posted", pr_url: "https://github.com/acme/beta/pull/17" };
  const sole = fixRoundEconomics([...timedRetrigger(), otherRepo17, ...builds(1, 1)], at);
  assert.ok(sole?.substitutions.includes("rounds-per-merged-pr-unmeasured:1/lane-hazard"),
    "a sole number-only timed retrigger is still a measured round when another repository shares its PR number");
  const fields = roundEconomicsFields(unmerged, "continue");
  assert.ok(Number.isFinite(fields.expected_fix_ms));
  assert.ok(Number.isFinite(fields.expected_restructure_ms));
  const censored = fixRoundEconomics([...pr(1, ["a"], "open"), ...builds(2, 1)], at);
  assert.equal(censored?.laneHazard, 0.5);
  assert.equal(censored?.roundsPerMergedPr, 2);
  assert.equal(censored?.freshFixMs, 2 * (6 * MIN + 10 * MIN));
  assert.ok(censored?.substitutions.includes("rounds-per-merged-pr-unmeasured:1/lane-hazard"));
  const [dispatch, done] = pr(1, ["a"], "open");
  const retrigger = { step: "fix.retrigger", round_id: dispatch!.round_id };
  const retriggerOnly = fixRoundEconomics([retrigger, done!, ...builds(2, 1)], at);
  assert.equal(retriggerOnly?.laneHazard, 0.5);
  assert.equal(retriggerOnly?.freshFixMs, 2 * (6 * MIN + 10 * MIN));
  assert.ok(retriggerOnly?.substitutions.includes("rounds-per-merged-pr-unmeasured:1/lane-hazard"));
  assert.equal(fixRoundEconomics([...pr(1, ["a"], "merged"),
    { step: "run.start", task_id: "W1-T7", run_id: "failed", repo: "beta" },
    { step: "verdict", task_id: "W1-T7", run_id: "failed", verdict: "failed", worker_duration_ms: MIN },
    { step: "verdict.merged", task_id: "W1-T7", pr_url: "https://github.com/acme/alpha/pull/1" },
  ], at), undefined);
});

test("W1-T15388 criterion 6: the shadow row names both expectations, the stall depth, the decision, the judge's verdict and whether it would override", () => {
  const rows = [...Array.from({ length: 10 }, (_, i) => pr(200 + i, same(6), "closed")).flat(), ...pr(1, ["a"], "merged"), ...builds(4, 3)];
  const economics = fixRoundEconomics(rows, { completedRounds: 4, stallDepth: 4 })!;
  const fields = roundEconomicsFields(economics, "continue");
  assert.equal(fields.learner, "fix-round-economics/v2");
  assert.equal(fields.shadow, true);
  assert.equal(fields.decision, "restructure");
  assert.equal(fields.judged_verdict, "continue");
  assert.equal(fields.would_override, true);
  assert.equal(roundEconomicsFields(economics, "escalate").would_override, false);
  assert.equal(roundEconomicsFields(economics, "unavailable").would_override, null);
  for (const key of ["stall_depth", "p_next", "expected_fix_ms", "expected_restructure_ms", "fresh_fix_ms", "rounds_per_merged_pr", "round_cost_ms", "build_cost_ms", "build_merge_rate", "hazard_cell"])
    assert.ok(key in fields, key);
});

describe("W1-T15388 criteria 2 and 7: strike paths record their own red and identify reused judgments", () => {
  const taskId = "W1-T15388";
  const headSha = "branch-head";
  const prNumber = 21348;
  const claim = "the changed behavior works";
  const holdout = { claim: "private holdout", proof: "proof", met: false, reason: "red", proof_exec: "not_executable", holdout: true } as const;
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const shard = "ci-shard (1/8)";
  for (const mode of ["reviewer-unmet", "merge-conflict", "ci-log"] as const) {
    test(`${mode} strike`, () => withTempDir("w1-t15388-shadow", async root => {
      const history: Record<string, unknown>[] = [
        ...builds(1, 1, 300 * MIN),
        ...pr(10, ["a"], "merged"),
        ...["r1", "r2"].flatMap(round_id => [
          { step: mode === "ci-log" && round_id === "r2" ? "fix.retrigger" : "fix.dispatch", task_id: taskId, pr_number: prNumber, round_id, head_sha: headSha,
            mode, ci_failures: [{ check: mode === "ci-log" ? shard : "stale CI red" }],
            ...(mode === "ci-log" && round_id === "r2" ? { ci_failures: undefined, dispatch_red: [shard] } : {}),
            unmet_claims: [claim], conflicted_files: ["conflict.txt"] },
          { step: "fix.done", task_id: taskId, pr_number: prNumber, round_id, head_sha: headSha, worker_duration_ms: MIN },
        ]),
      ];
      const rows: Record<string, unknown>[] = [];
      const judgeReds: string[][] = [];
      const options: Parameters<typeof runFixRung>[0] = {
        taskId, runId: "test-run", task: { id: taskId, title: "fix shadow pricing", files: ["conflict.txt"] },
        prUrl: `https://github.com/acme/remudero/pull/${prNumber}`, branch: `run-${taskId}-1`, worktreePath: root,
        initialSessionId: "initial", mount, settingsFile: join(root, "settings.json"), config: { root } as Config,
        budgetUsd: 10, strikeCap: 5,
        initialReview: {
          state: "failure", criteria: [{ claim, proof: "proof", met: false, reason: "red", proof_exec: "not_executable" }, holdout],
          summary: "red", headSha, testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
          reviewerOutcome: "success",
        },
        ...(mode === "merge-conflict" ? { mergeConflict: {
          files: [{ path: "conflict.txt", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "ours", theirsLog: "theirs",
        } } : {}),
        ...(mode === "ci-log" ? { ciFailures: [{ name: "ci", logTail: "aggregate" }, { name: shard, logTail: "test failure" }] } : {}),
        reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: root, reviewerMount: mount },
        escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
        deps: {
          fixProgressJudge: async (input) => {
            judgeReds.push(input.currentRed);
            return undefined;
          },
          spawn: async () => assert.fail("the existing judgment stops the worker"),
          runReview: async () => assert.fail("the existing judgment stops review"),
          waitForCiGreen: async () => assert.fail("the existing judgment stops CI"),
          push: () => assert.fail("the existing judgment stops pushes"),
          issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
          ledgerPath: join(root, "ledger.ndjson"), ledgerLines: () => history,
          log: (step, fields) => rows.push({ step, ...fields }), say: () => {}, account: result => result,
          readLiveState: async () => ({ ok: true, state: "OPEN" }),
        },
      };
      const outcome = await runFixRung(options);
      const shadow = rows.findIndex(row => row.step === "fix.round_economics" && row.site === "fix-strike");
      assert.ok(shadow > 0, `${mode}: ${rows.map(row => row.step).join(", ")}`);
      const judged = rows[shadow - 1]!;
      const economics = rows[shadow]!;
      assert.equal(economics.head_sha, headSha);
      assert.equal(economics.head_sha, judged.head_sha);
      assert.equal(economics.stall_depth, 2, mode);
      assert.equal(economics.next_round, 3);
      assert.equal(economics.decision, "continue");
      assert.equal(economics.judged_verdict, judged.verdict);
      if (mode === "ci-log") {
        assert.ok(judgeReds.length > 0);
        for (const red of judgeReds) assert.deepEqual(red, ["ci", shard]);
      }
      if (mode === "merge-conflict") {
        assert.equal(judged.step, "fix.progress_judged");
        assert.equal(economics.would_override, true);
        assert.equal(outcome.outcome, "escalated");
      } else {
        assert.equal(economics.would_override, null);
        assert.equal(outcome.outcome, "handed_off");
      }
      if (mode === "reviewer-unmet") {
        const messages: string[] = [];
        const runUntilShadow = async () => {
          rows.length = 0;
          const outcome = await runFixRung(options);
          assert.equal(outcome.outcome, "stood_down");
          assert.match(outcome.reason ?? "", /fixture reached the PR diff read/);
          const index = rows.findIndex(row => row.step === "fix.round_economics");
          assert.ok(index > 0);
          return { shadow: rows[index]!, judgment: rows[index - 1]! };
        };
        options.progressReviewInputDigest = "unchanged body";
        options.deps.fixProgressJudge = async () => ({ verdict: "continue", reason: "try another round" });
        options.deps.fetchPrDiffFiles = async () => {
          if (rows.some(row => row.step === "fix.round_economics")) throw new Error("fixture reached the PR diff read");
          return ["conflict.txt"];
        };
        const { shadow: fresh, judgment: original } = await runUntilShadow();
        assert.equal(original.step, "fix.progress_judged");
        assert.equal(fresh.input_key, original.input_key);
        const judgedAt = ts();
        history.push({ ...original, ts: judgedAt });
        options.deps.fixProgressJudge = async () => assert.fail("the exact prior judgment is reusable");
        options.deps.say = (line) => {
          messages.push(line);
          if (line.includes("ENOSPC")) throw new Error("stdout is full too");
        };
        options.deps.log = (step, fields) => {
          rows.push({ step, ...fields });
          if (step === "fix.round_economics") throw new Error("ENOSPC");
        };
        const { shadow: replayed, judgment: reused } = await runUntilShadow();
        assert.equal(reused.step, "fix.progress_reused");
        assert.equal(replayed.input_key, original.input_key);
        assert.equal(replayed.judged_at, judgedAt);
        assert.ok(messages.some(line => line.includes("ENOSPC")));
      }
    }));
  }
});

test("W1-T15388 criterion 1: a pre-dispatch_red retrigger that was a merged PR's last round records the merge", () => {
  const [dispatch, done, merged] = repoPr("acme/alpha", 17, ["a"], "merged");
  const legacy = [{ ts: ts(), step: "fix.retrigger", pr_number: 17, round_id: "legacy" },
    { ts: ts(), step: "fix.done", repair_pr_url: ALPHA17, round_id: "legacy", worker_duration_ms: 6 * MIN }];
  assert.deepEqual(fixRoundHazard([dispatch!, done!, ...legacy, merged!]), [{ stall: 0, merged: 1, failed: 1 }]);
});

test("W1-T15388 criterion 2: the shadow keys a PR's rounds by its URL, so a task key changed under the PR keeps its depth", () => {
  const url = "https://github.com/acme/remudero/pull/41";
  const before = [{ ts: ts(), step: "fix.dispatch", task_id: "PR-41", round_id: "k1", repair_pr_url: url, head_sha: "h", mode: "ci-log", ci_failures: [{ check: "lint" }] },
    { ts: ts(), step: "fix.done", task_id: "PR-41", round_id: "k1", repair_pr_url: url, head_sha: "h", worker_duration_ms: MIN }];
  const other = [{ ts: ts(), step: "fix.dispatch", task_id: "PR-42", round_id: "o1", repair_pr_url: "https://github.com/acme/remudero/pull/42",
    mode: "ci-log", ci_failures: [{ check: "lint" }] }];
  const facts = (ledger: Record<string, unknown>[]) => buildFixProgressInput({ taskId: "W1-T99", prNumber: 41, headSha: "h", currentRed: ["lint"], ledger }, economicsRedSet);
  assert.equal(facts(rowsOfPr([...before, ...other], url)).rounds.length, 0, "keyed by the new task id alone, the earlier round is lost");
  const { rounds } = facts(shadowRowsOfPr([...before, ...other], url, "W1-T99"));
  assert.equal(rounds.length, 1);
  assert.equal(currentStallDepth(rounds, ["lint"]), 1);
  assert.deepEqual(shadowRowsOfPr(other, url, "W1-T99"), [], "another PR's rows stay out");
});

test("W1-T15388 criterion 3: a body-only repair or a merge that never started is no worker round", () => {
  const [dispatch, done, merged] = pr(1, ["a"], "merged");
  const body = { ts: ts(), step: "fix.dispatch", pr_number: 1, round_id: "body", mode: "body-repair", defect: "no-header" };
  assert.equal(roundsPerMergedPr([body, merged!]), 0, "a PR that took no worker round");
  assert.equal(roundsPerMergedPr([dispatch!, done!, body, merged!]), 1);
  const refused = [{ ts: ts(), step: "fix.dispatch", pr_number: 1, round_id: "m", mode: "merge-conflict", conflicted_files: ["a"] },
    { ts: ts(), step: "fix.commit_refused", round_id: "m", merge_start_failed: true },
    { ts: ts(), step: "fix.done", pr_number: 1, round_id: "m", subtype: "commit_refused" }];
  assert.equal(roundsPerMergedPr([...refused, merged!]), 0);
});

test("W1-T15388 criterion 5: invariant:no-measure-no-row — a body-only dispatch and a signalled timed completion measure no round", () => {
  const rows = [{ ts: ts(), step: "fix.dispatch", pr_number: 1, round_id: "body", mode: "body-repair" },
    { ts: ts(), step: "fix.done", pr_number: 1, round_id: "sig", subtype: "signal_terminated", worker_duration_ms: MIN },
    { ts: ts(), step: "pr.terminal", pr_number: 1, state: "merged" }, ...builds(2, 1)];
  assert.equal(fixRoundEconomics(rows, { completedRounds: 0, stallDepth: 0 }), undefined);
});

test("W1-T15388 criterion 7: the retrigger's PR URL is shadow-only, never a field the live judge reads", () => {
  const url = "https://github.com/acme/remudero/pull/7";
  const fields = retriggerShadowPrFields(url);
  assert.deepEqual(fields, { round_pr_url: url });
  assert.equal(rowPrNumber({ step: "fix.retrigger", round_id: "r", ...fields }), undefined,
    "the live judge reads no PR off the retrigger, as before the shadow");
  const roundOf = rowsOfPr([{ step: "fix.retrigger", round_pr_url: "https://github.com/acme/beta/pull/7", task_id: "T" }], "https://github.com/acme/alpha/pull/7");
  assert.deepEqual(roundOf, [], "the shadow still keys the retrigger by its PR");
});

// OBSERVED 2026-12-01 review of bf2ca3f71: a dispatch refused before spawn (a plan retry's `worker_exit: "not_spawned"`,
// a conflict merge that never started) counted as a round in the hazard, the stall depth, the mean and the guard.
const refusedBeforeSpawn = (pr: number, round: string, red = "a") => [
  { ts: ts(), step: "fix.dispatch", pr_number: pr, round_id: round, ci_failures: [{ check: red }] },
  { ts: ts(), step: "fix.done", pr_number: pr, round_id: round, worker_exit: "not_spawned", subtype: "error_not_spawned" },
];

test("W1-T15388 criterion 1: a dispatch refused before spawn is no round, so an open PR's last real round stays censored", () => {
  assert.deepEqual(fixRoundHazard([...pr(1, ["a"], "open"), ...refusedBeforeSpawn(1, "plan-retry")]), []);
  assert.deepEqual(fixRoundHazard([...pr(1, ["a"], "open"), ...refusedBeforeSpawn(1, "plan-retry")].concat(
    [{ ts: ts(), step: "pr.terminal", pr_number: 1, state: "merged" }])), [{ stall: 0, merged: 1, failed: 0 }]);
});

test("W1-T15388 criterion 2: a conflict merge that never started adds no completed round to the current stall depth", () => {
  const url = "https://github.com/acme/remudero/pull/43";
  const refused = [
    { ts: ts(), step: "fix.dispatch", task_id: "W1-T43", round_id: "m1", repair_pr_url: url, head_sha: "h", mode: "merge-conflict", conflicted_files: ["a.ts"] },
    { ts: ts(), step: "fix.commit_refused", task_id: "W1-T43", round_id: "m1", head_sha: "h", merge_start_failed: true },
    { ts: ts(), step: "fix.done", task_id: "W1-T43", round_id: "m1", head_sha: "h", subtype: "commit_refused" },
  ];
  const { rounds } = buildFixProgressInput({ taskId: "W1-T43", prNumber: 43, headSha: "h", currentRed: ["conflict:a.ts"],
    ledger: shadowRowsOfPr(refused, url, "W1-T43") }, economicsRedSet);
  assert.equal(currentStallDepth(rounds, ["conflict:a.ts"]), 0);
});

test("W1-T15388 criterion 3: a PR that merged after only refused-before-spawn dispatches took zero worker rounds", () => {
  const merged = { ts: ts(), step: "pr.terminal", pr_number: 2, state: "merged" };
  assert.equal(roundsPerMergedPr([...refusedBeforeSpawn(2, "x"), merged]), 0);
  assert.equal(roundsPerMergedPr([...pr(3, ["a"], "merged"), ...refusedBeforeSpawn(2, "x"), merged]), 0.5);
});

test("W1-T15388 criterion 5: invariant:no-measure-no-row — a refused-before-spawn dispatch and a signalled completion measure no round", () => {
  const rows = [...refusedBeforeSpawn(1, "x"),
    { ts: ts(), step: "fix.done", pr_number: 1, round_id: "sig", subtype: "signal_terminated", worker_duration_ms: MIN },
    { ts: ts(), step: "pr.terminal", pr_number: 1, state: "merged" }, ...builds(2, 1)];
  assert.equal(fixRoundEconomics(rows, { completedRounds: 0, stallDepth: 0 }), undefined);
});

// OBSERVED 2026-12-01 review of e1685da78: a merged PR's one successful plan round (the sweep spawns it; run-task's
// runPlanScopedFixRound logs `fix.done` subtype success with no worker_duration_ms) dropped out of the hazard and the mean.
const untimedPlanRound = (pr: number, round: string, red = "a") => [
  { ts: ts(), step: "fix.dispatch", task_id: `PR-${pr}`, pr_number: pr, head_sha: "h", round_id: round, strike: 1, mode: "plan-gate", ci_failures: [{ check: red }] },
  { ts: ts(), step: "fix.done", task_id: `PR-${pr}`, pr_number: pr, head_sha: "h", round_id: round, strike: 1, mode: "plan-gate", subtype: "success", pushed_head_sha: "h2" },
];

test("W1-T15388 criterion 1: a merged PR's untimed successful plan round is its last round, counted as merged", () => {
  const merged = { ts: ts(), step: "pr.terminal", pr_number: 5, state: "merged" };
  assert.deepEqual(fixRoundHazard([...untimedPlanRound(5, "plan1"), merged]), [{ stall: 0, merged: 1, failed: 0 }]);
});

test("W1-T15388 criterion 3: a merged PR that took one untimed successful plan round is charged one round", () => {
  const merged = { ts: ts(), step: "pr.terminal", pr_number: 5, state: "merged" };
  assert.equal(roundsPerMergedPr([...untimedPlanRound(5, "plan1"), merged]), 1);
  assert.equal(laneCosts([...untimedPlanRound(5, "plan1"), merged]).roundMs, undefined, "an untimed round adds no duration to the median");
});

// OBSERVED 2026-12-01 review of e1685da78: a pre-shadow run-task retrigger names no PR; when it belongs to another PR of
// the same task, its URL-qualified completion (joined by round_id) must keep it out of the target's stall depth.
test("W1-T15388 criterion 2: another PR's PR-less retrigger joins its own completion and leaves the target's stall depth", () => {
  const target = "https://github.com/acme/remudero/pull/43";
  const other = "https://github.com/acme/remudero/pull/44";
  const rows = [
    { ts: ts(), step: "fix.dispatch", task_id: "W1-T43", round_id: "t1", repair_pr_url: target, head_sha: "h", ci_failures: [{ check: "a" }] },
    { ts: ts(), step: "fix.done", task_id: "W1-T43", round_id: "t1", repair_pr_url: target, head_sha: "h", subtype: "success" },
    { ts: ts(), step: "fix.retrigger", task_id: "W1-T43", round_id: "o1", head_sha: "h", dispatch_red: ["b"] },
    { ts: ts(), step: "fix.done", task_id: "W1-T43", round_id: "o1", repair_pr_url: other, head_sha: "h", subtype: "success" },
  ];
  assert.deepEqual(shadowRowsOfPr(rows, target, "W1-T43").map(row => row.round_id), ["t1", "t1"]);
  const { rounds } = buildFixProgressInput({ taskId: "W1-T43", prNumber: 43, headSha: "h", currentRed: ["a"],
    ledger: shadowRowsOfPr(rows, target, "W1-T43") }, economicsRedSet);
  assert.equal(currentStallDepth(rounds, ["a"]), 1);
});

// OBSERVED 2026-12-01 review of 5af892673: a plan-gate dispatch names none of the preflight findings its worker was
// given, and a gate-fix none of its gate reasons, so two rounds on different findings read as one unchanged red.
test("W1-T15388 criterion 1: two plan rounds with no recorded red are no stall, so the merge sits at depth 0", () => {
  const merged = { ts: ts(), step: "pr.terminal", pr_number: 6, state: "merged" };
  const plan = (round: string) => untimedPlanRound(6, round).map(row => ({ ...row, ci_failures: undefined }));
  assert.deepEqual(fixRoundHazard([...plan("g1"), ...plan("g2"), merged]), [{ stall: 0, merged: 1, failed: 1 }]);
});

test("W1-T15388 criterion 2: a completed gate-fix round and a current red with no unmet claim measure depth 0", () => {
  assert.equal(currentStallDepth([{ redBefore: [], completed: true }], []), 0);
  assert.equal(currentStallDepth([{ redBefore: ["review:c"], completed: true }], ["review:c"]), 1, "a recorded red still stalls");
});

// OBSERVED 2026-12-01 review of 5af892673: a merge the worker ran whose commit the harness refused (no MERGE_HEAD)
// writes merge_commit_refused beside a timed fix.done; it was discarded as a merge that never started.
test("W1-T15388 criterion 3: a worker-run merge whose commit was refused is one of the merged PR's rounds", () => {
  const rows = [
    { ts: ts(), step: "fix.dispatch", pr_number: 8, round_id: "mc", mode: "merge-conflict", conflicted_files: ["a"] },
    { ts: ts(), step: "fix.commit_refused", pr_number: 8, round_id: "mc", merge_commit_refused: true },
    { ts: ts(), step: "fix.done", pr_number: 8, round_id: "mc", subtype: "commit_refused", worker_duration_ms: MIN },
    { ts: ts(), step: "pr.terminal", pr_number: 8, state: "merged" }];
  assert.equal(roundsPerMergedPr(rows), 1);
});

// OBSERVED 2026-12-01 review of 5af892673: a plan conflict round whose worker threw before spawn (no executable) still
// writes a refusal and a fix.done, which read as a worker round.
test("W1-T15388 criterion 5: invariant:no-measure-no-row — a plan round that failed before spawn is no round; its spawn row makes it one", () => {
  const refused = [
    { ts: ts(), step: "fix.dispatch", pr_number: 9, head_sha: "h", round_id: "pc", mode: "plan-conflict" },
    { ts: ts(), step: "fix.commit_refused", pr_number: 9, head_sha: "h", round_id: "pc", mode: "plan-conflict", reason: "spawn ENOENT" },
    { ts: ts(), step: "fix.done", pr_number: 9, head_sha: "h", round_id: "pc", mode: "plan-conflict", subtype: "commit_refused" }];
  const merged = { ts: ts(), step: "pr.terminal", pr_number: 9, state: "merged" };
  assert.equal(roundsPerMergedPr([...refused, merged]), 0);
  const ran = [refused[0]!, { ts: ts(), step: "sweep.plan_round.worker", pr_number: 9, head_sha: "h", cost_usd: 0.1 }, ...refused.slice(1)];
  assert.equal(roundsPerMergedPr([...ran, merged]), 1, "the sweep's spawn row is the worker's evidence");
  const rows = [...refused, { ts: ts(), step: "fix.done", pr_number: 9, round_id: "sig", subtype: "signal_terminated", worker_duration_ms: MIN },
    merged, ...builds(2, 1)];
  assert.equal(fixRoundEconomics(rows, { completedRounds: 0, stallDepth: 0 }), undefined);
});

// OBSERVED 2026-12-01 review of 705a4cb03: rotateLedger archived sweep.plan_round.worker (the only spawn evidence of a
// plan round that ran and was refused) while keeping its dispatch, its fix.done and the merge, so after a real rotation
// the merged PR's round vanished from the hazard ([{stall 0, merged 1}] became []) and the mean fell from 1 to 0.
test("W1-T15388 criterion 1: a refused plan round's spawn evidence survives a real ledger rotation", () => withTempDir("w1-t15388-rotation", root => {
  const path = join(root, "ledger.ndjson");
  const rows = [
    { ts: ts(), step: "fix.dispatch", pr_number: 12, head_sha: "h", round_id: "pg", mode: "plan-gate" },
    { ts: ts(), step: "sweep.plan_round.worker", pr_number: 12, head_sha: "h", cost_usd: 0.1, num_turns: 3 },
    { ts: ts(), step: "fix.commit_refused", pr_number: 12, head_sha: "h", round_id: "pg", mode: "plan-gate", reason: "the worker changed nothing" },
    { ts: ts(), step: "fix.done", pr_number: 12, head_sha: "h", round_id: "pg", mode: "plan-gate", subtype: "commit_refused" },
    { ts: ts(), step: "pr.terminal", pr_number: 12, state: "merged" },
  ];
  appendFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  for (let i = 0; i < 250; i++) appendFileSync(path, JSON.stringify({ ts: ts(), step: "ci.polling", run_id: `noise-${i}`, detail: "x".repeat(64) }) + "\n");
  assert.equal(rotateLedger(path, { ceilingBytes: 2000, smoothingWindowMs: 0 }).rotated, true);
  const live = readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  assert.ok(live.some(row => row.step === "sweep.plan_round.worker"), "the spawn evidence is retained live");
  assert.deepEqual(fixRoundHazard(live), [{ stall: 0, merged: 1, failed: 0 }]);
  assert.equal(roundsPerMergedPr(live), 1);
}));

test("W1-T15388 criterion 3: after a real rotation a merged PR's one refused plan round still counts one round", () => withTempDir("w1-t15388-rotation-mean", root => {
  const path = join(root, "ledger.ndjson");
  const rows = [
    { ts: ts(), step: "fix.dispatch", pr_number: 13, head_sha: "k", round_id: "pg13", mode: "plan-gate" },
    { ts: ts(), step: "sweep.plan_round.worker", pr_number: 13, head_sha: "k", cost_usd: 0.1 },
    { ts: ts(), step: "fix.done", pr_number: 13, head_sha: "k", round_id: "pg13", mode: "plan-gate", subtype: "commit_refused" },
    { ts: ts(), step: "pr.terminal", pr_number: 13, state: "merged" },
  ];
  appendFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  for (let i = 0; i < 250; i++) appendFileSync(path, JSON.stringify({ ts: ts(), step: "ci.polling", run_id: `noise-${i}`, detail: "x".repeat(64) }) + "\n");
  assert.equal(rotateLedger(path, { ceilingBytes: 2000, smoothingWindowMs: 0 }).rotated, true);
  const live = readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  assert.equal(roundsPerMergedPr(live), 1);
}));
