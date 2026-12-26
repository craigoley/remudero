/**
 * W1-T16743 — a run that ended before any worker was assigned (an infrastructure refusal, a restart orphan,
 * a verdict stamped `worker_assigned: false`) is not a completed run: the analytics snapshot's per-run duration
 * list and the console v1 `runs.completed` figure left it in, so its seconds-long "duration" pulled the
 * median down and its count inflated the total. The run is reported as its own count instead.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  deriveAnalyticsSnapshot,
  deriveAnalyticsSnapshotFromCheckpointedLedger,
  type AnalyticsCheckpoint,
} from "#src/lib/analytics-route.js";
import { fixedClock } from "#src/lib/clock.js";

const NOW = "2026-12-01T00:10:00.000Z";

/** R1 assigned a worker and ran 60 s; R2 ended 2 s in, before any worker, and says so on its verdict. */
const CORPUS: Array<Record<string, unknown>> = [
  { ts: "2026-12-01T00:00:00.000Z", task_id: "W1-T1", run_id: "R1", step: "run.start" },
  { ts: "2026-12-01T00:00:01.000Z", task_id: "W1-T1", run_id: "R1", step: "worker.assignment" },
  { ts: "2026-12-01T00:01:00.000Z", task_id: "W1-T1", run_id: "R1", step: "verdict", verdict: "merged" },
  { ts: "2026-12-01T00:02:00.000Z", task_id: "W1-T2", run_id: "R2", step: "run.start" },
  {
    ts: "2026-12-01T00:02:02.000Z", task_id: "W1-T2", run_id: "R2", step: "verdict",
    verdict: "blocked_toolchain", worker_assigned: false, last_stage: "none", last_step: "run.start",
  },
];

function runsCompleted(snapshot: ReturnType<typeof deriveAnalyticsSnapshot>): unknown {
  return snapshot.consoleV1.metrics.find((metric) => metric.key === "runs.completed")?.value;
}

test("W1-T16743 criterion 1: the analytics snapshot leaves a run that ended before worker assignment out of its durations", () => {
  const snapshot = deriveAnalyticsSnapshot(CORPUS, NOW);
  assert.deepEqual(snapshot.taskDurationsMs.map((entry) => entry.runId), ["R1"], "only the run that assigned a worker is timed");
  assert.equal(snapshot.endedBeforeWorkerAssignmentCount, 1, "the run left out is reported as its own count");
  assert.equal(snapshot.noTerminalTaskCount, 0, "it is not folded into the no-terminal bucket either");
});

test("W1-T16743 criterion 2: the console runs-completed figure leaves out a run that ended before worker assignment", () => {
  const snapshot = deriveAnalyticsSnapshot(CORPUS, NOW);
  assert.equal(runsCompleted(snapshot), 1);
  const durationP50 = snapshot.consoleV1.metrics.find((metric) => metric.key === "duration.p50.ms")?.value;
  assert.equal(durationP50, 60_000, "the two-second refusal no longer drags the median");
});

test("W1-T16743 criterion 3: a run that assigned a worker keeps its duration entry in the snapshot", () => {
  const snapshot = deriveAnalyticsSnapshot(CORPUS.filter((row) => row.run_id === "R1"), NOW);
  assert.deepEqual(snapshot.taskDurationsMs, [{ runId: "R1", taskId: "W1-T1", durationMs: 60_000 }]);
  assert.equal(runsCompleted(snapshot), 1);
  assert.equal(snapshot.endedBeforeWorkerAssignmentCount, undefined, "no run ended early, so no such count is reported");
});

test("W1-T16743 criterion 4: a legacy checkpoint with bare verdict timestamps restores with every duration unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-analytics-legacy-verdicts-"));
  try {
    const clock = fixedClock(Date.parse(NOW));
    const rows = CORPUS.filter((row) => row.run_id === "R1");
    writeFileSync(join(dir, "ledger.ndjson"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    const first = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock);
    const prior = JSON.parse(JSON.stringify(first.checkpoint)) as AnalyticsCheckpoint;
    // Spell the checkpoint the way it was written before the flag existed: every verdict entry a bare timestamp.
    prior.state.verdictsByRun = prior.state.verdictsByRun.map(([runId, value]) => [runId, typeof value === "number" ? value : value.ts]);
    assert.deepEqual(prior.state.verdictsByRun, [["R1", Date.parse("2026-12-01T00:01:00.000Z")]], "positive control: bare timestamps");

    appendFileSync(join(dir, "ledger.ndjson"), `${JSON.stringify({ ts: "2026-12-01T00:05:00.000Z", task_id: "W1-T3", run_id: "R3", step: "run.start" })}\n`);
    const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, prior);
    assert.equal(resumed.scan?.mode, "resume", `the legacy checkpoint is resumed (refused: ${resumed.scan?.reason})`);
    assert.deepEqual(resumed.snapshot.taskDurationsMs, first.snapshot.taskDurationsMs, "every duration is unchanged");
    assert.equal(resumed.snapshot.noTerminalTaskCount, 1, "the run started after the checkpoint is still counted as no-terminal");
    assert.equal(resumed.snapshot.endedBeforeWorkerAssignmentCount, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T16743 criterion 1: a checkpoint round-trips the ended-before-worker flag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-analytics-flag-roundtrip-"));
  try {
    const clock = fixedClock(Date.parse(NOW));
    writeFileSync(join(dir, "ledger.ndjson"), `${CORPUS.map((row) => JSON.stringify(row)).join("\n")}\n`);
    const first = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock);
    const prior = JSON.parse(JSON.stringify(first.checkpoint)) as AnalyticsCheckpoint;
    appendFileSync(join(dir, "ledger.ndjson"), `${JSON.stringify({ ts: "2026-12-01T00:05:00.000Z", task_id: "W1-T3", run_id: "R3", step: "run.start" })}\n`);
    const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, prior);
    assert.equal(resumed.scan?.mode, "resume");
    assert.deepEqual(resumed.snapshot.taskDurationsMs.map((entry) => entry.runId), ["R1"]);
    assert.equal(resumed.snapshot.endedBeforeWorkerAssignmentCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
