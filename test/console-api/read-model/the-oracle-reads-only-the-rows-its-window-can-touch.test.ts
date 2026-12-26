/**
 * W1-T19159 — the oracle reads the facts and the projected rows that its window can touch, not the whole tables.
 *
 * On 2026-12-26 a slice of 12,500 rows took core's store 83 to 395 s, since each read all of `fact` and copied each run.
 */
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import { createLedgerProjector, LEDGER_ROW_PROJECTIONS, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { compareWindow, type OracleWindow } from "#src/lib/read-model-consistency.js";
import { acquireLease, flushReadModelTransactions, type ReadModelDb } from "#src/lib/read-model-db.js";
import { makeTempDir } from "#src/lib/tmp.js";

const T0 = Date.parse("2026-12-26T12:00:00.000Z");
const at = (s: number): string => new Date(T0 + s * 1000).toISOString();
const line = (s: number, step: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ ts: at(s), step, ...extra });
const run = (i: number): Record<string, string> => ({ task_id: `W1-T${i}`, run_id: `r${i}` });
const archive = (s: number): string => `ledger.${at(s).replace(/[:.]/g, "-")}.ndjson`;
const WINDOW: OracleWindow = { t0: T0, t1: T0 + 100_000 };
const WHOLE = LEDGER_ROW_PROJECTIONS.map(({ rowKeys: _, ...projection }) => projection);

const BEFORE = Array.from({ length: 400 }, (_, i) => line(i - 1000, "run.start", run(1000 + i)));
const LINES = [
  line(1, "run.start", run(1)), line(2, "worker.activity", { ...run(1), event_kind: "working", requested_model: "a" }),
  line(3, "sweep.disposed", { task_id: "W1-T2", pr_number: 7, disposition: "wait" }), line(4, "run.start", run(2)),
  line(5, "sweep.disposed", { task_id: "W1-T2", pr_number: 7, disposition: "wait" }), line(6, "pr.opened", { ...run(2), pr_url: "https://github.com/o/r/pull/7" }),
  line(7, "worker.activity", { ...run(2), event_kind: "message", served_model: "b" }), line(8, "run.start", run(3)),
  line(9, "pr.merged", { ...run(2), pr_url: "https://github.com/o/r/pull/7" }), line(10, "daemon.boot"),
];
/** No step, no time, and a run named by a number: rows that no projection places. */
const ODD = [JSON.stringify({ ts: at(11), note: "no step" }), JSON.stringify({ step: "run.start", ...run(4) }), line(12, "run.start", { task_id: 5, run_id: 5 })];

/** A store that has read a ledger which was rotated twice inside the window: one gzip archive, one plain one, the live file. */
function store(t: TestContext): { db: ReadModelDb; rows: string } {
  const rows = makeTempDir("oracle-window-rows"), state = makeTempDir("oracle-window-state");
  const text = (lines: string[]): string => `${lines.join("\n")}\n`;
  writeFileSync(join(rows, `${archive(4.5)}.gz`), gzipSync(text([...BEFORE, ...LINES.slice(0, 5)])));
  writeFileSync(join(rows, archive(8.5)), text(LINES.slice(3, 8)));
  writeFileSync(join(rows, "ledger.ndjson"), text([...LINES.slice(7), ...ODD]));
  const clock = fixedClock(T0 + 60_000), db = openProjectorReadModel(state, "core", clock);
  t.after(async () => {
    db.close();
    await flushReadModelTransactions();
    for (const dir of [rows, state]) rmSync(dir, { recursive: true, force: true });
  });
  const lease = acquireLease(db, { clock });
  assert.ok(lease.ok);
  createLedgerProjector({ ledgerDir: rows, db, lease: lease.lease, clock }).tick();
  return { db, rows };
}

/** `db`, with each statement that ran and how many rows it gave. */
function watched(db: ReadModelDb): { db: ReadModelDb; read: Map<string, number> } {
  const read = new Map<string, number>();
  const prepare: ReadModelDb["prepare"] = (sql, opts) => {
    const statement = db.prepare(sql, opts);
    const count = (n: number): void => void read.set(sql, (read.get(sql) ?? 0) + n);
    return {
      run: (...args) => statement.run(...args), get: (...args) => statement.get(...args),
      all: (...args) => { const got = statement.all(...args); count(got.length); return got; },
      * iterate(...args) { count(0); for (const row of statement.iterate(...args)) { count(1); yield row; } },
    };
  };
  return { db: new Proxy(db, { get: (target, key) => key === "prepare" ? prepare : Reflect.get(target, key, target) }), read };
}

