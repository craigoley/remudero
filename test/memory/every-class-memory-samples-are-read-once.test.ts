/**
 * The shadow memory verdict's calibration read every class's samples by calling readPeakSamples once per class, so each
 * worker start read and parsed every store file tail ten times. The 2026-12-16 loop-stall profile put the repeated
 * parse at 7.2 s of 38 minutes. readEveryClassPeakSamples gives the same samples in the same order, reading and parsing
 * each tail once per byte bound.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { WORKER_CLASSES } from "#src/lib/host-memory-ledger.js";
import { readEveryClassPeakSamples, readFileTail, readPeakSamples, type PeakStoreOptions } from "#src/lib/host-memory-learning.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const row = (c: string, p: number, minute: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ c, p, at: `2026-12-16T10:${String(minute).padStart(2, "0")}:00.000Z`, ...extra });

function store(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}every-class-samples-`));
  const files = join(dir, "estimates");
  mkdirSync(files);
  writeFileSync(join(files, "host-a.ndjson"), [
    row("review", 900, 1), row("fix", 2100, 2, { basis: "concurrent-rss", legacy_p: 1800 }), "{\"c\":\"impl",
    row("test", 512, 3, { f: "test/a.test.ts", basis: "process-hwm" }), row("test", 700, 4), row("garden", 300, 5),
  ].join("\n") + "\n");
  writeFileSync(join(files, "host-b.ndjson"), [
    row("implement", 1500, 6), row("fix", 2200, 7), row("advisory", 400, 8), row("review", 950, 9),
  ].join("\n") + "\n");
  writeFileSync(join(files, "notes.txt"), row("review", 1, 10) + "\n");
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("every class's samples are the per-class reads, in the same order", () => {
  const { dir, done } = store();
  try {
    const opts: PeakStoreOptions = { location: () => ({ dir }) };
    const expected = WORKER_CLASSES.flatMap((workerClass) => readPeakSamples(workerClass, opts));
    assert.ok(expected.length >= 7, `the fixture yields samples (${expected.length})`);
    assert.deepEqual(readEveryClassPeakSamples(opts), expected);
  } finally {
    done();
  }
});

test("every class's samples list the store once and read each file tail once per byte bound", () => {
  const { dir, done } = store();
  try {
    let lists = 0;
    const reads: string[] = [];
    readEveryClassPeakSamples({ location: () => ({ dir }),
      list: (path) => { lists += 1; return ["host-a.ndjson", "host-b.ndjson", "notes.txt"].filter(() => path === join(dir, "estimates")); },
      readTail: (path, bytes) => { reads.push(`${bytes}:${path}`); return readFileTail(path, bytes); } });
    assert.equal(lists, 1);
    assert.equal(reads.length, new Set(reads).size, `no tail is read twice: ${reads.join(", ")}`);
    assert.equal(reads.length, 4, "two files, each at the two byte bounds the classes use");
  } finally {
    done();
  }
});

test("a store file that cannot be read gives the same samples as the per-class reads", () => {
  const { dir, done } = store();
  try {
    const opts: PeakStoreOptions = { location: () => ({ dir }),
      readTail: (path, bytes) => {
        if (path.endsWith("host-a.ndjson")) throw Object.assign(new Error("unreadable"), { code: "EIO" });
        return readFileTail(path, bytes);
      } };
    const expected = WORKER_CLASSES.flatMap((workerClass) => readPeakSamples(workerClass, opts));
    assert.ok(expected.length > 0 && expected.every((sample) => sample.peakMib !== 900 || sample.at > Date.parse("2026-12-16T10:05:00Z")));
    let failed = 0;
    const counted: PeakStoreOptions = { ...opts, readTail: (path, bytes) => {
      if (path.endsWith("host-a.ndjson")) failed += 1;
      return opts.readTail!(path, bytes);
    } };
    assert.deepEqual(readEveryClassPeakSamples(counted), expected);
    assert.equal(failed, 2, "the unreadable file is tried once per byte bound, not once per class");
  } finally {
    done();
  }
});

test("a store that cannot be listed gives no samples, as the per-class reads do", () => {
  const opts: PeakStoreOptions = { location: () => ({ dir: "/nonexistent-store" }),
    list: () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); } };
  assert.deepEqual(readEveryClassPeakSamples(opts), []);
  assert.deepEqual(WORKER_CLASSES.flatMap((workerClass) => readPeakSamples(workerClass, opts)), []);
});
