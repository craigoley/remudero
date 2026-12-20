import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  createLedgerRotationMemo,
  installLedgerRotationReadSink,
  LEDGER_ROTATION_READS_WINDOW_MS,
  ledgerRotationEntries,
  readLedgerUnionRawLinesSync,
  readLedgerUnionRecords,
  type LedgerRotationReads,
} from "#src/lib/ledger-union.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// W1-T17591: OBSERVED 2026-12-20, a 60 s V8 profile of serve on the Azure host showed its main thread and the read-model
// slow lane spending most of their CPU inflating gzip ledger rotations, and named only ledger-union's own frames. Each
// inflate is now booked to the code outside ledger-union that asked for it, one row per process per ten minutes.

const ARCHIVE = "ledger.2026-12-19T00-00-00-000Z.ndjson.gz";

function fixture(): { dir: string; gzBytes: number; bytes: number; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}rotation-reads-`));
  const raw = Buffer.from(Array.from({ length: 50 }, (_, index) =>
    JSON.stringify({ ts: "2026-12-19T00:00:00.000Z", run_id: `run-${index}`, task_id: "W1-T17591", step: "a.step" })).join("\n") + "\n");
  writeFileSync(join(dir, ARCHIVE), gzipSync(raw));
  writeFileSync(join(dir, "ledger.ndjson"), "");
  return { dir, gzBytes: statSync(join(dir, ARCHIVE)).size, bytes: raw.length, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function sinkAt(start: number): { rows: LedgerRotationReads[]; clock: { now: number }; restore: () => void } {
  const rows: LedgerRotationReads[] = [];
  const clock = { now: start };
  const restore = installLedgerRotationReadSink((reads) => rows.push(reads), () => clock.now);
  return { rows, clock, restore };
}

const THIS_FILE = "each-rotation-a-process-inflates-is-booked-to-its-caller.test.ts";

function askedBySyncCaller(dir: string): void {
  readLedgerUnionRawLinesSync(dir, {});
}

async function askedByAsyncCaller(dir: string): Promise<void> {
  await Promise.resolve();
  await readLedgerUnionRecords(dir, {});
}

test("W1-T17591 criterion 1: each gzip rotation a process inflates is booked to the code outside ledger-union that asked for it, in one row per window", async () => {
  const { dir, gzBytes, bytes, cleanup } = fixture();
  const sink = sinkAt(1_000);
  try {
    askedBySyncCaller(dir);
    askedBySyncCaller(dir);
    await askedByAsyncCaller(dir);
    const memo = createLedgerRotationMemo((rows) => rows, { holder: "rotation-reads-test" });
    await memo.load(ledgerRotationEntries([ARCHIVE], dir));
    assert.equal(sink.rows.length, 0, "no row is written before the window has elapsed");

    sink.clock.now = 1_000 + LEDGER_ROTATION_READS_WINDOW_MS;
    askedBySyncCaller(dir);
    assert.equal(sink.rows.length, 1, "the read that closes the window writes the window's one row");
    const [row] = sink.rows;
    assert.deepEqual(row!.window, [1_000, 1_000 + LEDGER_ROTATION_READS_WINDOW_MS]);
    const bySite = new Map(row!.sites.map((site) => [site.site, site]));
    assert.deepEqual(bySite.get(`${THIS_FILE}#askedBySyncCaller`), { site: `${THIS_FILE}#askedBySyncCaller`, inflates: 3, gzBytes: gzBytes * 3, bytes: bytes * 3 });
    assert.deepEqual(bySite.get(`${THIS_FILE}#askedByAsyncCaller`), { site: `${THIS_FILE}#askedByAsyncCaller`, inflates: 1, gzBytes, bytes },
      `an async caller is named through its awaits; sites: ${[...bySite.keys()].join(", ")}`);
    assert.deepEqual(bySite.get("memo:rotation-reads-test"), { site: "memo:rotation-reads-test", inflates: 1, gzBytes, bytes });
    assert.ok(row!.sites.every((site) => !site.site.startsWith("ledger-union.")), "no inflate is booked to ledger-union itself");

    askedBySyncCaller(dir);
    sink.clock.now += LEDGER_ROTATION_READS_WINDOW_MS;
    askedBySyncCaller(dir);
    assert.equal(sink.rows.length, 2);
    assert.deepEqual(sink.rows[1]!.sites.map((site) => [site.site, site.inflates]), [[`${THIS_FILE}#askedBySyncCaller`, 2]],
      "the next window books only its own inflates");
  } finally {
    sink.restore();
    cleanup();
  }
});

test("W1-T17591 criterion 2: a throwing sink costs its row, never the read that closed the window", () => {
  const { dir, cleanup } = fixture();
  const clock = { now: 0 };
  const restore = installLedgerRotationReadSink(() => { throw new Error("ledger full"); }, () => clock.now);
  const write = process.stderr.write;
  const written: string[] = [];
  process.stderr.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    clock.now = LEDGER_ROTATION_READS_WINDOW_MS;
    const read = readLedgerUnionRawLinesSync(dir, {});
    assert.equal(read.rawLines.length, 50, "the read answers every row although its window's row failed");
    assert.match(written.join(""), /ledger\.rotation_reads: .*ledger full/);
  } finally {
    process.stderr.write = write;
    restore();
    cleanup();
  }
});
