// Each daemon.memory row counts the garbage collections that ended since the previous row, per kind, with their summed
// main-thread pause, and splits out the major ones that ended while the row's own sample ran. On 2026-12-13 the core
// daemon's GC helper threads held most of its CPU, yet how often it collected could only be inferred from
// live_after_gc_age_ms, which the sampler's own walk biases.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import type { LedgerMemoHolderReading } from "#src/lib/ledger-union.js";
import {
  createMajorGcLiveSet, DAEMON_MEMORY_ROW_MAX_BYTES, DAEMON_MEMORY_SAMPLE_FAILED_STEP, DAEMON_MEMORY_STEP, daemonHolderSource, observeMajorGc,
  sampleDaemonMemoryCensus, startDaemonMemoryCensus,
  type DaemonHolderReading, type DaemonMemoryHolder, type MeasuredMajorGc, type ObservedMajorGc,
} from "#src/lib/daemon-memory-census.js";

const quietIo = {
  procStatus: () => "VmRSS:\t1 kB\n",
  cgroupMemoryEvents: () => "",
  yieldTurn: async () => {},
};

/** One collection as the gc observer hands it over: its kind, when it ended (epoch ms) and its duration. */
type Collection = { kind: "major" | "minor" | "incremental" | "weak_callbacks"; endAtMs: number; durationMs: number };

/** A profiler fake: each `take` hands over the measured collections queued since the last one. */
function sizesFake() {
  const queued: MeasuredMajorGc[] = [];
  return { queued, source: () => ({ take: () => queued.splice(0), stop: () => {} }) };
}

/** An observer fake that delivers one batch the way observeMajorGc does: every collection to the second callback, and
 *  the major ones among them to the first. */
function observerFake() {
  let onMajors: ((majors: ObservedMajorGc[]) => void) | undefined;
  let onEach: ((collections: Collection[]) => void) | undefined;
  const observe = (majors: (m: ObservedMajorGc[]) => void, each?: (c: Collection[]) => void): (() => void) => {
    onMajors = majors;
    onEach = each;
    return () => {};
  };
  const deliver = (batch: Collection[]): void => {
    onEach?.(batch);
    const majors = batch.filter((c) => c.kind === "major").map(({ endAtMs, durationMs }) => ({ endAtMs, durationMs }));
    if (majors.length > 0) onMajors?.(majors);
  };
  return { observe, deliver };
}

async function settle(until: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !until(); i++) await new Promise((r) => setImmediate(r));
}

test("W1-T16864 criterion 1: the real gc observer's collections between two rows are counted on the second row", async () => {
  // A test may force a collection (the live daemon never does): expose gc for this process only.
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  let now = 1_800_000_000_000;
  const timers: Array<() => void> = [];
  const rows: Array<{ step: string; row: Record<string, unknown> }> = [];
  // The census's default major-collection reader: the real observer and the real profiler.
  const stop = startDaemonMemoryCensus({
    holders: () => [],
    log: (step, row) => { rows.push({ step, row }); },
    io: { ...quietIo, clock: clockFromMillisFn(() => now) },
    setTimer: (fn) => { timers.push(fn); return {}; },
    clearTimer: () => {},
  });
  const majorsSeen: ObservedMajorGc[] = [];
  const stopSeen = observeMajorGc((majors) => { majorsSeen.push(...majors); });
  try {
    now += 1_000;
    timers.shift()!();
    await settle(() => rows.length === 1);
    assert.equal(rows[0]?.step, DAEMON_MEMORY_STEP);
    const firstWrittenAt = now;
    const forced = 3;
    let churn = 0;
    for (let n = 0; n < forced; n++) {
      // Short-lived objects between the forced collections, so the young generation fills and is scavenged.
      for (let i = 0; i < 400_000; i++) churn += ({ i, s: `row-${i}` }).s.length;
      gc();
    }
    assert.ok(churn > 0);
    await settle(() => majorsSeen.length >= forced);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.ok(majorsSeen.length >= forced, `positive control: the observer saw the ${forced} forced collections (${majorsSeen.length})`);
    now += 2_500;
    timers.shift()!();
    await settle(() => rows.length === 2);
    assert.equal(rows[1]?.step, DAEMON_MEMORY_STEP);
    const counted = rows[1]!.row.gc as Record<string, number> | undefined;
    assert.ok(counted, `the second row carries a gc field: ${JSON.stringify(Object.keys(rows[1]!.row))}`);
    assert.ok(counted.major_count >= forced, `major_count ${counted.major_count} counts the ${forced} forced collections`);
    assert.ok(counted.major_ms > 0, `major_ms ${counted.major_ms}`);
    assert.ok(counted.minor_count > 0, `minor_count ${counted.minor_count} counts the scavenges of the short-lived objects`);
    assert.equal(counted.window_ms, now - firstWrittenAt, "the window is the time since the first row was written");
  } finally {
    stopSeen();
    stop();
  }
});

