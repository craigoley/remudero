import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import { judgeReview, reviewFailureClass, reviewLedgerLegibilityFields } from "#src/lib/review.js";

// A review failed by a structural floor that failSummary names (an unstamped DECISIONS.md entry, an id collision,
// an unreserved id, a refusal contradiction, a weakened bound with no reason, a plan-lint refusal) used to ledger
// failure_class "test_theater", because reviewFailureClass knew none of them. Seen on #22288 (2026-12-15).

const ONE_CRITERION: AcceptanceCriterion[] = [{ claim: "a report was filed", proof: "report" }];
const REPORT = "REPORT\nThe decision lands in DECISIONS.md.\nPR_URL: https://github.com/o/r/pull/1";
const UNMARKED_ENTRY_DIFF = `
diff --git a/DECISIONS.md b/DECISIONS.md
+++ b/DECISIONS.md
@@
+## 2026-12-15 — W1-T999: keep the local identity
+
+Status: decided — retain the existing local identity; no runtime change.
`.trim();

const met = [{ met: true, holdout: false }];
const base = { criteria: met, criteriaTampered: false, changesetContradictions: [], instrumentEntangled: false };

test("W1-T16957 criterion 1: each structural floor that fails a review is its own failure_class, never test_theater", () => {
  const v = judgeReview(ONE_CRITERION, { diff: UNMARKED_ENTRY_DIFF, report: REPORT });
  assert.equal(v.state, "failure", v.summary);
  assert.equal(reviewLedgerLegibilityFields(v).failure_class, "unprovenanced_decisions_entry");

  assert.equal(reviewFailureClass({ ...base, taskIdCollisions: [{ id: "W1-T1", addedFile: "a.yaml", baseFile: "b.yaml" }] }),
    "task_id_collision");
  assert.equal(reviewFailureClass({ ...base, taskIdOwnership: [{ id: "W1-T1", file: "a.yaml", kind: "unreserved" }] }),
    "task_id_ownership");
  assert.equal(reviewFailureClass({ ...base, refusalContradictions: [{ criterionIndex: 0, refusalClass: "premise-rotted" }] }),
    "refusal_contradiction");
  const bound = { file: "test/x.test.ts", line: 3, kind: "timeout" as const, matcher: "timeout", oldValue: 1, newValue: 9 };
  assert.equal(reviewFailureClass({ ...base, weakenedTestBounds: [bound] }), "weakened_test_bound");
  assert.equal(reviewFailureClass({ ...base, planOnly: true, planLint: { ran: true, violations: ["bad shard"] } as never }),
    "plan_lint_refusal");
});

test("W1-T16957 criterion 2: the existing classes and the reasoned weakened bound keep their answers", () => {
  assert.equal(reviewFailureClass({ ...base, criteria: [] }), "no_criteria");
  assert.equal(reviewFailureClass({ ...base, criteriaTampered: true }), "criteria_tampered");
  assert.equal(reviewFailureClass({ ...base, criteria: [{ met: false, holdout: false }] }), "unmet_criteria");
  assert.equal(reviewFailureClass({ ...base, criteria: [{ met: false, holdout: true }] }), "holdout_unmet");
  assert.equal(reviewFailureClass(base), "test_theater");
  const reasoned = { file: "t.ts", line: 1, kind: "timeout" as const, matcher: "m", oldValue: 1, newValue: 9, reason: "p99 measured 12 s" };
  assert.equal(reviewFailureClass({ ...base, weakenedTestBounds: [reasoned] }), "test_theater",
    "a bound weakened WITH a measured reason never fails the review, so it never names the class");
  assert.equal(reviewFailureClass({ ...base, planOnly: true, planLint: { ran: true, violations: [] } as never }), "test_theater");
});
