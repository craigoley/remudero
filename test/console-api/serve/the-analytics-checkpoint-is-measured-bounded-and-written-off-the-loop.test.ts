import assert from "node:assert/strict";
import fs, { readFileSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import {
  createAnalyticsSnapshotCache,
  deriveAnalyticsSnapshotFromLedger,
  deriveAnalyticsSnapshotFromCheckpointedLedger,
  endAnalyticsWorkers,
  readAnalyticsCheckpoint,
  writeAnalyticsCheckpoint,
} from "#src/lib/analytics-route.js";
import { fixedClock } from "#src/lib/clock.js";
import { ledgerRowsForSync } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const clock = fixedClock(Date.now());
const CHECKPOINT = ".analytics-console-v1.checkpoint.json";
const old = new Date(clock.now() - 90 * 86_400_000).toISOString();
const row = (id: string, step: string, fields: Record<string, unknown> = {}) => ({
  ts: clock.iso(), run_id: id, task_id: "W1-T1", step, ...fields,
});
const start = (id: string, ts = clock.iso()) => row(id, "run.start", { ts, source: "queue-dispatch", lane: "fleet", type: "implement" });
const assignment = (id: string, ts = clock.iso()) => row(id, "worker.assignment", {
  ts,
  worker_assignment: { id, selected: { provider: "claude", model: "opus" }, requested: { model: "opus" } },
});
const terminal = (id: string, ts = clock.iso()) => row(id, "verdict", {
  ts, selection_assignment_id: id, verdict: "merged", success: true, model: "opus", provider: "claude",
  worker_duration_ms: 1000, tokens: { input: 10, output: 2 }, total_cost_usd: 0.01,
});
type Receipt = { task_id: string; step: string; bytes: number; duration_ms: number; collections: Record<string, number>; thread_id: number };
const receipts = (dir: string): Receipt[] => {
  const read = ledgerRowsForSync(dir, { steps: ["analytics.checkpoint_written"] }, { refuseIncomplete: true });
  assert.equal(read.ok, true, "the union includes every readable rotation and the live ledger");
  return read.rows as Receipt[];
};
const published = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(published);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.getOwnPropertyNames(value)
    .map((key) => [key, published((value as Record<string, unknown>)[key])]));
};

test("W1-T11977 criterion 1: each successful checkpoint records its byte size, elapsed milliseconds and collection counts", async (t) => {
  const ledger = writeLedger([start("one"), assignment("one"), terminal("one"), start("pending")], { scope: t });
  const { checkpoint } = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);
  const sync = fs.fsyncSync;
  let syncs = 0;
  t.mock.method(fs, "fsyncSync", (fd: number) => { sync(fd); syncs += 1; });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (let write = 1; write <= 2; write += 1) {
    writeAnalyticsCheckpoint(ledger.dir, checkpoint);
    const rows = receipts(ledger.dir);
    assert.equal(rows.length, write);
    const receipt = rows.at(-1)!;
    assert.equal(receipt.task_id, "SERVE");
    assert.equal(receipt.bytes, statSync(join(ledger.dir, CHECKPOINT)).size);
    assert.ok(receipt.bytes > 0);
    assert.ok(Number.isFinite(receipt.duration_ms) && receipt.duration_ms > 0);
    assert.equal(receipt.collections["state.startsByRun"], 2);
    assert.equal(receipt.collections["state.routingTelemetry.assignmentsById"], 1);
    assert.equal(receipt.collections["state.routingTelemetry.terminalsByAssignmentId"], 1);
    assert.equal(receipt.collections["state.history.days"], 1);
    assert.equal(receipt.collections["state.history.assigned"], 1);
    assert.equal(receipt.collections["state.breakdowns.starts"], 2);
    assert.equal(receipt.collections["tail"], checkpoint.tail.length);
    assert.equal(receipt.thread_id, 0);
    assert.equal(syncs, write * 2, "checkpoint and boot projection were synced");
  }
  const before = readFileSync(join(ledger.dir, CHECKPOINT), "utf8");
  t.mock.method(fs, "fsyncSync", () => { throw new Error("checkpoint sync failed"); });
  syncBuiltinESMExports();
  writeAnalyticsCheckpoint(ledger.dir, checkpoint);
  assert.equal(receipts(ledger.dir).length, 2, "a failed write has no success receipt");
  assert.equal(readFileSync(join(ledger.dir, CHECKPOINT), "utf8"), before);
  assert.ok(readAnalyticsCheckpoint(ledger.dir));
});

