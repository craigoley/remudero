import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { createIncrementalLedgerUnion, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { writeLedger, type LedgerFixture } from "#test/helpers/ledger-fixture.js";

// Synthetic chronology only: no timestamp here is compared with the wall clock or a trailing window.
const at = (n: number): string => new Date(Date.UTC(2026, 9, 1, 0, 0, 0, n)).toISOString();
const verdict = (n: number) => ({ ts: at(n), step: "verdict", run_id: `reuse-${n}` });
const other = (n: number) => ({ ts: at(n), step: "daemon.tick", run_id: `noise-${n}` });
const options = { step: "verdict", refuseIncomplete: true };

function fixture(t: TestContext): LedgerFixture {
  const ledger = writeLedger([verdict(10), other(11)], {
    rotations: [
      { at: "2026-10-01T00:00:00.001Z", rows: [verdict(1), other(2), verdict(3)], gz: true },
      { at: "2026-10-01T00:00:00.005Z", rows: [other(4), verdict(5)] },
    ],
  });
  t.after(() => rmSync(ledger.dir, { recursive: true, force: true }));
  return ledger;
}

/** The same question asked of a whole, uncached read: what every answer below must equal. */
const whole = (dir: string) => readLedgerUnionRecordsSync(dir, options);

test("a live file that grows with other steps' rows returns the union already built, unchanged", (t) => {
  const ledger = fixture(t);
  const read = createIncrementalLedgerUnion({ holder: "reuse-unchanged-live", reducerVersion: "1" });
  const first = read(ledger.dir, options);
  assert.equal(first.rows.length, 4, "positive corpus control: three archived verdicts and one live one");
  ledger.append(Array.from({ length: 50 }, (_, i) => other(100 + i)));
  const second = read(ledger.dir, options);
  assert.equal(second, first, "no verdict row landed, so the built union is returned, not rebuilt");
  assert.deepEqual(second.rows, whole(ledger.dir).rows);
  ledger.append([other(200), verdict(201)]);
  const third = read(ledger.dir, options);
  assert.notEqual(third, first, "a verdict row landed, so the union is rebuilt");
  assert.deepEqual(third.rows, whole(ledger.dir).rows);
  assert.equal(third.rows.length, 5);
});

test("a torn line that could be one of its steps' rows is never reused past", (t) => {
  const ledger = fixture(t);
  const read = createIncrementalLedgerUnion({ holder: "reuse-torn-live", reducerVersion: "1" });
  const first = read(ledger.dir, options);
  appendFileSync(ledger.path, `{"ts":"${at(300)}","step":"verdict","run_id":\n`);
  const second = read(ledger.dir, options);
  assert.notEqual(second, first);
  assert.equal(second.torn, whole(ledger.dir).torn);
  assert.equal(second.torn, first.torn + 1);
});

test("a row still being written is read, and reread once its line is complete", (t) => {
  const ledger = fixture(t);
  const read = createIncrementalLedgerUnion({ holder: "reuse-fragment-live", reducerVersion: "1" });
  read(ledger.dir, options);
  appendFileSync(ledger.path, JSON.stringify(verdict(400)));
  const partial = read(ledger.dir, options);
  assert.deepEqual(partial.rows, whole(ledger.dir).rows, "the unfinished line is read exactly as a whole read reads it");
  assert.equal(partial.rows.length, 5);
  appendFileSync(ledger.path, `\n${JSON.stringify(other(401))}\n`);
  const completed = read(ledger.dir, options);
  assert.notEqual(completed, partial, "a union holding an uncommitted line is never reused");
  assert.deepEqual(completed.rows, whole(ledger.dir).rows);
  ledger.append([other(402)]);
  assert.equal(read(ledger.dir, options), completed, "once committed, the next quiet pass reuses it");
});

test("a new rotation is read even when the live file adds nothing for its steps", (t) => {
  const ledger = fixture(t);
  const read = createIncrementalLedgerUnion({ holder: "reuse-new-rotation", reducerVersion: "1" });
  const first = read(ledger.dir, options);
  writeFileSync(join(ledger.dir, "ledger.2026-10-01T00-00-00-007Z.ndjson.gz"),
    gzipSync(Buffer.from(`${JSON.stringify(verdict(7))}\n`)));
  ledger.append([other(500)]);
  const second = read(ledger.dir, options);
  assert.notEqual(second, first);
  assert.deepEqual(second.rows, whole(ledger.dir).rows);
  assert.equal(second.rows.length, 5);
});

test("a live read that fails while checking for reuse reports the live file unread, as a whole read does", (t) => {
  const ledger = fixture(t);
  const read = createIncrementalLedgerUnion({ holder: "reuse-failed-live", reducerVersion: "1" });
  assert.equal(read(ledger.dir, options).ok, true, "positive control: the first read is whole");
  rmSync(ledger.path);
  mkdirSync(ledger.path);
  const after = read(ledger.dir, options);
  const expected = whole(ledger.dir);
  assert.equal(expected.ok, false, "control: a whole read cannot read a directory as the live file");
  assert.equal(after.ok, expected.ok);
  assert.deepEqual(after.unread, expected.unread);
});
