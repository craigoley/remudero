// W1-T15490: the likelihood bar (Craig's 2026-12-01 ruling). A reviewer FAIL (a) or (c) on a counterexample
// must say why its input occurs in ordinary operation; a contrived combination is (b), PASS plus a follow-up line.
// The rule is prompt text only: the tags, the follow-up grammar and the fold stay exactly as on origin/main.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import * as review from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const CRITERION: AcceptanceCriterion = {
  claim: "the sweep never refreshes a branch whose pull request has closed",
  proof: "grep: likelihood fixture criterion in test/fixture.test.ts",
};
const PROMPT_INPUT = {
  task: { id: "W1-T1", acceptance: [CRITERION], design: "keep the fold" },
  prUrl: "https://github.com/acme/remudero/pull/1", owner: "acme", repo: "remudero", headSha: "a".repeat(40),
};

function bar(): string {
  const value = (review as Record<string, unknown>).LIKELIHOOD_BAR_RULE;
  assert.equal(typeof value, "string", "LIKELIHOOD_BAR_RULE is an exported string");
  return value as string;
}

const count = (text: string, needle: string): number => text.split(needle).length - 1;

test("W1-T15490 criterion 1: step 4 and the verdict contract each render the likelihood bar once, beside the producer rule", () => {
  const text = bar();
  assert.match(text, /A FAIL \(a\) or \(c\) on a counterexample must also say why its input occurs in ordinary operation/);
  assert.match(text, /an injected I\/O fault such as a short write, ENOSPC or a refused unlink; a hand edit of a state file the product never asks for; a rare interleaving; corrupted or adversarial state; a pathological size; or two independent failures at once/);
  assert.match(text, /is \(b\): emit PASS and a REVIEW_FOLLOW_UP line/);
  assert.match(text, /An absolute claim \("never", "exactly as on origin\/main"\) is judged on those ordinary inputs/);
  assert.doesNotMatch(text, /\n/, "one line, so each surface carries it verbatim");

  for (const input of [PROMPT_INPUT, { ...PROMPT_INPUT, evidencePath: "/x/input.json", proofEvidencePath: "/x/proofs.json" }]) {
    const prompt = review.buildReviewPrompt(input as never);
    assert.equal(count(prompt, text), 1, "the prompt carries the bar once");
    assert.ok(prompt.includes(`   ${review.COUNTEREXAMPLE_PRODUCER_RULE}\n   ${text}\n   ${review.BLOCKING_DEFECT_RULE}\n   ${review.PRODUCER_ANCHOR_RULE}\n5. `),
      "in step 4, right after the producer rule and before the blocking-defect rule");
  }
  for (const n of [1, 4]) {
    const contract = review.reviewerVerdictContract(n);
    assert.equal(count(contract, text), 1, "the contract carries the bar once");
    assert.ok(contract.includes(`\n${review.COUNTEREXAMPLE_PRODUCER_RULE}\n${text}\n${review.BLOCKING_DEFECT_RULE}\n${review.PRODUCER_ANCHOR_RULE}\n\nON A FAIL, THE TEXT AFTER THE TOKEN`),
      "in the class block, right after the producer rule and before the blocking-defect rule");
  }
});

function judged(t: TestContext, transcript: string) {
  const dir = ownedFixtureDir(t, "likelihood-bar").dir;
  return review.judgeReview([CRITERION], {
    diff: "diff --git a/src/changed.ts b/src/changed.ts\n--- a/src/changed.ts\n+++ b/src/changed.ts\n@@ -0,0 +1 @@\n+export const changed = true;\n",
    report: `${CRITERION.claim}\n${CRITERION.proof}`, headCheckoutDir: dir, execProof: () => "pass",
    semantic: review.parseReviewerVerdicts(transcript, 1),
    semanticClauses: review.parseReviewerVerdictClauses(transcript, 1),
    reviewerUnable: review.parseReviewerUnable(transcript, 1),
  } as never).criteria[0]!;
}

test("W1-T15490 criterion 2: removing the bar leaves the contract and prompt as before, and the fold still binds (a)/(c) and folds (b)", (t) => {
  const text = bar();
  // With the bar's one line removed, each surface is what it was before it: the producer rule is followed by what
  // followed it on origin/main (a blank line in the contract, step 5 in the prompt).
  const contract = review.reviewerVerdictContract(2);
  assert.ok(contract.replace(`${text}\n`, "").includes(`\n${review.COUNTEREXAMPLE_PRODUCER_RULE}\n${review.BLOCKING_DEFECT_RULE}\n${review.PRODUCER_ANCHOR_RULE}\n\nON A FAIL, THE TEXT AFTER THE TOKEN`));
  const prompt = review.buildReviewPrompt(PROMPT_INPUT as never);
  assert.ok(prompt.replace(`   ${text}\n`, "").includes(`   ${review.COUNTEREXAMPLE_PRODUCER_RULE}\n   ${review.BLOCKING_DEFECT_RULE}\n   ${review.PRODUCER_ANCHOR_RULE}\n5. `));
  assert.equal(review.DOWNGRADE_TAG_RE.source, String.raw`^\s*\(\s*([abc])\s*\)[\s:]*`);

  const ordinary = "a PR GitHub reports closed (state=closed on every close) is refreshed at src/lib/sweep.ts:40 on the next pass";
  const bound = judged(t, `REVIEW_VERDICT 1: FAIL (a) ${ordinary}`);
  assert.deepEqual([bound.proof_exec, bound.met, bound.downgrade_class], ["executed_pass", false, "a"], "an ordinary input still FAILs");
  assert.ok(bound.reason.includes(ordinary));
  const regression = judged(t, `REVIEW_VERDICT 1: FAIL (c) ${ordinary}`);
  assert.deepEqual([regression.met, regression.downgrade_class], [false, "c"]);
  const contrived = "a PR closed by hand between the list read and the refresh, in a 3 ms window, is refreshed once";
  const follow = judged(t, `REVIEW_VERDICT 1: FAIL (b) ${contrived}`);
  assert.deepEqual([follow.met, follow.downgrade_class, follow.followUp], [true, "b", contrived], "a contrived input folds to a follow-up");
  assert.deepEqual(review.parseReviewerFollowUps(`REVIEW_VERDICT 1: PASS\nREVIEW_FOLLOW_UP 1: ${contrived}`, 1), [contrived]);
});
