/**
 * W1-T18101 — a pass recorded from an administrator's GitHub comment counts on the next pass, even when the open-PR list is
 * older than the record.
 *
 * OBSERVED 2026-12-23 on #23312: the pass was recorded at 02:15:23Z; at 02:17:56Z a pass deciding from a list 284 s old held
 * the head as "the ledger has no matching completed review.posted evidence". Such a row's decision_verdict has no state.
 *
 * The record is made by the production adoption itself, so its shape is the one the fleet writes.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { readReviewEvidenceRecord, renderReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import { reviewInputDigest } from "#src/lib/review.js";
import {
  passedSinceListRead, readLiveLedgerRows, restorableDeliveredVerdict, reviewAttemptsSettledFromDeliveredSuccess, runSweep,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW_MS = Date.now();
const at = (minutesAgo: number): string => new Date(NOW_MS - minutesAgo * 60_000).toISOString();
const PR = "https://github.com/acme/remudero/pull/42";
const HEAD = "a".repeat(40);
const CODE = "c".repeat(40);
const DIGEST = reviewInputDigest(HEAD, "The change works.");
const LIST_READ_AT = NOW_MS - 5 * 60_000;

/** One pass that records the administrator's posted verdict, and the view its list held: no recorded attempt yet. */
async function recorded(t: TestContext) {
  const ledgerPath = join(ownedFixtureDir(t, "t18101").dir, "ledger.ndjson");
  const pr: OpenPrView = {
    prNumber: 42, prUrl: PR, taskId: "W1-T18101", headSha: HEAD, reviewInputDigest: DIGEST, reviewState: "success",
    checksState: "green", mergeState: "clean", priorReviewAttemptsForInput: 0, unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: at(5),
  };
  const armed: number[] = [];
  const reviews: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-t18101", now: () => NOW_MS, readReviewEvidenceRecord,
    postReview: (p) => { reviews.push(p.prNumber); }, arm: (p) => { armed.push(p.prNumber); return "armed"; },
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => assert.fail("unexpected escalation"),
  };
  const body = renderReviewEvidenceRecord({
    pr_url: PR, head_sha: HEAD, review_input_digest: DIGEST, state: "success", reviewer_code_sha: CODE,
    capped: false, plan_only: false, partially_executed: false,
    decision_verdict: { criteria: [{ claim: "it works", proof: "unit test: it works", met: true, reason: "ran", proof_exec: "executed_pass" }] },
    unmet_criteria: [], reasons: [],
  });
  const pass = () => withGhShim([
    { when: "issues/42/comments?per_page=100", stdout: JSON.stringify([[{ id: 7, body, user: { login: "operator-person", type: "User" },
      created_at: at(5), updated_at: at(5) }]]) },
    { when: "/permission", stdout: '{"permission":"admin"}' },
    { when: "api graphql", stdout: JSON.stringify({ data: { repository: { nameWithOwner: "acme/remudero", object: { oid: HEAD,
      status: { context: { context: "remudero-review", state: "SUCCESS", createdAt: at(6), description: `Verdict [review code ${CODE}]`,
        creator: { login: "operator-person", __typename: "User" } } } } } } }) },
  ], () => runSweep([pr], deps));
  await pass();
  const lines = () => readLiveLedgerRows(ledgerPath);
  const row = lines().find(r => r.step === "review.posted");
  assert.ok(row, "the pass recorded the posted verdict");
  assert.equal(row.review_source, "github-comment");
  assert.deepEqual(armed, [], "the recording pass itself merges nothing");
  return { pr, pass, armed, reviews, lines, row, ledgerPath };
}

test("W1-T18101 criterion 1: a pass recorded from an administrator's comment is counted when the list is older, so the pass merges the head and asks for no review", async t => {
  const f = await recorded(t);
  assert.equal(passedSinceListRead(f.pr, LIST_READ_AT, f.lines()), true, "the head passed since the list was read");
  await f.pass();
  const disposed = f.lines().filter(r => r.step === "sweep.disposed").at(-1);
  assert.equal(disposed?.disposition, "mergeable", JSON.stringify(disposed));
  assert.deepEqual(f.armed, [42]);
  assert.deepEqual(f.reviews, []);
});

test("W1-T18101 criterion 2: invariant:only-the-exact-pass-counts — a recorded pass for another head or input, or one with a later failure, never counts", async t => {
  const f = await recorded(t);
  const counts = (lines: Record<string, unknown>[]) => [reviewAttemptsSettledFromDeliveredSuccess(f.pr, true, lines) !== undefined,
    passedSinceListRead(f.pr, LIST_READ_AT, lines)];
  assert.deepEqual(counts([f.row]), [true, true], "control: the exact record counts");
  const cases: Record<string, Record<string, unknown>[]> = {
    "another head": [{ ...f.row, head_sha: "b".repeat(40) }],
    "another input": [{ ...f.row, review_input_digest: "v2:other" }],
    "a later failure from the fleet": [f.row, { ...f.row, review_source: undefined, state: "failure", decision_verdict: { state: "failure", criteria: [] } }],
    "a later failure from a comment": [f.row, { ...f.row, state: "failure" }],
    "a row of the fleet's own with no verdict state": [{ ...f.row, review_source: undefined }],
    "a comment row whose verdict disagrees": [{ ...f.row, decision_verdict: { state: "failure", criteria: [] } }],
  };
  for (const [name, lines] of Object.entries(cases)) assert.deepEqual(counts(lines), [false, false], name);
});

test("W1-T18101 criterion 3: invariant:restore-unchanged — a recorded comment verdict is still never re-posted over a pending status", async t => {
  const f = await recorded(t);
  const pending = { ...f.pr, reviewState: "pending" as const, reviewPendingSince: at(1) };
  assert.deepEqual(restorableDeliveredVerdict(pending, f.lines(), "key"), { refusal: "the delivered verdict is not a full success or failure" });
  appendLedger(f.ledgerPath, { ...f.row, run_id: "review-t18101", task_id: "W1-T18101", step: "review.posted", review_source: undefined, decision_verdict: { state: "success", criteria: [] } });
  assert.ok("row" in restorableDeliveredVerdict(pending, f.lines(), "key"), "control: a full verdict is re-posted");
});
