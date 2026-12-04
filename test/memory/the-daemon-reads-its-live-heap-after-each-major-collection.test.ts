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
  type LiveSetReading, type MeasuredMajorGc, type ObservedMajorGc,
} from "#src/lib/daemon-memory-census.js";

const quietIo = {
  procStatus: () => "VmRSS:\t1 kB\n",
  cgroupMemoryEvents: () => "",
  yieldTurn: async () => {},
};

/** A profiler fake: each `take` hands over the measured collections queued since the last one. */
function sizesFake() {
  const queued: MeasuredMajorGc[] = [];
  let stopped = 0;
  return { queued, stops: () => stopped, source: () => ({ take: () => queued.splice(0), stop: () => { stopped++; } }) };
}

test("major-gc live set criterion 1: each major collection replaces the live set, and the row names its basis and age", async () => {
  let fire: ((majors: ObservedMajorGc[]) => void) | undefined;
  let observing = true;
  const sizes = sizesFake();
  const live = createMajorGcLiveSet({
    observe: (onMajors) => { fire = onMajors; return () => { observing = false; }; },
    afterSizes: sizes.source,
  });
  assert.equal(live.read(), undefined, "no collection observed yet");
  sizes.queued.push({ bytes: 1_500_000_000, durationMs: 30 });
  fire!([{ endAtMs: 1_000_000, durationMs: 30.05 }]);
  assert.deepEqual(live.read(), { bytes: 1_500_000_000, atMs: 1_000_000, basis: "major-gc" });
  // Two collections in one batch: each pairs with its own size, in order, and the newest stands.
  sizes.queued.push({ bytes: 2_100_000_000, durationMs: 12 }, { bytes: 2_200_000_000, durationMs: 40 });
  fire!([{ endAtMs: 4_599_000, durationMs: 12.1 }, { endAtMs: 4_600_000, durationMs: 39.9 }]);
  assert.deepEqual(live.read(), { bytes: 2_200_000_000, atMs: 4_600_000, basis: "major-gc" }, "the newest, at its own size");
  // Round 2 (2026-12-04): V8 finished a second collection before the first one's batch arrived. The profiler already
  // holds both sizes; the first batch pairs with the first size only, and the second waits for its own end time.
  sizes.queued.push({ bytes: 2_300_000_000, durationMs: 20 }, { bytes: 2_400_000_000, durationMs: 55 });
  fire!([{ endAtMs: 5_000_000, durationMs: 20.02 }]);
  assert.deepEqual(live.read(), { bytes: 2_300_000_000, atMs: 5_000_000, basis: "major-gc" }, "never the later collection's size");
  fire!([{ endAtMs: 5_000_500, durationMs: 55.04 }]);
  assert.deepEqual(live.read(), { bytes: 2_400_000_000, atMs: 5_000_500, basis: "major-gc" }, "the waiting size pairs with its own end");
  // A collection observed before the profiler started has no size: it is dropped, and the next one pairs with its own.
  sizes.queued.push({ bytes: 2_500_000_000, durationMs: 9 });
  fire!([{ endAtMs: 5_001_000, durationMs: 70 }, { endAtMs: 5_002_000, durationMs: 9.01 }]);
  assert.deepEqual(live.read(), { bytes: 2_500_000_000, atMs: 5_002_000, basis: "major-gc" });
  // Timings that disagree are two different collections: nothing is written, and the next batch realigns.
  sizes.queued.push({ bytes: 9_999, durationMs: 200 });
  fire!([{ endAtMs: 5_003_000, durationMs: 15 }]);
  assert.equal(live.read()!.bytes, 2_500_000_000, "a misaligned pair writes nothing");
  sizes.queued.push({ bytes: 2_600_000_000, durationMs: 33 });
  fire!([{ endAtMs: 5_004_000, durationMs: 33.4 }]);
  assert.deepEqual(live.read(), { bytes: 2_600_000_000, atMs: 5_004_000, basis: "major-gc" });
  const row = await sampleDaemonMemoryCensus([], { liveSet: live.read }, { ...quietIo, clock: fixedClock(5_009_000) });
  assert.equal(row.live_after_gc_bytes, 2_600_000_000);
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
  const realMajor = createMajorGcLiveSet();
  const ends: number[] = [];
  const stopEnds = observeMajorGc((batch) => { ends.push(...batch.map((m) => m.endAtMs)); });
  try {
    // A pair whose two timings disagree past the share is dropped by design and realigns at the next collection, so a
    // loaded runner may need a second reclaim before the observer holds a reading. Each reclaim gets a fresh reclaimer:
    // a reused one may pace a reclaim that freed nothing.
    let first = 0;
    let reclaims = 0;
    while (realMajor.read() === undefined && reclaims < 5) {
      reclaims++;
      first = ends.length;
      const reclaimer = createDaemonSlackReclaimer({ collect: gc, log: (record) => void realKeeper.keep(record) });
      const record = reclaimer.reclaim();
      assert.equal(record.outcome, "reclaimed", `positive control: the real reclaim ran (${record.reason ?? ""})`);
      for (let i = 0; i < 400 && ends.length === first; i++) await new Promise((r) => setTimeout(r, 5));
      assert.ok(ends.length > first, `positive control: the reclaim's collection was observed (reclaim ${reclaims})`);
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    }
    assert.ok(realMajor.read(), `positive control: the observer paired a collection within ${reclaims} reclaim(s)`);
    const reclaimedAt = realKeeper.read()!.atMs;
    // The reclaim's own collection ended before the reclaim stamped its reading, and is never stamped later than it.
    assert.ok(ends[first]! <= reclaimedAt, `the reclaim's collection (${ends[first]}) is not newer than its reading (${reclaimedAt})`);
    // A busy runner may collect again on its own while the test waits: that collection is newer, and it rightly wins.
    const independent = ends.slice(first).some((end) => end > reclaimedAt);
    assert.equal(newestLiveSet(realKeeper.read, realMajor.read)()?.basis, independent ? "major-gc" : undefined, "the reclaim's reading stands over its own collection");
  } finally {
    stopEnds();
    realMajor.stop();
  }
});

