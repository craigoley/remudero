/**
 * A dispatch gate that has only the live ledger to go by scans it once for a whole pass.
 *
 * The gate asks for each candidate whether its dispatches repeat. Without the snapshot's index, each question read the
 * time of every row and looked through every row for the task. OBSERVED 2026-12-26 on core: 95 of the daemon's 1,597 busy
 * seconds in one half hour.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createNativeTargetRepository } from "#src/cli/commands/daemon.js";
import { hasRepeatedTaskAttributableLifetimeDispatches, readLedgerSnapshot, type GitHub } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { breakerGateFor } from "#test/helpers/run-task-test.js";

const NOW = Date.parse("2026-12-26T18:00:00.000Z");
const TASKS = Array.from({ length: 40 }, (_, i) => `W1-T${9000 + i}`);

/** Every third task was started twice, the others once, among rows that say nothing about starts. */
function ledger(t: TestContext) {
  const rows = Array.from({ length: 2_000 }, (_, i) => ({ ts: new Date(NOW - (2_000 - i) * 1_000).toISOString(),
    task_id: TASKS[i % TASKS.length]!, run_id: `R${i % TASKS.length}`, step: "worker.progress", repo: "game" as string }));
  TASKS.forEach((task, i) => {
    for (const run of i % 3 === 0 ? ["a", "b"] : ["a"]) {
      rows.push({ ts: new Date(NOW).toISOString(), task_id: task, run_id: `${task}-${run}`, step: "run.start", repo: "game" });
    }
  });
  const { dir: root } = ownedFixtureDir(t, "live-only-gate");
  return { root, rows: rows.length, path: writeLedger(rows, { dir: `${root}/state` }).path };
}

/** Asks `exceeded` about every task, then compares cost and answers with a full scan. */
function assertOneScan(t: TestContext, exceeded: (id: string) => boolean, path: string, rows: number): void {
  const parse = t.mock.method(Date, "parse");
  const answers = TASKS.map((task) => exceeded(task));
  const parsed = parse.mock.callCount();
  parse.mock.restore();

  assert.ok(parsed >= rows, "positive control: the pass read every row's time");
  assert.ok(parsed < 4 * rows, `${TASKS.length} candidates cost ${parsed} time reads over ${rows} rows`);
  assert.deepEqual(answers, TASKS.map((_, i) => i % 3 === 0));
  const plain = readLedgerSnapshot(path).lines;
  assert.deepEqual(answers, TASKS.map((task) => hasRepeatedTaskAttributableLifetimeDispatches(plain, task)), "a full scan answers the same");
}

test("the daemon's own gate without an archived history reads the rows' times once for all its candidates", (t) => {
  const { path, rows } = ledger(t);
  assertOneScan(t, breakerGateFor(path, []).isLifetimeCapExceeded, path, rows);
});

test("a target repository's gate reads the rows' times once for all its candidates", (t) => {
  const { root, path, rows } = ledger(t);
  assertOneScan(t, createNativeTargetRepository(root, "acme", "game", {} as GitHub).governors.isLifetimeCapExceeded, path, rows);
});
