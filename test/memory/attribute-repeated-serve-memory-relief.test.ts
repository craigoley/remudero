import assert from "node:assert/strict";
import { test } from "node:test";

import type { Clock } from "#src/lib/clock.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { startServeMemoryMonitor, type HolderReading, type MemoryHolder, type ServeMemorySample } from "#src/lib/serve-memory.js";
import type { WorkerHeapReading } from "#src/lib/worker-heaps.js";

const MIB = 2 ** 20;
const START = Date.UTC(2027, 0, 2, 8, 0, 0);
const RELIEF = "serve-memory-relief";

/** One reading of an 8000 MiB container; `analytics` 0 leaves the monitor nothing to drop. */
function reading(freeMiB: number, analytics: number, extra: Partial<ServeMemorySample> = {}, heaps: HolderReading[] = []): ServeMemorySample {
  return {
    rss_bytes: 2_000 * MIB, heap_used_bytes: 800 * MIB, heap_total_bytes: 1_000 * MIB,
    external_bytes: 0, array_buffers_bytes: 0, limit_bytes: 8_000 * MIB, free_bytes: freeMiB * MIB, headroom: freeMiB / 8_000,
    holders: [{ name: "analytics", kind: "refreshable", entries: analytics ? 1 : 0, bytes: analytics }, ...heaps], ...extra,
  };
}

/** Runs every sample through the real monitor; `failing` names the samples (by index) whose drop throws. */
function replay(samples: ServeMemorySample[], failing: number[] = []) {
  const incidents: LedgerLine[] = [];
  const events: string[] = [];
  let tick = (): void => {};
  let sampled = 0;
  let now = START;
  const clock: Clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const holder: MemoryHolder = { name: "analytics", kind: "refreshable", size: () => ({ entries: 1, bytes: 1 }),
    drop: () => { if (failing.includes(sampled - 1)) throw new Error("drop refused"); } };
  const stop = startServeMemoryMonitor({
    holders: () => [holder],
    sample: () => samples[sampled++]!,
    clock,
    log: (step) => { events.push(step); },
    incident: (line) => { incidents.push(line); events.push(String(line.name)); },
    setInterval: ((fn: () => void) => { tick = fn; return { unref: () => {} }; }) as never,
    clearInterval: (() => {}) as never,
  });
  for (let n = 0; n < samples.length; n++) { now = START + n * 180_000; tick(); }
  stop();
  assert.equal(sampled, samples.length, "one reading per scheduled sample, with no extra reads");
  return { incidents, events, relief: incidents.filter((line) => line.name === RELIEF) };
}

const at = (n: number): string => new Date(START + n * 180_000).toISOString();

