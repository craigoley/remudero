import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readBoardResume, watchBoardFacts, writeBoardResume } from "#src/lib/board-resume.js";
import { fixedClock } from "#src/lib/clock.js";
import { createLedgerProjector, isFactStep, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { runConsistencyCheck } from "#src/lib/read-model-consistency.js";
import { acquireLease, flushReadModelTransactions } from "#src/lib/read-model-db.js";
import { makeTempDir } from "#src/lib/tmp.js";

const T0 = Date.parse("2026-09-30T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A step no code keeps; the old code of this suite kept it. */
const LEFT = "suite.step_that_left";
const ROWS = 12;

/** A store built by code that kept {@link LEFT}: twelve minutes of rows, every second one of that step, one of those priced. */
function builtByOldCode(t: TestContext) {
  const ledgerDir = makeTempDir("fact-step-left-rows");
  const stateDir = makeTempDir("fact-step-left-state");
  const db = openProjectorReadModel(stateDir, "core", fixedClock(T0));
  t.after(async () => {
    db.close();
    await flushReadModelTransactions();
    for (const dir of [ledgerDir, stateDir]) rmSync(dir, { recursive: true, force: true });
  });
  const lines = Array.from({ length: ROWS }, (_, i) => JSON.stringify({ ts: new Date(T0 + i * MINUTE).toISOString(), step: i % 2 ? LEFT : "run.start",
    task_id: i % 2 ? "DAEMON" : `W1-T${i}`, run_id: `r${i}`, ...(i === 5 ? { cost_usd: 0.25 } : {}) }));
  writeFileSync(join(ledgerDir, "ledger.ndjson"), `${lines.join("\n")}\n`);
  const lease = acquireLease(db, { clock: fixedClock(T0 + HOUR), ttlMs: 24 * HOUR });
  assert.ok(lease.ok);
  const start = (atMs: number, factStep = isFactStep): void => {
    createLedgerProjector({ ledgerDir, db, lease: lease.lease, clock: fixedClock(atMs), factStep }).tick();
  };
  start(T0 + HOUR, (step) => step === LEFT || isFactStep(step));
  // The old code's set is not this code's: the store says so.
  db.prepare("DELETE FROM meta WHERE k = 'fact_steps_cut'").run();
  /** The rolling check over the whole history, newest slice first, three minutes at a time. */
  const checkAll = (): string[] => Array.from({ length: ROWS / 3 }, (_, i) => T0 + (ROWS - 3 * (i + 1)) * MINUTE).map((t0, i) => runConsistencyCheck({ db, ledgerDir,
    instance: "core", metricLedgerPath: join(stateDir, "ledger.ndjson"), lease: lease.lease, clock: fixedClock(T0 + (3 + i) * HOUR), window: { t0, t1: t0 + 3 * MINUTE - 1 } }).outcome);
  const stored = (): unknown[] => db.prepare("SELECT run_id FROM fact WHERE step = ? ORDER BY seq").all(LEFT).map((r) => r.run_id);
  return { db, lease: lease.lease, start, checkAll, stored };
}

test("W1-T20444 criterion 1: the facts of a step the code no longer keeps leave in the first pass, and the checks find nothing to repair", (t) => {
  const f = builtByOldCode(t);
  assert.equal(f.stored().length, ROWS / 2, "control: the old code kept them");
  const generation = Number(f.db.meta("generation"));
  f.start(T0 + 2 * HOUR);
  assert.deepEqual(f.stored(), ["r5"]);
  assert.equal(Number(f.db.meta("generation")), generation + 1, "a reader of the store sees that its facts moved");
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM fact").get()!.n, ROWS / 2 + 1, "the kept steps keep their facts");
  assert.deepEqual(f.checkAll(), ["agree", "agree", "agree", "agree"]);
  f.start(T0 + 10 * HOUR);
  assert.equal(Number(f.db.meta("generation")), generation + 1, "the next start has nothing to remove");
});

test("W1-T20444 criterion 2: a board saved after the pass is usable when the checks have gone through the whole history", (t) => {
  const f = builtByOldCode(t);
  f.start(T0 + 2 * HOUR);
  const through = Number(f.db.prepare("SELECT max(seq) AS seq FROM fact").get()!.seq);
  const revision = watchBoardFacts(f.db, f.lease);
  assert.ok(writeBoardResume(f.db, f.lease, "code", through, revision, { rows: 1 }));
  f.checkAll();
  const saved = readBoardResume(f.db, "code");
  assert.ok(saved.ok);
  assert.deepEqual([saved.through, saved.removed], [through, []]);
});

test("W1-T20444 criterion 3: a priced row of a step that is not kept stays in the store", (t) => {
  const f = builtByOldCode(t);
  f.start(T0 + 2 * HOUR);
  assert.deepEqual(f.stored(), ["r5"], "the pass itself leaves it: a later check would only put it back");
  f.checkAll();
  assert.deepEqual(f.stored(), ["r5"]);
});
