import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewWithheldLadder } from "#src/lib/sweep.js";

const PR_URL = "https://github.com/acme/remudero/pull/19818";
const view = { prUrl: PR_URL, headSha: "a".repeat(40), reviewInputDigest: "v1:input" };
const CUT_OFF = "reviewer-duration-tail";
const OTHER = "required-semantic-incomplete";

/** One withheld review by the only eligible provider, as the ledger holds it. */
const withheld = (runId: string, reason: string) => [
  { step: "review.reviewer", run_id: runId, provider: "claude", routed_model: "claude-route", eligible_providers: ["claude"] },
  { step: "review.semantic_incomplete", run_id: runId, pr_url: PR_URL, head_sha: view.headSha, review_input_digest: "v1:input",
    reason, provider: "claude", routed_model: "claude-route" },
];

test("W1-T19818: a review that finished without a verdict beside cut-off ones is tried again", () => {
  const rows = [...withheld("r1", CUT_OFF), ...withheld("r2", CUT_OFF), ...withheld("r3", CUT_OFF), ...withheld("r4", OTHER)];
  assert.equal(reviewWithheldLadder(view, rows), undefined);
});

test("W1-T19818: two finished reviews without a verdict still hold the input", () => {
  assert.equal(reviewWithheldLadder(view, [...withheld("r1", OTHER), ...withheld("r2", OTHER)])?.rung, 4);
  const beside = reviewWithheldLadder(view, [...withheld("r1", OTHER), ...withheld("r2", CUT_OFF), ...withheld("r3", OTHER)]);
  assert.equal(beside?.rung, 4);
  assert.equal(beside?.attempts.length, 3);
});