test("W1-T11977 criterion 2: a measured, synced checkpoint stays off serve's main thread under a 500 ms CPU bound", async (t) => {
  const rows = Array.from({ length: 12_000 }, (_, index) => {
    const id = `run-${index}`;
    return [start(id), assignment(id), terminal(id)];
  }).flat();
  const ledger = writeLedger(rows, { scope: t });
  const events: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const cache = createAnalyticsSnapshotCache({
    stateDir: ledger.dir, offThread: true, schedule: () => ({ unref() {}, cancel() {} }),
    log: (step, fields) => events.push({ step, fields: fields ?? {} }),
  });
  t.after(async () => { cache.stop(); await endAnalyticsWorkers(); });
  const sync = t.mock.method(fs, "fsyncSync");
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const before = process.threadCpuUsage();
  await cache.refresh();
  const spent = process.threadCpuUsage(before);
  const cpuMs = (spent.user + spent.system) / 1000;
  const saved = receipts(ledger.dir);
  assert.equal(saved.length, 1, `the real worker completed a checkpoint write: ${JSON.stringify(events)}`);
  assert.ok(saved[0]!.thread_id > 0, "the write's producer is the analytics worker");
  assert.ok(saved[0]!.bytes > 1_000_000, "positive control: the checkpoint is large");
  assert.equal(sync.mock.callCount(), 0, "no fsync ran on serve's thread");
  assert.equal(cache.current().taskDurationsMs.length, 12_000);
  assert.ok(cpuMs < 500, `main-thread CPU ${cpuMs} ms bounds every synchronous step`);
  t.diagnostic(`checkpoint bytes=${saved[0]!.bytes}, write_ms=${saved[0]!.duration_ms}, main_thread_cpu_ms=${cpuMs}`);
});

test("W1-T11977 criterion 3: old terminal joins are folded into days and totals while recent and unfinished joins survive", async (t) => {
  const rows = Array.from({ length: 100 }, (_, index) => {
    const id = `old-${index}`;
    return [start(id, old), assignment(id, old), terminal(id, old)];
  }).flat();
  const ledger = writeLedger([
    ...rows, start("pending", old), assignment("pending", old),
    row("pending", "worker.attempt", { ts: old, selection_assignment_id: "pending", success: true }),
    start("recent"), assignment("recent"), terminal("recent"),
    start("early", old), row("early", "verdict", { ts: old, verdict: "blocked_toolchain", success: false, worker_assigned: false }),
    assignment("call", old), row("call", "worker.attempt", {
      ts: old, selection_assignment_id: "call", success: true, model: "opus", served_model: "opus",
      billing_mode: "api", total_cost_usd: 0.21, tokens: { input: 5, output: 1 }, worker_duration_ms: 5,
    }),
  ], { scope: t });
  const { checkpoint, snapshot } = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);
  const state = checkpoint.state;
  assert.deepEqual(state.startsByRun.map(([id]) => id), ["pending", "recent"]);
  assert.deepEqual(state.verdictsByRun.map(([id]) => id), ["recent"]);
  assert.deepEqual(state.history.starts.map(([id]) => id), ["pending", "recent"]);
  assert.deepEqual(state.history.assigned, ["pending", "recent"]);
  assert.deepEqual(state.breakdowns.starts, ["pending", "recent"]);
  assert.deepEqual(state.breakdowns.terminals.map(([id]) => id), ["recent"]);
  for (const entries of [state.routingTelemetry.taskTypesByRun, state.routingTelemetry.assignmentsById]) {
    assert.deepEqual(entries.map(([id]) => id), ["pending", "recent"]);
  }
  assert.deepEqual(state.routingTelemetry.terminalsByAssignmentId.map(([id]) => id), ["recent"]);
  assert.deepEqual(state.routingTelemetry.attemptsByAssignmentId?.map(([id]) => id), ["pending"]);
  assert.equal(state.routingTelemetry.folded?.assignments, 101);
  assert.equal(state.routingTelemetry.folded?.ability.length, 2, "identical observations fold to one tally per role");
  assert.equal(state.history.days.length, 2, "day buckets stay intact");
  assert.equal(state.history.days.flatMap(([, bucket]) => bucket.completedTasks ?? []).length, 100);
  assert.equal(snapshot.taskDurationsMs.length, 101, "all-time published durations survive folding");
  assert.equal(snapshot.endedBeforeWorkerAssignmentCount, 1);
  assert.deepEqual(published(snapshot), published(await deriveAnalyticsSnapshotFromLedger(ledger.dir, clock)));
});

