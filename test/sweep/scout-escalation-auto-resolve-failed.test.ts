import assert from "node:assert/strict";
import test from "node:test";
import { ESCALATION_AUTO_RESOLVE_FAILED_STEP, runStaleEscalationRejudge, type StaleEscalationRejudgeCandidate } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const candidate: StaleEscalationRejudgeCandidate = {
  issueUrl: "https://github.com/example/ops/issues/41",
  escalation: {
    class: "BLOCKED",
    taskId: "W1-T41",
    runId: "W1-T41-2",
    headSha: "b".repeat(40),
    headDedup: "independent",
    summary: "W1-T41: a filed proof already passes at the merge base, so branch run-W1-T41-2 cannot open a PR",
    detail: "The branch is kept on origin.",
    options: [{ label: "amend-proof", detail: "amend the proof in a plan-only PR" }],
    recommendation: "amend-proof",
  },
  ageMs: 7 * 60 * 60 * 1000,
  referentStateNow: "referent state unavailable",
  siblingSummaries: [],
  stateKey: "observed-state",
};

const proposal = {
  step: "pr.open_stale_proof_amendment",
  task_id: candidate.escalation.taskId,
  run_id: candidate.escalation.runId,
  head_sha: candidate.escalation.headSha,
  branch: "run-W1-T41-2",
  proof: "unit test: the refused proof",
  proposed_proof: "unit test: the verified replacement",
};

const rejudgeDeps = {
  runId: "SWEEP",
  judge: async () => ({ decision: "deliver" as const, reason: "referent state unavailable" }),
  demote: () => assert.fail("the proof refusal must stay on needs-human"),
};

test("W1-T20258: escalation.auto_resolve_failed no longer recurs", async (t) => {
  const ledger = writeLedger([{ ...proposal, head_sha: "a".repeat(40) }], { scope: t });
  const repeatedRefusal = {
    ...candidate,
    issueUrl: "https://github.com/example/ops/issues/42",
    stateKey: "another-state",
    escalation: {
      ...candidate.escalation,
      taskId: "W1-T42",
      runId: "W1-T42-2",
      summary: "W1-T42: PR open was refused twice in a row on the same proof `unit test: the refused proof`",
    },
  };
  const attempts: string[] = [];
  const result = await runStaleEscalationRejudge([candidate, repeatedRefusal], {
    ...rejudgeDeps,
    ledgerPath: ledger.path,
    triage: { mode: "act", autoResolve: async (item) => {
      attempts.push(item.issueUrl);
      throw new Error("auto-resolve declined; retain needs-human");
    } },
  });
  assert.deepEqual(attempts, []);
  assert.deepEqual(result.results.map((item) => item.outcome), ["left-needs-human", "left-needs-human"]);
  const rows = readLedgerLines(ledger.path);
  assert.deepEqual(rows.filter((row) => row.step === "escalation.triaged").map((row) => row.triage_outcome), ["deliver", "deliver"]);
  assert.ok(!rows.some((row) => row.step === ESCALATION_AUTO_RESOLVE_FAILED_STEP));
});

test("W1-T20258: the symptom is still recorded when its failure occurs", async (t) => {
  const ledger = writeLedger([], { scope: t, rotations: [{ at: "2026-12-30T00:00:00.000Z", rows: [proposal], gz: true }] });
  const attempts: string[] = [];
  await runStaleEscalationRejudge([candidate], {
    ...rejudgeDeps,
    ledgerPath: ledger.path,
    triage: { mode: "act", autoResolve: async (_item, action) => {
      attempts.push(action);
      throw new Error("GitHub refused the amendment handoff");
    } },
  });
  assert.deepEqual(attempts, ["plan_amendment_pr"]);
  const failures = readLedgerLines(ledger.path).filter((row) => row.step === ESCALATION_AUTO_RESOLVE_FAILED_STEP);
  assert.deepEqual(failures.map(({ issue_url, task_id, state_key, triage_action, reason }) =>
    ({ issue_url, task_id, state_key, triage_action, reason })), [{
    issue_url: candidate.issueUrl, task_id: candidate.escalation.taskId, state_key: candidate.stateKey,
    triage_action: "plan_amendment_pr", reason: "Error: GitHub refused the amendment handoff",
  }]);
});
