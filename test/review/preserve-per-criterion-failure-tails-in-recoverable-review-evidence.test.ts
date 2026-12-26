import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { readReviewEvidenceRecord, renderReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import { REVIEWER_IDENTITY_ENV, type CriterionVerdict } from "#src/lib/review.js";

const HEAD = "a".repeat(40);
const DIGEST = `v2:${"b".repeat(64)}`;
const PR = "https://github.com/acme/remudero/pull/42";
const NOW = new Date().toISOString();
const LOGIN = process.env[REVIEWER_IDENTITY_ENV]?.trim() || "remudero-fleet[bot]";
const criterion = (failureTail?: string): CriterionVerdict => ({
  claim: "a failed proof", proof: "unit test: example", reason: "proof failed", met: false,
  proof_exec: "executed_fail", ...(failureTail === undefined ? {} : { failureTail }),
});
const row = (criteria: CriterionVerdict[]) => ({
  pr_url: PR, head_sha: HEAD, review_input_digest: DIGEST, state: "failure" as const,
  capped: false, plan_only: false, partially_executed: false,
  decision_verdict: { criteria }, unmet_criteria: ["a failed proof"], reasons: ["proof failed"],
});
function envelope(body: string) {
  return JSON.parse(body.split("\n")[1]!);
}
async function recover(body: string) {
  const result = await readReviewEvidenceRecord({
    prUrl: PR, headSha: HEAD, reviewInputDigest: DIGEST, reviewState: "failure",
  }, async args => args.includes("graphql") ? {
    data: { repository: { nameWithOwner: "acme/remudero", object: { oid: HEAD, status: { context: {
      context: "remudero-review", state: "FAILURE", createdAt: NOW, description: null,
      creator: { login: LOGIN, __typename: "Bot" },
    } } } } },
  } : [[{ id: 42, body, created_at: NOW, updated_at: NOW, user: { login: LOGIN, type: "Bot" } }]]);
  assert.ok(result, "the exact-input terminal record must be accepted");
  return result.row.decision_verdict.criteria;
}

test("a public review evidence record preserves failureTail when recovered", async () => {
  for (const catalog of ["public", undefined] as const) {
    const tail = "ERR_ASSERTION: expected 2, received 1\n<failure> & diagnostic";
    const body = renderReviewEvidenceRecord(row([criterion(tail)]), catalog);
    assert.equal(envelope(body).evidence.decision_verdict.criteria[0].failure_tail, tail);
    assert.equal((await recover(body))[0]!.failureTail, tail);
  }
});

test("an ops review evidence record omits failureTail", async () => {
  const tail = "private diagnostic and host path";
  const publicBody = renderReviewEvidenceRecord(row([criterion(tail)]), "public");
  assert.equal(envelope(publicBody).evidence.decision_verdict.criteria[0].failure_tail, tail);
  const body = renderReviewEvidenceRecord(row([criterion(tail)]), "ops");
  assert.ok(!body.includes(tail));
  const wire = envelope(body).evidence.decision_verdict.criteria[0];
  assert.equal(Object.hasOwn(wire, "failure_tail"), false);
  assert.equal(wire.proof, "");
  assert.equal((await recover(body))[0]!.failureTail, undefined);
});

test("a legacy review evidence record without failureTail remains readable", async () => {
  const original = row([criterion("a new diagnostic")]);
  const encoded = envelope(renderReviewEvidenceRecord(original, "public"));
  assert.equal(encoded.evidence.decision_verdict.criteria[0].failure_tail, "a new diagnostic");
  delete encoded.evidence.decision_verdict.criteria[0].failure_tail;
  encoded.sha256 = createHash("sha256").update(JSON.stringify(encoded.evidence)).digest("hex");
  const legacy = `<!-- remudero-review-evidence:v1\n${JSON.stringify(encoded)}\n-->`;
  const recovered = await recover(legacy);
  assert.deepEqual(recovered, [criterion()]);
});

test("failure-tail roundtrip keeps each criterion's tail in order", async () => {
  const tails = ["first failure\nline two", undefined, "third failure", "", "first failure\nline two"];
  const criteria = tails.map((tail, i) => ({ ...criterion(tail), claim: `criterion ${i}` }));
  const body = renderReviewEvidenceRecord(row(criteria), "public");
  assert.deepEqual(envelope(body).evidence.decision_verdict.criteria.map((c: { failure_tail?: string }) => c.failure_tail), tails);
  assert.deepEqual(await recover(body), criteria);
});

test("a public holdout record keeps its failure tail private", async () => {
  const body = renderReviewEvidenceRecord(row([{ ...criterion("private holdout diagnostic"), holdout: true }]), "public");
  assert.ok(!body.includes("private holdout diagnostic"));
  assert.equal((await recover(body))[0]!.failureTail, undefined);
});
