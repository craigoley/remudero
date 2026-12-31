import assert from "node:assert/strict";
import { test } from "node:test";

import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const policy = { ...DEFAULT_SWEEP_POLICY, repeatDispositionBound: 2 };
const target: OpenPrView = {
  prNumber: 25186,
  prUrl: "https://github.com/acme/widgets/pull/25186",
  taskId: "W1-T19825",
  reviewState: "success",
  checksState: "green",
  unmetCriteria: [],
  priorStrikes: 0,
  lastActivityAt: new Date().toISOString(),
  headSha: "dfac5d94196f48d7480a3089363e4541e838bf19",
  autoMergeArmed: true,
};

function sweepDeps(ledgerPath: string, runId: string): SweepDeps {
  return {
    ledgerPath,
    runId,
    arm: () => {},
    close: () => {},
    dispatchFix: async () => { assert.fail("the armed PR must not dispatch a fix"); },
    escalate: () => {},
    log: (step, extra) => appendLedger(ledgerPath, { run_id: runId, task_id: "SWEEP", step, ...extra }),
  };
}

async function interruptBeforeCheckpoint(path: string): Promise<void> {
  await runSweep([target], sweepDeps(path, "first-poll"), policy);
  await assert.rejects(runSweep([target], {
    ...sweepDeps(path, "interrupted"),
    appendLine: (ledgerPath, row) => {
      if (row.step === "sweep.disposed") throw new Error("interrupted before disposition checkpoint");
      appendLedger(ledgerPath, row);
    },
  }, policy), /interrupted before disposition checkpoint/);
}

test("W1-T19825: sweep.repeat_escalated no longer recurs", async (scope) => {
  const { path } = writeLedger([], { scope });
  await interruptBeforeCheckpoint(path);

  const beforeRestart = readLedgerLines(path);
  assert.equal(beforeRestart.filter(row => row.step === "sweep.repeat_escalated").length, 1);
  assert.equal(beforeRestart.some(row => row.repeat_escalated === true), false);

  await runSweep([target], sweepDeps(path, "restarted"), policy);
  const afterRestart = readLedgerLines(path);
  assert.equal(afterRestart.filter(row => row.step === "sweep.repeat_escalated").length, 1);
  const checkpoint = afterRestart.findLast(row => row.step === "sweep.disposed");
  assert.equal(checkpoint?.repeat_streak, 3);
  assert.equal(checkpoint?.repeat_escalated, true);
});

test("W1-T19825: the pending escalation survives rotation before restart", async (scope) => {
  const { path } = writeLedger([], { scope });
  await interruptBeforeCheckpoint(path);
  assert.equal(rotateLedger(path, { ceilingBytes: 1, smoothingWindowMs: 0 }).rotated, true);

  await runSweep([target], sweepDeps(path, "restarted-after-rotation"), policy);
  const rows = readLedgerLines(path);
  assert.equal(rows.filter(row => row.step === "sweep.repeat_escalated" &&
    row.run_id === "restarted-after-rotation").length, 0);
  assert.equal(rows.findLast(row => row.step === "sweep.disposed")?.repeat_escalated, true);
});

test("W1-T19825: the symptom is still recorded when its failure occurs", async (scope) => {
  const { path } = writeLedger([], { scope });
  await runSweep([target], sweepDeps(path, "first-poll"), policy);
  await runSweep([target], sweepDeps(path, "original-trip"), policy);

  const moved = { ...target, headSha: "a".repeat(40) };
  await runSweep([moved], sweepDeps(path, "new-head-poll"), policy);
  assert.equal(readLedgerLines(path).filter(row => row.step === "sweep.repeat_escalated").length, 1);
  await runSweep([moved], sweepDeps(path, "new-head-trip"), policy);
  const events = readLedgerLines(path).filter(row => row.step === "sweep.repeat_escalated");
  assert.deepEqual(events.map(row => [row.pr_number, row.head_sha, row.disposition, row.streak]), [
    [target.prNumber, target.headSha, "mergeable", 2],
    [moved.prNumber, moved.headSha, "mergeable", 2],
  ]);
});
