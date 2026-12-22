/**
 * test/review/a-fleet-sizes-its-next-review-from-its-own-measured-reviews.test.ts — W1-T17835.
 *
 * THE DEFECT. MEASURED 2026-12-22: the ops daemon sat idle at 1,273 MiB under a 2,942 MiB memory.high, and each review
 * was charged the 1,820 MiB learned from every instance's reviews. 3,093 MiB never fits, so no ops review could start,
 * although the largest one that fleet had measured was 632 MiB.
 *
 * THE FIX. The memory.high check, which compares one container with its own limit, reads that instance's own samples where they are smaller.
 * The peaks below are written by the production recorder into a fixture store, and read by the production readers.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
  classEstimate, ownInstanceClassEstimate, recordPeak, resetLearnedEstimateCacheForTests, type PeakStoreOptions,
} from "#src/lib/host-memory-learning.js";
import { reviewMemoryHighVerdict, type DaemonCgroupMemoryReading } from "#src/lib/review-capacity.js";
import { productionReviewMemoryHighReaders } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-22T04:42:00Z");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17835-`));
  resetLearnedEstimateCacheForTests();
});
afterEach(() => {
  resetLearnedEstimateCacheForTests();
  rmSync(dir, { recursive: true, force: true });
});

function store(instance: string): PeakStoreOptions {
  return { location: () => ({ dir, scope: "host" }), instance: () => ({ name: instance }), clock: { now: () => NOW } as PeakStoreOptions["clock"],
    log: (event) => assert.fail(`the store reported ${JSON.stringify(event)}`) };
}

function measure(instance: string, peakMib: number, count = 40): void {
  for (let i = 0; i < count; i++) assert.equal(recordPeak("review", peakMib, store(instance)), true);
}

/** What the sweep's production readers charge the next review on `instance`. */
function charged(instance: string): number {
  const readers = productionReviewMemoryHighReaders({ ledgerPath: join(dir, "ledger.ndjson") }, true, store(instance));
  assert.ok(readers);
  return readers.estimateMib();
}

function verdict(instance: string, workingSetMib: number, highMib: number) {
  const reading: DaemonCgroupMemoryReading = { kind: "bounded", cgroupDir: "/sys/fs/cgroup", highMib, currentMib: workingSetMib, workingSetMib };
  return reviewMemoryHighVerdict(reading, { admitted: 0, admittedChargeMib: 0, candidateMib: charged(instance) });
}

test("W1-T17835 criterion 1: the memory.high check charges the instance's own review estimate", () => {
  measure("core", 1_820, 80);
  measure("ops", 360);

  assert.equal(charged("ops"), 360);
  assert.deepEqual(verdict("ops", 1_273, 2_942), { admit: true, why: "fits" }, "an idle ops daemon can start its review");
  resetLearnedEstimateCacheForTests();
  assert.equal(charged("core"), 1_820, "the instance with large reviews is charged as before");
});

test("W1-T17835 criterion 2: invariant:host-reservations-unchanged — the pooled estimate still counts every instance", () => {
  measure("core", 1_820, 80);
  measure("ops", 360);

  // Read back to back inside one cache window, in both orders: neither answer may serve the other's question.
  assert.equal(ownInstanceClassEstimate("review", store("ops")).estimateMib, 360);
  assert.deepEqual(classEstimate("review", store("ops")), { estimateMib: 1_820, samples: 120 });
  assert.equal(ownInstanceClassEstimate("review", store("ops")).estimateMib, 360);

  // A new measurement drops both cached answers.
  measure("ops", 2_400, 400);
  assert.equal(ownInstanceClassEstimate("review", store("ops")).estimateMib, 2_400);
  assert.equal(classEstimate("review", store("ops")).estimateMib, 2_400);
});

test("W1-T17835 criterion 3: invariant:memory-high-still-holds — an own estimate that would cross memory.high still waits", () => {
  measure("core", 1_820, 80);
  measure("ops", 360);

  const held = verdict("ops", 2_600, 2_942);
  assert.equal(held.admit, false);
  assert.match(held.admit ? "" : held.reason, /this review's learned peak 360 MiB = 2960 MiB > memory\.high 2942 MiB/);

  resetLearnedEstimateCacheForTests();
  assert.equal(charged("new-fleet"), 1_820, "an instance that has measured no review keeps the pooled estimate");
  assert.equal(verdict("new-fleet", 1_273, 2_942).admit, false);

  // An instance whose own reviews are larger than the pooled estimate is charged what it was before, never more.
  measure("large", 2_400, 5);
  resetLearnedEstimateCacheForTests();
  assert.equal(classEstimate("review", store("large")).estimateMib, 1_820);
  assert.equal(charged("large"), 1_820);
  assert.equal(verdict("large", 1_273, 2_942).admit, false, "and it still waits when that crosses memory.high");
});
