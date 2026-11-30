import assert from "node:assert/strict";
import { test } from "node:test";
import type { EscalationCause } from "#src/lib/escalate.js";
import {
  DEFAULT_SWEEP_POLICY, needsPersonNote, needsPersonPredicate, needsPersonToMerge, ownEscalationAtHead,
  selectReviewAdmissions, type OpenPrView,
} from "#src/lib/sweep.js";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const ISSUE_URL = "https://github.com/o/r/issues/201";

function pr(prNumber = 101, createdAt = "2026-11-28T10:00:00Z"): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, headSha: `head-${prNumber}`,
    createdAt, lastActivityAt: createdAt, reviewState: "none", checksState: "green", mergeState: "clean",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  };
}

function escalationBirth(view: OpenPrView, cause?: EscalationCause) {
  return {
    step: "escalation.issue_opened", issue_url: ISSUE_URL, ts: "2026-11-28T10:30:00Z",
    triage_subject: { summary: `Repair for PR #${view.prNumber} needs input`, headSha: view.headSha, cause },
  };
}

test("W1-T15194 criterion 1: a CI escalation clears from review ordering when the same head reads green", () => {
  const view = pr();
  const birth = escalationBirth(view, "ci");
  assert.equal(needsPersonToMerge(view, [birth]), undefined);
  assert.equal(needsPersonNote(view, [birth]), "");
  assert.deepEqual(ownEscalationAtHead([birth], view, "red"), {
    ts: birth.ts, reason: birth.triage_subject.summary, issueUrl: ISSUE_URL, cause: "ci",
  });
});

test("W1-T15194 criterion 2: red, pending and unreadable checks keep the CI escalation in force", () => {
  const view = pr();
  const rows = [escalationBirth(view, "ci")];
  const needsPerson = needsPersonPredicate(rows);
  const reason = `a needs-human escalation is open at head head-10 (${ISSUE_URL})`;

  for (const checksState of ["red", "pending", "none"] as const) {
    const atHead = { ...view, checksState };
    assert.equal(needsPersonToMerge(atHead, rows), reason, checksState);
    assert.equal(needsPerson(atHead), true, checksState);
  }
  assert.equal(needsPerson(view), false, "a fresh green reading at the same head releases the hold");
  assert.equal(needsPerson({ ...view, checksState: "red" }), true, "a later red reading still needs a person");
});

test("W1-T15194 criterion 3: other escalation and human review holds still count on green", () => {
  const view = pr();
  const ciBirth = escalationBirth(view, "ci");
  const reason = "a needs-human escalation is open at head head-10";
  for (const cause of ["review", "conflict", undefined] as const) {
    assert.equal(needsPersonToMerge(view, [escalationBirth(view, cause)]), `${reason} (${ISSUE_URL})`, String(cause));
  }
  assert.equal(needsPersonToMerge(view, [escalationBirth(view, "stage-stall")]), undefined);
  const reviewIssueUrl = "https://github.com/o/r/issues/200";
  const reviewBirth = { ...escalationBirth(view, "review"), issue_url: reviewIssueUrl, ts: "2026-11-28T10:15:00Z" };
  assert.equal(needsPersonToMerge(view, [reviewBirth, ciBirth]), `${reason} (${reviewIssueUrl})`);

  const atHead = { pr_number: view.prNumber, head_sha: view.headSha };
  const amendment = { ...atHead, step: "fix.scope_amendment", outcome: "instrument-escalated", issue_url: ISSUE_URL };
  assert.equal(needsPersonToMerge(view, [amendment]), `${reason} (${ISSUE_URL})`);
  assert.equal(needsPersonToMerge(view, [ciBirth, amendment]), `${reason} (${ISSUE_URL})`);
  for (const disposition of ["blocked-ambiguous", "refused-escalate"]) {
    assert.equal(needsPersonToMerge(view, [{ ...atHead, step: "sweep.disposed", acted: true, disposition }]), reason);
  }
  for (const latch of [
    { dispatch_cause_escalated: "catalog-unreadable" }, { progress_escalated_key: "fix-progress" },
    { fix_claim_decline_escalated: "fix-claim" }, { fix_dispatch_failed_escalated: true },
  ]) {
    assert.equal(needsPersonToMerge(view, [{ ...atHead, step: "sweep.disposed", ...latch }]), reason);
  }

  const reviewQueueHold: OpenPrView["reviewQueueHold"] = {
    kind: "changes-requested", headSha: view.headSha,
    holds: [{ login: "operator", reviewId: 1, commitId: view.headSha, submittedAt: "" }],
  };
  assert.equal(needsPersonToMerge({ ...view, reviewQueueHold }, [ciBirth]),
    "a CHANGES_REQUESTED review from operator stands at this head");
  assert.equal(needsPersonToMerge(view, [ciBirth]), undefined, "removing the review hold leaves only the cleared CI escalation");
});

test("W1-T15194 criterion 4: the sole review slot goes to the older PR once its CI red has cleared", () => {
  const older = pr();
  const newer = pr(102, "2026-11-28T11:00:00Z");
  const needsPerson = needsPersonPredicate([escalationBirth(older, "ci")]);
  const { spawning } = selectReviewAdmissions([newer, older], DEFAULT_SWEEP_POLICY, NOW, undefined, 1, 0,
    needsPerson, undefined, false);
  assert.deepEqual(spawning.map(({ prNumber }) => prNumber), [older.prNumber]);
});
