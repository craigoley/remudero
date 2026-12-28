// W1-T19745: a caller that spends against the day's cost gets no figure while a ledger file of the day cannot be read.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { readLedgerDayRows, readWholeLedgerDayRows, type LedgerDayRows } from "#src/lib/ledger-day-rows.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const row = (id: string, ts: string) => ({ ts, run_id: id, task_id: "W1-T1", step: "verdict", verdict: "merged", cost_usd: 40 });
const packed = gzipSync(`${JSON.stringify(row("R1", "2026-11-24T00:10:00.000Z"))}\n`);
const TODAY = "ledger.2026-11-24T03-00-00-000Z.ndjson.gz";
const YESTERDAY = "ledger.2026-11-23T03-00-00-000Z.ndjson.gz";

test("W1-T19745: a file of today that stays unreadable is named and gives no spend, until it can be read", (scope) => {
  const ledger = writeLedger([row("R2", "2026-11-24T11:00:00.000Z")], { scope });
  writeFileSync(join(ledger.dir, TODAY), packed.subarray(0, 30));
  assert.throws(() => readWholeLedgerDayRows(ledger.dir, NOW), new RegExp(`spend is incomplete, unread: ${TODAY}`));
  writeFileSync(join(ledger.dir, TODAY), packed);
  assert.deepEqual(readWholeLedgerDayRows(ledger.dir, NOW).rows.map((r) => r.run_id), ["R1", "R2"]);
});

test("W1-T19745: an unreadable file of an earlier day and a machine with an empty state folder hold nothing", (scope) => {
  const ledger = writeLedger([row("R2", "2026-11-24T11:00:00.000Z")], { scope });
  writeFileSync(join(ledger.dir, YESTERDAY), packed.subarray(0, 30));
  assert.equal(readWholeLedgerDayRows(ledger.dir, NOW).rows.length, 1);
  assert.deepEqual(readWholeLedgerDayRows(writeLedger([], { scope }).dir, NOW).rows, []);
});

test("W1-T19745: a file that is gone for one read only is read again and holds nothing", () => {
  const answer = (unread: string[]): LedgerDayRows => ({ rows: [], read: { dayStart: "", rotations: [], rotationsLoaded: [], liveBytesRead: 0, anchorBytesRead: 0, unread, unchanged: false } });
  const answers = [answer([TODAY]), answer([])];
  let reads = 0;
  const read: typeof readLedgerDayRows = () => answers[reads++]!;
  assert.deepEqual(readWholeLedgerDayRows("state", NOW, read).rows, []);
  assert.equal(reads, 2);
});