const drift = (db: ReadModelDb, rows: string, window = WINDOW, projections = LEDGER_ROW_PROJECTIONS) => {
  const { missing, ledgerLost, factMissing, factCorrupt, projectionMissing, projectionExtra, expectedFacts, ledgerRows } = compareWindow(db, rows, window, { projections });
  return { missing, ledgerLost, factMissing, factCorrupt, projectionMissing, projectionExtra, expectedFacts, ledgerRows };
};

test("W1-T19159 criterion 1: no read of the window's facts goes through the whole table", (t) => {
  const { db, rows } = store(t), seen = watched(db);
  assert.deepEqual(drift(seen.db, rows).factCorrupt, []);
  const reads = [...seen.read.keys()].filter((sql) => /\bFROM fact\b/.test(sql));
  assert.equal(reads.length, 1, "the comparison reads the facts once");
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${reads[0]!}`).all(WINDOW.t0, WINDOW.t1).map((row) => String(row.detail));
  assert.deepEqual(plan.filter((step) => /^SCAN (f|fact)\b/.test(step)), []);
  assert.ok(plan.some((step) => step.includes("fact_step (step=? AND ts_ms>? AND ts_ms<?)")), plan.join("; "));
});

test("W1-T19159 criterion 2: of the task and run tables only the rows that the window's lines name are copied", (t) => {
  const { db, rows } = store(t);
  assert.ok(Number(db.prepare("SELECT count(*) AS n FROM run_activity").get()!.n) > 400, "the store holds runs that the window does not name");
  // The second window ends before the latest run, whose number the replay still has to go on from.
  const before: OracleWindow = { t0: T0, t1: T0 + 2500 };
  assert.equal(db.prepare("SELECT run_id FROM run_activity ORDER BY seq DESC LIMIT 1").get()!.run_id, "r2");
  for (const [window, named] of [
    [WINDOW, { task_activity: 3, task_activity_sweep: 1, run_activity: 3, run_worker: 2 }],
    [before, { task_activity: 1, task_activity_sweep: 0, run_activity: 1, run_worker: 1 }],
  ] as const) {
    const seen = watched(db);
    assert.deepEqual(drift(seen.db, rows, window).projectionMissing, []);
    for (const [table, count] of Object.entries(named)) {
      const copied = [...seen.read].filter(([sql]) => new RegExp(`\\bFROM ${table}\\b`).test(sql)).reduce((sum, [, n]) => sum + n, 0);
      assert.equal(copied, count, `${table}: ${copied} rows were copied`);
    }
  }
});

/** Each planted fault, with what the oracle reported for it before it read less. */
const FAULTS: ReadonlyArray<readonly [name: string, sql: string, found: Record<string, number>]> = [
  ["nothing", "SELECT 1", {}],
  ["a fact that no line explains", `INSERT INTO fact(ts, ts_ms, step, body) VALUES('${at(5)}', ${T0 + 5000}, 'zz.unknown', '{}')`, { factCorrupt: 1 }],
  ["a fact with no step", `INSERT INTO fact(ts, ts_ms, step, body) VALUES('${at(5)}', ${T0 + 5000}, '', '{}')`, { factCorrupt: 1 }],
  ["a fact kept twice", `INSERT INTO fact(ts, ts_ms, step, task_id, run_id, body) SELECT ts, ts_ms, step, task_id, run_id, body FROM fact WHERE ts_ms = ${T0 + 1000}`, { factCorrupt: 1 }],
  ["a fact under another step", `UPDATE fact SET step = 'aa.other' WHERE ts_ms = ${T0 + 4000}`, { factCorrupt: 1, factMissing: 1 }],
  ["a fact at a time outside the window", `UPDATE fact SET ts_ms = 5 WHERE ts_ms = ${T0 + 4000}`, { factMissing: 1 }],
  ["a lost fact", `DELETE FROM fact WHERE ts_ms = ${T0 + 8000}`, { factMissing: 1 }],
  ["no facts at all", "DELETE FROM fact", { factMissing: -1 }],
  ["a lost run", "DELETE FROM run_activity WHERE run_id = 'r3'", { projectionMissing: 1 }],
  ["a run dated too early", `UPDATE run_activity SET ts_ms = 5 WHERE run_id = 'r2'`, { projectionMissing: 1 }],
  ["no runs at all", "DELETE FROM run_activity", { projectionMissing: 3 }],
  ["a lost worker row", "DELETE FROM run_worker WHERE run_id = 'r1'", { projectionMissing: 1 }],
  ["a task dated too early", "UPDATE task_activity SET ts_ms = 5 WHERE task_id = 'W1-T1'", { projectionMissing: 1 }],
  ["a lost pull request", "DELETE FROM task_activity_sweep", { projectionMissing: -1 }],
  ["a kept row that no line explains", `INSERT INTO repo_row(ts_ms, h, body) VALUES(${T0 + 5000}, 5, '{}')`, { projectionExtra: 1 }],
  ["a changed kept row", `UPDATE repo_row SET body = '{}' WHERE ts_ms = ${T0 + 8000}`, { projectionMissing: 1, projectionExtra: 1 }],
  // No line of the window can show these two, so neither the whole copy nor the named rows ever found them.
  ["a run that no line names", "INSERT INTO run_activity VALUES('W1-T999', 'r999', 5, '', 9999)", {}],
  ["a run dated too late", `UPDATE run_activity SET ts_ms = ${T0 + 9_000_000} WHERE run_id = 'r2'`, {}],
];
test("W1-T19159 invariant: each planted fault gives the same missing and extra rows as a comparison with the whole tables", (t) => {
  for (const [name, sql, found] of FAULTS) {
    const { db, rows } = store(t);
    db.exec(sql);
    const got = drift(db, rows);
    const counts = Object.fromEntries((["missing", "ledgerLost", "factMissing", "factCorrupt", "projectionMissing", "projectionExtra"] as const)
      .flatMap((kind) => got[kind].length > 0 ? [[kind, found[kind] === -1 ? -1 : got[kind].length]] : []));
    assert.deepEqual(counts, found, name);
    // From the first moment, so the lines without a time are in it too; then one that starts between two rotations.
    for (const window of [WINDOW, { t0: 0, t1: WINDOW.t1 }, { t0: T0 + 4000, t1: T0 + 9000 }]) {
      assert.deepEqual(drift(db, rows, window), drift(db, rows, window, WHOLE), name);
      const inRange = db.prepare("SELECT count(*) AS n FROM fact WHERE ts_ms BETWEEN ? AND ?").get(window.t0, window.t1)!.n;
      const seen = watched(db);
      drift(seen.db, rows, window);
      assert.equal([...seen.read].find(([read]) => /\bFROM fact\b/.test(read))![1], inRange, name);
    }
  }
});

test("W1-T19159: several lost runs are numbered after a run that no line names, as in a comparison with the whole tables", (t) => {
  const { db, rows } = store(t);
  db.exec(`INSERT INTO run_activity VALUES('W1-T999', 'r999', 5, '', 9000); INSERT INTO run_worker VALUES('W1-T999', 'r999', 5, '', '{}', '{}', 7000);
    DELETE FROM run_activity WHERE run_id IN ('r1', 'r2', 'r3'); DELETE FROM run_worker WHERE run_id IN ('r1', 'r2')`);
  const got = drift(db, rows);
  assert.deepEqual(got, drift(db, rows, WINDOW, WHOLE));
  const numbers = (table: string): string[] => got.projectionMissing.filter((row) => row.includes(table)).map((row) => /"seq","?(\d+)/.exec(row)?.[1] ?? row).sort();
  assert.deepEqual(numbers("run_worker"), ["7001", "7002"]);
  assert.equal(numbers("run_activity").length, 3);
  assert.ok(numbers("run_activity").every((n) => Number(n) > 9000), "each is numbered after the run that no line names");
});
