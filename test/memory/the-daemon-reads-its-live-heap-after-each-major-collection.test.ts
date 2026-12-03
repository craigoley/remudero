// The daemon's memory census reads its live set after each major collection V8 runs on its own. On 2026-12-03 every core
// boot measured `live_after_gc_bytes` once, at its first slack reclaim, and then only aged it: one boot held 1.45 GiB
// for 105 minutes while its post-GC heap floors rose about 0.9 GiB/h, so the census could never see the growth.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { fixedClock } from "#src/lib/clock.js";
import { createDaemonSlackReclaimer } from "#src/lib/daemon-memory-policy.js";
import {
  createLiveSetKeeper, createMajorGcLiveSet, majorGcAfterSizes, newestLiveSet, observeMajorGc, sampleDaemonMemoryCensus, startDaemonMemoryCensus,
  type LiveSetReading,
} from "#src/lib/daemon-memory-census.js";

const quietIo = {
  procStatus: () => "VmRSS:\t1 kB\n",
  cgroupMemoryEvents: () => "",
  yieldTurn: async () => {},
};

/** A profiler fake: each `take` hands over the post-collection sizes queued since the last one. */
function sizesFake() {
  const queued: number[] = [];
  let stopped = 0;
  return { queued, stops: () => stopped, source: () => ({ take: () => queued.splice(0), stop: () => { stopped++; } }) };
}

test("major-gc live set criterion 1: each major collection replaces the live set, and the row names its basis and age", async () => {
  let fire: ((ends: number[]) => void) | undefined;
  let observing = true;
  const sizes = sizesFake();
  const live = createMajorGcLiveSet({
    observe: (onMajors) => { fire = onMajors; return () => { observing = false; }; },
    afterSizes: sizes.source,
    heapUsed: () => { throw new Error("a collection the profiler measured is never re-read"); },
  });
  assert.equal(live.read(), undefined, "no collection observed yet");
  sizes.queued.push(1_500_000_000);
  fire!([1_000_000]);
  assert.deepEqual(live.read(), { bytes: 1_500_000_000, atMs: 1_000_000, basis: "major-gc" });
  // Two major collections delivered in one batch: each replaces the reading in turn, with its own size and end time.
  const seen: Array<LiveSetReading | undefined> = [];
  sizes.queued.push(2_100_000_000, 2_200_000_000);
  fire!([4_599_000, 4_600_000]);
  seen.push(live.read());
  assert.deepEqual(seen[0], { bytes: 2_200_000_000, atMs: 4_600_000, basis: "major-gc" }, "the newest of the batch stands, at its own size");
  // A batch the profiler missed part of: the newest collection pairs with the newest size; an unmeasured newest reads the heap.
  sizes.queued.push(2_300_000_000);
  fire!([5_000_000, 5_000_500]);
  assert.deepEqual(live.read(), { bytes: 2_300_000_000, atMs: 5_000_500, basis: "major-gc" });
  const reread = createMajorGcLiveSet({ observe: (onMajors) => { fire = onMajors; return () => {}; }, afterSizes: sizesFake().source, heapUsed: () => 7 });
  fire!([9]);
  assert.deepEqual(reread.read(), { bytes: 7, atMs: 9, basis: "major-gc" }, "with no profiler size it reads the heap");
  const row = await sampleDaemonMemoryCensus([], { liveSet: live.read }, { ...quietIo, clock: fixedClock(5_005_500) });
  assert.equal(row.live_after_gc_bytes, 2_300_000_000);
  assert.equal(row.live_after_gc_age_ms, 5000);
  assert.equal(row.live_after_gc_basis, "major-gc");
  live.stop();
  assert.equal(observing, false);
  assert.equal(sizes.stops(), 1);
});

