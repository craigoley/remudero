import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { lowestMemory, startServeMemoryMonitor, type MemoryHolder, type ServeMemorySample } from "#src/lib/serve-memory.js";
import type { ChildProcessMemory } from "#src/lib/worker-heaps.js";

const MIB = 2 ** 20;
const NOW = Date.UTC(2026, 11, 25, 12, 3, 46);

function reading(freeMiB: number, children: ChildProcessMemory[] = []): ServeMemorySample {
  return {
    rss_bytes: 2_000 * MIB, heap_used_bytes: 800 * MIB, heap_total_bytes: 1_000 * MIB,
    external_bytes: 0, array_buffers_bytes: 0, limit_bytes: 8_000 * MIB,
    free_bytes: freeMiB * MIB, headroom: freeMiB / 8_000, holders: [], child_processes: children,
  };
}

function monitor(samples: ServeMemorySample[], holders: MemoryHolder[] = [], asyncSample = false) {
  const incidents: LedgerLine[] = [];
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const events: string[] = [];
  let tick = (): void => {};
  let sampled = 0;
  let unrefs = 0;
  let clears = 0;
  const intervals: number[] = [];
  const handle = { unref: () => { unrefs += 1; } } as unknown as ReturnType<typeof setInterval>;
  const stop = startServeMemoryMonitor({
    holders: () => holders,
    sample: () => {
      const sample = samples[sampled++];
      assert.ok(sample, "one reading per scheduled sample, with no extra reads");
      return asyncSample ? Promise.resolve(sample) : sample;
    },
    modeOf: () => "serve",
    clock: fixedClock(NOW),
    log: (step, extra) => { rows.push({ step, ...extra }); events.push(step); },
    incident: (line) => { incidents.push(line); events.push(String(line.name)); },
    setInterval: ((fn: () => void, ms: number) => { tick = fn; intervals.push(ms); return handle; }) as never,
    clearInterval: ((timer: typeof handle) => { assert.equal(timer, handle); clears += 1; }) as never,
  });
  return { tick: () => tick(), stop, incidents, rows, events, intervals,
    counts: () => ({ sampled, unrefs, clears }) };
}

test("W1-T20636 attributes deductions to the triggering memory sample", async () => {
  const old = { name: "read-model", pid: 7, rss_bytes: 200 * MIB, peak_rss_bytes: 300 * MIB, swap_bytes: 100 * MIB };
  const healthy = { ...reading(4_000, [old]), boot_head_sha: "a".repeat(40), uptime_s: 180 };
  const dip = { ...reading(1_300, [
    { ...old, rss_bytes: 100 * MIB, swap_bytes: 200 * MIB },
    { name: "new-child", pid: 8, rss_bytes: 300 * MIB, peak_rss_bytes: 500 * MIB, swap_bytes: 0 },
    { name: "status-unread", pid: 9, error: "status unread: ENOENT" },
    { name: "rss-unread", pid: 10, peak_rss_bytes: 600 * MIB, swap_bytes: 25 * MIB },
    { name: "at-peak", pid: 11, rss_bytes: 100 * MIB, peak_rss_bytes: 100 * MIB, swap_bytes: 0 },
  ]), boot_head_sha: "b".repeat(40), uptime_s: 360 };
  const run = monitor([healthy, dip, { ...reading(20), boot_head_sha: "c".repeat(40), uptime_s: 540 }], [], true);
  try {
    run.tick();
    await Promise.resolve();
    assert.equal(run.incidents.length, 0, "the first sample is healthy despite its new peak");
    run.tick();
    await Promise.resolve();
    assert.equal(run.incidents.length, 1);
    assert.deepEqual(run.incidents[0]!.dip_evidence, {
      free_bytes: 1_300 * MIB, limit_bytes: 8_000 * MIB, lowest_bytes: 875 * MIB,
      swap_bytes: 225 * MIB, peak_gap_bytes: 200 * MIB, boot_head_sha: "b".repeat(40), uptime_s: 360,
      child_processes: [
        { name: "read-model", pid: 7, swap_bytes: 200 * MIB, peak_gap_bytes: 0 },
        { name: "new-child", pid: 8, swap_bytes: 0, peak_gap_bytes: 200 * MIB },
        { name: "status-unread", pid: 9 },
        { name: "rss-unread", pid: 10, swap_bytes: 25 * MIB },
        { name: "at-peak", pid: 11, swap_bytes: 0, peak_gap_bytes: 0 },
      ],
    }, "old peaks count as zero, unread deductions are absent, and measured zeros survive");
    assert.equal(run.incidents[0]!.message,
      `serve's container was down to ${875 * MIB} of ${8_000 * MIB} bytes; sampled free=${1_300 * MIB}, child swap=${225 * MIB}, child peak above sample=${200 * MIB}, rss=${2_000 * MIB}`);
    const evidence = JSON.stringify(run.incidents[0]!.dip_evidence);
    run.tick();
    await Promise.resolve();
    assert.equal(run.incidents.length, 1);
    assert.equal(JSON.stringify(run.incidents[0]!.dip_evidence), evidence, "later readings leave the triggering evidence intact");
    assert.deepEqual(run.rows.map((row) => row.boot_head_sha), [healthy.boot_head_sha, dip.boot_head_sha, "c".repeat(40)]);
    assert.equal(run.counts().sampled, 3);
  } finally { run.stop(); }

  const newborn = monitor([{ ...reading(0), uptime_s: 0 }]);
  try {
    newborn.tick();
    assert.deepEqual(newborn.incidents[0]!.dip_evidence, {
      free_bytes: 0, limit_bytes: 8_000 * MIB, lowest_bytes: 0, swap_bytes: 0, peak_gap_bytes: 0,
      uptime_s: 0, child_processes: [],
    }, "zero process age survives and an unavailable revision stays absent");
  } finally { newborn.stop(); }
});