test("W1-T16864 criterion 2: each row carries exactly the collections that ended since the previous row, per kind, and its own sample's majors", async () => {
  let now = 10_000;
  const clock = clockFromMillisFn(() => now);
  const sizes = sizesFake();
  const observer = observerFake();
  const timers: Array<() => void> = [];
  const rows: Array<{ step: string; row: Record<string, unknown> }> = [];
  let duringSample: Collection[] = [];
  let failNext = false;
  // A holder that the sample reads while collections end: the sample's own share.
  const walkedDuringSample: DaemonMemoryHolder = { name: "memo:terminalUnionScans", kind: "sized-memo", size: () => {
    observer.deliver(duringSample);
    duringSample = [];
    return { entries: 12, bytes: 48_000, basis: "accounted" };
  } };
  const stop = startDaemonMemoryCensus({
    holders: () => {
      if (failNext) {
        // Collections end while the failed sample runs; the sample then fails.
        observer.deliver([{ kind: "minor", endAtMs: now - 5, durationMs: 0.75 }, { kind: "weak_callbacks", endAtMs: now - 4, durationMs: 0.04 }]);
        throw new Error("holder book unreadable");
      }
      return [walkedDuringSample];
    },
    log: (step, row) => { rows.push({ step, row }); },
    io: { ...quietIo, clock },
    majorGcLiveSet: () => createMajorGcLiveSet({ observe: observer.observe, afterSizes: sizes.source }),
    setTimer: (fn) => { timers.push(fn); return {}; },
    clearTimer: () => {},
  });
  const tick = async (at: number): Promise<void> => {
    now = at;
    const before = rows.length;
    timers.shift()!();
    await settle(() => rows.length > before);
  };
  // Before the first row: two majors, five scavenges, one incremental marking step and one weak-callback pass.
  sizes.queued.push({ bytes: 900_000_000, durationMs: 12.34 }, { bytes: 910_000_000, durationMs: 20 });
  observer.deliver([
    { kind: "minor", endAtMs: 11_000, durationMs: 1.12 }, { kind: "minor", endAtMs: 11_100, durationMs: 0.98 },
    { kind: "incremental", endAtMs: 11_150, durationMs: 0.51 }, { kind: "major", endAtMs: 11_200, durationMs: 12.34 },
    { kind: "weak_callbacks", endAtMs: 11_201, durationMs: 0.06 }, { kind: "minor", endAtMs: 12_000, durationMs: 1.4 },
  ]);
  observer.deliver([{ kind: "minor", endAtMs: 13_000, durationMs: 0.7 }, { kind: "minor", endAtMs: 13_500, durationMs: 0.8 }]);
  observer.deliver([{ kind: "major", endAtMs: 14_000, durationMs: 20 }]);
  // While the first row's own sample runs: one major and two scavenges.
  sizes.queued.push({ bytes: 920_000_000, durationMs: 30.05 });
  duringSample = [{ kind: "minor", endAtMs: 190_000, durationMs: 0.9 }, { kind: "major", endAtMs: 190_000, durationMs: 30.05 },
    { kind: "minor", endAtMs: 190_000, durationMs: 0.6 }];
  await tick(190_000);
  assert.equal(rows[0]!.step, DAEMON_MEMORY_STEP);
  assert.deepEqual(rows[0]!.row.gc, {
    window_ms: 180_000, // since the census started
    major_count: 3, major_ms: 62.4,
    minor_count: 7, minor_ms: 6.5,
    incremental_count: 1, incremental_ms: 0.5,
    weak_callbacks_count: 1, weak_callbacks_ms: 0.1,
    sample_major_count: 1, sample_major_ms: 30.1,
  });
  // Between the first row and the next: one scavenge; then a failed sample, during which a scavenge and a weak-callback
  // pass end; then one major before the row after it.
  observer.deliver([{ kind: "minor", endAtMs: 200_000, durationMs: 1.25 }]);
  failNext = true;
  await tick(370_000);
  assert.equal(rows[1]!.step, DAEMON_MEMORY_SAMPLE_FAILED_STEP);
  failNext = false;
  sizes.queued.push({ bytes: 930_000_000, durationMs: 41.26 });
  observer.deliver([{ kind: "major", endAtMs: 400_000, durationMs: 41.26 }]);
  await tick(550_000);
  assert.equal(rows[2]!.step, DAEMON_MEMORY_STEP);
  assert.deepEqual(rows[2]!.row.gc, {
    window_ms: 360_000, // since the first row was written: the failed sample reset nothing
    major_count: 1, major_ms: 41.3,
    minor_count: 2, minor_ms: 2,
    incremental_count: 0, incremental_ms: 0,
    weak_callbacks_count: 1, weak_callbacks_ms: 0,
    sample_major_count: 0, sample_major_ms: 0,
  });
  // A quiet window: a row with every count zero, never the previous window again.
  await tick(730_000);
  assert.deepEqual(rows[3]!.row.gc, {
    window_ms: 180_000, major_count: 0, major_ms: 0, minor_count: 0, minor_ms: 0, incremental_count: 0, incremental_ms: 0,
    weak_callbacks_count: 0, weak_callbacks_ms: 0, sample_major_count: 0, sample_major_ms: 0,
  });
  stop();
});

