/**
 * W1-T17795: a full memory-sample store no longer rewrites itself on every new sample.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { WORKER_CLASSES } from "#src/lib/host-memory-ledger.js";
import {
  ESTIMATE_LEARNING, PEAK_COMPACT_BYTES, PEAK_TAIL_BYTES, compactSamples, readPeakSamples, recordTestFilePeak,
  type PeakSample, type PeakStoreOptions,
} from "#src/lib/host-memory-learning.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const START = Date.parse("2026-12-20T00:00:00.000Z");
const at = (i: number): string => fixedClock(START + i * 1_000).iso();

const testRow = (i: number, file = `test/memory/file-${i % 200}.test.ts`): string =>
  JSON.stringify({ c: "test", p: 500, at: at(i), basis: "process-hwm", f: file });

const classRow = (c: string, i: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ c, p: 1500, at: at(i), basis: "concurrent-rss", ...extra });

const rows = (count: number, make: (i: number) => string): string[] => Array.from({ length: count }, (_, i) => make(i));

interface Store {
  opts: PeakStoreOptions;
  path: string;
  rewrites: () => number;
  record: () => void;
  done: () => void;
}

function store(lines: readonly string[], beforeRewrite: (opts: PeakStoreOptions) => void = () => {}): Store {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}full-sample-store-`));
  mkdirSync(join(dir, "estimates"));
  const path = join(dir, "estimates", "host-a.ndjson");
  writeFileSync(path, lines.map((line) => `${line}\n`).join(""));
  assert.ok(statSync(path).size > PEAK_COMPACT_BYTES, "the fixture store is full");
  let rewrites = 0;
  let appended = 0;
  const opts: PeakStoreOptions = {
    location: () => ({ dir }),
    instance: () => ({ name: "host-a" }),
    clock: fixedClock(START + 100_000_000),
    rewrite: (target, content) => {
      beforeRewrite(opts);
      rewrites += 1;
      writeFileSync(target, content);
    },
  };
  return {
    opts, path,
    rewrites: () => rewrites,
    record: () => assert.equal(recordTestFilePeak(`test/memory/file-${appended++ % 200}.test.ts`, 500, opts), true),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const linesOf = (path: string): string[] => readFileSync(path, "utf8").split("\n").filter(Boolean);
const isPerTest = (line: string): boolean => (JSON.parse(line) as { f?: string }).f !== undefined;

test("W1-T17795 criterion 1: after a trim, 100 further per-test samples cause no second rewrite", () => {
  const full = store(rows(12_000, (i) => testRow(i)));
  try {
    full.record();
    assert.equal(full.rewrites(), 1, "the full store is trimmed once");
    for (let i = 0; i < 100; i++) full.record();
    assert.equal(full.rewrites(), 1, "no further rewrite");
  } finally {
    full.done();
  }
});

test("W1-T17795 criterion 2: every worker-class row the trim keeps survives any number of per-test rows", () => {
  // fix and test class rows sit before the last PEAK_COMPACT_BYTES; review and implement rows sit inside it, behind
  // 700 KiB of newer per-test rows.
  const concurrentFirst = [...rows(50, (i) => classRow("fix", i)), ...rows(50, (i) => classRow("test", 100 + i))];
  const review = rows(ESTIMATE_LEARNING.keepPerClass + 12, (i) => classRow("review", 7_000 + i));
  const implement = rows(20, (i) => classRow("implement", 7_500 + i));
  const full = store([
    ...concurrentFirst,
    ...rows(6_000, (i) => testRow(1_000 + i)),
    ...review,
    ...implement,
    ...rows(7_000, (i) => testRow(8_000 + i)),
  ]);
  try {
    full.record();
    assert.equal(full.rewrites(), 1);
    assert.deepEqual(linesOf(full.path).filter((line) => !isPerTest(line)),
      [...concurrentFirst, ...review.slice(-ESTIMATE_LEARNING.keepPerClass), ...implement]);
    assert.ok(statSync(full.path).size <= PEAK_COMPACT_BYTES / 2, "the space came from per-test rows");
  } finally {
    full.done();
  }
});

test("W1-T17795 criterion 3: the per-test reader keeps every sample it saw before the trim, bar the 128-per-file drops", () => {
  // Worker-class rows alone exceed half the trigger, so only the reader's tail keeps per-test rows.
  const classRows = WORKER_CLASSES.flatMap((c, n) => ["concurrent-rss", "legacy-hwm", "process-hwm"].flatMap((basis, b) =>
    rows(ESTIMATE_LEARNING.keepPerClass, (i) => classRow(c, 4_000 + n * 1_000 + b * 200 + i,
      { basis, cli_p: 111.5, tsc_p: 222.5, legacy_p: 1400.5, ttp_ms: 90_000, why: "root-never-listed" }))));
  let before: PeakSample[] = [];
  const full = store([
    ...rows(3_000, (i) => testRow(i)),
    ...classRows,
    ...rows(3_000, (i) => testRow(50_000 + i, i >= 2_800 ? "test/memory/busy.test.ts" : undefined)),
  ], (opts) => { before = readPeakSamples("test", opts, true); });
  try {
    assert.ok(classRows.join("\n").length > PEAK_COMPACT_BYTES / 2, "worker-class rows alone pass half the trigger");
    full.record();
    assert.equal(full.rewrites(), 1);
    const expected = compactSamples(before, ESTIMATE_LEARNING.keepPerClass);
    assert.ok(expected.length > 1_000 && expected.length < before.length, "the reader saw rows, some past 128 per file");
    const after = new Set(readPeakSamples("test", full.opts, true).map((sample) => JSON.stringify(sample)));
    assert.deepEqual(expected.filter((sample) => !after.has(JSON.stringify(sample))), []);
    const perTestBytes = linesOf(full.path).filter(isPerTest).reduce((sum, line) => sum + line.length + 1, 0);
    assert.ok(perTestBytes <= PEAK_TAIL_BYTES, "past the target, only what the reader can see is kept");
  } finally {
    full.done();
  }
});

test("W1-T17795: a trim drops only the oldest per-test rows, also when their lengths differ", () => {
  // 1,000 names with 12 rows each, so the 128-per-file rule drops nothing. Every second name is long.
  const name = (i: number): string => `test/m/${i % 2 === 0 ? "long-name-".repeat(60) : "f"}-${i}.test.ts`;
  const lines = rows(12_000, (i) => testRow(i, name(i % 1_000)));
  const full = store(lines);
  try {
    full.record();
    assert.equal(full.rewrites(), 1);
    const kept = linesOf(full.path).slice(0, -1);
    assert.ok(kept.length > 100 && kept.length < lines.length, "the trim dropped some rows and kept some");
    assert.deepEqual(kept, lines.slice(-kept.length), "what is left is the newest rows, without a gap");
  } finally {
    full.done();
  }
});
