import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deriveAnalyticsSnapshot,
  deriveAnalyticsSnapshotFromCheckpointedLedger,
  readAnalyticsCheckpoint,
  writeAnalyticsCheckpoint,
} from "#src/lib/analytics-route.js";
import { fixedClock } from "#src/lib/clock.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const ts = "2026-12-19T12:00:00.000Z";
const clock = fixedClock(Date.parse(ts));

function row(run_id: string, step: string, fields: Record<string, unknown>) {
  return { ts, run_id, task_id: "W1-T1", step, ...fields };
}

function assignment(runId: string, id: string, provider: string, model: string) {
  return row(runId, "worker.assignment", { worker_assignment: { id, selected: { provider, model } } });
}

const implement = row("implement-run", "implement.step_up", { from: "sonnet", to: "opus" });
const fix = row("fix-run", "fix.step_up", { from: "sonnet", to: "opus" });
const opus = assignment("implement-run", "opus", "claude", "claude-opus-4-6");
const sol = assignment("fix-run", "sol", "codex", "gpt-5.6-sol");

test("W1-T14475 criterion 1: the first later assignment in the same run serves the step-up across checkpoints", async (t) => {
  const prefix = [
    assignment("fix-run", "earlier", "claude", "sonnet"),
    implement,
    opus,
    fix,
    assignment("other-run", "unrelated", "claude", "sonnet"),
  ];
  const ledger = writeLedger(prefix, { scope: t });
  const first = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);
  writeAnalyticsCheckpoint(ledger.dir, first.checkpoint);
  const saved = readAnalyticsCheckpoint(ledger.dir);
  assert.ok(saved);

  ledger.append([sol, assignment("fix-run", "later", "claude", "claude-opus-4-6")]);
  const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock, undefined, saved);
  assert.equal(resumed.scan?.mode, "resume");
  assert.deepEqual(resumed.snapshot.routingTelemetry.stepUps.byServedArm, [
    { step: "fix.step_up", provider: "codex", model: "gpt-5.6-sol", count: 1 },
    { step: "implement.step_up", provider: "claude", model: "claude-opus-4-6", count: 1 },
  ]);

  delete saved.state.routingTelemetry.pendingStepUps;
  delete saved.state.routingTelemetry.servedStepUps;
  const rebuilt = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock, undefined, saved);
  assert.equal(rebuilt.scan?.reason, "checkpoint-predates-step-up-attribution");
  assert.deepEqual(rebuilt.snapshot.routingTelemetry.stepUps, resumed.snapshot.routingTelemetry.stepUps);
});

test("W1-T14475 criterion 2: step-ups without a later assignment are counted as unserved", () => {
  const snapshot = deriveAnalyticsSnapshot([
    opus,
    implement,
    row("another-run", "implement.step_up", { to: "opus" }),
    { step: "fix.step_up", to: "opus" },
    sol,
  ], ts);

  assert.deepEqual(snapshot.routingTelemetry.stepUps.byServedArm, [
    { step: "fix.step_up", provider: "unserved", model: null, count: 1 },
    { step: "implement.step_up", provider: "unserved", model: null, count: 2 },
  ]);
});

test("W1-T14475 criterion 3: served arms preserve step and mount target totals", () => {
  const { total, byStep, byTargetModel, byServedArm } = deriveAnalyticsSnapshot([
    implement, implement, opus, fix, sol,
    row("another-run", "fix.step_up", {}),
  ], ts).routingTelemetry.stepUps;

  assert.equal(total, 4);
  assert.deepEqual(byStep, [
    { step: "fix.step_up", count: 2 },
    { step: "implement.step_up", count: 2 },
  ]);
  assert.deepEqual(byTargetModel, [
    { model: "opus", count: 3 },
    { model: "unreported", count: 1 },
  ]);
  for (const { step, count } of byStep) {
    assert.equal(byServedArm.filter((arm) => arm.step === step).reduce((sum, arm) => sum + arm.count, 0), count);
  }
});