/** The daemon's holder list as daemon.ts builds it: its sized memos and ledger-union.ts's memo book, at production's
 *  breadth (the live 2026-12-13 row folded 14 holders into holders_omitted at the cap). */
function productionHolders(): DaemonMemoryHolder[] {
  const kinds = ["rotation-memo", "incremental-union", "union-read"] as const;
  const memos: LedgerMemoHolderReading[] = Array.from({ length: 36 }, (_, i) => ({
    name: `state/ledger.2026-12-${String(1 + (i % 13)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}-03-35Z.ndjson.gz#${i}`,
    kind: kinds[i % kinds.length]!, instances: 1 + (i % 3), entries: 1_000 * (i + 1), approx_bytes: 250_000 * (36 - i) + i,
  }));
  return daemonHolderSource({
    sizedMemos: {
      terminalUnionScans: () => ({ entries: 40, approx_bytes: 3_200_000 }), mergeLogEvidenceByRoot: () => ({ entries: 7, approx_bytes: 90_000 }),
      dispatchFilingCache: () => ({ entries: 210, approx_bytes: 1_100_000 }), baseReproductionHostCache: () => ({ entries: 3, approx_bytes: 4_000 }),
    },
    ledgerMemos: () => memos,
  })();
}

test("W1-T16864 criterion 3: the live-set readings are unchanged by the tally, and a row with the gc field stays within its cap", async () => {
  // (a) The same observed and measured collections, once through the one-argument observer (origin/main's form) and
  // once through the two-argument one that also tallies every kind: every reading and row field agrees.
  const plain = sizesFake();
  const tallied = sizesFake();
  let plainFire: ((majors: ObservedMajorGc[]) => void) | undefined;
  const plainLive = createMajorGcLiveSet({ observe: (onMajors) => { plainFire = onMajors; return () => {}; }, afterSizes: plain.source });
  const observer = observerFake();
  const talliedLive = createMajorGcLiveSet({ observe: observer.observe, afterSizes: tallied.source });
  const batches: Array<{ sizes: MeasuredMajorGc[]; collections: Collection[] }> = [
    { sizes: [{ bytes: 1_500_000_000, durationMs: 30 }], collections: [{ kind: "minor", endAtMs: 999_000, durationMs: 1 }, { kind: "major", endAtMs: 1_000_000, durationMs: 30.05 }] },
    // V8 finished a second collection before the first one's batch arrived: the profiler already holds both sizes.
    { sizes: [{ bytes: 2_300_000_000, durationMs: 20 }, { bytes: 2_400_000_000, durationMs: 55 }],
      collections: [{ kind: "incremental", endAtMs: 4_999_000, durationMs: 0.4 }, { kind: "major", endAtMs: 5_000_000, durationMs: 20.02 }] },
    { sizes: [], collections: [{ kind: "major", endAtMs: 5_000_500, durationMs: 55.04 }, { kind: "weak_callbacks", endAtMs: 5_000_501, durationMs: 0.1 }] },
    // Timings that disagree are two different collections: nothing is written, and the next batch realigns.
    { sizes: [{ bytes: 9_999, durationMs: 200 }], collections: [{ kind: "minor", endAtMs: 5_002_900, durationMs: 2 }, { kind: "major", endAtMs: 5_003_000, durationMs: 15 }] },
    { sizes: [{ bytes: 2_600_000_000, durationMs: 33 }], collections: [{ kind: "major", endAtMs: 5_004_000, durationMs: 33.4 }] },
    // Scavenges alone deliver no major: neither reading moves.
    { sizes: [], collections: [{ kind: "minor", endAtMs: 5_005_000, durationMs: 0.8 }, { kind: "minor", endAtMs: 5_005_100, durationMs: 0.9 }] },
  ];
  for (const batch of batches) {
    plain.queued.push(...batch.sizes);
    tallied.queued.push(...batch.sizes);
    const majors = batch.collections.filter((c) => c.kind === "major").map(({ endAtMs, durationMs }) => ({ endAtMs, durationMs }));
    if (majors.length > 0) plainFire!(majors);
    observer.deliver(batch.collections);
    assert.deepEqual(talliedLive.read(), plainLive.read(), `after the batch ending ${batch.collections.at(-1)!.endAtMs}`);
  }
  assert.deepEqual(plainLive.read(), { bytes: 2_600_000_000, atMs: 5_004_000, basis: "major-gc" }, "positive control: the readings moved");
  const liveFields = (row: Record<string, unknown>): unknown[] =>
    [row.live_after_gc_bytes, row.live_after_gc_age_ms, row.live_after_gc_basis, row.unattributed_live_bytes];
  const plainRow = await sampleDaemonMemoryCensus([], { liveSet: plainLive.read }, { ...quietIo, clock: fixedClock(5_009_000) });
  const timers: Array<() => void> = [];
  const rows: Array<Record<string, unknown>> = [];
  const stop = startDaemonMemoryCensus({
    holders: () => [],
    log: (_step, row) => { rows.push(row); },
    io: { ...quietIo, clock: fixedClock(5_009_000) },
    majorGcLiveSet: () => talliedLive,
    setTimer: (fn) => { timers.push(fn); return {}; },
    clearTimer: () => {},
  });
  timers.shift()!();
  await settle(() => rows.length === 1);
  stop();
  assert.deepEqual(liveFields(rows[0]!), liveFields(plainRow));
  assert.deepEqual(liveFields(rows[0]!), [2_600_000_000, 5_000, "major-gc", 2_600_000_000]);
  assert.ok(rows[0]!.gc, "the census row carries the gc field");

  // (b) The gc field counts against the row's cap: with the daemon's holders at production breadth the row still fits,
  // and every folded holder is summed in holders_omitted.
  const holders = productionHolders();
  const capTimers: Array<() => void> = [];
  const capRows: Array<Record<string, unknown>> = [];
  const capObserver = observerFake();
  const stopCap = startDaemonMemoryCensus({
    holders: () => holders,
    log: (_step, row) => { capRows.push(row); },
    io: { ...quietIo, clock: fixedClock(1_800_000_000_000) },
    majorGcLiveSet: () => createMajorGcLiveSet({ observe: capObserver.observe, afterSizes: sizesFake().source }),
    setTimer: (fn) => { capTimers.push(fn); return {}; },
    clearTimer: () => {},
  });
  capObserver.deliver(Array.from({ length: 900 }, (_, i): Collection => ({ kind: i % 30 === 0 ? "major" : "minor", endAtMs: i, durationMs: 123.456789 })));
  capTimers.shift()!();
  await settle(() => capRows.length === 1);
  stopCap();
  const row = capRows[0]!;
  assert.ok(row.gc, "the capped row carries the gc field");
  assert.ok(JSON.stringify(row).length <= DAEMON_MEMORY_ROW_MAX_BYTES, `row is ${JSON.stringify(row).length} bytes`);
  const kept = row.holders as DaemonHolderReading[];
  const omitted = row.holders_omitted as { count: number; bytes: number } | undefined;
  assert.ok(omitted && omitted.count > 0, "positive control: the production-breadth row folds holders at the cap");
  assert.equal(kept.length + omitted.count, holders.length);
  const total = holders.reduce((sum, h) => sum + h.size!()!.bytes, 0);
  assert.equal(kept.reduce((sum, r) => sum + r.bytes, 0) + omitted.bytes, total, "every folded holder's bytes are summed");
  // The same holders without the gc field fold no more holders than the row that carries it.
  const bare = await sampleDaemonMemoryCensus(holders, {}, { ...quietIo, clock: fixedClock(1_800_000_000_000) });
  assert.equal("gc" in bare, false, "a sample given no gc window writes no gc field");
  assert.ok((bare.holders_omitted as { count: number }).count <= omitted.count);
});
