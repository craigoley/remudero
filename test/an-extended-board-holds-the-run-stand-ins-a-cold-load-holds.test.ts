import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BOARD_RUN_ACTIVITY_STEP, createBoardProjection, type BoardProjection, type Row } from "#src/lib/board-projection.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { acquireLease, type ReadModelDb } from "#src/lib/read-model-db.js";
import type { GitHub } from "#src/lib/status.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const time = (offset: number): string => new Date(Date.UTC(2026, 11, 20) + offset * 1000).toISOString();
const ms = Date.parse(time(60));
const clock = { now: () => ms, date: () => new Date(ms), iso: () => time(60) };
const TASK = "W1-T1";
const row = (step: string, run_id: string, offset: number, extra: Row = {}): Row =>
  ({ ts: time(offset), step, task_id: TASK, run_id, host: "test", ...extra });
const fact = (run: string, offset: number): Row => row("implement.done", run, offset);
const activity = (run: string, offset: number): Row => row("worker.tool_lineage", run, offset);
const sweep = (run: string, offset: number): Row => row("sweep.disposed", run, offset, { pr_number: 42, disposition: "waiting" });

function fixture(t: TestContext) {
  const dir = readModelFixtureDir(t, "extended-board").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const db = openProjectorReadModel(dir, "core", clock);
  onReadModelClose(t, () => db.close());
  const acquired = acquireLease(db, { clock, ttlMs: 100_000 });
  assert.ok(acquired.ok);
  const projector = createLedgerProjector({ db, lease: acquired.lease, ledgerDir: dir, clock });
  const board = (source = db): BoardProjection => createBoardProjection({
    db: source, ledgerPath, clock, readPlan: () => ({ tasks: [], byId: new Map() }),
    github: {} as GitHub, githubGeneration: () => "test",
    readCreditStore: () => ({}), readCreditOverrideFile: () => "",
  });
  return {
    db, board,
    append(...rows: Row[]) {
      appendFileSync(ledgerPath, rows.map((entry) => JSON.stringify(entry) + "\n").join(""));
      projector.tick();
    },
    deleteFact(seq: number) {
      assert.equal(db.prepare("DELETE FROM fact WHERE seq = ?").run(seq).changes, 1);
    },
    parity(extended: BoardProjection) {
      assert.ok(extended.update({ force: true }).caughtUp);
      const fresh = board();
      assert.ok(fresh.update({ force: true }).caughtUp);
      assert.deepEqual(standIns(extended), standIns(fresh));
      return standIns(extended);
    },
  };
}

const standIns = (board: BoardProjection): unknown[] => board.rows()
  .filter((entry) => entry.step === BOARD_RUN_ACTIVITY_STEP)
  .map((entry) => [entry.task_id, entry.run_id, entry.ts]);

test("W1-T14054 criterion 1: a late fact at the same instant keeps the cold load's stand-in", (t) => {
  const f = fixture(t);
  f.append(activity("older", 10));
  const extended = f.board();
  f.parity(extended);
  f.append(fact("other", 10));
  assert.deepEqual(f.parity(extended), [[TASK, "older", time(10)]]);
});

test("W1-T14054 criterion 2: a repeated sweep fact restores the older run's stand-in", (t) => {
  const f = fixture(t);
  f.append(sweep("newer", 1), activity("older", 10), activity("newer", 20));
  const extended = f.board();
  assert.deepEqual(f.parity(extended), [[TASK, "newer", time(20)]]);
  f.append(sweep("newer", 30));
  assert.deepEqual(f.parity(extended), [[TASK, "older", time(10)]]);
});

test("W1-T14054: restoring an activity slot considers the worker stand-in", (t) => {
  const f = fixture(t);
  f.append(
    row("worker.activity", "worker", 25, { event_kind: "working", requested_model: "sonnet" }),
    sweep("newer", 1), activity("older", 10), activity("newer", 20),
  );
  const extended = f.board();
  f.parity(extended);
  f.append(sweep("newer", 30));
  assert.deepEqual(f.parity(extended), [[TASK, "worker", time(25)]]);
});

test("W1-T14054 criterion 2: a withdrawn stand-in's slot goes to its run's worker row before an older run's activity", (t) => {
  const f = fixture(t);
  f.append(
    sweep("newer", 1), activity("older", 10),
    row("worker.activity", "newer", 20, { event_kind: "working", requested_model: "sonnet" }),
  );
  const extended = f.board();
  assert.deepEqual(f.parity(extended), [[TASK, "newer", time(20)]]);
  // The repeat empties the slot that skips repeats. The worker row at 20 takes it, so "older" at 10 must not come back.
  f.append(sweep("newer", 30));
  assert.deepEqual(f.parity(extended), []);
});

test("W1-T14054 criterion 3: a second deletion during reset is included in the same update", (t) => {
  const f = fixture(t);
  f.append(fact("anchor", 1), fact("older", 10), fact("newer", 20));
  const seqs = f.db.prepare("SELECT seq FROM fact ORDER BY seq").all();
  let replay = false;
  let deletedDuringReplay = false;
  const watched: ReadModelDb = {
    ...f.db,
    prepare(sql, options) {
      const statement = f.db.prepare(sql, options);
      if (!sql.startsWith("SELECT seq, ts, ts_ms, step, body FROM fact WHERE seq >")) return statement;
      return {
        ...statement,
        *iterate(...args) {
          yield* statement.iterate(...args);
          if (replay && args[0] === 0 && !deletedDuringReplay) {
            deletedDuringReplay = true;
            f.deleteFact(Number(seqs[2]!.seq));
          }
        },
      };
    },
  };
  const extended = f.board(watched);
  assert.deepEqual(f.parity(extended), []);
  assert.equal(extended.index(extended.rows()).byStep.get("implement.done")?.length, 3);
  f.deleteFact(Number(seqs[1]!.seq));
  replay = true;
  assert.deepEqual(f.parity(extended), [[TASK, "newer", time(20)]]);
  assert.ok(deletedDuringReplay);
});

test("W1-T14054 criterion 4: seeded fact, activity, repeat and deletion sequences match every cold load", (t) => {
  const f = fixture(t);
  const extended = f.board();
  let seed = 14054;
  const choose = (max: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 12) % max;
  };
  for (let i = 0; i < 180; i++) {
    const run = `run-${choose(5)}`;
    const offset = 1 + choose(40);
    switch (choose(5)) {
      case 0: f.append(fact(run, offset)); break;
      case 1: f.append(activity(run, offset)); break;
      case 2: f.append(sweep(run, offset)); break;
      case 3: f.append(row("worker.activity", run, offset, { event_kind: "working", requested_model: "sonnet" })); break;
      case 4: {
        const facts = f.db.prepare("SELECT seq FROM fact ORDER BY seq").all();
        if (facts.length) f.deleteFact(Number(facts[choose(facts.length)]!.seq));
        break;
      }
    }
    f.parity(extended);
  }
});
