import assert from "node:assert/strict";
import { test } from "node:test";
import { needsMachineJudgement } from "#src/lib/machine-filing-judge.js";
import { loadPlanFromYaml, machineFilingAdmissionViolations, type Task } from "#src/lib/plan.js";
import { machineAuthorVerifyViolation, taskRulingPin } from "#src/lib/task-linter.js";

function staleRecord(): Task {
  const task = loadPlanFromYaml(`- id: W1-T90001
  title: Report the refusal
  repo: remudero
  type: implement
  verify: auto
  risk: low
  status: queued
  attempts: 0
  depends_on: []
  author_class: machine
  origin: session-draft:refusal
  files: [src/lib/task-linter.ts]
  acceptance:
    - claim: Reports the refusal
      proof: 'unit test: reports the refusal'
`, "plan/tasks.d/W1-T90001-refusal.yaml").tasks[0]!;
  task.risk_ruling = {
    verdict: "low", action: "proceed", confidence: 0.9,
    reasons: ["Narrow scope"], judged_at: "2026-12-01T00:00:00.000Z", pin: taskRulingPin(task),
  };
  assert.equal(machineAuthorVerifyViolation(task), undefined);
  assert.ok(task.acceptance);
  task.acceptance[0]!.claim = "Reports the refusal and remedy";
  assert.notEqual(task.risk_ruling.pin, taskRulingPin(task));
  return task;
}

test("W1-T14349 criterion 1: stale refusal names both edits and the admission boundary", () => {
  const refusal = machineAuthorVerifyViolation(staleRecord());
  assert.ok(refusal);
  assert.match(refusal.message, /in the same change set set verify: human and delete the risk_ruling block/);
  assert.match(refusal.message, /machine-filing judge rules again after merge/);
  assert.match(refusal.message, /Never recompute the pin/);
  assert.match(refusal.message, /machine-filing-admission can still refuse the repark/);
  assert.match(refusal.message, /only where that check admits a parked record/);
  assert.match(refusal.message, /If isParkedMachineProposal does not recognise its origin, take it to the operator/);
});

test("W1-T14349 criterion 2: stale-pin-still-blocks at verify auto", () => {
  const task = staleRecord();
  assert.equal(task.verify, "auto");
  const refusal = machineAuthorVerifyViolation(task);
  assert.ok(refusal);
  assert.equal(refusal.check, "machine-author-verify");
  assert.equal(refusal.severity, "block");
});

test("W1-T14349 criterion 3: the two edits repark the record for machine judgement", () => {
  const task = staleRecord();
  task.verify = "human";
  delete task.risk_ruling;
  assert.equal(machineAuthorVerifyViolation(task), undefined);
  assert.equal(needsMachineJudgement(task), true);
  const plan = { tasks: [task], byId: new Map([[task.id, task]]) };
  const context = { plan, releasedIds: new Set<string>(), pathExists: () => true };
  assert.deepEqual(machineFilingAdmissionViolations(task, context), []);
  const unrecognised = { ...task, origin: "architect" };
  assert.match(machineFilingAdmissionViolations(unrecognised, context).join("; "), /verify:human — not auto-runnable/);
});