test("major-gc live set criterion 3: the census starts the observer, writes its reading, and stops it with the census", async () => {
  let fire: ((majors: ObservedMajorGc[]) => void) | undefined;
  let stops = 0;
  const sizes = sizesFake();
  const timers: Array<() => void> = [];
  const rows: Array<Record<string, unknown>> = [];
  const stop = startDaemonMemoryCensus({
    holders: () => [],
    log: (_step, row) => { rows.push(row); },
    io: { ...quietIo, clock: fixedClock(50) },
    liveSet: () => ({ bytes: 10, atMs: 1 }),
    majorGcLiveSet: () => createMajorGcLiveSet({
      observe: (onMajors) => { fire = onMajors; return () => { stops++; }; }, afterSizes: sizes.source,
    }),
    setTimer: (fn) => { timers.push(fn); return {}; },
    clearTimer: () => {},
  });
  sizes.queued.push({ bytes: 20, durationMs: 3 });
  fire!([{ endAtMs: 40, durationMs: 3 }]);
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
  // The real observer and the real profiler, each recorded as it reports, so the reading can be checked against both.
  const observed: ObservedMajorGc[] = [];
  const measured: MeasuredMajorGc[] = [];
  const live = createMajorGcLiveSet({
    observe: (onMajors) => observeMajorGc((majors) => {
      observed.push(...majors);
      onMajors(majors);
    }),
    afterSizes: () => {
      const real = majorGcAfterSizes();
      return { take: () => { const taken = real.take(); measured.push(...taken); return taken; }, stop: real.stop };
    },
  });
  const held: object[] = [];
  try {
    const before = Date.now();
    gc();
    for (let i = 0; i < 100_000; i++) held.push({ i });
    gc();
    for (let i = 0; i < 50 && observed.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(observed.length >= 2, "both forced full collections were observed as major ones");
    assert.ok(measured.length >= observed.length && measured.every((m) => m.bytes > 0), `measured: ${JSON.stringify(measured)}`);
    assert.ok(observed.every((m) => m.endAtMs >= before - 5 && m.endAtMs <= Date.now() + 5), "each is stamped with the epoch time it ended");
    const reading = live.read();
    assert.ok(reading && reading.basis === "major-gc", "the default reader paired a collection");
    // The reading is the newest observed collection, at the size the profiler measured for that same collection: the
    // k-th observed is the k-th measured.
    assert.equal(reading.atMs, observed.at(-1)!.endAtMs, "the newest observed collection stands");
    assert.equal(reading.bytes, measured[observed.length - 1]!.bytes, `its bytes are that collection's own size`);
  } finally {
    live.stop();
    held.length = 0;
  }
});