test("W1-T11977 criterion 4: a bounded checkpoint resumes to every field of an independent full ledger rescan", async (t) => {
  const ledger = writeLedger([
    start("pending", old), assignment("pending", old),
    start("old", old), assignment("old", old), terminal("old", old),
    start("early", old), row("early", "verdict", { ts: old, verdict: "blocked_toolchain", success: false, worker_assigned: false }),
    start("attempted", old), assignment("attempted", old),
    row("attempted", "worker.attempt", { ts: old, selection_assignment_id: "attempted", success: false, model: "opus" }),
    row("attempted", "verdict", { ts: old, verdict: "failed", success: false }),
    start("recent"), assignment("recent"), terminal("recent"),
  ], { scope: t });
  const { checkpoint } = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);
  assert.deepEqual(checkpoint.state.startsByRun.map(([id]) => id), ["pending", "recent"]);
  assert.deepEqual(checkpoint.state.routingTelemetry.assignmentsById.map(([id]) => id), ["pending", "recent"]);
  writeAnalyticsCheckpoint(ledger.dir, checkpoint);
  const saved = readAnalyticsCheckpoint(ledger.dir);
  assert.ok(saved);
  assert.equal(saved.state.history.days.flatMap(([, bucket]) => bucket.completedTasks ?? []).length, 2);
  ledger.append([terminal("pending"), start("next"), assignment("next"), terminal("next")]);
  const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock, undefined, saved);
  const full = await deriveAnalyticsSnapshotFromLedger(ledger.dir, clock);
  assert.equal(resumed.scan?.mode, "resume");
  assert.deepEqual(published(resumed.snapshot), published(full));
  assert.deepEqual(resumed.snapshot.taskDurationsMs.map((entry) => entry.runId), ["pending", "old", "attempted", "recent", "next"]);
  const later = fixedClock(clock.now() + 60 * 86_400_000);
  const boundedAgain = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, later, undefined, resumed.checkpoint);
  assert.equal(boundedAgain.checkpoint.state.startsByRun.length, 0);
  assert.equal(boundedAgain.checkpoint.state.routingTelemetry.assignmentsById.length, 0);
  assert.deepEqual(published(boundedAgain.snapshot), published(await deriveAnalyticsSnapshotFromLedger(ledger.dir, later)));
  const legacy = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, fixedClock(Date.parse(old)));
  delete legacy.checkpoint.state.runSequence;
  delete legacy.checkpoint.state.routingTelemetry.folded;
  for (const [, assignment] of legacy.checkpoint.state.routingTelemetry.assignmentsById) delete assignment.runId;
  const migrated = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock, undefined, legacy.checkpoint);
  assert.equal(migrated.scan?.mode, "full", "old checkpoints cannot identify attempts belonging to unfinished runs");
  assert.equal(migrated.scan?.reason, "checkpoint-predates-bounds");
  assert.deepEqual(published(migrated.snapshot), published(full));
});

test("a bounded checkpoint excludes runs ended before worker assignment from the outcome denominator", async (t) => {
  const ledger = writeLedger([
    start("early", old),
    row("early", "verdict", { ts: old, verdict: "failed", success: false, worker_assigned: false }),
    row("terminal-only", "verdict", { ts: old, verdict: "failed", success: false, worker_assigned: false }),
    start("assigned"), assignment("assigned"),
  ], { scope: t });
  const { checkpoint } = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);
  assert.equal(checkpoint.state.breakdowns.foldedOutcomes?.["ended-before-worker"], 2);
  assert.deepEqual(checkpoint.state.breakdowns.terminals, []);
  writeAnalyticsCheckpoint(ledger.dir, checkpoint);
  const saved = readAnalyticsCheckpoint(ledger.dir);
  assert.ok(saved);
  ledger.append([row("assigned", "verdict", { verdict: "failed", success: false })]);
  const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock, undefined, saved);
  assert.equal(resumed.scan?.mode, "resume");
  const outcome = resumed.snapshot.dimensions.find(({ key }) => key === "outcome");
  assert.ok(outcome);
  assert.equal(outcome.denominator, 1);
  assert.deepEqual(outcome.buckets.map(({ key, count, denominator }) => ({ key, count, denominator })), [
    { key: "failure", count: 1, denominator: 1 },
    { key: "ended-before-worker", count: 2, denominator: 1 },
  ]);
  assert.deepEqual(resumed.snapshot.drilldowns.filter(({ dimension }) => dimension === "outcome"),
    outcome.buckets.map((bucket) => ({ ...bucket, dimension: "outcome" })));
  const full = await deriveAnalyticsSnapshotFromLedger(ledger.dir, clock);
  assert.deepEqual(published(resumed.snapshot), published(full));
});

test("bounded outcome buckets keep full-scan ordering and stay observed with only pre-worker endings", async (t) => {
  for (const mixed of [false, true]) {
    await t.test(mixed ? "mixed outcomes" : "only pre-worker endings", async (t) => {
      const ledger = writeLedger([
        start("early", old),
        row("early", "verdict", { ts: old, verdict: "failed", success: false, worker_assigned: false }),
        ...(mixed ? [start("pending"), row("unknown", "verdict")] : []),
      ], { scope: t });
      const { checkpoint } = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);
      assert.equal(checkpoint.state.breakdowns.foldedOutcomes?.["ended-before-worker"], 1);
      writeAnalyticsCheckpoint(ledger.dir, checkpoint);
      const saved = readAnalyticsCheckpoint(ledger.dir);
      assert.ok(saved);
      const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock, undefined, saved);
      assert.equal(resumed.scan?.mode, "resume");
      const outcome = resumed.snapshot.dimensions.find(({ key }) => key === "outcome");
      assert.ok(outcome);
      assert.equal(outcome.state, "observed");
      assert.equal(outcome.denominator, mixed ? 2 : 0);
      assert.deepEqual(outcome.buckets.map(({ key }) => key), mixed
        ? ["missing-terminal-receipt", "unknown", "ended-before-worker"] : ["ended-before-worker"]);
      assert.deepEqual(published(resumed.snapshot), published(await deriveAnalyticsSnapshotFromLedger(ledger.dir, clock)));
    });
  }
});
