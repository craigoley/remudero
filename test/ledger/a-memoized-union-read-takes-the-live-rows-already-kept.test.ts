// The daemon keeps every row of its live ledger parsed for its sweeps. A read of named steps over a rotation memo parsed that whole
// file again each time. It now takes the rows already kept, and still reads the file wherever the kept rows are not the whole answer.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { createLedgerRotationMemo, readLedgerUnionRecordsMemoized, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { readLiveLedgerRows } from "#src/lib/live-ledger-tail.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const row = (n: number, step = n % 2 === 0 ? "a.wanted" : "a.other"): Row => ({ ts: `2026-12-01T00:00:${String(n).padStart(2, "0")}.000Z`, step, n });
const wanted = { step: ["a.wanted"], refuseIncomplete: true };
const memo = () => createLedgerRotationMemo((rows) => rows.filter((r) => r.step === "a.wanted"));

/** A union of one archive and a live file, where the live file repeats the archive's last row as a rotation leaves it. */
const union = (t: TestContext) =>
  writeLedger([row(4), row(5), row(6), row(7)], { scope: t, rotations: [{ at: "2026-12-01T00:00:05.000Z", rows: [row(1), row(2), row(3), row(4)] }] });

test("a memoized union read hands out the live rows the process already keeps, and answers as a whole read does", async (t) => {
  const ledger = union(t);
  const rotations = memo();
  const cold = await readLedgerUnionRecordsMemoized(ledger.dir, rotations, wanted);
  assert.deepEqual(cold.rows.map((r) => r.n), [2, 4, 6], "control: nothing is kept yet, so the file is read");
  const kept = readLiveLedgerRows(ledger.path);
  assert.equal(cold.rows.some((r) => kept.includes(r)), false);

  const shared = await readLedgerUnionRecordsMemoized(ledger.dir, rotations, wanted);
  assert.equal(shared.rows.at(-1), kept[2], "the very row the process keeps");
  assert.deepEqual({ ...shared, rows: [...shared.rows] }, { ...cold, rows: [...cold.rows] });
  ledger.append([row(8)]);
  const later = await readLedgerUnionRecordsMemoized(ledger.dir, rotations, { ...wanted, sinceTs: "2026-12-01T00:00:05.000Z" });
  assert.deepEqual(later.rows.map((r) => r.n), [6, 8], "an appended row is in the next answer, and the time window still holds");
});

test("a live file with a damaged or unfinished line is read from disk, so the line is still counted", async (t) => {
  for (const [name, text] of [["damaged", "{\"step\":\"a.other\",,}\n"], ["unfinished", "{\"step\":\"a.wan"]] as const) {
    const ledger = union(t);
    readLiveLedgerRows(ledger.path);
    appendFileSync(ledger.path, text);
    const seen = new Set<string>();
    const read = await readLedgerUnionRecordsMemoized(ledger.dir, memo(), { ...wanted, onTorn: (line) => { seen.add(line); } });
    assert.deepEqual([read.torn, [...seen]], [1, [text.trim()]], name);
    assert.deepEqual(read.rows.map((r) => r.n), [2, 4, 6], name);
  }
});

test("a read that filters lines, or whose caller owns its rows, still parses the live file", async (t) => {
  const ledger = union(t);
  const kept = readLiveLedgerRows(ledger.path);
  const filtered = await readLedgerUnionRecordsMemoized(ledger.dir, memo(), { ...wanted, pattern: /"n":6/ });
  assert.deepEqual(filtered.rows.map((r) => r.n), [2, 4, 6], "the memo's rows, then the one live line the pattern keeps");
  const own = readLedgerUnionRecordsSync(ledger.dir, wanted);
  assert.deepEqual(own.rows.map((r) => r.n), [2, 4, 6]);
  assert.equal([...filtered.rows, ...own.rows].some((r) => kept.includes(r)), false);
  appendFileSync(ledger.path, "null\n");
  assert.deepEqual((await readLedgerUnionRecordsMemoized(ledger.dir, memo(), wanted)).rows.map((r) => r.n), [2, 4, 6], "a line that is no row is passed over");
});
