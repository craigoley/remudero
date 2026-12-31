import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { test, type TestContext } from "node:test";
import {
  createLedgerRotationMemo,
  installLedgerRotationReadSink,
  LEDGER_ROTATION_READS_WINDOW_MS,
  ledgerFileRangeDigests,
  ledgerLineDigests,
  ledgerRotationDigests,
  ledgerRotationEntries,
  openLedgerUnion,
  type LedgerRotationLineStore,
  type LedgerRotationReads,
} from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const row = { ts: "2026-12-19T00:00:00.000Z", step: "garden.stuck", task: "fixture" };

function gzipRotation(t: TestContext, archiveRow: Record<string, unknown>) {
  const { dir } = writeLedger([], { scope: t, rotations: [{ at: row.ts, gz: true, rows: [archiveRow] }] });
  const entries = ledgerRotationEntries(readdirSync(dir), dir);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.form, "gzip");
  return { dir, entry };
}

function watchRotationReads(t: TestContext) {
  const readings: LedgerRotationReads[] = [];
  let now = 0;
  t.after(installLedgerRotationReadSink((reading) => readings.push(reading), () => now));
  return {
    readings,
    elapseWindow() { now += LEDGER_ROTATION_READS_WINDOW_MS; },
  };
}

test("W1-T19695 criterion 1: a durable-digest hit on a gzip rotation books no inflate", async (t) => {
  const { dir, entry } = gzipRotation(t, row);
  const { readings, elapseWindow } = watchRotationReads(t);
  const identity = (rows: Array<Record<string, unknown>>) => rows;
  const makeMemo = () => createLedgerRotationMemo(identity, { holder: "memo", durableDigest: { reducerVersion: "1" } });
  const makeDigest = () => ledgerRotationDigests(dir, identity, { holder: "records", reducerVersion: "1" });
  const makeLineStore = () => ledgerLineDigests(dir, { holder: "lines", version: "1", steps: [row.step] });
  const unexpectedParse = () => { throw new Error("the rotation hook must supply its own records"); };
  const readStoredRows = async (rotationLines: LedgerRotationLineStore) => {
    const rows: Array<Record<string, unknown>> = [];
    for await (const record of openLedgerUnion(dir, { step: row.step, rotationLines })) rows.push(record);
    return rows;
  };

  await makeMemo().load([entry]);
  assert.deepEqual(makeDigest().rotationRecords(entry, unexpectedParse).rows, [row]);
  elapseWindow();
  assert.deepEqual(await readStoredRows(makeLineStore()), [row]);
  assert.equal(readings.length, 1, "the cold reads publish a booking window");
  assert.deepEqual(readings[0].sites.map(({ inflates }) => inflates), [1, 1, 1], "each cold reader books one inflate");
  readings.length = 0;

  // A booking after the deadline publishes immediately, including an erroneous zero-byte inflate.
  elapseWindow();
  const memo = makeMemo();
  await memo.load([entry]);
  assert.equal(memo.retention().digestHits, 1);
  assert.deepEqual(memo.pass().rotationRecords(entry, unexpectedParse).rows, [row]);

  elapseWindow();
  const digest = makeDigest();
  assert.deepEqual(digest.rotationRecords(entry, unexpectedParse).rows, [row]);
  assert.equal(digest.counts().hits, 1);

  elapseWindow();
  const lineStore = makeLineStore();
  assert.deepEqual(await readStoredRows(lineStore), [row]);
  assert.equal(lineStore.counts().hits, 1);

  assert.deepEqual(readings, [], "durable hits through the memo, record hook and line store book no inflates");
});

function digestWholeRotation(path: string, bytes: number) {
  return ledgerFileRangeDigests(path, "gzip", [{ start: 0, end: bytes }]);
}

test("W1-T19695 criterion 2: a range digest over a gzip rotation books the bytes it inflated", async (t) => {
  const archiveRow = { ...row, detail: "café ".repeat(8_000) };
  const raw = Buffer.from(`${JSON.stringify(archiveRow)}\n`);
  const { entry } = gzipRotation(t, archiveRow);
  const gzBytes = statSync(entry.path).size;
  assert.ok(gzBytes < raw.length);
  const { readings, elapseWindow } = watchRotationReads(t);
  elapseWindow();

  assert.deepEqual(await digestWholeRotation(entry.path, raw.length), [createHash("sha256").update(raw).digest("hex")]);
  assert.equal(readings.length, 1);
  assert.equal(readings[0].sites.length, 1);
  const [{ site, ...usage }] = readings[0].sites;
  assert.match(site, /#digestWholeRotation$/);
  assert.deepEqual(usage, { inflates: 1, gzBytes, bytes: raw.length });
});
