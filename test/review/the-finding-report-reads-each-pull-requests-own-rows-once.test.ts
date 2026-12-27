import assert from "node:assert/strict";
import { test } from "node:test";
import { projectFlowRow } from "#src/lib/field-trials-flow.js";
import { deriveReviewFindingOutcomes, findingAnswerFacts, type FindingFlowRow, type VerifiedFindingEvidence } from "#src/lib/review-finding-outcomes.js";

const head = "a".repeat(40);
const next = "b".repeat(40);
const url = (pr: number) => `https://github.com/acme/core/pull/${pr}`;
const at = (minute: number) => `2026-12-23T21:${String(minute).padStart(2, "0")}:00Z`;
function rowsFor(pr: number): FindingFlowRow[] {
  const raw = (step: string, minute: number, extra: Record<string, unknown> = {}) => {
    const row = { step, ts: at(minute), pr_url: url(pr), head_sha: head, run_id: `run-${pr}-${minute}`,
      ...extra };
    return { ...projectFlowRow(row, `${pr}-${step}-${minute}`), ...findingAnswerFacts(row) };
  };
  const review = (minute: number, sha: string, met: boolean) => raw("review.posted", minute, {
    head_sha: sha, state: met ? "success" : "failure", review_decision_digest: `decision-${minute}`,
    reviewer_outcome: "success", decision_verdict: { criteria: [{ claim: "the guard refuses a torn row", met }] },
    evaluator_provenance: { servedModel: "model-a" }, finding_capture_state: "captured",
    finding_verified_count: minute === 1 ? 3 : 0, finding_unverified_count: 0,
    finding_invalid_count: 0, finding_dropped_count: 0,
  });
  return [review(1, head, false),
    ...["wiring", "test-strength"].map((category, index) => raw("review.finding", 2 + index, {
      finding_id: `finding-${pr}-${index}`, lineage_key: `lineage-${pr}-${index}`, criterion_index: 1,
      category, capture_state: "verified", served_model: "model-a",
      anchor: { path: "src/guard.ts", line: 12, kind: "changed", status: "verified" },
    })),
    raw("fix.finding_disposition", 5, { criterion_index: 1, disposition: "DISPUTED",
      evidence_path: "src/guard.ts", round_head_sha: next, evidence_path_touched: false }),
    review(9, next, pr % 2 === 0),
    raw("review.reviewer", 1, { cost_usd: 0.25, billing_mode: "api" }),
    raw("review.reviewer", 9, { cost_usd: 0.5, billing_mode: "subscription" }),
  ];
}

function measured(prs: number) {
  let reads = 0;
  const rows = Array.from({ length: prs }, (_, index) => rowsFor(index + 1)).flat().map((row) => new Proxy(row, {
    get(target, property, receiver) {
      reads++;
      return Reflect.get(target, property, receiver);
    },
  }));
  const report = deriveReviewFindingOutcomes(rows);
  assert.equal(report.findings.length, prs * 2);
  assert.deepEqual(report.cells.map((cell) => [cell.capturedFindings, cell.missingReceiptCount,
    cell.cashCostUsd, cell.notionalCostUsd]), Array.from({ length: 2 }, () => [prs, prs, prs * 0.25, prs * 0.5]));
  return reads;
}

test("W1-T19185: four times the pull requests cost the finding report about four times the reads", () => {
  const small = measured(24);
  const large = measured(96);
  assert.ok(small > 0, "the counter observes real row reads");
  assert.ok(large >= small * 3.8 && large <= small * 4.2, `24 PRs: ${small} reads; 96 PRs: ${large} reads`);
});

test("W1-T19185: two pull requests with the same head and the same finding line keep their own outcomes and receipts", () => {
  const one = rowsFor(1);
  const two = rowsFor(2);
  const evidence: VerifiedFindingEvidence = { kind: "human-acceptance", findingId: "finding-1-0",
    prUrl: url(1), headSha: head, observedAt: at(10), provenance: "github-verified:operator", reason: "confirmed" };
  // A duplicate receipt must not inflate either head's captured count.
  const report = deriveReviewFindingOutcomes([...one, ...two, one[1]!], [evidence]);
  assert.deepEqual(report.findings.map((finding) => [finding.prUrl, finding.findingId, finding.outcome, finding.evidenceProvenance]), [
    [url(1), "finding-1-0", "human-accepted", [evidence.provenance]],
    [url(1), "finding-1-1", "disputed-upheld", []],
    [url(2), "finding-2-0", "disputed-cleared", []],
    [url(2), "finding-2-1", "disputed-cleared", []],
  ]);
  assert.equal(report.duplicateReceipts, 1);
  assert.equal(report.unmatchedDisputes, 0);
  assert.deepEqual(report.cells.map((cell) => [cell.category, cell.reviewedPrs, cell.missingReceiptCount,
    cell.captureMissingPrs, cell.cashCostUsd, cell.notionalCostUsd]), [
    ["test-strength", 4, 2, 2, 0.5, 1], ["wiring", 4, 2, 2, 0.5, 1],
  ]);
  assert.deepEqual(report, deriveReviewFindingOutcomes([...one, ...two, one[1]!], [evidence]));
});