test("major-gc live set criterion 2: the newer of the reclaim's reading and the major collection's is the one written", async () => {
  // A reclaim's own forced collection ends before the reclaim reads its live set: that collection never displaces it.
  const keeper = createLiveSetKeeper(fixedClock(1_000));
  keeper.keep({ outcome: "reclaimed", heap_used_after_bytes: 1_450_000_000 });
  let major: LiveSetReading | undefined = { bytes: 1_450_100_000, atMs: 999.4, basis: "major-gc" };
  const read = newestLiveSet(keeper.read, () => major);
  assert.deepEqual(read(), { bytes: 1_450_000_000, atMs: 1_000 }, "the reclaim's own collection leaves the reclaim's reading");
  major = { bytes: 1_450_100_000, atMs: 1_000, basis: "major-gc" };
  assert.equal(read()!.bytes, 1_450_000_000, "a tie keeps the reclaim's reading");
  // An independent collection after the reclaim is newer and wins; a later reclaim wins back.
  major = { bytes: 2_000_000_000, atMs: 2_000, basis: "major-gc" };
  assert.deepEqual(read(), major);
  const later = createLiveSetKeeper(fixedClock(3_000));
  later.keep({ outcome: "reclaimed", heap_used_after_bytes: 1_900_000_000 });
  const both = newestLiveSet(later.read, () => major);
  assert.deepEqual(both(), { bytes: 1_900_000_000, atMs: 3_000 });
  const row = await sampleDaemonMemoryCensus([], { liveSet: both }, { ...quietIo, clock: fixedClock(3_000) });
  assert.equal(row.live_after_gc_basis, "slack-reclaim", "a reading with no basis is the reclaimer's");
  assert.equal(newestLiveSet()(), undefined);
  // The real reclaimer and the real observer together: the reclaim's forced collection, observed, keeps the reclaim's row.
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const realKeeper = createLiveSetKeeper();
  const reclaimer = createDaemonSlackReclaimer({ collect: gc, log: (record) => void realKeeper.keep(record) });
  const realMajor = createMajorGcLiveSet();
  const ends: number[] = [];
  const stopEnds = observeMajorGc((batch) => { ends.push(...batch); });
  try {
    const record = reclaimer.reclaim();
    assert.equal(record.outcome, "reclaimed", `positive control: the real reclaim ran (${record.reason ?? ""})`);
    for (let i = 0; i < 50 && realMajor.read() === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(realMajor.read(), "positive control: the reclaim's collection was observed");
    const reclaimedAt = realKeeper.read()!.atMs;
    // The reclaim's own collection ended before the reclaim stamped its reading, and is never stamped later than it.
    assert.ok(ends.length > 0 && ends[0]! <= reclaimedAt, `the reclaim's collection (${ends[0]}) is not newer than its reading (${reclaimedAt})`);
    // A busy runner may collect again on its own while the test waits: that collection is newer, and it rightly wins.
    const independent = ends.some((end) => end > reclaimedAt);
    assert.equal(newestLiveSet(realKeeper.read, realMajor.read)()?.basis, independent ? "major-gc" : undefined, "the reclaim's reading stands over its own collection");
  } finally {
    stopEnds();
    realMajor.stop();
  }
});

test("major-gc live set criterion 3: the census starts the observer, writes its reading, and stops it with the census", async () => {
  let fire: ((ends: number[]) => void) | undefined;
  let stops = 0;
  const timers: Array<() => void> = [];
  const rows: Array<Record<string, unknown>> = [];
  const stop = startDaemonMemoryCensus({
    holders: () => [],
    log: (_step, row) => { rows.push(row); },
    io: { ...quietIo, clock: fixedClock(50) },
    liveSet: () => ({ bytes: 10, atMs: 1 }),
    majorGcLiveSet: () => createMajorGcLiveSet({
      observe: (onMajors) => { fire = onMajors; return () => { stops++; }; }, afterSizes: sizesFake().source, heapUsed: () => 20,
    }),
    setTimer: (fn) => { timers.push(fn); return {}; },
    clearTimer: () => {},
  });
  fire!([40]);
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
  const batches: number[][] = [];
  const stop = observeMajorGc((ends) => { batches.push(ends); });
  const live = createMajorGcLiveSet();
  const profiler = majorGcAfterSizes();
  try {
    const before = Date.now();
    gc();
    gc();
    const sizes = profiler.take();
    assert.ok(sizes.length >= 2 && sizes.every((n) => n > 0), `the profiler measured both collections: ${sizes.join(",")}`);
    for (let i = 0; i < 50 && (batches.length === 0 || live.read() === undefined); i++) await new Promise((r) => setTimeout(r, 5));
    const ends = batches.flat();
    assert.ok(ends.length >= 2, "both forced full collections were observed as major ones");
    assert.ok(ends.every((t) => t >= before - 5 && t <= Date.now() + 5), "each is stamped with the epoch time it ended");
    const reading = live.read();
    assert.ok(reading && reading.bytes > 0 && reading.basis === "major-gc", "the default reader took the size after it");
  } finally {
    stop();
    live.stop();
    profiler.stop();
  }
});