test("W1-T20636 preserves dip verdict and identity and the monitor cadence", () => {
  // Pinned to the monitor at 43053846ae: one eighth, one dip per start, three minutes, relief every sample.
  const holder: MemoryHolder = { name: "analytics", kind: "refreshable", size: () => ({ entries: 1, bytes: 64 }),
    drop: () => { run.events.push("drop"); } };
  const samples = [reading(1_000), reading(999), reading(400), reading(400), reading(4_000), reading(400), reading(400)];
  for (const sample of samples) sample.holders = [{ name: "analytics", kind: "refreshable", entries: 1, bytes: 64 }];
  const run = monitor(samples, [holder]);
  try {
    assert.deepEqual(run.intervals, [180_000]);
    assert.deepEqual(run.counts(), { sampled: 0, unrefs: 1, clears: 0 }, "no immediate sample");
    run.tick();
    assert.equal(run.incidents.length, 0, "exactly one eighth does not dip");
    assert.deepEqual(run.events, ["serve.memory"], "one eighth does not shed refreshable memory");
    run.tick();
    const { dip_evidence, ...identity } = run.incidents[0]!;
    assert.deepEqual(identity, {
      run_id: "INVARIANT-1798200226000-serve-memory-dip", task_id: "INCIDENT", step: "incident.event",
      kind: "invariant", source: "gateway", name: "serve-memory-dip",
      message: `serve's container was down to ${999 * MIB} of ${8_000 * MIB} bytes; sampled free=${999 * MIB}, child swap=0, child peak above sample=0, rss=${2_000 * MIB}`,
      template_id: "invariant.serve-memory-dip", fingerprint: "9d8d81fd1b31a025a7c3820f6a08472d775c762651a9ba1e3201e538fc5fa709",
    });
    assert.deepEqual(dip_evidence, {
      free_bytes: 999 * MIB, limit_bytes: 8_000 * MIB, lowest_bytes: 999 * MIB,
      swap_bytes: 0, peak_gap_bytes: 0, child_processes: [],
    }, "adding evidence preserves the pinned finding identity without inventing age or revision");
    for (let n = 2; n < samples.length; n++) run.tick();
    assert.deepEqual(run.events, [
      "serve.memory", "serve.memory", "serve-memory-dip",
      "serve.memory", "drop", "serve.memory_relieved",
      "serve.memory", "drop", "serve.memory_relieved", "serve-memory-relief", "serve.memory",
      "serve.memory", "drop", "serve.memory_relieved",
      "serve.memory", "drop", "serve.memory_relieved", "serve-memory-relief",
    ], "relief retains its cadence, escalation streak and recovery rearm; dips remain once per start");
    assert.equal(run.counts().sampled, samples.length);
    assert.deepEqual(run.rows.filter((row) => row.step === "serve.memory_relieved").map((row) => [row.holder, row.tier]),
      Array.from({ length: 4 }, () => ["analytics", 2]));
  } finally { run.stop(); }
  assert.deepEqual(run.counts(), { sampled: 7, unrefs: 1, clears: 1 });

  const peaks = new Map<number, number>();
  const child = { name: "read-model", pid: 7, rss_bytes: 100 * MIB, peak_rss_bytes: 300 * MIB, swap_bytes: 50 * MIB };
  const unread = { ...reading(4_000, [child]), free_bytes: null, limit_bytes: null, headroom: null };
  assert.equal(lowestMemory(unread, peaks), undefined);
  assert.deepEqual(lowestMemory(reading(1_000, [child]), peaks), { bytes: 950 * MIB, swapBytes: 50 * MIB, peakGapBytes: 0 },
    "the exported shape is unchanged and even an unread cgroup remembers observed peaks");
  const unknown = monitor([unread, reading(4_000), reading(0)]);
  try {
    unknown.tick();
    unknown.tick();
    assert.equal(unknown.incidents.length, 0, "unknown cgroup memory does not dip");
    unknown.tick();
    assert.equal(unknown.incidents.length, 1, "a new start rearms dip filing");
  } finally { unknown.stop(); }
});
