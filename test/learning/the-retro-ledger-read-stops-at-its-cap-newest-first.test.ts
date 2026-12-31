import assert from "node:assert/strict";
import { createReadStream, existsSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { openLedgerUnion, type LedgerUnionStreamIO } from "#src/lib/ledger-union.js";
import {
  buildGather, readRetroLedgerNdjson, renderGather, reportRetroLedgerTruncation, retroLedgerScopeNote,
} from "#src/lib/retro.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const oldCut = "2026-09-01T00:00:00.000Z";
const newCut = "2026-09-02T00:00:00.000Z";
const liveTs = "2026-09-03T00:00:00.000Z";
const row = (id: string, ts = liveTs) => ({ ts, step: id });
const cost = (line: string) => Buffer.byteLength(line) + 1;
const plain = "ledger.2026-09-02T00-00-00-000Z.ndjson";
const gzip = "ledger.2026-09-01T00-00-00-000Z.ndjson.gz";

function observedIO() {
  const opened: string[] = [];
  const io: LedgerUnionStreamIO = {
    readdirSync: (dir) => readdirSync(dir),
    existsSync,
    statSync: (path) => statSync(path),
    createReadStream: (path, opts) => {
      opened.push(basename(path));
      return createReadStream(path, opts);
    },
  };
  return { opened, io };
}

function corpus(t: TestContext) {
  return writeLedger([row("live")], {
    scope: t,
    rotations: [{ at: oldCut, rows: [row("old", oldCut)], gz: true }, { at: newCut, rows: [row("new", newCut)] }],
  });
}

/** Original retention loop, consuming the union's default oldest-first traversal. */
async function oldestFirst(dir: string, maxBytes: number, maxRows: number, sinceTs?: string) {
  const retained = new Map<string, number>();
  let bytes = 0;
  for await (const record of openLedgerUnion(dir, { sinceTs, dedupe: false })) {
    const line = JSON.stringify(record);
    const prior = retained.get(line);
    if (prior !== undefined) {
      retained.delete(line);
      bytes -= prior;
    }
    const size = cost(line);
    while (retained.size > 0 && (bytes + size > maxBytes || retained.size >= maxRows)) {
      const [oldest, oldSize] = retained.entries().next().value!;
      retained.delete(oldest);
      bytes -= oldSize;
    }
    retained.set(line, size);
    bytes += size;
  }
  return { ndjson: [...retained.keys()].join("\n"), rowsKept: retained.size };
}

test("W1-T10275: the newest-first retro read keeps the rows the oldest-first read kept", async (t) => {
  const repeat = row("repeat", newCut);
  const wide = { ...row("wide", newCut), pad: "🌿".repeat(40) };
  const { dir } = writeLedger([row("live-a"), repeat, row("live-b"), repeat], {
    scope: t,
    rotations: [
      { at: oldCut, gz: true, rows: [row("old", oldCut), row("old-b", oldCut)] },
      { at: newCut, rows: [repeat, wide, row("recent", newCut)] },
    ],
  });
  const { dir: oversizedDir } = writeLedger([wide], { scope: t, rotations: [{ at: oldCut, rows: [row("old", oldCut)] }] });
  for (const [state, maxBytes, maxRows, sinceTs] of [
    [dir, 1000, 100, undefined], [dir, 1000, 4, undefined], [dir, 1000, 100, newCut],
    [dir, 220, 100, undefined], [dir, 1, 100, undefined], [oversizedDir, 1, 100, undefined],
  ] as const) {
    const read = await readRetroLedgerNdjson(state, { maxBytes, maxRows, sinceTs });
    assert.deepEqual({ ndjson: read.ndjson, rowsKept: read.rowsKept }, await oldestFirst(state, maxBytes, maxRows, sinceTs));
    assert.equal(read.order, "newest-first");
  }
});

test("W1-T10275: the retro read opens no rotation older than the one that filled its cap", async (t) => {
  const { dir } = corpus(t);
  for (const limits of [{ maxRows: 2 }, { maxBytes: cost(JSON.stringify(row("live"))) + cost(JSON.stringify(row("new", newCut))) }]) {
    const { io, opened } = observedIO();
    const read = await readRetroLedgerNdjson(dir, limits, io);
    assert.deepEqual(opened, ["ledger.ndjson", plain]);
    assert.equal(read.rowsKept, 2);
    assert.equal(read.rotationsOpened, 1);
  }
  const { io, opened } = observedIO();
  const read = await readRetroLedgerNdjson(dir, { maxRows: 1, sinceTs: newCut }, io);
  assert.deepEqual(opened, ["ledger.ndjson"]);
  assert.equal(read.unreadRotations, 1, "a rotation outside the window is excluded from unread counts");
});

test("W1-T10275: a retro read that stopped early reports the rotations it never opened", async (t) => {
  const { dir, path } = corpus(t);
  const read = await readRetroLedgerNdjson(dir, { maxRows: 1 });
  const skippedBytes = statSync(join(dir, plain)).size + statSync(join(dir, gzip)).size;
  const rows: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  assert.equal(reportRetroLedgerTruncation(read, {
    ledgerPath: path, runId: "RETRO-1", append: (_path, entry) => rows.push(entry), warn: (message) => warnings.push(message),
  }), true);
  assert.equal(rows.length, 2);
  const [scan, truncated] = rows;
  assert.deepEqual(scan, {
    run_id: "RETRO-1", task_id: "RETRO", step: "retro.ledger_read", order: "newest-first", fallback_rotation: undefined,
    unread_rotations: 2, unread_rotation_bytes: skippedBytes, oldest_kept_ts: liveTs, rotations_opened: 0,
    rows_read: 1, rows_kept: 1, bytes_read: cost(JSON.stringify(row("live"))), ms: read.ms,
  });
  assert.ok(read.ms >= 0);
  assert.equal(truncated!.step, "retro.ledger_read.truncated");
  assert.equal(truncated!.unread_rotations, 2);
  assert.equal(truncated!.unread_rotation_bytes, skippedBytes);
  assert.equal(truncated!.oldest_kept_ts, liveTs);
  assert.equal(truncated!.dropped_rows, 0);
  assert.equal(truncated!.dropped_bytes, 0);
  assert.match(warnings[0]!, /2 older rotation\(s\) were not read/);
  assert.match(retroLedgerScopeNote(read), /2 older rotation\(s\) were not read/);
  const gather = buildGather({ ledgerNdjson: JSON.stringify(scan), learningsMd: "" });
  assert.match(renderGather(gather), /Previous ledger read opened 0 rotations, skipped 2/);
});

test("W1-T10275: an unorderable rotation sends the retro read back to oldest-first", async (t) => {
  const { dir, path } = writeLedger([row("live")], {
    scope: t,
    rotations: [{ at: "manual", gz: true, rows: [row("manual", oldCut)] }, { at: newCut, rows: [row("new", newCut)] }],
  });
  const { io, opened } = observedIO();
  const read = await readRetroLedgerNdjson(dir, { maxRows: 2 }, io);
  assert.deepEqual(opened, [plain, "ledger.manual.ndjson.gz", "ledger.ndjson"]);
  assert.equal(read.ndjson, (await oldestFirst(dir, 1000, 2)).ndjson);
  const rows: Array<Record<string, unknown>> = [];
  reportRetroLedgerTruncation(read, { ledgerPath: path, runId: "RETRO-1", append: (_path, entry) => rows.push(entry), warn: () => {} });
  assert.equal(rows.length, 2);
  for (const entry of rows) {
    assert.equal(entry.order, "oldest-first-fallback");
    assert.equal(entry.fallback_rotation, "ledger.manual.ndjson.gz");
    assert.equal(entry.unread_rotations, 0);
  }
});

test("retro keeps the unread count when a skipped rotation's size is unavailable", async (t) => {
  const { dir } = corpus(t);
  const { io, opened } = observedIO();
  io.statSync = (path) => statSync(basename(path) === gzip ? join(dir, "moved") : path);
  const read = await readRetroLedgerNdjson(dir, { maxRows: 1 }, io);
  assert.deepEqual(opened, ["ledger.ndjson"]);
  assert.equal(read.unreadRotations, 2);
  assert.equal(read.unreadRotationBytes, undefined);
});

test("retro restarts in oldest-first order when an archive moves during the newest-first pass", async (t) => {
  const { dir } = corpus(t);
  const { io, opened } = observedIO();
  const open = io.createReadStream;
  const replacement = "ledger.2026-09-02T00-00-01-000Z.ndjson";
  io.createReadStream = (path, options) => {
    if (basename(path) === plain) renameSync(path, join(dir, replacement));
    return open(path, options);
  };
  const read = await readRetroLedgerNdjson(dir, { maxRows: 2 }, io);
  assert.deepEqual(opened, ["ledger.ndjson", plain, gzip, replacement, "ledger.ndjson"]);
  assert.equal(read.ndjson, (await oldestFirst(dir, 1000, 2)).ndjson);
  assert.equal(read.order, "oldest-first-fallback");
  assert.equal(read.fallbackRotation, plain);
  assert.equal(read.rotationsOpened, 3);
});
