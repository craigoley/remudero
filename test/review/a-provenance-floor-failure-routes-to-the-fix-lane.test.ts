import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import { judgeReview, reviewLedgerReasons } from "#src/lib/review.js";
import { actionableGateFailuresFromReasons } from "#src/lib/sweep.js";

// A review that fails ONLY on the DECISIONS.md provenance floor (W1-T352) used to write `reasons: []`
// on `review.posted`. The sweep then saw no unmet criterion and no actionable gate failure and
// parked the PR as blocked-ambiguous, so no fix round ever ran on a one-line remedy.

const ONE_CRITERION: AcceptanceCriterion[] = [{ claim: "a report was filed", proof: "report" }];
const REPORT = "REPORT\nThe decision lands in DECISIONS.md.\nPR_URL: https://github.com/o/r/pull/1";

const unmarkedEntryDiff = `
diff --git a/DECISIONS.md b/DECISIONS.md
+++ b/DECISIONS.md
@@
+## 2026-12-15 — W1-T999: keep the local identity
+
+Status: decided — retain the existing local identity; no runtime change.
`.trim();

const stampedEntryDiff = `
diff --git a/DECISIONS.md b/DECISIONS.md
+++ b/DECISIONS.md
@@
+## 2026-12-15 — W1-T999: keep the local identity
+
+**Chosen (RECOMMENDED, auto):** retain the existing local identity; no runtime change.
`.trim();

test("W1-T16954 criterion 1: a provenance-floor-only failure ledgers its summary as the one actionable reason", () => {
  const v = judgeReview(ONE_CRITERION, { diff: unmarkedEntryDiff, report: REPORT });
  assert.equal(v.state, "failure", v.summary);
  assert.ok(v.criteria.every((c) => c.met), "every named criterion met: only the floor fails");
  assert.deepEqual(v.unprovenancedDecisionsEntries, ["## 2026-12-15 — W1-T999: keep the local identity"]);
  const reasons = reviewLedgerReasons(v);
  assert.deepEqual(reasons, [v.summary]);
  assert.match(reasons[0]!, /DECISIONS\.md entry added with no provenance mark/);
  assert.deepEqual(actionableGateFailuresFromReasons(reasons), [{ reason: v.summary }],
    "the sweep's routing gate reads one named remedy, so the PR is blocked-fixable, not escalated");
});

test("W1-T16954 criterion 2: a stamped entry ledgers no reason, and an unmet criterion keeps its own reasons", () => {
  const passing = judgeReview(ONE_CRITERION, { diff: stampedEntryDiff, report: REPORT });
  assert.equal(passing.state, "success", passing.summary);
  assert.deepEqual(reviewLedgerReasons(passing), []);

  const criteria: AcceptanceCriterion[] = [{ claim: "the widget renders correctly", proof: "widget renders correctly on load" }];
  const unmet = judgeReview(criteria, { diff: unmarkedEntryDiff, report: "REPORT\nAn unrelated refactor.\nPR_URL: https://github.com/o/r/pull/1" });
  assert.equal(unmet.state, "failure", unmet.summary);
  assert.deepEqual(reviewLedgerReasons(unmet), unmet.criteria.filter((c) => !c.met).map((c) => c.reason),
    "a named unmet criterion claims the reasons; the summary fallback never replaces them");
});
