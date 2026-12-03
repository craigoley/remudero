// The daemon's memory census reads its live set after each major collection V8 runs on its own. On 2026-12-03 every core
// boot measured `live_after_gc_bytes` once, at its first slack reclaim, and then only aged it: one boot held 1.45 GiB
// for 105 minutes while its post-GC heap floors rose about 0.9 GiB/h, so the census could never see the growth.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import {
  createMajorGcLiveSet, newestLiveSet, observeMajorGc, sampleDaemonMemoryCensus, startDaemonMemoryCensus,
  type LiveSetReading,
} from "#src/lib/daemon-memory-census.js";

const quietIo = {
  procStatus: () => "VmRSS:\t1 kB\n",
  cgroupMemoryEvents: () => "",
  yieldTurn: async () => {},
};

test("major-gc live set criterion 1: each major collection replaces the live set, and the row names its basis and age", async () => {
  let onMajor: (() => void) | undefined;
  let stopped = false;
  let heap = 1_500_000_000;
  const at = { ms: 1_000_000 };
  const clock = clockFromMillisFn(() => at.ms);
  const live = createMajorGcLiveSet({
    observe: (fire) => { onMajor = fire; return () => { stopped = true; }; },
    heapUsed: () => heap,
    clock,
  });
  assert.equal(live.read(), undefined, "no collection observed yet");
  onMajor!();
  assert.deepEqual(live.read(), { bytes: 1_500_000_000, atMs: 1_000_000, basis: "major-gc" });
  heap = 2_200_000_000;
  at.ms += 3_600_000;
  onMajor!();
  assert.deepEqual(live.read(), { bytes: 2_200_000_000, atMs: 4_600_000, basis: "major-gc" }, "the live set moves with each collection");
  at.ms += 5000;
  const row = await sampleDaemonMemoryCensus([], { liveSet: live.read }, { ...quietIo, clock });
  assert.equal(row.live_after_gc_bytes, 2_200_000_000);
  assert.equal(row.live_after_gc_age_ms, 5000);
  assert.equal(row.live_after_gc_basis, "major-gc");
  live.stop();
  assert.equal(stopped, true);
});

test("major-gc live set criterion 2: the newer of the reclaim's reading and the major collection's is the one written", async () => {
  let reclaim: LiveSetReading | undefined = { bytes: 1_450_000_000, atMs: 100 };
  let major: LiveSetReading | undefined;
  const read = newestLiveSet(() => reclaim, () => major);
  assert.deepEqual(read(), reclaim, "only the reclaim has measured");
  major = { bytes: 2_000_000_000, atMs: 200, basis: "major-gc" };
  assert.deepEqual(read(), major, "a later major collection wins over an aging reclaim reading");
  reclaim = { bytes: 1_900_000_000, atMs: 300 };
  assert.deepEqual(read(), reclaim, "a later reclaim wins back");
  const row = await sampleDaemonMemoryCensus([], { liveSet: read }, { ...quietIo, clock: fixedClock(300) });
  assert.equal(row.live_after_gc_basis, "slack-reclaim", "a reading with no basis is the reclaimer's");
  assert.equal(newestLiveSet()(), undefined);
});

test("major-gc live set criterion 3: the census starts the observer, writes its reading, and stops it with the census", async () => {
  let onMajor: (() => void) | undefined;
  let stops = 0;
  const timers: Array<() => void> = [];
  const rows: Array<Record<string, unknown>> = [];
  const stop = startDaemonMemoryCensus({
    holders: () => [],
    log: (_step, row) => { rows.push(row); },
    io: { ...quietIo, clock: fixedClock(50) },
    liveSet: () => ({ bytes: 10, atMs: 1 }),
    majorGcLiveSet: () => createMajorGcLiveSet({
      observe: (fire) => { onMajor = fire; return () => { stops++; }; }, heapUsed: () => 20, clock: fixedClock(40),
    }),
    setTimer: (fn) => { timers.push(fn); return {}; },
    clearTimer: () => {},
  });
  onMajor!();
  timers.shift()!();
  for (let i = 0; i < 20 && rows.length === 0; i++) await new Promise((r) => setImmediate(r));
  assert.equal(rows[0]!.live_after_gc_bytes, 20);
  assert.equal(rows[0]!.live_after_gc_basis, "major-gc");
  stop();
  assert.equal(stops, 1);
});

test("major-gc live set criterion 4: the real observer fires on a major collection, and the real reader reads the heap after it", async () => {
  // A test may force a collection (the live daemon never does): expose gc for this process only.
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  let majors = 0;
  const stop = observeMajorGc(() => { majors++; });
  const live = createMajorGcLiveSet();
  try {
    gc();
    for (let i = 0; i < 50 && (majors === 0 || live.read() === undefined); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(majors > 0, "the forced full collection was observed as a major one");
    const reading = live.read();
    assert.ok(reading && reading.bytes > 0 && reading.basis === "major-gc", "the default reader read the heap in use after it");
  } finally {
    stop();
    live.stop();
  }
});
