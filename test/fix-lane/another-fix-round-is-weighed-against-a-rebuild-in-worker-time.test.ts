import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { currentStallDepth, fixRoundEconomics, fixRoundHazard, hazardAt, laneCosts, roundEconomicsFields, roundsPerMergedPr, stallDepths } from "#src/lib/fix-round-economics.js";
import { withTempDir } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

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
  const reopened = { ...closed[0], round_id: "p6r2" };
  assert.deepEqual(fixRoundHazard([...closed, reopened]), [{ stall: 0, merged: 0, failed: 1 }]);
  assert.deepEqual(fixRoundHazard([...closed, closed[0]!]), [{ stall: 0, merged: 0, failed: 1 }], "a duplicate dispatch is not a reopen");
  assert.deepEqual(fixRoundHazard([...closed, { step: "sweep.resequence_close_reversed", pr_number: 6 }]), []);
  const dropped = { step: "sweep.resequence_close.dropped", pr_number: 6 };
  assert.deepEqual(fixRoundHazard([...closed, { ...dropped, reason: "the pull request is open" }]), []);
  assert.deepEqual(fixRoundHazard([...closed, { ...dropped, reason: "its events exceed one page" }]), [{ stall: 0, merged: 0, failed: 1 }]);
  assert.deepEqual(fixRoundHazard([...closed, reopened, { step: "pr.terminal", pr_number: 6, state: "closed" }]), [
    { stall: 0, merged: 0, failed: 1 }, { stall: 1, merged: 0, failed: 1 },
  ]);
  const sweep = { step: "sweep.disposed", pr_number: 6, pr_url: "https://github.com/acme/remudero/pull/6",
    disposition: "blocked-fixable", acted: false, head_sha: "reopened-head" };
  assert.deepEqual(fixRoundHazard([...closed, sweep]), [],
    "a later sweep enumeration observes the reopened PR as open and censors its former final round");
  const failure = [{ stall: 0, merged: 0, failed: 1 }];
  assert.deepEqual(fixRoundHazard([...closed, { ...sweep, dry_run: true }]), failure);
  assert.deepEqual(fixRoundHazard([...closed, sweep, { ...sweep, disposition: "stale", acted: true }]), failure);
  assert.deepEqual(fixRoundHazard([...closed, sweep, { ...sweep, arm_outcome: "direct-merged" }]),
    [{ stall: 0, merged: 1, failed: 0 }]);
  assert.deepEqual(fixRoundHazard([...pr(6, ["a"], "merged"), sweep]), [{ stall: 0, merged: 1, failed: 0 }]);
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
  assert.equal(currentStallDepth([{ redBefore: [], completed: true }], []), 0, "a missing red cannot prove a streak");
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
  assert.equal(laneCosts([
    { step: "run.start", lane: "run-task", run_id: "same-id-one", task_id: "W1-T99", repo: "one", type: "implement" },
    { step: "verdict", run_id: "same-id-one", task_id: "W1-T99", verdict: "awaiting_merge",
      pr_url: "https://github.com/acme/one/pull/9", worker_duration_ms: 30 * MIN },
    { step: "run.start", lane: "run-task", run_id: "same-id-two", task_id: "W1-T99", repo: "two", type: "implement" },
    { step: "verdict", run_id: "same-id-two", task_id: "W1-T99", worker_duration_ms: 50 * MIN },
    { step: "verdict.merged", run_id: "sweep", task_id: "W1-T99", pr_url: "https://github.com/acme/one/pull/9",
      source: "sweep.credit_backfill", verdict: "merged" },
  ]).buildMergeRate, 0.5, "backfilled merge credit is scoped to repository plus task, not task alone");
  assert.equal(laneCosts([
    { step: "run.start", run_id: "own-merge", task_id: "W1-T99", repo: "one" },
    { step: "verdict", run_id: "own-merge", task_id: "W1-T99", verdict: "merged",
      pr_url: "https://github.com/acme/one/pull/9", worker_duration_ms: 30 * MIN },
    { step: "run.start", run_id: "other-owner", task_id: "W1-T99", repo: "one" },
    { step: "verdict", run_id: "other-owner", task_id: "W1-T99", verdict: "blocked_ci",
      pr_url: "https://github.com/other/one/pull/9", worker_duration_ms: 50 * MIN },
  ]).buildMergeRate, 0.5, "a direct merge credits only builds in the repository that produced it");
  const merged0 = { ts: ts(), step: "pr.terminal", pr_number: 9, state: "merged" };
  assert.equal(roundsPerMergedPr([...pr(1, same(3), "merged"), ...pr(2, same(4), "closed"), merged0]), 1.5, "a merged PR with no round counts 0");
  assert.equal(roundsPerMergedPr(pr(2, same(4), "closed")), undefined);
  const [dispatch, done, merged] = pr(1, ["a"], "merged");
  const retrigger = { step: "fix.retrigger", round_id: "retry" };
  const retriggerDone = { ...retrigger, step: "fix.done", repair_pr_url: "https://github.com/acme/remudero/pull/1", worker_duration_ms: MIN };
  assert.equal(roundsPerMergedPr([dispatch!, done!, retrigger, retriggerDone, retriggerDone, merged!]), 2);
  assert.equal(roundsPerMergedPr([dispatch!, done!, { ...retrigger, pr_number: 1 }, retriggerDone, merged!]), 2);
  assert.equal(roundsPerMergedPr([dispatch!, done!, retrigger, merged!]), 1, "an unfinished retrigger adds no worker round");
  assert.deepEqual(fixRoundHazard([dispatch!, done!, retrigger, retriggerDone, merged!]), [{ stall: 0, merged: 0, failed: 1 }]);
  const retryDispatch = { ...retrigger, round_id: "retry-2", pr_number: 1, mode: "ci-log", dispatched_red: ["a"] };
  const retryDone = { ...retriggerDone, round_id: "retry-2", pr_number: 1 };
  assert.deepEqual(fixRoundHazard([dispatch!, done!, retryDispatch, retryDone, merged!]), [
    { stall: 0, merged: 0, failed: 1 }, { stall: 1, merged: 1, failed: 0 },
  ], "a retrigger receipt preserves its dispatched red so the same shard advances the stall depth");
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
  assert.equal(fixRoundEconomics([
    ...pr(1, ["a"], "merged"),
    { step: "run.start", lane: "run-task", run_id: "failed", task_id: "W1-T99", repo: "two", type: "implement" },
    { step: "verdict", run_id: "failed", task_id: "W1-T99", verdict: "failed", worker_duration_ms: MIN },
    { step: "verdict.merged", run_id: "sweep", task_id: "W1-T99", verdict: "merged",
      pr_url: "https://github.com/acme/one/pull/9", source: "sweep.credit_backfill" },
  ], at), undefined, "same-ID backfill from another repository cannot make a decision measurable");
  const unmerged = fixRoundEconomics([...pr(1, same(2), "closed"), ...builds(2, 1)], at)!;
  assert.ok(unmerged.substitutions.includes("rounds-per-merged-pr-unmeasured:1/lane-hazard"), "no merged PR prices fresh rounds at the lane hazard and says so");
  assert.equal(unmerged.laneHazard, 1 / 4, "one virtual success and one virtual failure regularize two observed failures");
  assert.equal(unmerged.roundsPerMergedPr, 4);
  assert.equal(unmerged.freshFixMs, 4 * (6 * MIN + 10 * MIN));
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
          { step: "fix.dispatch", task_id: taskId, pr_number: prNumber, round_id, head_sha: headSha,
            mode, ci_failures: [{ check: "ci" }, { check: mode === "ci-log" ? shard : "stale CI red" }],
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
        rows.length = 0;
        let consultations = 0;
        options.deps.fixProgressJudge = async () => ++consultations === 1
          ? { verdict: "continue", reason: "try a retrigger" } : undefined;
        options.deps.spawn = async () => ({
          sessionId: "retry", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "",
          subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult);
        options.deps.readRoundCommits = async () => [{ subject: "chore(ci): retrigger checks", changedFiles: 0 }];
        options.deps.fetchPrDiffFiles = async () => ["conflict.txt"];
        options.deps.push = () => {};
        options.deps.waitForCiGreen = async () => "red";
        options.deps.fetchCiFailures = async () => options.ciFailures ?? [];
        options.deps.log = (step, fields) => {
          rows.push({ step, ...fields });
          if (step === "fix.round_economics" && fields?.judged_verdict === "unavailable") throw new Error("ENOSPC");
        };
        options.deps.say = line => {
          if (line.includes("could not record shadow economics")) throw new Error("stdout full");
        };
        const retriggerOutcome = await runFixRung(options);
        const receipt = rows.find(row => row.step === "fix.retrigger");
        assert.deepEqual(receipt?.dispatched_red, [shard]);
        assert.ok(rows.some(row => row.step === "fix.done" && row.round_id === receipt?.round_id));
        const retriggerShadow = rows.findLast(row => row.step === "fix.round_economics");
        assert.equal(retriggerShadow?.stall_depth, 3);
        assert.equal(retriggerShadow?.next_round, 4);
        assert.equal(retriggerOutcome.outcome, "handed_off");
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
        options.deps.say = (line) => { messages.push(line); };
        options.deps.log = (step, fields) => {
          rows.push({ step, ...fields });
          if (step === "fix.round_economics") throw new Error("ENOSPC");
        };
        const { shadow: replayed, judgment: reused } = await runUntilShadow();
        assert.equal(reused.step, "fix.progress_reused");
        assert.equal(replayed.input_key, original.input_key);
        assert.equal(replayed.judged_at, judgedAt);
        assert.ok(messages.some(line => line.includes("ENOSPC")));
        options.deps.say = line => {
          if (line.includes("could not record shadow economics")) throw new Error("stdout full");
        };
        const { shadow: diagnosticFailure } = await runUntilShadow();
        assert.equal(diagnosticFailure.step, "fix.round_economics");
      }
    }));
  }
});
