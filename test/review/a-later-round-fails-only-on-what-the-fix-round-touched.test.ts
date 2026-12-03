// W1-T15564: Craig's 2026-12-03 ruling (R3). A later review round FAILs only on an earlier finding the new head leaves
// unfixed, or on a blocking defect in lines changed since the newest earlier reviewed head. Any other new finding is
// on code the earlier review already judged, so it is a PASS with one REVIEW_FOLLOW_UP instead of another round.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as review from "#src/lib/review.js";

const PR = "https://github.com/acme/remudero/pull/21605";
const TASK = "W1-T15906";
const HEAD = "c".repeat(40);
const OLDER = "a".repeat(40);
const NEWER = "b".repeat(40);
const CRITERIA = [
  { claim: "An oversized decision reroutes to the shadow lane", proof: "unit test: W1-T15906 criterion 1:" },
  { claim: "A rerouted decision keeps its ledger reason", proof: "unit test: W1-T15906 criterion 2:" },
];

function prompt(priorHeadFindings: review.PriorHeadFinding[]): string {
  return review.buildReviewPrompt({ task: { id: TASK, acceptance: CRITERIA }, prUrl: PR, owner: "acme", repo: "remudero",
    headSha: HEAD, priorHeadFindings });
}

const finding = (headSha: string, criterion: number, clause: string): review.PriorHeadFinding =>
  ({ headSha, criterion, claim: CRITERIA[criterion - 1]!.claim, clause });

test("W1-T15564 criterion 1: a later round's prompt binds a FAIL only to an unfixed earlier finding or a defect in lines changed since the newest earlier head", () => {
  const text = prompt([finding(OLDER, 1, "an oversized decision stays on the live lane"),
    finding(NEWER, 2, "the rerouted row drops its reason")]);
  const rule = review.laterRoundRule(NEWER);
  assert.equal(text.split(rule).length - 1, 1, "the rule renders once");
  assert.ok(text.indexOf(rule) > text.indexOf("the operator decides"), "it follows the reversal rule in the earlier-reviews block");
  assert.ok(rule.includes(`git diff ${NEWER} HEAD`), "it names the newest earlier head in full, so the reviewer can read the fix round");
  assert.ok(!rule.includes(OLDER));
  assert.match(rule, /A FAIL here binds only for \(i\) an earlier finding above that this head leaves unfixed, or \(ii\) a blocking defect in lines changed since b{40}\./);
  assert.match(rule, /Any other new finding is on code the earlier review already judged: emit PASS for that criterion and one `REVIEW_FOLLOW_UP <criterion>: <your finding>` line\./);
  assert.match(rule, /If that commit is not in this checkout, judge this head as a first review\./);
  assert.doesNotMatch(text, /A FAIL on behaviour no earlier finding for that criterion required still binds/);
});

test("W1-T15564 criterion 2: a first round's prompt carries no later-round rule, a new finding folds to a PASS and one follow-up, and a FAIL (a) still binds", () => {
  const first = prompt([]);
  const later = prompt([finding(NEWER, 1, "an oversized decision stays on the live lane")]);
  assert.ok(later.includes(review.laterRoundRule(NEWER)), "the later round carries the rule");
  assert.ok(!first.includes(review.laterRoundRule(NEWER)), "the first round does not");
  assert.doesNotMatch(first, /Later round:/);
  assert.doesNotMatch(first, /EARLIER REVIEWS OF THIS PR/);
  const transcript = "REVIEW_VERDICT 1: PASS\nREVIEW_FOLLOW_UP 1: a decision of exactly the cap size is not rerouted\n" +
    "REVIEW_VERDICT 2: FAIL (a) The rerouted row written by this head's new branch drops its reason on every reroute.";
  assert.deepEqual(review.parseReviewerVerdicts(transcript, 2), [true, false]);
  const followUps = review.reviewFollowUps([{}, {}], transcript);
  assert.deepEqual(followUps.map((f) => f.criterion), [1]);
  assert.match(followUps[0]!.clause, /exactly the cap size/);
});
