// W1-T16350: Craig's 2026-12-07 ruling. A reviewer that fails a criterion whose proof executed and passed must name
// the production code at the PR head that emits the failing input, and how often ordinary operation reaches it. The
// prompt carries the rule; judgeReview records, as a shadow, whether each such FAIL named both. No verdict changes.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import * as review from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const CRITERION: AcceptanceCriterion = {
  claim: "the sweep never refreshes a branch whose pull request has closed",
  proof: "grep: producer anchor fixture criterion in test/fixture.test.ts",
};
const PROMPT_INPUT = {
  task: { id: "W1-T1", acceptance: [CRITERION], design: "keep the fold" },
  prUrl: "https://github.com/acme/remudero/pull/1", owner: "acme", repo: "remudero", headSha: "a".repeat(40),
};
const DIFF = "diff --git a/src/changed.ts b/src/changed.ts\n--- a/src/changed.ts\n+++ b/src/changed.ts\n@@ -0,0 +1 @@\n+export const changed = true;\n";

function head(t: TestContext): string {
  const dir = ownedFixtureDir(t, "producer-anchor").dir;
  mkdirSync(join(dir, "src/lib"), { recursive: true });
  writeFileSync(join(dir, "src/lib/sweep.ts"), "export function refreshClosed() {}\n".repeat(50));
  return dir;
}

function judged(dir: string, transcript: string, producerAnchor = true) {
  return review.judgeReview([CRITERION], {
    diff: DIFF, report: `${CRITERION.claim}\n${CRITERION.proof}`, headCheckoutDir: dir, execProof: () => "pass",
    semantic: review.parseReviewerVerdicts(transcript, 1),
    semanticClauses: review.parseReviewerVerdictClauses(transcript, 1),
    reviewerUnable: review.parseReviewerUnable(transcript, 1),
    producerAnchor,
  } as never).criteria[0]!;
}

test("W1-T16350 criterion 1: step 4 and the verdict contract each render the producer-anchor rule once, right after the blocking-defect rule", () => {
  const rule = review.PRODUCER_ANCHOR_RULE;
  assert.match(rule, /^A FAIL on a criterion whose proof executed and passed must end its clause with "PRODUCER <repo path>\[:<symbol>\]; OCCURS /);
  assert.match(rule, /If you cannot name both, the finding is not a blocking defect: emit PASS and a REVIEW_FOLLOW_UP line\.$/);
  assert.doesNotMatch(rule, /\n/, "one line, so each surface carries it verbatim");
  for (const input of [PROMPT_INPUT, { ...PROMPT_INPUT, evidencePath: "/x/input.json", proofEvidencePath: "/x/proofs.json" }]) {
    const prompt = review.buildReviewPrompt(input as never);
    assert.equal(prompt.split(rule).length - 1, 1, "the prompt carries the rule once");
    assert.ok(prompt.includes(`   ${review.BLOCKING_DEFECT_RULE}\n   ${rule}\n5. `), "in step 4, right after the blocking-defect rule");
  }
  for (const n of [1, 4]) {
    const contract = review.reviewerVerdictContract(n);
    assert.equal(contract.split(rule).length - 1, 1, "the contract carries the rule once");
    assert.ok(contract.includes(`\n${review.BLOCKING_DEFECT_RULE}\n${rule}\n\nON A FAIL, THE TEXT AFTER THE TOKEN`));
  }
});

test("W1-T16350 criterion 2: a FAIL over a passing proof records whether it named a PRODUCER at the PR head and an OCCURS, and its verdict is unchanged", (t) => {
  const dir = head(t);
  const input = "a PR GitHub reports closed is refreshed on the next pass";
  const anchoredFail = judged(dir, `REVIEW_VERDICT 1: FAIL (a) ${input}; PRODUCER src/lib/sweep.ts:refreshClosed; OCCURS on every close`);
  assert.deepEqual(anchoredFail.producer_anchor, { anchored: true, path: "src/lib/sweep.ts" });
  assert.equal(anchoredFail.met, false, "the anchored FAIL still binds");

  const cases: [string, RegExp][] = [
    [`REVIEW_VERDICT 1: FAIL (a) ${input}`, /named no PRODUCER/],
    [`REVIEW_VERDICT 1: FAIL (a) ${input}; PRODUCER src/lib/sweep.ts:refreshClosed`, /named no OCCURS/],
    [`REVIEW_VERDICT 1: FAIL (a) ${input}; PRODUCER src/lib/absent.ts; OCCURS on every close`, /not a readable file at the PR head/],
    [`REVIEW_VERDICT 1: FAIL (a) ${input}; PRODUCER src/lib; OCCURS on every close`, /not a readable file at the PR head/],
    [`REVIEW_VERDICT 1: FAIL (a) ${input}; PRODUCER src/lib/sweep.ts:noSuchSymbol; OCCURS on every close`, /not in that file/],
    [`REVIEW_VERDICT 1: FAIL (a) ${input}; PRODUCER src/lib/sweep.ts:999; OCCURS on every close`, /not in that file/],
    [`REVIEW_VERDICT 1: FAIL (a) ${input}; PRODUCER ../outside.ts; OCCURS on every close`, /not a path in the PR head/],
  ];
  for (const [transcript, why] of cases) {
    const verdict = judged(dir, transcript);
    assert.equal(verdict.producer_anchor?.anchored, false, transcript);
    assert.match((verdict.producer_anchor as { why: string }).why, why, transcript);
    assert.equal(verdict.met, false, "shadow only: the reviewer's FAIL still binds");
  }

  assert.equal(judged(dir, `REVIEW_VERDICT 1: FAIL (a) ${input}`, false).producer_anchor, undefined, "off without the production flag");
  assert.equal(judged(dir, "REVIEW_VERDICT 1: PASS").producer_anchor, undefined, "a PASS records nothing");
});
