import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { createReadModelTicker, type ReadModelView, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { closeReadModelFixture, readModelFixtureDir } from "#test/helpers/read-model-fixture.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

const step = "read_model.view_cost_write_failed";
const key = 'view_cost:["sample","core"]';

function fixture(t: TestContext) {
  const stateDir = readModelFixtureDir(t, "view-cost-contention");
  const ledger = writeLedger([], { dir: stateDir });
  switchViewsOn(stateDir, ["sample"], "shadow");
  let now = Date.now(), buildMs = 5;
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const common = { stateDir, instances: [{ name: "core", ledgerDir: stateDir }], holder: "fixture-owner", clock, oracle: "off" as const };
  let observed: Extract<ReadModelWorkerMessage, { type: "state" }> | undefined;
  const projector = createReadModelTicker({ ...common, views: [], post: (msg) => { if (msg.type === "state") observed = msg; } });
  let store: Parameters<ReadModelView["materialize"]>[0]["sourceStore"];
  const view: ReadModelView = {
    name: "sample", version: 1, perInstance: true,
    materialize: ({ sourceStore }) => {
      store = sourceStore;
      now += buildMs;
      return [{ key: "core", data: { unchanged: true }, sources: [] }];
    },
  };
  const views = createReadModelTicker({ ...common, views: [view], viewsOnly: true, lane: "fast", post: (msg) => {
    if (msg.type === "log") appendLedger(ledger.path, { run_id: "SERVE-fixture", task_id: "SERVE", lane: "serve", step: msg.step, ...msg.extra });
  } });
  closeReadModelFixture(t, () => { views.release(); projector.release(); });
  projector.start();
  projector.tick();
  assert.ok(observed);
  views.start();
  views.observe(observed.instances);
  views.tick();
  assert.ok(store);
  const db = store;
  const cost = () => JSON.parse(db.meta(key) ?? "null")?.costMs;
  assert.equal(cost(), 5);

  function contend(releaseAfterFirstFailure: boolean): string[] {
    // The cached body is unchanged. Only its new measured cost needs a write.
    now += 1_000;
    buildMs = 9;
    using blocker = new DatabaseSync(db.path);
    db.exec("PRAGMA busy_timeout = 0");
    blocker.exec("BEGIN IMMEDIATE");
    const exec = db.exec.bind(db);
    const busyErrors: string[] = [];
    // Control when the real SQLite lock clears without sleeping through a busy timeout.
    const observedExec = t.mock.method(db, "exec", (sql: string) => {
      try {
        exec(sql);
      } catch (error) {
        assert.ok(error instanceof Error);
        assert.match(error.message, /database is locked .*\[operation=exec\.begin-immediate\]/);
        busyErrors.push(error.message);
        if (releaseAfterFirstFailure) blocker.exec("ROLLBACK");
        throw error;
      }
    });
    try {
      views.tick();
    } finally {
      observedExec.mock.restore();
      if (blocker.isTransaction) blocker.exec("ROLLBACK");
    }
    return busyErrors;
  }

  return { cost, contend, failures: () => readLedgerLines(ledger.path).filter((row) => row.step === step) };
}

test("W1-T19615: read_model.view_cost_write_failed no longer recurs", (t) => {
  const f = fixture(t);
  assert.equal(f.contend(true).length, 1);
  assert.equal(f.cost(), 9, "the new cost commits after SQLite releases the lock");
  assert.deepEqual(f.failures(), []);
});

test("W1-T19615: the symptom is still recorded when its failure occurs", (t) => {
  const f = fixture(t);
  const busyErrors = f.contend(false);
  assert.equal(busyErrors.length, 2);
  assert.equal(f.cost(), 5);
  const failures = f.failures();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].view, "sample");
  assert.equal(failures[0].instance, "core");
  assert.equal(failures[0].error, busyErrors[1]);
});
