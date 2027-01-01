// A rotation adds one archive to hundreds. Each reader that keeps its union then built the whole answer again, and compared the rows
// of every archive with each other. It now takes the rows of the archives that did not change from its last answer.
import assert from "node:assert/strict";
import { appendFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createIncrementalLedgerUnion, realLedgerFs, type LedgerUnionRecordRead } from "#src/lib/ledger-union.js";
import { writeLedger, type LedgerFixture } from "#test/helpers/ledger-fixture.js";

// Synthetic chronology only: no timestamp here is compared with the wall clock or a trailing window.
const at = (n: number): string => new Date(Date.UTC(2026, 9, 1, 0, 0, 0, n)).toISOString();
const verdict = (n: number, run = `run-${n}`) => ({ ts: at(n), step: "verdict", run_id: run });
const other = (n: number) => ({ ts: at(n), step: "daemon.tick", run_id: `noise-${n}` });
const options = { step: "verdict", refuseIncomplete: true };
const text = (rows: readonly object[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

function fixture(t: TestContext): LedgerFixture {
  const ledger = writeLedger([verdict(10), other(11)], { scope: t, rotations: [
    { at: at(1), rows: [verdict(1), other(2), verdict(3)], gz: true },
    { at: at(5), rows: [other(4), verdict(5), verdict(3)] },
  ] });
  appendFileSync(archive(ledger, 5), "{\"ts\":\"torn\n");
  return ledger;
}
const archive = (ledger: LedgerFixture, n: number): string => join(ledger.dir, `ledger.${at(n).replace(/[:.]/g, "-")}.ndjson`);

/** The live file becomes an archive, and a new live file opens with the rows the rotation carried over. */
function rotate(ledger: LedgerFixture, n: number, carried: readonly object[]): void {
  renameSync(ledger.path, archive(ledger, n));
  writeFileSync(ledger.path, text(carried));
}

/** Everything a union answers, the lines it could not parse included. */
const answer = (read: LedgerUnionRecordRead) => ({ ...read, rows: [...read.rows], tornLines: read.tornLines });
const fresh = (dir: string, shape: object = {}) => createIncrementalLedgerUnion({ holder: "fresh-rotation", reducerVersion: "1", ...shape })(dir, options);

test("an archive that joins a kept union is compared with the history, whose own rows are not judged again", (t) => {
  const ledger = fixture(t);
  let judged: string[] = [];
  // The union asks each row it judges for its step, so a watched step names every row judged.
  const watched = (row: Record<string, unknown>): Record<string, unknown> => Object.freeze(Object.defineProperty({ ts: row.ts, run_id: row.run_id }, "step", {
    enumerable: true, get: () => { judged.push(String(row.run_id)); return row.step; },
  }));
  const read = createIncrementalLedgerUnion({ holder: "rotation-watched", reducerVersion: "1", project: watched });
  read(ledger.dir, options);
  assert.ok(judged.includes("run-1"), "positive control: a whole union judges its archived rows");
  judged = [];
  rotate(ledger, 20, [verdict(10), verdict(21)]);
  const grown = read(ledger.dir, options);
  assert.deepEqual([...new Set(judged)].sort(), ["run-10", "run-21"]);
  assert.deepEqual(grown.rows.map((row) => row.run_id), ["run-1", "run-3", "run-5", "run-10", "run-21"]);
  assert.equal(grown.torn, 1, "a damaged line of a settled archive is still counted");
});

for (const [name, shape] of [
  ["whole rows", {}],
  ["raw-line rows", { rawPattern: /verdict|torn/, project: (row: Record<string, unknown>) => ({ ...("ts" in row ? { ts: row.ts } : {}), step: row.step }) }],
] as const) {
  test(`a union kept across rotations answers what a new union answers: ${name}`, (t) => {
    const ledger = fixture(t);
    const read = createIncrementalLedgerUnion({ holder: `rotated-${name}`, reducerVersion: "1", ...shape });
    read(ledger.dir, options);
    const changes: Array<[string, () => void]> = [
      ["a rotation that carries a row over", () => rotate(ledger, 20, [verdict(10), verdict(21)])],
      ["a rotation before any read of the new rows", () => { ledger.append([verdict(22), verdict(1)]); rotate(ledger, 30, [verdict(22)]); }],
      ["two rotations, one with no wanted row", () => { rotate(ledger, 40, [other(41)]); rotate(ledger, 50, [verdict(51), verdict(10)]); }],
      ["an appended row", () => ledger.append([verdict(52), verdict(30, "same-time")])],
      ["an archive in the middle rewritten", () => appendFileSync(archive(ledger, 20), text([verdict(12), verdict(51)]))],
      ["a rotation after it", () => rotate(ledger, 60, [verdict(61), { step: "verdict", run_id: "untimed" }])],
      ["an unfinished last line", () => appendFileSync(ledger.path, "{\"ts\":")],
      ["a rotation of that file", () => rotate(ledger, 70, [verdict(71)])],
      ["the oldest archive gone", () => rmSync(`${archive(ledger, 1)}.gz`)],
      ["the newest archive gone", () => rmSync(archive(ledger, 70))],
      ["no live file", () => rmSync(ledger.path)],
      ["a live file again", () => writeFileSync(ledger.path, text([verdict(80), verdict(5)]))],
      ["a last rotation", () => rotate(ledger, 90, [verdict(80), verdict(91)])],
    ];
    for (const [what, change] of changes) {
      change();
      const kept = read(ledger.dir, options);
      assert.deepEqual(answer(kept), answer(fresh(ledger.dir, shape)), what);
      assert.ok(Object.isFrozen(kept.rows), "the answer is shared between calls");
    }
    assert.ok(read(ledger.dir, options).rows.length > 8, "positive control: rows landed");
  });
}

test("an archive replaced while a kept union reads is read, and the next answers are whole again", (t) => {
  const ledger = fixture(t);
  let listings = 0;
  let onSecondListing: (() => void) | undefined;
  const read = createIncrementalLedgerUnion({ holder: "rotation-raced", reducerVersion: "1" }, { ...realLedgerFs, readdirSync: (dir) => {
    listings += 1;
    if (listings === 2) onSecondListing?.();
    return realLedgerFs.readdirSync(dir);
  } });
  read(ledger.dir, options);
  rotate(ledger, 20, [verdict(21)]);
  listings = 0;
  // The two oldest archives become one between the reader's own listing and the union's.
  onSecondListing = () => {
    rmSync(`${archive(ledger, 1)}.gz`);
    rmSync(archive(ledger, 5));
    writeFileSync(archive(ledger, 4), text([verdict(1), verdict(3), verdict(4), verdict(5)]));
  };
  const runs = (rows: LedgerUnionRecordRead["rows"]) => rows.map((row) => String(row.run_id)).sort();
  assert.deepEqual(runs(read(ledger.dir, options).rows), runs(fresh(ledger.dir).rows));
  onSecondListing = undefined;
  assert.deepEqual(answer(read(ledger.dir, options)), answer(fresh(ledger.dir)));
  rotate(ledger, 30, [verdict(31)]);
  assert.deepEqual(answer(read(ledger.dir, options)), answer(fresh(ledger.dir)));
});
