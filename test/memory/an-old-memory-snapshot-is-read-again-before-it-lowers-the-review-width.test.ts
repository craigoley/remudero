import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, test } from "node:test";

import {
  flushSharedHostMemoryPass, HOST_MEMORY_SHARED_STEP, openSharedHostMemoryPass, publishSharedHostMemory, setSharedHostMemoryReader, sharedHostMemory,
  type LaneMemoryReading, type SharedHostMemoryPass,
} from "#src/lib/lane-governor.js";
import { selectRuntimeReviewWidth, type ReviewCapacityPolicy } from "#src/lib/review-capacity.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-22T03:05:51Z");
const TAKEN = NOW - 9 * 60_000; // inside the ten-minute stale bound, so the snapshot still stands
const POLICY = {
  hostWorkerBudget: 16, workerMemoryReserveMib: 1536, healthyWindowSamples: 3, sampleCadenceMs: 60_000, telemetryCadenceMs: 300_000,
  cpuPsiLowPct: 5, memoryPsiLowPct: 5, memoryPsiHighPct: 15, providerAllowancePct: 2, latencyExpansionRatio: 2,
  unhealthySettlementThreshold: 2, minHealthySettlements: 1, settlementWindowMs: 3_600_000,
} as unknown as ReviewCapacityPolicy;
type Row = Record<string, unknown>;

const reading = (hostBaseAvailableMib: number | null): LaneMemoryReading => ({
  containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false, containerBasis: "test",
  hostBaseAvailableMib, hostReserveMib: 2048, perLaneMib: 2313, perLaneTypicalMib: 843, containerPressed: false,
});

const roots: string[] = [];
afterEach(() => {
  setSharedHostMemoryReader(undefined);
  publishSharedHostMemory({ unread: "test reset" }, NOW);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The lane's own reading holds the base width of 3 with 30,000 MiB, whatever the shared snapshot says. */
function width(rows: Row[], options: { pass?: SharedHostMemoryPass; ownMib?: number; flowReviewShare?: number } = {}): number {
  const root = makeTempDir("t17817");
  roots.push(root);
  return selectRuntimeReviewWidth({
    root, queueDepth: 50, activeWorkers: 0, nowMs: NOW, ledgerLines: [], policy: POLICY, minWidth: 1, baseWidth: 3, maxWidth: 4, cpuWeightShare: 1,
    log: (step, extra) => { rows.push({ step, ...extra }); },
    readHostObservation: () => ({ memAvailableMib: options.ownMib ?? 30_000, cpuPsiSomeAvg10Pct: 0, cpuPsiFullAvg10Pct: 0, memoryPsiSomeAvg10Pct: 0 }),
    ...(options.pass === undefined ? {} : { memoryPass: options.pass }),
    ...(options.flowReviewShare === undefined ? {} : { flowReviewShare: options.flowReviewShare }),
  });
}

/** Publishes `old`, then answers every later read with `next`, counting them. */
function host(old: number, next: number | null | Error, takenAt = TAKEN): { reads: () => number } {
  let reads = 0;
  publishSharedHostMemory(reading(old), takenAt);
  setSharedHostMemoryReader(() => { reads++; if (next instanceof Error) throw next; return reading(next); });
  return { reads: () => reads };
}
const shared = (rows: Row[]): Row[] => rows.filter((row) => row.step === HOST_MEMORY_SHARED_STEP);

test("W1-T17817 criterion 1: a review width that an old snapshot would lower is decided on a new host memory reading", async (t) => {
  await t.test("in a pass, with the replaced snapshot on its own row", () => {
    const rows: Row[] = [];
    const h = host(-1_629, 30_000);
    const pass = openSharedHostMemoryPass(NOW);
    assert.equal(pass.snapshot?.availableMib, -1_629, "the pass pinned the old snapshot");
    assert.equal(width(rows, { pass }), 3);
    assert.equal(h.reads(), 1);
    flushSharedHostMemoryPass(pass, (step, extra) => { rows.push({ step, ...extra }); });
    assert.deepEqual(shared(rows).map((r) => [r.available_mib, r.review_width, r.yielded]), [[-1_629, null, "none"], [30_000, 3, "none"]]);
  });
  await t.test("with no pass", () => {
    const rows: Row[] = [];
    host(-1_629, 30_000);
    assert.equal(width(rows), 3);
    assert.deepEqual(shared(rows).map((r) => [r.available_mib, r.review_width]), [[-1_629, null], [30_000, 3]]);
  });
  await t.test("under an enforced flow share", () => {
    host(-1_629, 30_000);
    assert.equal(width([], { flowReviewShare: 2 }), 2);
  });
  await t.test("a snapshot that lowers nothing, or was read for this decision, is not read again", () => {
    const roomy = host(30_000, -1_629);
    assert.equal(width([]), 3);
    assert.equal(roomy.reads(), 0);
    const current = host(-1_629, 30_000, NOW);
    assert.ok(width([]) < 3);
    assert.equal(current.reads(), 0);
  });
});

test("W1-T17817 criterion 2: a new reading that is also short still lowers the review width, and none raises it above the lane's own reading", async (t) => {
  await t.test("short again", () => {
    const h = host(-1_629, -1_084);
    const cut = width([]);
    assert.ok(cut < 3, `lowered: ${cut}`);
    assert.equal(h.reads(), 1, "read once, not until it is roomy");
  });
  await t.test("roomy, with the lane's own reading short", () => {
    publishSharedHostMemory({ unread: "none" }, NOW);
    const ownAlone = width([], { ownMib: 1_000 });
    assert.ok(ownAlone < 3);
    host(-1_629, 30_000);
    assert.equal(width([], { ownMib: 1_000 }), ownAlone);
  });
  for (const [name, next] of [["a read that throws", new Error("meminfo gone")], ["a read with no host figure", null]] as const) {
    await t.test(`${name} leaves the snapshot it had`, () => {
      host(-1_629, next);
      assert.ok(width([]) < 3);
      assert.equal(sharedHostMemory(NOW)?.availableMib, -1_629);
    });
  }
  await t.test("no reader leaves the snapshot it had", () => {
    publishSharedHostMemory(reading(-1_629), TAKEN);
    assert.ok(width([]) < 3);
    assert.equal(sharedHostMemory(NOW)?.atMs, TAKEN);
  });
});

test("W1-T17817 criterion 3: the build lane reads the snapshot the review width was decided on", () => {
  host(-1_629, 30_000);
  const pass = openSharedHostMemoryPass(NOW);
  width([], { pass });
  assert.equal(sharedHostMemory(NOW)?.availableMib, 30_000, "the published snapshot, which the build lane reads");
  assert.equal(sharedHostMemory(NOW)?.atMs, NOW);
  assert.equal(pass.snapshot, sharedHostMemory(NOW), "and the one the pass's re-review yield reads");
});
