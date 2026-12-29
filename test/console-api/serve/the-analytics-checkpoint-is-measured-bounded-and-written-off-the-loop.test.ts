import assert from "node:assert/strict";
import fs, { readFileSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import {
  createAnalyticsSnapshotCache,
  deriveAnalyticsSnapshotFromCheckpointedLedger,
  endAnalyticsWorkers,
  readAnalyticsCheckpoint,
  writeAnalyticsCheckpoint,
  type AnalyticsSnapshot,
} from "#src/lib/analytics-route.js";
import { fixedClock } from "#src/lib/clock.js";
import { ledgerRowsForSync } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const clock = fixedClock(Date.parse("2026-12-29T12:00:00.000Z"));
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
type Receipt = { step: string; bytes: number; duration_ms: number; collections: Record<string, number>; thread_id: number };
const receipts = (dir: string): Receipt[] => {
  const read = ledgerRowsForSync(dir, { steps: ["analytics.checkpoint_written"] }, { refuseIncomplete: true });
  assert.equal(read.ok, true, "the union includes every readable rotation and the live ledger");
  return read.rows as Receipt[];
};
const published = (snapshot: AnalyticsSnapshot) => Object.fromEntries(Object.getOwnPropertyNames(snapshot)
  .map((key) => [key, (snapshot as unknown as Record<string, unknown>)[key]]));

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

test("W1-T11977 criterion 3: old terminal run identities are still required by the all-time snapshot", async (t) => {
  const ledger = writeLedger([start("old", old), assignment("old", old), terminal("old", old)], { scope: t });
  const { checkpoint, snapshot } = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);
  assert.deepEqual(snapshot.taskDurationsMs, [{ runId: "old", taskId: "W1-T1", durationMs: 0 }]);
  assert.ok(checkpoint.state.startsByRun.some(([id]) => id === "old"));
  assert.ok(checkpoint.state.verdictsByRun.some(([id]) => id === "old"));
});

test("W1-T11977 criterion 4: checkpoint serialization and resume preserve every published snapshot field", async (t) => {
  const ledger = writeLedger([start("old", old), assignment("old", old), terminal("old", old), start("pending", old), assignment("pending", old)], { scope: t });
  const { checkpoint } = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);
  writeAnalyticsCheckpoint(ledger.dir, checkpoint);
  const saved = readAnalyticsCheckpoint(ledger.dir);
  assert.ok(saved);
  ledger.append([terminal("pending"), start("recent"), assignment("recent"), terminal("recent")]);
  const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock, undefined, saved);
  const full = await deriveAnalyticsSnapshotFromCheckpointedLedger(ledger.dir, clock);
  assert.equal(resumed.scan?.mode, "resume");
  assert.equal(full.scan?.mode, "full");
  assert.deepEqual(published(resumed.snapshot), published(full.snapshot));
  assert.equal(resumed.snapshot.taskDurationsMs.length, 3);
});
