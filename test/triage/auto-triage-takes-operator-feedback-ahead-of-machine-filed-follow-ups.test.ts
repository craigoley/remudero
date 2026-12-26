import assert from "node:assert/strict";
import test from "node:test";
import { feedbackClassOf, feedbackWaitingByClass, orderFeedbackByClass } from "#src/lib/auto-triage.js";

// W1-T17575: the class order's pure half. Its wiring through autoTriageCheck is criterion 1 in
// test/auto-triage-policy-seam.test.ts (that file already imports run-task.ts, so this one need not).

test("W1-T17575 criterion 2: invariant:reorder-never-drops — within one class the order stays oldest first, every candidate is kept, and an unrecognised prefix is operator", () => {
  const ids = ["review-follow-up-a-b-pr1-c1", "host-mem-1", "incident-b", "evidence-x", "incident-a", "fb-1", "review-follow-up-a-b-pr2-c1"];
  const ordered = orderFeedbackByClass(ids);
  assert.deepEqual(ordered, ["host-mem-1", "fb-1", "evidence-x", "incident-b", "incident-a", "review-follow-up-a-b-pr1-c1", "review-follow-up-a-b-pr2-c1"]);
  assert.deepEqual([...ordered].sort(), [...ids].sort(), "nothing admitted or dropped");
  assert.equal(feedbackClassOf("something-new-1"), "operator");
  assert.equal(feedbackWaitingByClass(ids), "operator=2 evidence=1 incident=2 review-follow-up=2");
});
