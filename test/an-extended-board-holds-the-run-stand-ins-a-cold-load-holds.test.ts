import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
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
    deleteSourceRow(source: Row) {
      assert.ok(source.step === "sweep.disposed" || source.step === "worker.tool_lineage");
      const lines = readFileSync(ledgerPath, "utf8").trimEnd().split("\n");
      const remaining = lines.filter((line) => line !== JSON.stringify(source));
      assert.equal(remaining.length, lines.length - 1, "exactly one source line is removed");
      writeFileSync(ledgerPath, remaining.join("\n") + "\n");
      assert.ok(projector.tick().liveRestarted, "the projector re-reads the shortened source");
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

test("W1-T20225 criterion 1: deleting a sweep or activity source row restores cold-load parity", async (t) => {
  for (const source of [sweep("newer", 20), activity("newer", 20)]) {
    await t.test(String(source.step), (t) => {
      const f = fixture(t);
      f.append(fact("anchor", 1), activity("older", 10), source);
      const extended = f.board();
      const before = source.step === "sweep.disposed" ? [] : [[TASK, "newer", time(20)]];
      assert.deepEqual(f.parity(extended), before);
      const facts = f.db.prepare("SELECT * FROM fact ORDER BY seq").all();
      f.deleteSourceRow(source);
      assert.deepEqual(f.db.prepare("SELECT * FROM fact ORDER BY seq").all(), facts, "source deletion leaves the fact table alone");
      // A source rewrite retains already projected rows; the incremental board must agree with a cold read of that store.
      assert.deepEqual(f.parity(extended), before);
      f.append(activity("older", 30));
      assert.deepEqual(f.parity(extended), [[TASK, "older", time(30)]]);
    });
  }
});

test("W1-T20225 criterion 2: restoring after the reset retry limit converges to cold-load parity", (t) => {
  const f = fixture(t);
  const sources = [sweep("newer", 5), activity("newer", 25)];
  f.append(fact("anchor", 1), fact("older", 10), activity("older", 15), ...sources);
  const seqs = f.db.prepare("SELECT seq FROM fact ORDER BY seq").all();
  assert.equal(seqs.length, 3);
  let replay = false;
  let replayReads = 0;
  const watched: ReadModelDb = {
    ...f.db,
    prepare(sql, options) {
      const statement = f.db.prepare(sql, options);
      if (!sql.startsWith("SELECT seq, ts, ts_ms, step, body FROM fact WHERE seq >")) return statement;
      return {
        ...statement,
        *iterate(...args) {
          yield* statement.iterate(...args);
          if (replay && args[0] === 0) {
            const source = sources[replayReads++];
            if (source) f.deleteSourceRow(source);
          }
        },
      };
    },
  };
  const extended = f.board(watched);
  assert.deepEqual(f.parity(extended), [[TASK, "newer", time(25)]]);
  f.deleteFact(Number(seqs[1]!.seq));
  const facts = f.db.prepare("SELECT * FROM fact ORDER BY seq").all();
  replay = true;
  const exhausted = extended.update({ force: true });
  assert.equal(replayReads, 2, "both reset replays were invalidated by a source deletion");
  assert.equal(exhausted.caughtUp, false, "the reset retry limit was exhausted");
  assert.equal(exhausted.derived, false, "an unstable replay is not derived");
  f.append(...sources);
  assert.deepEqual(f.db.prepare("SELECT * FROM fact ORDER BY seq").all(), facts, "restoring the sources leaves fact count and sequence unchanged");
  assert.deepEqual(f.parity(extended), [[TASK, "newer", time(25)]]);
  assert.equal(replayReads, 3, "the pending reset is retried even though the fact state already matches");
  const fresh = f.board();
  assert.ok(fresh.update({ force: true }).caughtUp);
  assert.deepEqual(extended.rows(), fresh.rows(), "the restored fold converges in all retained rows");
});

test("W1-T20363 criterion 1: a cold load places each old run without walking the rows after it", (t) => {
  const f = fixture(t);
  const runs = 1_200;
  const many = (step: string, name: string, from: number): Row[] =>
    Array.from({ length: runs }, (_, i) => row(step, `${name}-${i}`, from + i / 100, { task_id: `W1-T${name}${i}` }));
  // Every run row is older than every fact row, so each one belongs before all of them.
  f.append(...many("worker.tool_lineage", "1", 0), ...many("implement.done", "2", 30));
  const cold = f.board();
  const get = Map.prototype.get;
  let lookups = 0;
  Map.prototype.get = function (key: unknown): unknown {
    lookups++;
    return get.call(this, key);
  };
  try {
    while (!cold.update({ force: true }).caughtUp);
  } finally {
    Map.prototype.get = get;
  }
  assert.equal(standIns(cold).length, runs);
  const stamps = cold.rows().slice(1).map((entry) => String(entry.ts));
  assert.deepEqual(stamps, [...stamps].sort());
  assert.ok(lookups < runs * 300, `${lookups} lookups for ${runs} runs: the load walks the rows it already holds`);
});

test("W1-T20363 criterion 2: a restored slot asks for the newest fact of the runs that can take it, not of every run", (t) => {
  const f = fixture(t);
  let asked = 0;
  const counted: ReadModelDb = {
    ...f.db,
    prepare(sql, options) {
      const statement = f.db.prepare(sql, options);
      if (!sql.startsWith("SELECT MAX(ts_ms) AS ms FROM fact WHERE task_id = ? AND run_id = ?")) return statement;
      return { ...statement, get: (...args) => (asked++, statement.get(...args)) };
    },
  };
  const older = Array.from({ length: 200 }, (_, i) => activity(`older-${i}`, 10 + i / 100));
  f.append(sweep("newer", 1), ...older, activity("newer", 20));
  const extended = f.board(counted);
  assert.deepEqual(f.parity(extended), [[TASK, "newer", time(20)]]);
  asked = 0;
  f.append(sweep("newer", 30));
  assert.deepEqual(f.parity(extended), [[TASK, "older-199", time(11.99)]]);
  assert.ok(asked > 0 && asked < 10, `${asked} reads for 200 older runs`);
});
