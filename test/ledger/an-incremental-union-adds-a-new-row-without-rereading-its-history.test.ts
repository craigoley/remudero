import assert from "node:assert/strict";
import { appendFileSync, rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { createIncrementalLedgerUnion, readLedgerUnionRecordsSync, type LedgerUnionRecordRead } from "#src/lib/ledger-union.js";
import { writeLedger, type LedgerFixture } from "#test/helpers/ledger-fixture.js";

// Synthetic chronology only: no timestamp here is compared with the wall clock or a trailing window.
const at = (n: number): string => new Date(Date.UTC(2026, 9, 1, 0, 0, 0, n)).toISOString();
const verdict = (n: number, run = `run-${n}`) => ({ ts: at(n), step: "verdict", run_id: run });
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

test("a row that lands in the live file joins the union already built, and no earlier row is judged again", (t) => {
  const ledger = fixture(t);
  let judged: string[] = [];
  // The union asks each row it judges for its step, so a watched step names every row judged.
  const watched = (row: Record<string, unknown>): Record<string, unknown> => Object.freeze(Object.defineProperty({ ts: row.ts, run_id: row.run_id }, "step", {
    enumerable: true, get: () => { judged.push(String(row.run_id)); return row.step; },
  }));
  const read = createIncrementalLedgerUnion({ holder: "grow-watched", reducerVersion: "1", project: watched });
  read(ledger.dir, options);
  assert.ok(judged.includes("run-1"), "positive control: a whole union judges its archived rows");
  judged = [];
  ledger.append([other(20), verdict(21)]);
  const grown = read(ledger.dir, options);
  assert.deepEqual(grown.rows.map((row) => row.run_id), ["run-1", "run-3", "run-5", "run-10", "run-21"]);
  // Each kept row is asked again only here, by the assertion above; the read itself asked the new one alone.
  assert.deepEqual([...new Set(judged)], ["run-21"]);
});

/** Everything a union answers, the lines it could not parse included. */
const answer = (read: LedgerUnionRecordRead) => ({ ...read, rows: [...read.rows], tornLines: read.tornLines });

for (const [name, shape] of [
  ["whole rows", {}],
  ["raw-line rows", { rawPattern: /verdict/, project: (row: Record<string, unknown>) => ({ ts: row.ts, step: row.step }) }],
] as const) {
  test(`a union that grows row by row answers what a new union answers: ${name}`, (t) => {
    const ledger = fixture(t);
    const read = createIncrementalLedgerUnion({ holder: `grow-${name}`, reducerVersion: "1", ...shape });
    read(ledger.dir, options);
    const appends: string[][] = [
      [verdict(20)], // a new row
      [verdict(1)], // a replayed archive row
      [verdict(20)], // a replayed live row
      [verdict(20, "same-time")], // another row at a time already seen
      [verdict(31), verdict(30), verdict(31), other(32)], // out of order, one twice in one append
      [{ step: "verdict", run_id: "untimed" }], // no time to look a row up by
      [{ step: "verdict", run_id: "untimed" }, verdict(40)],
      [other(41)],
    ].map((rows) => rows.map((row) => JSON.stringify(row)));
    appends.push([`{"ts":"${at(50)}","step":"verdict","run_id":`, JSON.stringify(verdict(51))]); // a torn line
    appends.push([JSON.stringify(verdict(52))]);
    let last = 0;
    for (const lines of appends) {
      appendFileSync(ledger.path, `${lines.join("\n")}\n`);
      const grown = read(ledger.dir, options);
      const fresh = createIncrementalLedgerUnion({ holder: `fresh-${name}`, reducerVersion: "1", ...shape })(ledger.dir, options);
      assert.deepEqual(answer(grown), answer(fresh), lines.join(" "));
      assert.ok(Object.isFrozen(grown.rows), "the answer is shared between calls");
      last = grown.rows.length;
    }
    if (name === "whole rows") assert.deepEqual(read(ledger.dir, options).rows, readLedgerUnionRecordsSync(ledger.dir, options).rows);
    assert.ok(last > 8, `positive control: rows landed (${last})`);
  });
}
