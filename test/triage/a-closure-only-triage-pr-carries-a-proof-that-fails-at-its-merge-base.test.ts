import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { feedbackEntryRepoPath, stageFeedbackCapture, stageFeedbackStatus } from "#src/lib/feedback.js";
import { execWhitelistedProof, judgeCriterion, parseAcceptanceBlock, parseWhitelistedProof } from "#src/lib/review.js";
import { COMMIT_BODY_MAX_LINE, triageAcceptanceProof, triageCommitMessage } from "#src/lib/triage.js";

const feedbackId = "fb-alert-craigoley-remudero-code-scanning-17";
const entryPath = feedbackEntryRepoPath(feedbackId);
const decision = { action: "no_task", status: "rejected", detail: "Already answered in the decision record" } as const;

function fixtureRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-triage-closure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function captureEntry(t: TestContext): string {
  const root = fixtureRoot(t);
  stageFeedbackCapture(root, undefined, {
    id: feedbackId,
    raw: "The other report contains this line:\nstatus: rejected",
  });
  stageFeedbackStatus(root, feedbackId, "new");
  return root;
}

function expectDiscriminatingProof(t: TestContext, criterion: { claim: string; proof: string }): void {
  const base = captureEntry(t);
  const head = fixtureRoot(t);
  cpSync(join(base, "plan"), join(head, "plan"), { recursive: true });
  const before = readFileSync(join(base, entryPath), "utf8");
  stageFeedbackStatus(head, feedbackId, decision.status);
  assert.equal(readFileSync(join(head, entryPath), "utf8"), before.replace("\nstatus: new\n", "\nstatus: rejected\n"));

  const verdict = judgeCriterion(criterion, new Set(), undefined, { cwd: head, baseCwd: base, exec: execWhitelistedProof });
  assert.equal(verdict.proof_exec, "executed_pass", verdict.reason);
}

test("triageAcceptanceProof fails at the merge base for a closure-only diff", (t) => {
  const base = captureEntry(t);
  const incidentalMatch = parseWhitelistedProof(`grep: status: rejected in ${entryPath}`);
  assert.ok(incidentalMatch);
  assert.equal(execWhitelistedProof(incidentalMatch, base), "pass");

  const closureProof = parseWhitelistedProof(triageAcceptanceProof(feedbackId, decision.status));
  assert.ok(closureProof);
  assert.equal(execWhitelistedProof(closureProof, base), "fail");
});

test("triageAcceptanceProof passes after the status flip is applied", (t) => {
  expectDiscriminatingProof(t, {
    claim: "The feedback entry is closed",
    proof: triageAcceptanceProof(feedbackId, decision.status),
  });
});

test("a closure-only triage commit message parses to one executable proof", (t) => {
  const message = triageCommitMessage({ decision, feedbackId, taskId: `TRIAGE-${feedbackId}` });
  assert.ok(message.split("\n").slice(1).every((line) => line.length <= COMMIT_BODY_MAX_LINE));
  const criteria = parseAcceptanceBlock(message);
  assert.equal(criteria.length, 1);
  assert.equal(parseWhitelistedProof(criteria[0].proof)?.kind, "grep");
  expectDiscriminatingProof(t, criteria[0]);

  const longId = "console-operator-guidance-generation-store-20261026";
  const longMessage = triageCommitMessage({ decision, feedbackId: longId, taskId: `TRIAGE-${longId}` });
  assert.ok(longMessage.split("\n").slice(1).every((line) => line.length <= COMMIT_BODY_MAX_LINE));
  const longCriteria = parseAcceptanceBlock(longMessage);
  assert.equal(longCriteria.length, 1);
  assert.equal(longCriteria[0].proof, triageAcceptanceProof(longId, decision.status));
  assert.equal(parseWhitelistedProof(longCriteria[0].proof)?.kind, "grep");
});
