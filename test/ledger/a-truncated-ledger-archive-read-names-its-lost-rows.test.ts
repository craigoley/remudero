/**
 * W1-T16757: a gzip ledger rotation cut off part-way used to lose its tail in silence. openLedgerUnion
 * yielded the rows before the cut (697 of 1,000 in the 70% fixture below) and stopped, with no log line,
 * no ledger row and, for a caller without onUnreadArchive, no sign at all. Each truncated rotation now
 * hands the installed sink one `ledger.archive_truncated` row; what the read yields is unchanged.
 * A rotation reports once per path and compressed size in a process, so a restored or re-fetched
 * copy of another size reports again; a report the sink throws on is re-armed, never fatal to the read.
 */
import assert from "node:assert/strict";
import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { constants, gunzipSync } from "node:zlib";
import { installLedgerArchiveTruncationSink, openLedgerUnion, type LedgerArchiveTruncation } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const ROTATED_AT = "2026-12-01T12:00:00.000Z";

function rows(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, n) => ({
    ts: new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString(), run_id: `run-${n}`, task_id: "T-TRUNCATED",
    step: "fixture.row", n, pad: "x".repeat(40 + (n * 7919) % 200),
  }));
}

/** One gzip rotation of 1,000 rows, cut to `keep` of its compressed bytes in place, beside an empty live file. */
function fixture(t: TestContext, keep: number): { dir: string; name: string; cut: Buffer } {
  const ledger = writeLedger([], { scope: t, rotations: [{ at: ROTATED_AT, rows: rows(1000), gz: true }] });
  const name = readdirSync(ledger.dir).find((file) => file.endsWith(".ndjson.gz"))!;
  const whole = readFileSync(join(ledger.dir, name));
  const cut = whole.subarray(0, Math.floor(whole.length * keep));
  writeFileSync(join(ledger.dir, name), cut);
  return { dir: ledger.dir, name, cut };
}

async function readAll(dir: string, onUnreadArchive?: (path: string) => void): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for await (const row of openLedgerUnion(dir, onUnreadArchive ? { onUnreadArchive } : {})) out.push(row);
  return out;
}

function listing(dir: string): string[] {
  return readdirSync(dir).sort().map((file) => `${file}:${statSync(join(dir, file)).size}`);
}

function recording(t: TestContext): LedgerArchiveTruncation[] {
  const recorded: LedgerArchiveTruncation[] = [];
  t.after(installLedgerArchiveTruncationSink((row) => recorded.push(row)));
  return recorded;
}

test("W1-T16757 criterion 1: a rotation cut at 70% hands the sink one row with the archive, the rows read and the offset reached", async (t) => {
  const { dir, name, cut } = fixture(t, 0.7);
  const recorded = recording(t);
  const yielded = await readAll(dir);
  assert.ok(yielded.length > 0 && yielded.length < 1000, `the read is partial (${yielded.length} of 1000 rows)`);
  assert.equal(recorded.length, 1, "one row names the truncated rotation");
  const row = recorded[0]!;
  assert.equal(row.step, "ledger.archive_truncated");
  assert.equal(row.archive, name);
  assert.equal(row.rows_read, yielded.length);
  // Everything gzip could decode from the cut bytes, the unit rotationStartOffset resumes from.
  assert.equal(row.decompressed_offset, gunzipSync(cut, { finishFlush: constants.Z_SYNC_FLUSH }).length);
  assert.equal(row.compressed_bytes, cut.length);
  assert.equal(row.error, "Z_BUF_ERROR");
});

test("W1-T16757 criterion 2: reports dedupe per archive size, intact rotations stay silent, and same-dir writes wait for scan completion", async (t) => {
  const { dir, name } = fixture(t, 0.7);
  const intact = fixture(t, 1);
  const recorded: LedgerArchiveTruncation[] = [];
  let sinkCalls = 0;
  const destination = join(dir, "ledger.ndjson");
  t.after(installLedgerArchiveTruncationSink((row, source) => {
    sinkCalls += 1;
    recorded.push(row);
    if (resolve(dirname(destination)) === resolve(source.stateDir)) {
      source.deferUntilReadComplete(() => appendFileSync(destination, `${JSON.stringify(row)}\n`));
    } else {
      appendFileSync(destination, `${JSON.stringify(row)}\n`);
    }
  }));
  const before = [listing(dir), listing(intact.dir)];
  const firstRead = await readAll(dir);
  assert.equal(firstRead.some((row) => row.step === "ledger.archive_truncated"), false,
    "the queued diagnostic is not fed back into the scan that found it");
  assert.equal(readFileSync(destination, "utf8").includes('"step":"ledger.archive_truncated"'), true,
    "the production-style same-directory report is appended after that scan completes");
  await readAll(dir);
  await readAll(intact.dir);
  assert.equal(recorded.length, 1, "once per truncated rotation in a process, and never for an intact one");
  assert.equal(sinkCalls, 1, "the same truncated path and size is reported once");
  assert.deepEqual(listing(intact.dir), before[1], "the intact state directory is not written");
  assert.equal((await readAll(intact.dir)).length, 1000, "positive control: the intact rotation reads whole");
  const archivePath = join(dir, name);
  const changedSize = readFileSync(archivePath);
  writeFileSync(archivePath, changedSize.subarray(0, changedSize.length - 1));
  await readAll(dir);
  await readAll(dir);
  assert.equal(recorded.length, 2, "a different compressed size reports once again, then deduplicates");
  assert.equal(sinkCalls, 2);
  assert.deepEqual(listing(intact.dir), before[1], "the intact state directory remains untouched");
});

test("W1-T16757 criterion 3: a live-ledger sink cannot change this scan's rows or unread paths, and a throwing sink never fails the read", async (t) => {
  const { dir, name } = fixture(t, 0.7);
  const unreadWithout: string[] = [];
  const without = await readAll(dir, (path) => unreadWithout.push(path));
  assert.deepEqual(without.map((row) => row.n), without.map((_, index) => index), "the rows before the cut, in order");
  const restore = installLedgerArchiveTruncationSink((row, source) => {
    // Reproduce the production same-ledger path: queue the append until this scan has ended.
    assert.equal(source.stateDir, dir);
    source.deferUntilReadComplete(() => appendFileSync(join(dir, "ledger.ndjson"),
      `${JSON.stringify({ ...row, n: "diagnostic" })}\n`));
  });
  t.after(restore);
  const unreadWith: string[] = [];
  const withSink = await readAll(dir, (path) => unreadWith.push(path));
  assert.deepEqual(withSink, without, "an own-ledger append is beyond the live extent captured at read start");
  assert.deepEqual(unreadWith, unreadWithout);
  assert.deepEqual(unreadWith.map((path) => path.split("/").pop()), [name]);
  assert.match(readFileSync(join(dir, "ledger.ndjson"), "utf8"), /"n":"diagnostic"/,
    "the same-directory report is persisted after the scan without changing its rows");
  restore();
  const throwing = fixture(t, 0.7);
  const throwRestore = installLedgerArchiveTruncationSink(() => { throw new Error("sink down"); });
  t.after(throwRestore);
  const rowsFromThrow = await readAll(throwing.dir);
  assert.ok(rowsFromThrow.length > 0, "a throwing sink does not fail the best-effort read");
  throwRestore();
  const retried = recording(t);
  await readAll(throwing.dir);
  assert.equal(retried.length, 1, "a failed report is offered again on a later read");
});
