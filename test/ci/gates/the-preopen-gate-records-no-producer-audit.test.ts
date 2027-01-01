import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { preopenGateLedgerFields, runPreopenGate, type GateRun, type PreopenGateOptions } from "#src/lib/preopen-gate.js";

const auditAnswer = async () => ({ audited: true as const, method: "git-grep-v1" as const, durationMs: 0, inputs: [] });

function gateOptions(run: GateRun): PreopenGateOptions & { auditProducers: typeof auditAnswer } {
  return {
    clock: fixedClock(0),
    runGate: async () => run,
    scanProcfsWrites: () => [],
    runPushGate: async () => ({ kind: "skipped", reason: "no remote" }),
    // The old gate calls this option even when its fast runner is injected.
    auditProducers: auditAnswer,
  };
}

test("W1-T19642 criterion 1: the pre-open gate runs no producer audit and its row has no producer_audit field", async () => {
  let auditCalls = 0;
  const options = gateOptions({ exitCode: 0 });
  options.auditProducers = async () => {
    auditCalls++;
    return auditAnswer();
  };
  const result = await runPreopenGate("/nowhere", options);
  assert.equal(result.kind, "pass");
  assert.deepEqual({ auditCalls, recorded: Object.hasOwn(preopenGateLedgerFields(result), "producer_audit") },
    { auditCalls: 0, recorded: false });
});

test("W1-T19642 criterion 2: the gate result and every other row field are unchanged", async () => {
  const pushGate = { outcome: "skipped", durationMs: 0, reason: "no remote" };
  const pushFields = { push_gate: "skipped", push_gate_ms: 0, push_gate_reason: "no remote" };
  const passed = await runPreopenGate("/nowhere", gateOptions({ exitCode: 0 }));
  assert.deepEqual(passed, { kind: "pass", durationMs: 0, pushGate });
  assert.deepEqual(preopenGateLedgerFields(passed), pushFields);

  const failedSteps = ["typecheck"];
  const failedDetail = { typecheck: "error TS2322: Type mismatch" };
  const failed = await runPreopenGate("/nowhere", gateOptions({ exitCode: 1, summary: { failedSteps, failedDetail } }));
  assert.deepEqual(failed, { kind: "fail", failedSteps, failedDetail, durationMs: 0, pushGate });
  assert.deepEqual(preopenGateLedgerFields(failed), { failed_detail: failedDetail, ...pushFields });
});
