/**
 * W1-T17967: a reviewer's objection is kept when the same criterion's proof times out under load.
 *
 * OBSERVED 2026-12-22 on #23241 (head c8a03e059): two of three reviewer samples failed criterion 4 and its proof hit the
 * 180 s limit. The review failed, as W1-T15607 rules, but the recorded reason said "inconclusive under host load, not an
 * unmet criterion" and the objection was dropped, so the fix lane was told that nothing was wrong.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { reviewUnmetFields } from "#src/cli/commands/review.js";
import { opsPublicUnmetReason } from "#src/lib/review-evidence-record.js";
import { judgeReview, type ReviewEvidence, type ReviewVerdict } from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PROOF_FILE = "test/slow.test.ts";
const CLAIM = "a copy cannot read the live build";
const OBJECTION = "the hidden list leaves out the live transcript under the worker's own home";
const DIFF = "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n";

function judge(t: TestContext, semantic: boolean | undefined, clause?: string): ReviewVerdict {
  const { dir } = ownedFixtureDir(t, "t17967");
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, PROOF_FILE), "import { test } from 'node:test'; test('x', () => {});\n");
  return judgeReview([{ claim: CLAIM, proof: `unit test: ${PROOF_FILE}` }], {
    diff: DIFF, report: CLAIM, headCheckoutDir: dir, sampleLoad: () => ({ load1: 41, cpuPsiSomeAvg10Pct: 60 }),
    execProof: () => { throw Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }); },
    ...(semantic === undefined ? {} : { semantic: [semantic], semanticClauses: [clause] }),
  } as ReviewEvidence);
}

test("a failed review keeps the reviewer's objection beside the proof's time-out", (t) => {
  const verdict = judge(t, false, `(a) ${OBJECTION}`);
  const [criterion] = verdict.criteria;
  assert.deepEqual([verdict.state, criterion!.proof_exec, criterion!.reviewerUnmet], ["failure", "inconclusive_load", true]);
  const { reasons } = reviewUnmetFields(verdict);
  assert.equal(reasons.length, 1);
  for (const text of [criterion!.reason, reasons[0]!]) {
    assert.ok(text.endsWith(`reviewer judged the criterion unmet: ${OBJECTION}`), text);
    assert.match(text, /could not complete .*inconclusive under host load/, "what happened to the proof still stands");
  }
});

test("a criterion the reviewer failed is never described as not unmet or pending", (t) => {
  for (const clause of [OBJECTION, undefined]) {
    const verdict = judge(t, false, clause);
    assert.equal(verdict.state, "failure");
    assert.doesNotMatch(verdict.criteria[0]!.reason, /not an unmet criterion|review is pending/);
    assert.match(opsPublicUnmetReason(verdict.criteria[0]!), /inconclusive under host load, the reviewer judged it unmet;/, "the public reason names who judged it");
  }
  assert.match(judge(t, false).criteria[0]!.reason, /unmet: the FAIL line named no reason$/);
});

test("without a reviewer's objection a proof that times out still leaves the review pending", (t) => {
  for (const semantic of [true, undefined]) {
    const verdict = judge(t, semantic);
    assert.deepEqual([verdict.state, verdict.floorState, verdict.criteria[0]!.reviewerUnmet], ["pending", "pending", undefined]);
    assert.match(verdict.criteria[0]!.reason, /inconclusive under host load, not an unmet criterion — the review is pending until a re-review at lower load$/);
    assert.deepEqual(reviewUnmetFields(verdict).reasons, []);
    assert.match(opsPublicUnmetReason(verdict.criteria[0]!), /the mechanical floor judged it unmet;/);
  }
});
