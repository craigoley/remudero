/**
 * W1-T15607: a proof that concluded nothing under load cannot outweigh the reviewer's unmet.
 *
 * OBSERVED 2026-12-01 on #21425 (head 92f9666eb): the reviewer judged criterion 3 unmet, its proof was inconclusive
 * at load1 41.85, and the verdict posted pending. The sweep's nine re-review attempts were never admitted by the
 * saturated review lane, so the PR sat 2.5 hours where a failure would have started the fix lane at once.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { reviewUnmetFields } from "#src/cli/commands/review.js";
import { judgeReview, unmetReviewCriteria, type ReviewEvidence, type ReviewVerdict } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const PROOF_FILE = "test/load-shaped.test.ts";
const CLAIM = "a continuation error opens the PR";
const criteria = [{ claim: CLAIM, proof: `unit test: ${PROOF_FILE}` }];
const checkout = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15607-`));
mkdirSync(join(checkout, "test"), { recursive: true });
writeFileSync(join(checkout, PROOF_FILE), "import { test } from 'node:test'; test('x', () => {});\n");
after(() => rmSync(checkout, { recursive: true, force: true }));

const CODE_DIFF = `diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n`;
const timeout = Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" });
const CLAUSE = "a continuation error goes to failOnWorkerError and the build is discarded before the open";

function judge(semantic: boolean | undefined, extra: Partial<ReviewEvidence> = {}): ReviewVerdict {
  let i = 0;
  const loads = [30, 41];
  return judgeReview(criteria, {
    diff: CODE_DIFF, report: CLAIM, headCheckoutDir: checkout,
    sampleLoad: () => ({ load1: loads[Math.min(i++, loads.length - 1)]!, cpuPsiSomeAvg10Pct: 60 }),
    execProof: () => { throw timeout; },
    ...(semantic === undefined ? {} : { semantic: [semantic], semanticClauses: [semantic ? undefined : CLAUSE] }),
    ...extra,
  } as ReviewEvidence);
}

test("W1-T15607 criterion 1: a reviewer-unmet criterion with a load-inconclusive proof fails the review", () => {
  const verdict = judge(false);
  const [criterion] = verdict.criteria;
  assert.equal(criterion!.proof_exec, "inconclusive_load", "the proof outcome is still recorded as it happened");
  assert.equal(criterion!.reviewerUnmet, true);
  assert.equal(verdict.state, "failure");
  assert.equal(verdict.floorState, "pending", "the mechanical floor still concluded nothing");
  assert.deepEqual(unmetReviewCriteria(verdict.criteria).map((c) => c.claim), [CLAIM]);
  const fields = reviewUnmetFields(verdict);
  assert.deepEqual(fields.unmetClaims, [CLAIM]);
  assert.equal(fields.reasons.length, 1, "one reason names the claim, so the sweep routes it to the fix lane");
  assert.doesNotMatch(verdict.summary, /inconclusive-load/);
  // A bare FAIL (no clause) binds too: an inconclusive proof observed nothing for it to outweigh.
  const bare = judge(false, { semanticClauses: [undefined] });
  assert.equal(bare.state, "failure");
});

test("W1-T15607 criterion 2: a reviewer-met or unjudged load-inconclusive proof stays pending", () => {
  for (const semantic of [true, undefined]) {
    const verdict = judge(semantic);
    const [criterion] = verdict.criteria;
    assert.equal(criterion!.proof_exec, "inconclusive_load", String(semantic));
    assert.equal(criterion!.reviewerUnmet, undefined, String(semantic));
    assert.equal(verdict.state, "pending", String(semantic));
    assert.equal(verdict.floorState, "pending", String(semantic));
    assert.match(verdict.summary, /inconclusive-load/);
    assert.deepEqual(reviewUnmetFields(verdict), { visibleUnmet: [], unmetClaims: [], reasons: [] });
  }
  // POSITIVE CONTROL beside the negatives: the same fixture with the reviewer's unmet fails.
  assert.equal(judge(false).state, "failure");
});

test("W1-T15607 criterion 3: the downgrade over a passing proof and the plan-only floor are unchanged", () => {
  const passing = (clauses: (string | undefined)[]) => judgeReview(criteria, {
    diff: CODE_DIFF, report: CLAIM, headCheckoutDir: checkout, sampleLoad: () => ({ load1: 1, cpuPsiSomeAvg10Pct: 1 }),
    execProof: () => "pass", semantic: [false], semanticClauses: clauses,
  } as ReviewEvidence);
  const explained = passing([CLAUSE]);
  assert.equal(explained.criteria[0]!.proof_exec, "executed_pass");
  assert.equal(explained.criteria[0]!.reviewerUnmet, undefined, "an executed proof is the downgrade's case, not this one");
  assert.equal(explained.state, "failure", "an explained FAIL still downgrades a passing proof");
  const bare = passing([undefined]);
  assert.equal(bare.criteria[0]!.met, true, "W1-T2811: a bare FAIL still cannot outweigh an observed executed_pass");
  assert.equal(bare.state, "success");
  // A plan-only diff is still decided on the floor (W1-T2221): the reviewer's unmet alone does not fail a filing.
  const planOnly = judge(false, { diff: `diff --git a/plan/tasks.d/x.yaml b/plan/tasks.d/x.yaml\n--- a/plan/tasks.d/x.yaml\n` +
    `+++ b/plan/tasks.d/x.yaml\n@@ -1 +1 @@\n-a: 1\n+a: 2\n`,
    planLint: { ran: true, label: "lint-plan", checked: 1, violations: [] } });
  assert.equal(planOnly.planOnly, true, "setup: the diff is plan-only");
  assert.equal(planOnly.state, "pending");
  // Pure: only a concluded-nothing outcome with the reviewer's unmet is added; everything else reads as before.
  assert.deepEqual(unmetReviewCriteria([
    { met: false, proof_exec: "inconclusive_load" as const },
    { met: false, proof_exec: "sandbox_start_failed" as const, reviewerUnmet: true as const },
    { met: false, proof_exec: "executed_fail" as const },
    { met: true, proof_exec: "inconclusive_load" as const, reviewerUnmet: true as const },
  ]).map((c) => c.proof_exec), ["sandbox_start_failed", "executed_fail"]);
});
