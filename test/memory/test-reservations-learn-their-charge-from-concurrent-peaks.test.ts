// W1-T15428 — whole-tree test reservations learn their memory charge from concurrent RSS peaks first, like fix (W1-T13878).
//
// MEASURED on the Azure host 2026-11-30 (host desk RECON): 2,078 test reservations in 24 h opened at an estimate p50 of
// 2,621 MiB; their largest member peaked at p50 412, p95 1,170, max 2,407, and none reached its charge. The store's
// whole-tree test rows split into 128 legacy-hwm fallback rows (p50 1,789, p95 4,620; written when the concurrent walk
// failed: member-rss-missing, listing-incomplete) and 128 concurrent-rss rows (p50 449, p95 1,655).
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { DEFAULT_ESTIMATE_MIB } from "#src/lib/host-memory-ledger.js";
import {
  PEAK_TAIL_BYTES, classEstimate, classTypical, recordTestFilePeak, resetLearnedEstimateCacheForTests, testFileEstimates,
  type PeakStoreOptions,
} from "#src/lib/host-memory-learning.js";

const NOW = Date.parse("2026-11-30T15:38:00.000Z");
const MIN = 60_000;

function row(fields: Record<string, unknown>, ageMin: number): string {
  return `${JSON.stringify({ ...fields, at: new Date(NOW - ageMin * MIN).toISOString() })}\n`;
}

/** The 11-30 shape: heavy legacy-hwm fallback rows beside lighter concurrent-rss whole-tree rows. */
function testRows(opts: { legacy: number; concurrent: number }): string {
  let text = "";
  for (let i = 0; i < opts.legacy; i++) text += row({ c: "test", p: 4_000 + i, basis: "legacy-hwm", why: "member-rss-missing" }, i);
  for (let i = 0; i < opts.concurrent; i++) text += row({ c: "test", p: 450 + i, basis: "concurrent-rss", legacy_p: 470 + i }, i);
  return text;
}

function memoryStore(initial: string): PeakStoreOptions {
  let lines = initial;
  return {
    location: () => ({ dir: "/fixture" }), instance: () => ({ name: "state2" }), clock: fixedClock(NOW),
    list: () => ["state2.ndjson"], readTail: (_path, max) => lines.slice(-max),
    append: (_path, line) => { lines += line; }, size: () => 0, rewrite: (_path, content) => { lines = content; },
  };
}

test("W1-T15428 criterion 1: the whole-tree test estimate comes from concurrent peaks when any exist", () => {
  resetLearnedEstimateCacheForTests();
  try {
    const store = memoryStore(testRows({ legacy: 20, concurrent: 12 }));
    const estimate = classEstimate("test", store);
    assert.equal(estimate.basis, "concurrent-rss");
    assert.equal(estimate.samples, 12, "only the concurrent samples are learned from");
    assert.ok(estimate.estimateMib < 1_000, `the p90 follows the measured concurrent peaks, not the fallback rows: ${estimate.estimateMib}`);
    assert.ok(classTypical("test", store).estimateMib < 1_000, "the typical comes from the same concurrent samples");

    // The whole retained file is read, as for fix: concurrent rows older than the 256 KiB tail still count.
    resetLearnedEstimateCacheForTests();
    const filler = row({ c: "garden", p: 900, basis: "legacy-hwm" }, 1).repeat(Math.ceil(PEAK_TAIL_BYTES / 60));
    const deep = classEstimate("test", memoryStore(testRows({ legacy: 0, concurrent: 12 }) + filler));
    assert.equal(deep.basis, "concurrent-rss", "concurrent rows beyond the old 256 KiB tail are found");
  } finally {
    resetLearnedEstimateCacheForTests();
  }
});

test("W1-T15428 criterion 2: with no concurrent test peaks the legacy estimate is kept and said so, and file estimates are unchanged", () => {
  resetLearnedEstimateCacheForTests();
  try {
    const store = memoryStore(testRows({ legacy: 20, concurrent: 0 }));
    const fallback = classEstimate("test", store);
    assert.equal(fallback.basis, "legacy-hwm-fallback", "an estimate learned from lifetime sums says so");
    assert.ok(fallback.estimateMib >= 4_000, "no concurrent evidence: the charge is not lowered");
    resetLearnedEstimateCacheForTests();
    assert.deepEqual(classEstimate("test", memoryStore("")), { estimateMib: DEFAULT_ESTIMATE_MIB.test, samples: 0 },
      "with no samples the prior holds");

    // Per-file estimates read the file-child population, never the whole-tree rows.
    resetLearnedEstimateCacheForTests();
    const files = memoryStore(testRows({ legacy: 0, concurrent: 12 }));
    for (let i = 0; i < 10; i++) recordTestFilePeak("/w/test/a.test.ts", 300, files);
    const [estimate] = testFileEstimates(["/w/test/a.test.ts"], files);
    assert.equal(estimate!.basis, "file-p90");
    assert.equal(estimate!.bytes, 300 * 1024 ** 2);
  } finally {
    resetLearnedEstimateCacheForTests();
  }
});
