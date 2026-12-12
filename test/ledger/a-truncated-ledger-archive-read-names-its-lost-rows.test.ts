/**
 * W1-T16757: a gzip ledger rotation cut off part-way used to lose its tail in silence. openLedgerUnion
 * yielded the rows before the cut (697 of 1,000 in the 70% fixture below) and stopped, with no log line,
 * no ledger row and, for a caller without onUnreadArchive, no sign at all. Each truncated rotation now
 * hands the installed sink one `ledger.archive_truncated` row once the read has ENDED: no sink runs while
 * the scan still yields, so nothing a sink writes (even into the scanned directory) can change what that
 * scan yields or which archives it names unread. A rotation reports once per path and compressed size in
 * a process, so a restored or re-fetched copy of another size reports again; a report the sink throws on
 * is re-armed, never fatal to the read.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { constants, gunzipSync } from "node:zlib";
import {
  installLedgerArchiveTruncationSink, openLedgerUnion,
  type LedgerArchiveTruncation, type LedgerArchiveTruncationSource, type LedgerUnionStreamIO,
} from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const ROTATED_AT = "2026-12-01T12:00:00.000Z";
const LIVE_ROW = { ts: "2026-12-02T00:00:00.000Z", run_id: "live", task_id: "T-TRUNCATED", step: "fixture.live" };

function rows(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, n) => ({
    ts: new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString(), run_id: `run-${n}`, task_id: "T-TRUNCATED",
    step: "fixture.row", n, pad: "x".repeat(40 + (n * 7919) % 200),
  }));
}

/**
 * One gzip rotation of 1,000 rows, cut to `keep` of its compressed bytes in place, beside a live file holding
 * one row. The live row is read AFTER the rotation, so a sink called when the rotation fails (rather than when
 * the whole scan ends) is caught still running inside the scan.
 */
function fixture(t: TestContext, keep: number): { dir: string; live: string; name: string; cut: Buffer } {
  const ledger = writeLedger([LIVE_ROW], { scope: t, rotations: [{ at: ROTATED_AT, rows: rows(1000), gz: true }] });
  const name = readdirSync(ledger.dir).find((file) => file.endsWith(".ndjson.gz"))!;
  const whole = readFileSync(join(ledger.dir, name));
  const cut = whole.subarray(0, Math.floor(whole.length * keep));
  writeFileSync(join(ledger.dir, name), cut);
  return { dir: ledger.dir, live: ledger.path, name, cut };
}

interface ReadOptions {
  onUnreadArchive?: (path: string) => void;
  /** Called before each yielded row is taken, i.e. while the scan is still in progress. */
  duringScan?: () => void;
  io?: LedgerUnionStreamIO;
}

async function readAll(dir: string, opts: ReadOptions = {}): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  const union = openLedgerUnion(dir, opts.onUnreadArchive ? { onUnreadArchive: opts.onUnreadArchive } : {}, opts.io);
  for await (const row of union) {
    opts.duringScan?.();
    out.push(row);
  }
  return out;
}

/** Every file under `dir`, by relative path, with the sha256 of its bytes: equal snapshots are byte-identical. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of (readdirSync(dir, { recursive: true }) as string[]).sort()) {
    const path = join(dir, rel);
    out[rel] = statSync(path).isDirectory() ? "<dir>" : createHash("sha256").update(readFileSync(path)).digest("hex");
  }
  return out;
}

/** The rows a real file sink has appended to `path`. */
function reportsAt(path: string): LedgerArchiveTruncation[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LedgerArchiveTruncation);
}

function recording(t: TestContext): LedgerArchiveTruncation[] {
  const recorded: LedgerArchiveTruncation[] = [];
  t.after(installLedgerArchiveTruncationSink((row) => recorded.push(row)));
  return recorded;
}

/** Real-fs I/O WITHOUT statSync: the union then has no live-extent snapshot and reads the live file to EOF. */
const noSnapshotIO: LedgerUnionStreamIO = {
  readdirSync: (dir) => readdirSync(dir),
  existsSync: (path) => existsSync(path),
  createReadStream: (path, options) => createReadStream(path, options),
};

test("W1-T16757 criterion 1: a rotation cut at 70% hands the sink one row with the archive, the rows read and the offset reached", async (t) => {
  const { dir, name, cut } = fixture(t, 0.7);
  const recorded = recording(t);
  const yielded = await readAll(dir);
  const archived = yielded.filter((row) => row.step === "fixture.row");
  assert.ok(archived.length > 0 && archived.length < 1000, `the read is partial (${archived.length} of 1000 rows)`);
  assert.equal(yielded.at(-1)?.step, "fixture.live", "the live file is still read after the truncated rotation");
  assert.equal(recorded.length, 1, "one row names the truncated rotation");
  const row = recorded[0]!;
  assert.equal(row.step, "ledger.archive_truncated");
  assert.equal(row.archive, name);
  assert.equal(row.rows_read, archived.length);
  // Everything gzip could decode from the cut bytes, the unit rotationStartOffset resumes from.
  assert.equal(row.decompressed_offset, gunzipSync(cut, { finishFlush: constants.Z_SYNC_FLUSH }).length);
  assert.equal(row.compressed_bytes, cut.length);
  assert.equal(row.error, "Z_BUF_ERROR");
});

