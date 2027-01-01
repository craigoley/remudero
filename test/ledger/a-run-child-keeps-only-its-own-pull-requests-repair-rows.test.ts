// A repair in a process of its own asks for the repair history of one pull request. Its reader kept every pull request's rows
// compressed all the same, as the daemon's must, and compressing them took longer than anything it then did with them. In such a
// process the reader now keeps only the rows it was asked for. The memory census counts what a reader holds, packed or not.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { markRunChildProcessActor } from "#src/lib/ledger.js";
import { ledgerMemoHolders, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { readSweepRepairHistory } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
let second = 0;
const row = (step: string, more: Row): Row => ({ ts: new Date(Date.UTC(2026, 11, 1) + second++ * 1000).toISOString(), step, run_id: `r-${second}`, ...more });
const dispatch = (pr: number): Row => row("fix.dispatch", { task_id: `W1-T${pr}`, pr_number: pr });
/** One round of each of 50 pull requests, and how one of them ended. */
const rounds = (): Row[] => [...Array.from({ length: 50 }, (_, at) => dispatch(at + 1)), row("pr.terminal", { pr_number: 9, state: "merged" })];

function corpus(t: TestContext) {
  const ledger = writeLedger(rounds(), { scope: t, rotations: [1, 2].map((n) => ({ at: `2026-12-0${n}T12:00:00.000Z`, gz: n === 1, rows: rounds() })) });
  const census = () => ledgerMemoHolders().find((holder) => holder.name === "sweep.repair-history")?.entries ?? 0;
  const before = census();
  const ask = async (...pulls: number[]) => (await readSweepRepairHistory(ledger.path, pulls.map((pr) => ({ taskId: `W1-T${pr}`, prNumber: pr })))).rows;
  const want = (...pulls: number[]) => readLedgerUnionRecordsSync(ledger.dir, { step: ["fix.dispatch", "pr.terminal"], refuseIncomplete: true }).rows
    .filter((value) => value.step === "pr.terminal" || pulls.includes(Number(value.pr_number)));
  return { ledger, ask, want, held: () => census() - before };
}

/** This process as the entry of a run child marks it. The runner's own mark would make it a test, so it is off meanwhile. */
function asRunChild(t: TestContext): void {
  const runner = process.env.NODE_TEST_CONTEXT;
  const restore = markRunChildProcessActor();
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { restore(); if (runner !== undefined) process.env.NODE_TEST_CONTEXT = runner; });
}

test("a run child's repair history holds only the rows of the pull request it asked for", async (t) => {
  const { ledger, ask, want, held } = corpus(t);
  asRunChild(t);
  assert.deepEqual(await ask(3), want(3));
  assert.equal(held(), 6, "its own three rounds and the three rows on how a pull request ended");

  ledger.append([dispatch(3), dispatch(4)]);
  assert.deepEqual(await ask(3), want(3), "a round added since is read");
  assert.equal(held(), 7, "another pull request's new round is not kept");
  appendFileSync(ledger.path, JSON.stringify(dispatch(3)));
  assert.deepEqual(await ask(3), want(3), "a last line without its line break is read too");
  appendFileSync(ledger.path, "\n");

  assert.deepEqual(await ask(5), want(5), "another pull request's rows are read again from the archives");
  assert.deepEqual(await ask(3), want(3));
  assert.deepEqual(await ask(3, 5), want(3, 5));
  const all = (await readSweepRepairHistory(ledger.path)).rows;
  assert.equal(all.length, want(...Array.from({ length: 50 }, (_, at) => at + 1)).length, "a read that names nobody still gets every row");
  assert.deepEqual(await ask(3), want(3));
});

test("the daemon still keeps every pull request's repair rows for its next question", async (t) => {
  const { ask, want, held } = corpus(t);
  assert.deepEqual(await ask(3), want(3));
  assert.equal(held(), 153, "all of them, packed");
});
