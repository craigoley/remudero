// W1-T15991: Craig's 2026-12-03 ruling (R1). Reviewers note inline fixes and follow-up work and never stick a PR on
// a nit: only a blocking defect FAILs, and polish is a low-severity REVIEW_FINDING note on a PASS. The rule is prompt
// text only: the tags, the follow-up grammar, the finding receipts and the fold stay exactly as on origin/main.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import { extractReviewFindings } from "#src/lib/review-findings.js";
import * as review from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const CRITERION: AcceptanceCriterion = {
  claim: "the sweep never refreshes a branch whose pull request has closed",
  proof: "grep: blocking defect fixture criterion in test/fixture.test.ts",
};
const PROMPT_INPUT = {
  task: { id: "W1-T1", acceptance: [CRITERION], design: "keep the fold" },
  prUrl: "https://github.com/acme/remudero/pull/1", owner: "acme", repo: "remudero", headSha: "a".repeat(40),
};
const DIFF = "diff --git a/src/changed.ts b/src/changed.ts\n--- a/src/changed.ts\n+++ b/src/changed.ts\n@@ -0,0 +1 @@\n+export const changed = true;\n";

const count = (text: string, needle: string): number => text.split(needle).length - 1;

test("W1-T15991 criterion 1: step 4 and the verdict contract each render the blocking-defect rule once, right after the likelihood bar", () => {
  const rule = review.BLOCKING_DEFECT_RULE;
  assert.match(rule, /^Only a blocking defect is a FAIL: on an ordinary input the change does not do what the criterion claims, or it breaks behaviour that works on origin\/main/);
  assert.match(rule, /Never FAIL for test strength beyond what the claim needs while the proof still exercises the claim, a missing extra test, naming, comments, docs, wording, style or a cleaner design/);
  assert.match(rule, /emit PASS and record each as a REVIEW_FINDING with severity "low" and its remedy/);
  assert.match(rule, /An out-of-claim issue that breaks nothing on origin\/main is \(b\)\.$/);
  assert.doesNotMatch(rule, /\n/, "one line, so each surface carries it verbatim");

  for (const input of [PROMPT_INPUT, { ...PROMPT_INPUT, evidencePath: "/x/input.json", proofEvidencePath: "/x/proofs.json" }]) {
    const prompt = review.buildReviewPrompt(input as never);
    assert.equal(count(prompt, rule), 1, "the prompt carries the rule once");
    assert.ok(prompt.includes(`   ${review.LIKELIHOOD_BAR_RULE}\n   ${rule}\n   ${review.PRODUCER_ANCHOR_RULE}\n5. `), "in step 4, right after the likelihood bar");
  }
  for (const n of [1, 4]) {
    const contract = review.reviewerVerdictContract(n);
    assert.equal(count(contract, rule), 1, "the contract carries the rule once");
    assert.ok(contract.includes(`\n${review.LIKELIHOOD_BAR_RULE}\n${rule}\n${review.PRODUCER_ANCHOR_RULE}\n\nON A FAIL, THE TEXT AFTER THE TOKEN`),
      "in the class block, right after the likelihood bar and before the clause guidance");
  }
});

function judged(t: TestContext, transcript: string) {
  const dir = ownedFixtureDir(t, "blocking-defect").dir;
  return review.judgeReview([CRITERION], {
    diff: DIFF, report: `${CRITERION.claim}\n${CRITERION.proof}`, headCheckoutDir: dir, execProof: () => "pass",
    semantic: review.parseReviewerVerdicts(transcript, 1),
    semanticClauses: review.parseReviewerVerdictClauses(transcript, 1),
    reviewerUnable: review.parseReviewerUnable(transcript, 1),
  } as never).criteria[0]!;
}

test("W1-T15991 criterion 2: removing the rule leaves the contract and prompt as before; a blocking FAIL still binds and a polish note never fails", (t) => {
  const rule = review.BLOCKING_DEFECT_RULE;
  const contract = review.reviewerVerdictContract(2);
  const prompt = review.buildReviewPrompt(PROMPT_INPUT as never);
  assert.ok(typeof rule === "string" && rule.length > 0, "the rule exists");
  assert.equal(contract.split(rule).length - 1, 1, "the contract carries the rule once, so removing it is one line");
  assert.equal(prompt.split(rule).length - 1, 1, "the prompt carries the rule once, so removing it is one line");
  assert.ok(contract.replace(`${rule}\n`, "").includes(`\n${review.LIKELIHOOD_BAR_RULE}\n${review.PRODUCER_ANCHOR_RULE}\n\nON A FAIL, THE TEXT AFTER THE TOKEN`));
  assert.ok(prompt.replace(`   ${rule}\n`, "").includes(`   ${review.LIKELIHOOD_BAR_RULE}\n   ${review.PRODUCER_ANCHOR_RULE}\n5. `));

  const blocking = "a PR GitHub reports closed (state=closed on every close) is refreshed at src/lib/sweep.ts:40 on the next pass";
  const bound = judged(t, `REVIEW_VERDICT 1: FAIL (a) ${blocking}`);
  assert.deepEqual([bound.met, bound.downgrade_class], [false, "a"], "a blocking defect still FAILs");

  const note = `REVIEW_FINDING {"criterion":1,"category":"naming","severity":"low","mechanism":"the flag name hides that it is a ` +
    `boolean","remedy":"rename changed to isChanged","anchor":{"path":"src/changed.ts","line":1,"kind":"changed"}}`;
  const polished = judged(t, `REVIEW_VERDICT 1: PASS\n${note}`);
  assert.equal(polished.met, true, "a PASS carrying a polish note stays met");
  const capture = extractReviewFindings({ owner: "acme", repo: "remudero", prUrl: PROMPT_INPUT.prUrl, headSha: PROMPT_INPUT.headSha,
    root: ownedFixtureDir(t, "blocking-defect-note").dir, diff: DIFF, criteriaCount: 1, text: `REVIEW_VERDICT 1: PASS\n${note}` });
  assert.equal(capture.findings.length, 1, "the note is captured as a finding receipt");
  assert.deepEqual([capture.findings[0]!.severity, capture.findings[0]!.remedy], ["low", "rename changed to isChanged"]);
});
