import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readLedgerLines } from "#src/lib/status.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readReviewEvidenceRecord, renderReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";
import { withGhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PR = "https://github.com/acme/remudero/pull/42";
const HEAD = "a".repeat(40);
const DIGEST = reviewInputDigest(HEAD, "The change works.");
const CODE = "c".repeat(40);
const NOW = Date.now();
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const ROW = { pr_url: PR, head_sha: HEAD, review_input_digest: DIGEST, state: "success" as const,
  reviewer_code_sha: CODE, capped: false, plan_only: false, partially_executed: false,
  decision_verdict: { criteria: [{ claim: "it works", proof: "unit test: it works", met: true, reason: "ran", proof_exec: "executed_pass" }] },
  unmet_criteria: [], reasons: [] };
const pull = (over: Partial<OpenPrView> = {}): OpenPrView => ({ prNumber: 42, prUrl: PR, taskId: "W1-T19231",
  headSha: HEAD, reviewInputDigest: DIGEST, reviewState: "success", checksState: "green", mergeState: "clean",
  priorReviewAttemptsForInput: 0, unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: at(5), ...over });
const rejection = "the record was edited after it was posted";

function routes(): GhShimRoute[] {
  return [
    { when: "issues/42/comments", stdout: JSON.stringify([[{ id: 7, body: renderReviewEvidenceRecord(ROW),
      user: { login: "operator-person", type: "User" }, created_at: at(5), updated_at: at(4) }]]) },
    { when: "/comments", stdout: "[[]]" },
    { when: "/permission", stdout: JSON.stringify({ permission: "admin" }) },
  ];
}

function fixture(t: TestContext) {
  const ledgerPath = join(ownedFixtureDir(t, "scout-review-recovery").dir, "ledger.ndjson");
  const deps: SweepDeps = { ledgerPath, runId: "recovery-test", now: () => NOW,
    readReviewEvidenceRecord, postReview: () => {}, arm: () => "armed", close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation") };
  return { deps, rows: () => readLedgerLines(ledgerPath).filter((row) => row.step === "sweep.review_evidence_recovery_failed") };
}

test("W1-T19231 criterion 1: sweep.review_evidence_recovery_failed no longer recurs", async (t) => {
  const { deps, rows } = fixture(t);
  // A previous daemon instance recorded this exact rejected comment. The next instance must
  // consult the durable ledger rather than emit the same symptom again.
  appendLedger(deps.ledgerPath, { run_id: "previous-run", task_id: "W1-T19231", step: "sweep.review_evidence_recovery_failed",
    outcome: "rejected", pr_number: 42, head_sha: HEAD, reason: rejection });
  await withGhShim(routes(), () => runSweepLightPass([pull()], deps, DEFAULT_SWEEP_POLICY));
  assert.equal(rows().length, 1);
});

test("W1-T19231 criterion 2: the symptom is still recorded when its failure occurs", async (t) => {
  const { deps, rows } = fixture(t);
  await withGhShim(routes(), () => runSweepLightPass([pull()], deps, DEFAULT_SWEEP_POLICY));
  assert.deepEqual(rows().map((row) => [row.pr_number, row.head_sha, row.reason]), [[42, HEAD, rejection]]);
});
