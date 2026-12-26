import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { addedFactSteps, createLedgerProjector, isFactStep, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { ORACLE_CLOSED_LAG_MS, runConsistencyCheck } from "#src/lib/read-model-consistency.js";
import { acquireLease, flushReadModelTransactions } from "#src/lib/read-model-db.js";
import { makeTempDir } from "#src/lib/tmp.js";

const T0 = Date.parse("2026-09-30T12:00:00.000Z");
const HOUR = 3_600_000;
const JOINED = T0 + HOUR;
const FIRST_CHECK = T0 + 2 * HOUR;
const STEP = "run_child.boot_settlement";

/** A store whose old code kept no fact for {@link STEP}, then restarted at {@link JOINED} on code that does. */
function upgraded(t: TestContext) {
  const ledgerDir = makeTempDir("fact-step-rows");
  const stateDir = makeTempDir("fact-step-state");
  const db = openProjectorReadModel(stateDir, "core", fixedClock(T0));
  t.after(async () => {
    db.close();
    await flushReadModelTransactions();
    for (const dir of [ledgerDir, stateDir]) rmSync(dir, { recursive: true, force: true });
  });
  const lines = Array.from({ length: 12 }, (_, i) => JSON.stringify({ ts: new Date(T0 + i * 60_000).toISOString(), step: i % 2 ? STEP : "run.start", task_id: `W1-T${i}`, run_id: `r${i}` }));
  const write = (rows: string[]): void => writeFileSync(join(ledgerDir, "ledger.ndjson"), `${rows.join("\n")}\n`);
  write(lines);
  const lease = acquireLease(db, { clock: fixedClock(T0 + HOUR / 2), ttlMs: 24 * HOUR });
  assert.ok(lease.ok);
  const tick = (atMs: number, factStep = isFactStep): void => {
    createLedgerProjector({ ledgerDir, db, lease: lease.lease, clock: fixedClock(atMs), factStep }).tick();
  };
  tick(T0 + HOUR / 2, (step) => step !== STEP && isFactStep(step));
  const known = JSON.parse(db.meta("fact_steps")!) as Record<string, number>;
  delete known[STEP];
  db.prepare("UPDATE meta SET v = ? WHERE k = 'fact_steps'").run(JSON.stringify(known));
  tick(JOINED);
  const titles: string[] = [];
  const issues = { create: (title: string) => `https://github.com/o/r/issues/${titles.push(title)}` };
  const metricLedgerPath = join(stateDir, "ledger.ndjson");
  const check = (atMs: number, t0: number, t1 = atMs - ORACLE_CLOSED_LAG_MS) => runConsistencyCheck({ db, ledgerDir, instance: "core", metricLedgerPath,
    lease: lease.lease, clock: fixedClock(atMs), window: { t0, t1 }, escalation: { issues, ledgerPath: metricLedgerPath, runId: "oracle" } });
  const facts = (): number => Number(db.prepare("SELECT count(*) AS n FROM fact WHERE step = ?").get(STEP)!.n);
  return { db, lines, write, tick, check, facts, titles };
}

test("older rows of a step that joined the fact set are filled in and page no one", (t) => {
  const f = upgraded(t);
  assert.deepEqual([...addedFactSteps(f.db)], [[STEP, JOINED]]);
  assert.equal(f.facts(), 0, "control: the old code kept none of them");
  assert.equal(f.db.prepare("DELETE FROM fact WHERE task_id = 'W1-T0'").run().changes, 1, "control: one fact is really lost");
  assert.equal(f.check(FIRST_CHECK, T0, T0 + 5 * 60_000).healedRows, 4, "the old cycle's last slice heals it and fills its part");
  const next = f.check(FIRST_CHECK + HOUR, T0 + 5 * 60_000 + 1);
  assert.deepEqual([next.outcome, next.escalationReasons], ["healed", []], "the new cycle reaches the rest");
  assert.equal(f.facts(), 6, "every older row now has its fact");
  assert.deepEqual(f.titles, []);
  assert.equal(f.check(FIRST_CHECK + 2 * HOUR, T0).outcome, "agree");
});

test("a fact lost after its step joined still pages when it recurs, and a filled-in slice is no earlier heal", (t) => {
  const f = upgraded(t);
  f.write([...f.lines, JSON.stringify({ ts: new Date(JOINED + 60_000).toISOString(), step: STEP, task_id: "W1-T99", run_id: "r99" })]);
  f.tick(JOINED + 120_000);
  assert.equal(f.check(FIRST_CHECK, T0).healedRows, 6);
  const lose = (): unknown => f.db.prepare("DELETE FROM fact WHERE task_id = 'W1-T99'").run();
  lose();
  assert.equal(f.check(FIRST_CHECK + HOUR, T0).outcome, "healed", "the first real loss heals: the fill before it does not count");
  lose();
  assert.equal(f.check(FIRST_CHECK + 2 * HOUR, T0).outcome, "escalated");
  assert.equal(f.titles.length, 1);
});

test("a store that never dated its fact steps, or was just emptied, has no added step", (t) => {
  const f = upgraded(t);
  f.db.prepare("DELETE FROM meta WHERE k = 'fact_steps'").run();
  f.tick(JOINED + HOUR);
  assert.equal(addedFactSteps(f.db).size, 0);
  const known = JSON.parse(f.db.meta("fact_steps")!) as Record<string, number>;
  assert.equal(known[STEP], 0);
  delete known[STEP];
  f.db.prepare("UPDATE meta SET v = ? WHERE k = 'fact_steps'").run(JSON.stringify(known));
  f.db.prepare("UPDATE meta SET v = '3' WHERE k = 'projection:fact'").run();
  f.tick(JOINED + 2 * HOUR);
  assert.equal(addedFactSteps(f.db).size, 0, "a replayed store read every row with today's set");
  assert.equal(f.facts(), 6);
});
