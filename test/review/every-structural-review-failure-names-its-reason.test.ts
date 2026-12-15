import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewLedgerReasons } from "#src/lib/review.js";
import { actionableGateFailuresFromReasons } from "#src/lib/sweep.js";

// A review failed by a structural floor with every named criterion met used to ledger `reasons: []`, so the sweep
// saw nothing unmet and nothing actionable and parked the PR (core #22288, 2026-12-15). W1-T1016 and W1-T16954
// closed that for changeset contradictions and the DECISIONS.md provenance floor; these are the remaining floors
// whose summary names an in-place remedy.

const met = [{ met: true, holdout: false, reason: "proof passed" }];
const base = { criteria: met, testTheater: false };
const bound = { file: "test/x.test.ts", line: 3, kind: "timeout" as const, matcher: "timeout", oldValue: 1, newValue: 9 };

test("W1-T16956 criterion 1: a refusal contradiction, an id collision and a reasonless weakened bound each ledger their summary as the one actionable reason", () => {
  const cases = [
    { ...base, summary: "remudero-review: FAIL — body claims criterion 1 complete after worker refused it [premise-rotted]",
      refusalContradictions: [{ criterionIndex: 0, refusalClass: "premise-rotted" as const }] },
    { ...base, summary: "remudero-review: FAIL — task id W1-T1 reused, renumber the later one: a.yaml (base: b.yaml)",
      taskIdCollisions: [{ id: "W1-T1", addedFile: "a.yaml", baseFile: "b.yaml" }] },
    { ...base, summary: "remudero-review: FAIL — weakened-test-bound test/x.test.ts:3 timeout 1 -> 9 with no measured reason",
      weakenedTestBounds: [bound] },
  ];
  for (const verdict of cases) {
    const reasons = reviewLedgerReasons(verdict);
    assert.deepEqual(reasons, [verdict.summary]);
    assert.deepEqual(actionableGateFailuresFromReasons(reasons), [{ reason: verdict.summary }],
      "the sweep's routing gate reads one named remedy, so the PR is blocked-fixable, not escalated");
  }
});

test("W1-T16956 criterion 2: unmet reasons, a reasoned bound, id ownership and Standing rule 15 keep their answers", () => {
  const unmet = { criteria: [{ met: false, holdout: false, reason: "the widget does not render" }], testTheater: false,
    summary: "remudero-review: FAIL — unmet: the widget renders", taskIdCollisions: [{ id: "W1-T1", addedFile: "a", baseFile: "b" }] };
  assert.deepEqual(reviewLedgerReasons(unmet), ["the widget does not render"], "a named unmet criterion claims the reasons");
  assert.deepEqual(reviewLedgerReasons({ ...base, summary: "s", weakenedTestBounds: [{ ...bound, reason: "p99 measured 12 s" }] }), [],
    "a bound weakened WITH a measured reason never fails the review");
  assert.deepEqual(reviewLedgerReasons({ ...base, summary: "s", taskIdOwnership: [{ id: "W1-T1", file: "a", kind: "unreserved" }] } as never), [],
    "an unreserved id's remedy is a reservation a worker cannot take, so it stays unrouted");
  const rule15 = "remudero-review: FAIL — Standing rule 15: a criterion was added/edited beside non-plan files — file the shard in its own plan-only PR";
  assert.deepEqual(actionableGateFailuresFromReasons(reviewLedgerReasons({ ...base, summary: rule15,
    taskIdCollisions: [{ id: "W1-T1", addedFile: "a", baseFile: "b" }] })), [], "a rule-15 summary is never actionable in place");
});
