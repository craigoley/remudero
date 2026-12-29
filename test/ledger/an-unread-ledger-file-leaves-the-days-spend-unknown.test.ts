// W1-T19745: a caller that spends against the day's cost gets no figure while a ledger file of the day cannot be read.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createLedgerDayRowsReader, readLedgerDayRows, readWholeLedgerDayRows, type LedgerDayRows } from "#src/lib/ledger-day-rows.js";
import { compactedArchiveName } from "#src/lib/ledger.js";
import { realLedgerFs } from "#src/lib/ledger-union.js";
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

test("W1-T19745: archives merged into one during the read are found in their merged file and hold nothing", (scope) => {
  const ledger = writeLedger([row("R3", "2026-11-24T11:00:00.000Z")], { scope });
  const early = row("R1", "2026-11-24T00:10:00.000Z");
  const late = row("R2", "2026-11-24T04:10:00.000Z");
  const sources = [TODAY, "ledger.2026-11-24T05-00-00-000Z.ndjson.gz"];
  writeFileSync(join(ledger.dir, sources[0]!), gzipSync(`${JSON.stringify(early)}\n`));
  writeFileSync(join(ledger.dir, sources[1]!), gzipSync(`${JSON.stringify(late)}\n`));
  let merged = false;
  const reader = createLedgerDayRowsReader("w1-t19745-merge", {
    ...realLedgerFs,
    // The merge lands after the listing named its sources and before the first one is opened.
    readFileSync: (path) => {
      if (!merged && path === join(ledger.dir, sources[0]!)) {
        merged = true;
        writeFileSync(join(ledger.dir, compactedArchiveName(late.ts)), gzipSync(`${JSON.stringify(early)}\n${JSON.stringify(late)}\n`));
        for (const source of sources) rmSync(join(ledger.dir, source));
      }
      return realLedgerFs.readFileSync(path);
    },
  });
  const seen: string[][] = [];
  const day = readWholeLedgerDayRows(ledger.dir, NOW, (dir, nowMs) => {
    const answer = reader(dir, nowMs);
    seen.push(answer.read.unread);
    return answer;
  });
  assert.deepEqual(day.rows.map((r) => r.run_id), ["R1", "R2", "R3"]);
  assert.deepEqual(seen, [[]], "W1-T19763: the first read finds the merged file itself");
});