test("W1-T16757 criterion 2: a real file sink reports once per archive size, never for an intact one, and the read directory stays byte-identical", async (t) => {
  const { dir, name } = fixture(t, 0.7);
  const intact = fixture(t, 1);
  // A real file sink, as main installs: it appends to a ledger file OUTSIDE the directory being read.
  const reportPath = join(ownedFixtureDir(t, "truncation-report").dir, "ledger.ndjson");
  const sources: LedgerArchiveTruncationSource[] = [];
  t.after(installLedgerArchiveTruncationSink((row, source) => {
    sources.push(source);
    appendFileSync(reportPath, `${JSON.stringify(row)}\n`);
  }));
  const noReportWhileScanning = (expected: number) => () =>
    assert.equal(reportsAt(reportPath).length, expected, "no report is written while the scan is still yielding rows");

  const before = snapshot(dir);
  const intactBefore = snapshot(intact.dir);
  const firstRead = await readAll(dir, { duringScan: noReportWhileScanning(0) });
  assert.equal(firstRead.at(-1)?.step, "fixture.live", "the scan reached the live row after the truncated rotation");
  assert.deepEqual(reportsAt(reportPath).map((row) => row.archive), [name], "the report lands once the read has ended");
  assert.deepEqual(sources.map((source) => source.stateDir), [dir], "the sink is told which directory was read");
  assert.deepEqual(snapshot(dir), before, "the state directory read is byte-identical after a truncated read");

  await readAll(dir, { duringScan: noReportWhileScanning(1) });
  assert.equal(reportsAt(reportPath).length, 1, "a second read of the same truncated archive records no second row");
  assert.deepEqual(snapshot(dir), before, "and still leaves the read directory byte-identical");

  const intactRows = await readAll(intact.dir, { duringScan: noReportWhileScanning(1) });
  assert.equal(intactRows.filter((row) => row.step === "fixture.row").length, 1000, "positive control: the intact rotation reads whole");
  assert.equal(reportsAt(reportPath).length, 1, "an intact archive records none");
  assert.deepEqual(snapshot(intact.dir), intactBefore, "the intact state directory is not written");

  const archivePath = join(dir, name);
  const changedSize = readFileSync(archivePath);
  writeFileSync(archivePath, changedSize.subarray(0, changedSize.length - 1));
  const resized = snapshot(dir);
  await readAll(dir, { duringScan: noReportWhileScanning(1) });
  await readAll(dir, { duringScan: noReportWhileScanning(2) });
  assert.equal(reportsAt(reportPath).length, 2, "a different compressed size reports once again, then deduplicates");
  assert.deepEqual(snapshot(dir), resized, "the re-fetched archive's directory is byte-identical after both reads");
});

test("W1-T16757 criterion 3: no sink, even one appending into the read directory, changes that scan's rows or unread paths, and a throwing sink never fails the read", async (t) => {
  for (const io of [undefined, noSnapshotIO]) {
    const { dir, live, name } = fixture(t, 0.7);
    const unreadWithout: string[] = [];
    const without = await readAll(dir, { onUnreadArchive: (path) => unreadWithout.push(path), io });
    assert.deepEqual(without.filter((row) => row.step === "fixture.row").map((row) => row.n),
      without.filter((row) => row.step === "fixture.row").map((_, index) => index), "the rows before the cut, in order");
    // Hostile on purpose: main never writes into the read directory, but the invariant must not depend on that.
    const restore = installLedgerArchiveTruncationSink((row) => {
      appendFileSync(live, `${JSON.stringify({ ...row, ts: "2026-12-03T00:00:00.000Z", run_id: "diagnostic" })}\n`);
    });
    const unreadWith: string[] = [];
    const liveBytesBefore = statSync(live).size;
    let withSink: Array<Record<string, unknown>>;
    try {
      withSink = await readAll(dir, { onUnreadArchive: (path) => unreadWith.push(path), io,
        duringScan: () => assert.equal(statSync(live).size, liveBytesBefore, "the sink has not run mid-scan") });
    } finally {
      restore();
    }
    assert.deepEqual(withSink, without, `the rows yielded are those of a read with no sink (io: ${io ? "no-snapshot" : "real"})`);
    assert.deepEqual(unreadWith, unreadWithout, "the unread paths are those of a read with no sink");
    assert.deepEqual(unreadWith.map((path) => path.split("/").pop()), [name]);
    assert.ok(statSync(live).size > liveBytesBefore, "the hostile sink appended once the scan had ended");
    const after = await readAll(dir, { io });
    assert.deepEqual(after.filter((row) => row.run_id === "diagnostic").map((row) => row.step), ["ledger.archive_truncated"],
      "positive control: the sink really wrote, and only the NEXT scan sees it");
  }

  const throwing = fixture(t, 0.7);
  const unreadWithout: string[] = [];
  const without = await readAll(throwing.dir, { onUnreadArchive: (path) => unreadWithout.push(path) });
  const throwRestore = installLedgerArchiveTruncationSink(() => { throw new Error("sink down"); });
  t.after(throwRestore);
  const unreadThrown: string[] = [];
  const rowsFromThrow = await readAll(throwing.dir, { onUnreadArchive: (path) => unreadThrown.push(path) });
  assert.deepEqual(rowsFromThrow, without, "a throwing sink does not fail or change the best-effort read");
  assert.deepEqual(unreadThrown, unreadWithout);
  throwRestore();
  const retried = recording(t);
  await readAll(throwing.dir);
  assert.equal(retried.length, 1, "a failed report is offered again on a later read");
});
