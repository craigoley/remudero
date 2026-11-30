import assert from "node:assert/strict";
import { test } from "node:test";
import { fixRoundEconomics, fixRoundHazard, hazardAt, laneCosts, roundEconomicsFields } from "#src/lib/fix-round-economics.js";

// W1-T15388 (stuck-PR plan WP7c): another fix round is weighed, in worker time, against rebuilding the task.
// OBSERVED 2026-11-30 (host ledger, 14 days): of PRs that reached fix round k, the share that merged with no
// round k+1 fell from 38% at k=1 to 15% at k=7 and 0% at k=8.

const MIN = 60_000;
let n = 0;
const ts = () => new Date(Date.parse("2026-11-30T00:00:00.000Z") + ++n * 1000).toISOString();
/** PR `pr` with `rounds` fix rounds of `ms` each, ending `state` (or open). */
function pr(pr: number, rounds: number, state: "merged" | "closed" | "open", ms = 6 * MIN) {
  const rows: Record<string, unknown>[] = Array.from({ length: rounds }, (_, i) =>
    ({ ts: ts(), step: "fix.done", pr_number: pr, round_id: `p${pr}r${i + 1}`, worker_duration_ms: ms }));
  if (state !== "open") rows.push({ ts: ts(), step: "pr.terminal", pr_number: pr, state });
  return rows;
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

test("W1-T15388 criterion 1: the hazard table counts a merged PR's last round as merged, earlier rounds and a closed PR's last as failed, and censors an open PR's last", () => {
  const cells = fixRoundHazard([...pr(1, 1, "merged"), ...pr(2, 3, "merged"), ...pr(3, 2, "closed"), ...pr(4, 2, "open")]);
  assert.deepEqual(cells, [{ k: 1, merged: 1, failed: 3 }, { k: 2, merged: 0, failed: 2 }, { k: 3, merged: 1, failed: 0 }]);
});

test("W1-T15388 criterion 2: a round's hazard shrinks its own cell toward the lane hazard, and a round past the deepest observed reads the deepest cell", () => {
  const cells = [{ k: 1, merged: 8, failed: 2 }, { k: 2, merged: 0, failed: 10 }];
  const lane = 8 / 20;
  assert.equal(hazardAt(cells, 1).p, (2 * lane + 8) / 12);
  assert.equal(hazardAt(cells, 2).p, (2 * lane) / 12);
  assert.equal(hazardAt(cells, 5).p, (2 * lane) / 12);
  assert.equal(hazardAt([], 1).p, 0.5);
});

test("W1-T15388 criterion 3: worker time is the cost unit — medians of fix.done, review.reviewer and build verdict durations, and the build merge share", () => {
  const costs = laneCosts([...pr(1, 3, "merged", 4 * MIN), ...builds(4, 3)]);
  assert.deepEqual(costs, { roundMs: 4 * MIN, reviewMs: 10 * MIN, buildMs: 40 * MIN, buildMergeRate: 0.75 });
});

test("W1-T15388 criterion 4: a round whose expected cost to merge exceeds a rebuild's decides restructure; an earlier, likelier round decides continue", () => {
  // Rounds 1-2 often end in a merge; round 3+ almost never does.
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => pr(100 + i, 1, "merged")).flat(),
    ...Array.from({ length: 10 }, (_, i) => pr(200 + i, 6, "closed")).flat(),
    ...builds(4, 3),
  ];
  const early = fixRoundEconomics(rows, 0)!;
  assert.equal(early.decision, "continue");
  assert.ok(early.expectedFixMs < early.expectedRestructureMs);
  const late = fixRoundEconomics(rows, 4)!;
  assert.equal(late.decision, "restructure");
  assert.equal(late.nextRound, 5);
  assert.ok(late.expectedFixMs > late.expectedRestructureMs);
  assert.equal(late.expectedRestructureMs, (40 * MIN + 10 * MIN) / 0.75);
});

test("W1-T15388 criterion 5: invariant:no-measure-no-row — with no fix round, no build run or no round duration nothing is decided", () => {
  assert.equal(fixRoundEconomics(builds(3, 2), 1), undefined);
  assert.equal(fixRoundEconomics(pr(1, 2, "merged"), 1), undefined);
  assert.equal(fixRoundEconomics([...pr(1, 2, "merged").map(r => ({ ...r, worker_duration_ms: undefined })), ...builds(2, 1)], 1), undefined);
  assert.equal(fixRoundEconomics([...pr(1, 2, "merged"), ...builds(2, 0)], 1), undefined, "a zero merge rate prices a rebuild at nothing measurable");
});

test("W1-T15388 criterion 6: the shadow row names both expectations, the decision, the judge's verdict and whether it would override", () => {
  const rows = [...Array.from({ length: 10 }, (_, i) => pr(200 + i, 6, "closed")).flat(), ...pr(1, 1, "merged"), ...builds(4, 3)];
  const economics = fixRoundEconomics(rows, 4)!;
  const fields = roundEconomicsFields(economics, "continue");
  assert.equal(fields.shadow, true);
  assert.equal(fields.decision, "restructure");
  assert.equal(fields.judged_verdict, "continue");
  assert.equal(fields.would_override, true);
  assert.equal(roundEconomicsFields(economics, "escalate").would_override, false);
  for (const key of ["p_next", "expected_fix_ms", "expected_restructure_ms", "round_cost_ms", "build_cost_ms", "build_merge_rate", "hazard_cell"])
    assert.ok(key in fields, key);
});
