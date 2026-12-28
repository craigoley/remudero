import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fixedClock } from "#src/lib/clock.js";
import {
  createMajorGcLiveSet, DAEMON_MEMORY_SAMPLE_MS, DAEMON_MEMORY_STEP, newestLiveSet, startDaemonMemoryCensus,
  type MeasuredMajorGc, type ObservedMajorGc,
} from "#src/lib/daemon-memory-census.js";

function majorGcHarness() {
  let batch!: (majors: ObservedMajorGc[]) => void;
  const measured: MeasuredMajorGc[] = [];
  const stopped: string[] = [];
  const live = createMajorGcLiveSet({
    observe: (onMajors) => { batch = onMajors; return () => { stopped.push("observer"); }; },
    afterSizes: () => ({ take: () => measured.splice(0), stop: () => { stopped.push("profiler"); } }),
  });
  return { batch, measured, stopped, live };
}

function censusHarness() {
  const timers: Array<{ fn: () => void; ms: number; unrefs: number; unref(): void }> = [];
  const cleared: unknown[] = [];
  const rows: Array<{ step: string; row: Record<string, unknown> }> = [];
  let majorStops = 0;
  const stop = startDaemonMemoryCensus({
    holders: () => [],
    log: (step, row) => { rows.push({ step, row }); },
    liveSet: () => ({ bytes: 100, atMs: 900 }),
    io: { clock: fixedClock(1_000), monotonicMs: () => 1_000, procStatus: () => "VmRSS:\t1 kB\n", cgroupMemoryEvents: () => "" },
    majorGcLiveSet: () => ({ read: () => undefined, stop: () => { majorStops++; } }),
    setTimer: (fn, ms) => {
      const timer = { fn, ms, unrefs: 0, unref() { this.unrefs++; } };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { cleared.push(timer); },
  });
  return { timers, cleared, rows, stop, majorStops: () => majorStops };
}

test("W1-T18687 criterion 1: the major-GC batch callback handed to the observe seam is named onMajorGcBatch", () => {
  const { batch, live } = majorGcHarness();
  try {
    assert.equal(batch.name, "onMajorGcBatch");
  } finally {
    live.stop();
  }
});

test("W1-T18687 criterion 2: the census's scheduled timer callback is named censusTick", () => {
  const census = censusHarness();
  try {
    assert.equal(census.timers[0]!.fn.name, "censusTick");
  } finally {
    census.stop();
  }
});

test("W1-T18687 criterion 3: the census's stop closure is named stopCensus", () => {
  const census = censusHarness();
  try {
    assert.equal(census.stop.name, "stopCensus");
  } finally {
    census.stop();
  }
});

test("W1-T18687 criterion 4: the newest-live-set reader is named readNewestLiveSet", () => {
  const older = { bytes: 100, atMs: 1 };
  const newer = { bytes: 200, atMs: 2 };
  const read = newestLiveSet(() => older, () => newer);
  assert.equal(read.name, "readNewestLiveSet");
  assert.equal(read(), newer);
  assert.equal(newestLiveSet()(), undefined);
});

test("W1-T18687 criterion 6: the major-GC live set still pairs each collection with its own size and stops both", () => {
  const { batch, measured, stopped, live } = majorGcHarness();
  try {
    assert.equal(batch.name, "onMajorGcBatch");
    assert.equal(live.read(), undefined);
    measured.push({ bytes: 100, durationMs: 10 }, { bytes: 200, durationMs: 30 });
    batch([{ endAtMs: 1_000, durationMs: 10 }]);
    assert.deepEqual(live.read(), { bytes: 100, atMs: 1_000, basis: "major-gc" });
    batch([{ endAtMs: 2_000, durationMs: 30 }]);
    assert.deepEqual(live.read(), { bytes: 200, atMs: 2_000, basis: "major-gc" });
    measured.push({ bytes: 300, durationMs: 20 }, { bytes: 400, durationMs: 40 });
    batch([{ endAtMs: 3_000, durationMs: 20 }, { endAtMs: 4_000, durationMs: 40 }]);
    assert.deepEqual(live.read(), { bytes: 400, atMs: 4_000, basis: "major-gc" });
  } finally {
    live.stop();
  }
  assert.deepEqual(stopped, ["observer", "profiler"]);
});

test("W1-T18687 criterion 7: the census schedules its next sample after each tick and its stop clears the timer and stops the major-GC live set", async () => {
  const census = censusHarness();
  try {
    assert.equal(census.timers.length, 1);
    assert.equal(census.rows.length, 0);
    for (let tick = 0; tick < 2; tick++) {
      const timer = census.timers[tick]!;
      assert.equal(timer.fn.name, "censusTick");
      assert.equal(timer.ms, DAEMON_MEMORY_SAMPLE_MS);
      assert.equal(timer.unrefs, 1);
      timer.fn();
      assert.equal(census.timers.length, tick + 1, "no next timer until this sample completes");
      await nextTurn();
      assert.equal(census.rows.length, tick + 1);
      assert.equal(census.rows[tick]!.step, DAEMON_MEMORY_STEP);
      assert.equal(census.rows[tick]!.row.live_after_gc_bytes, 100);
      assert.equal(census.timers.length, tick + 2, "each completed tick schedules one next sample");
    }
  } finally {
    census.stop();
  }
  assert.deepEqual(census.cleared, [census.timers[2]]);
  assert.equal(census.majorStops(), 1);
});
