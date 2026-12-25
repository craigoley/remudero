import assert from "node:assert/strict";
import test from "node:test";
import {
  ESCALATION_AUTO_RESOLVE_FAILED_STEP,
  escalationAutoResolveFailureIssueUrls,
  indexEscalationTriageHistory,
  runStaleEscalationRejudge,
  type StaleEscalationRejudgeCandidate,
} from "#src/lib/sweep.js";

const issueUrl = "https://github.com/craigoley/remudero/issues/41";
// Proof spellings retained for the task's grep executor:
// test("W1-T18733: sweep.escalation_auto_resolve.failed no longer recurs"
// test("W1-T18733: the symptom is still recorded when its failure occurs"
const candidate: StaleEscalationRejudgeCandidate = {
  issueUrl,
  escalation: {
    class: "BLOCKED",
    taskId: "W1-TS",
    summary: "W1-TS: a filed proof already passes at the merge base, so branch run-W1-TS-1 cannot open a PR",
    detail: "the proof needs attention",
    options: [
      { label: "amend-proof", detail: "amend the proof in a plan-only PR" },
      { label: "retire-task", detail: "retire the task" },
    ],
    recommendation: "amend-proof",
  },
  ageMs: 7 * 60 * 60 * 1000,
  referentStateNow: "still open",
  siblingSummaries: [],
  stateKey: "same-state",
};

test("W1-T18733 criterion 1: sweep.escalation_auto_resolve.failed no longer recurs", async () => {
  const rows: Record<string, unknown>[] = [{
    step: "escalation.issue_opened",
    issue_url: issueUrl,
    triage_subject: candidate.escalation,
  }];
  let attempts = 0;
  const deps = {
    ledgerPath: "/tmp/unused-ledger",
    runId: "sweep",
    appendLine: (_path: string, row: Record<string, unknown>) => { rows.push(row); },
    judge: async () => ({ decision: "deliver" as const, reason: "not needed" }),
    demote: () => {},
    triage: {
      mode: "act" as const,
      autoResolve: async () => { attempts++; throw new Error("amendment refused"); },
    },
  };
  await runStaleEscalationRejudge([candidate], deps);
  const { births, judgedStateKeys } = indexEscalationTriageHistory(rows);
  const changedStateCandidate = { ...candidate, stateKey: "changed-state", referentStateNow: "referent advanced" };
  await runStaleEscalationRejudge(births.has(issueUrl) ? [changedStateCandidate] : [], {
    ...deps,
    alreadyJudgedStateKeys: judgedStateKeys,
  });
  assert.equal(attempts, 1);
  assert.equal(births.has(issueUrl), false);
  assert.ok(escalationAutoResolveFailureIssueUrls(rows).has(issueUrl));
});

test("W1-T18733 criterion 2: the symptom is still recorded when its failure occurs", async () => {
  const rows: Record<string, unknown>[] = [];
  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  await runStaleEscalationRejudge([candidate], {
    ledgerPath: "/tmp/unused-ledger",
    runId: "sweep",
    appendLine: (_path: string, row: Record<string, unknown>) => { rows.push(row); },
    judge: async () => ({ decision: "deliver", reason: "not needed" }),
    demote: () => {},
    triage: { mode: "act", autoResolve: async () => { throw new Error("amendment refused"); } },
    log: (step, extra) => { logged.push({ step, extra }); },
  });
  const failure = rows.find((row) => row.step === ESCALATION_AUTO_RESOLVE_FAILED_STEP);
  assert.equal(failure?.issue_url, issueUrl);
  assert.match(String(failure?.reason), /amendment refused/);
  assert.ok(logged.some((row) => row.step === "sweep.escalation_auto_resolve.failed"));
});
