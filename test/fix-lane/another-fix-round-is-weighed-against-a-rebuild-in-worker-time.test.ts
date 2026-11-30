import assert from "node:assert/strict";
import { test } from "node:test";
import { currentStallDepth, fixRoundEconomics, fixRoundHazard, hazardAt, laneCosts, roundEconomicsFields, roundsPerMergedPr, stallDepths } from "#src/lib/fix-round-economics.js";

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
  ]);
  assert.deepEqual(costs, { roundMs: 4 * MIN, reviewMs: 10 * MIN, buildMs: 40 * MIN, buildMergeRate: 2 / 3 });
  const merged0 = { ts: ts(), step: "pr.terminal", pr_number: 9, state: "merged" };
  assert.equal(roundsPerMergedPr([...pr(1, same(3), "merged"), ...pr(2, same(4), "closed"), merged0]), 1.5, "a merged PR with no round counts 0");
  assert.equal(roundsPerMergedPr(pr(2, same(4), "closed")), undefined);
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
  const fields = roundEconomicsFields(unmerged, "continue");
  assert.ok(Number.isFinite(fields.expected_fix_ms));
  assert.ok(Number.isFinite(fields.expected_restructure_ms));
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
  for (const key of ["stall_depth", "p_next", "expected_fix_ms", "expected_restructure_ms", "fresh_fix_ms", "rounds_per_merged_pr", "round_cost_ms", "build_cost_ms", "build_merge_rate", "hazard_cell"])
    assert.ok(key in fields, key);
});