test("W1-T20756 criterion 1: a repeated relief finding carries every triggering sample and its attempted drops", () => {
  const worker: WorkerHeapReading = { name: "worker-heap:views", kind: "worker-heap", entries: 1, bytes: 300 * MIB, used_bytes: 0 };
  const unread: WorkerHeapReading = { name: "worker-heap:stuck", kind: "worker-heap", entries: 1, bytes: 0, error: "unsized" };
  const first = reading(400, 64, { boot_head_sha: "a".repeat(40), uptime_s: 0, child_processes: [
    { name: "read-model", pid: 7, rss_bytes: 100 * MIB, peak_rss_bytes: 200 * MIB, swap_bytes: 0, heaps: [
      { name: "worker-heap:main", kind: "worker-heap", entries: 1, bytes: 50 * MIB, used_bytes: 40 * MIB }] },
    { name: "unread-child", pid: 8, error: "status unread" },
  ] }, [worker, unread]);
  const run = replay([
    first,
    reading(300, 0), // low, nothing to drop: neither advances nor resets the streak
    reading(200, 128),
    reading(100, 256), // already escalated
    reading(4_000, 512), // recovery
    reading(90, 1_024),
    reading(4_000, 1), // recovery clears a part-built episode
    reading(80, 2_048),
    reading(70, 4_096),
  ], [2]);
  assert.equal(run.relief.length, 2);
  assert.deepEqual(run.relief[0]!.relief_evidence, [
    {
      sampled_at: at(0), free_bytes: 400 * MIB, limit_bytes: 8_000 * MIB, rss_bytes: 2_000 * MIB,
      boot_head_sha: "a".repeat(40), uptime_s: 0,
      worker_heaps: [
        { name: "worker-heap:views", bytes: 300 * MIB, used_bytes: 0 },
        { name: "worker-heap:stuck", bytes: "unavailable", used_bytes: "unavailable", error: "unsized" },
      ],
      child_processes: [
        { name: "read-model", pid: 7, rss_bytes: 100 * MIB, peak_rss_bytes: 200 * MIB, swap_bytes: 0,
          heaps: [{ name: "worker-heap:main", bytes: 50 * MIB, used_bytes: 40 * MIB }] },
        { name: "unread-child", pid: 8, rss_bytes: "unavailable", peak_rss_bytes: "unavailable", swap_bytes: "unavailable",
          heaps: "unavailable", error: "status unread" },
      ],
      attempted_drops: [{ holder: "analytics", tier: 2, estimated_bytes_before_drop: 64 }],
    },
    {
      sampled_at: at(2), free_bytes: 200 * MIB, limit_bytes: 8_000 * MIB, rss_bytes: 2_000 * MIB,
      boot_head_sha: "unavailable", uptime_s: "unavailable", worker_heaps: [], child_processes: "unavailable",
      attempted_drops: [{ holder: "analytics", tier: 2, estimated_bytes_before_drop: 128, drop_error: "drop refused" }],
    },
  ]);
  const second = run.relief[1]!.relief_evidence as Array<{ sampled_at: string }>;
  assert.deepEqual(second.map((record) => record.sampled_at), [at(7), at(8)], "nothing crosses a recovery");
});

test("W1-T20756 criterion 2: recording evidence keeps the relief decisions, escalation, rearm and finding identity", () => {
  const run = replay([reading(400, 64), reading(400, 64), reading(400, 64), reading(4_000, 64), reading(400, 64), reading(400, 64)]);
  // Pinned to the monitor at 874108276e.
  const relieved = ["serve.memory", "serve.memory_relieved"];
  assert.deepEqual(run.events, [
    "serve.memory", "serve-memory-dip", "serve.memory_relieved", ...relieved, RELIEF, ...relieved,
    "serve.memory", ...relieved, ...relieved, RELIEF,
  ]);
  const { relief_evidence, ...identity } = run.relief[0]!;
  assert.equal((relief_evidence as unknown[]).length, 2);
  assert.deepEqual(identity, {
    run_id: `INVARIANT-${START + 180_000}-${RELIEF}`, task_id: "INCIDENT", step: "incident.event",
    kind: "invariant", source: "gateway", name: RELIEF,
    message: `serve relieved memory on 2 consecutive samples; headroom=5% of ${8_000 * MIB} bytes, rss=${2_000 * MIB}; last relief: analytics (64 bytes)`,
    template_id: "invariant.serve-memory-relief", fingerprint: "3893f002e3b09c383d833db7fe9e873847fdd94d981c26a61fa8f4e60091482f",
  });
});

test("W1-T20756 criterion 3: the memory-dip finding keeps its trigger and evidence beside relief evidence", () => {
  const run = replay([reading(1_000, 64), reading(400, 64), reading(400, 64)]);
  assert.deepEqual(run.incidents.map((line) => line.name), ["serve-memory-dip", RELIEF]);
  assert.deepEqual(run.incidents[0]!.dip_evidence, {
    free_bytes: 400 * MIB, limit_bytes: 8_000 * MIB, lowest_bytes: 400 * MIB,
    swap_bytes: 0, peak_gap_bytes: 0, child_processes: [],
  });
  assert.equal(run.incidents[0]!.relief_evidence, undefined);
  assert.equal((run.relief[0]!.relief_evidence as unknown[]).length, 2);
});
