import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  deriveAnalyticsSnapshotFromCheckpointedLedger,
  readAnalyticsCheckpoint,
  writeAnalyticsCheckpoint,
  type AnalyticsCheckpoint,
} from "#src/lib/analytics-route.js";
import { fixedClock } from "#src/lib/clock.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const ts = "2026-12-19T12:00:00.000Z";
const clock = fixedClock(Date.parse(ts));

function row(runId: string, step: string, fields: Record<string, unknown> = {}) {
  return { ts, run_id: runId, task_id: "W1-T1", step, ...fields };
}

async function checkpointFor(t: TestContext, rows: ReturnType<typeof row>[]) {
  const ledger = writeLedger(rows, { scope: t });
  const { checkpoint } = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);

  async function resume(tail: ReturnType<typeof row>[] = []) {
    writeAnalyticsCheckpoint(ledger.dir, checkpoint);
    const saved = readAnalyticsCheckpoint(ledger.dir);
    assert.ok(saved);
    ledger.append(tail);
    const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock, undefined, saved);
    return { saved, resumed };
  }

  return { checkpoint, resume };
}

function outcome(snapshot: AnalyticsCheckpoint["snapshot"]) {
  const dimension = snapshot.dimensions.find(({ key }) => key === "outcome");
  assert.ok(dimension);
  return {
    denominator: dimension.denominator,
    buckets: Object.fromEntries(dimension.buckets.map(({ key, count, denominator }) => [key, { count, denominator }])),
  };
}

test("W1-T18267 criterion 2: a checkpoint carrying the flag on every terminal resumes and keeps each flag", async (t) => {
  const { resume } = await checkpointFor(t, [
    row("early", "run.start"),
    row("early", "verdict", { verdict: "failed", success: false, worker_assigned: false }),
    row("assigned", "run.start"),
    row("assigned", "worker.assignment"),
    row("assigned", "verdict", { verdict: "merged", success: true }),
  ]);
  const { saved, resumed } = await resume();
  assert.equal(resumed.scan?.mode, "resume");
  const expected = [
    ["early", { verdict: "failed", success: false, endedBeforeWorker: true }],
    ["assigned", { verdict: "merged", success: true, endedBeforeWorker: false }],
  ];
  assert.deepEqual(saved.state.breakdowns.terminals, expected);
  assert.deepEqual(resumed.checkpoint.state.breakdowns.terminals, expected);
});

test("W1-T18267 criterion 3: a resumed flagged checkpoint keeps its ended-before-worker and failure bucket counts", async (t) => {
  const { resume } = await checkpointFor(t, [
    row("early", "run.start"),
    row("early", "verdict", { verdict: "failed", success: false, worker_assigned: false }),
    row("terminal-only", "verdict", { verdict: "failed", success: false, worker_assigned: false }),
    row("assigned", "run.start"),
    row("assigned", "worker.assignment"),
  ]);
  const { resumed } = await resume([row("assigned", "verdict", { verdict: "failed", success: false })]);
  assert.equal(resumed.scan?.mode, "resume");
  assert.deepEqual(outcome(resumed.snapshot), {
    denominator: 1,
    buckets: {
      failure: { count: 1, denominator: 1 },
      "ended-before-worker": { count: 2, denominator: 1 },
    },
  });
});

test("W1-T18267 criterion 1: a checkpoint predating the ended-before-worker flag rescans in full and sets the flag from its rows", async (t) => {
  const { checkpoint, resume } = await checkpointFor(t, [
    row("early", "run.start"),
    row("early", "verdict", { verdict: "failed", success: false, worker_assigned: false }),
    row("assigned", "run.start"),
    row("assigned", "worker.assignment"),
    row("assigned", "verdict", { verdict: "failed", success: false }),
  ]);
  checkpoint.state.breakdowns.terminals = [
    ["early", { verdict: "failed", success: false }],
    ["assigned", { verdict: "failed", success: false }],
  ];
  const { saved, resumed } = await resume();
  assert.deepEqual(saved.state.breakdowns.terminals, checkpoint.state.breakdowns.terminals);
  assert.equal(resumed.scan?.mode, "full");
  assert.equal(resumed.scan?.reason, "checkpoint-predates-ended-before-worker");
  assert.deepEqual(resumed.checkpoint.state.breakdowns.terminals, [
    ["early", { verdict: "failed", success: false, endedBeforeWorker: true }],
    ["assigned", { verdict: "failed", success: false, endedBeforeWorker: false }],
  ]);
  assert.deepEqual(outcome(resumed.snapshot), {
    denominator: 1,
    buckets: {
      failure: { count: 1, denominator: 1 },
      "ended-before-worker": { count: 1, denominator: 1 },
    },
  });
});

test("a checkpoint run that assigned a worker keeps its success or failure outcome", async (t) => {
  const { resume } = await checkpointFor(t, [
    row("success", "run.start"),
    row("success", "worker.assignment"),
    row("success", "verdict", { verdict: "already_satisfied", success: true }),
    row("failure", "run.start"),
    row("failure", "worker.assignment"),
  ]);
  const { resumed } = await resume([row("failure", "verdict", { verdict: "blocked_transient", success: false })]);
  assert.equal(resumed.scan?.mode, "resume");
  assert.deepEqual(resumed.checkpoint.state.breakdowns.terminals, [
    ["success", { verdict: "already_satisfied", success: true, endedBeforeWorker: false }],
    ["failure", { verdict: "blocked_transient", success: false, endedBeforeWorker: false }],
  ]);
  assert.deepEqual(outcome(resumed.snapshot), {
    denominator: 2,
    buckets: {
      success: { count: 1, denominator: 2 },
      failure: { count: 1, denominator: 2 },
    },
  });
});
