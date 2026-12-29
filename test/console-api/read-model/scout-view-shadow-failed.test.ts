import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { createReadModelTicker, type ReadModelView } from "#src/lib/read-model-worker.js";
import { readLedgerLines } from "#src/lib/status.js";
import { viewShadowPath } from "#src/lib/view-shadow.js";
import { readShadowCounters } from "#src/lib/view-shadow-store.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { closeReadModelFixture, readModelFixtureDir } from "#test/helpers/read-model-fixture.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

function fixture(t: TestContext) {
  const stateDir = readModelFixtureDir(t, "shadow-contention");
  const ledger = writeLedger([], { dir: stateDir });
  switchViewsOn(stateDir, ["sample"], "shadow");
  let store: Parameters<ReadModelView["materialize"]>[0]["sourceStore"];
  const ticker = createReadModelTicker({
    stateDir, instances: [{ name: "core", ledgerDir: stateDir }], holder: "shadow-fixture", oracle: "off",
    views: [{ name: "sample", version: 1, materialize: ({ sourceStore }) => {
      store = sourceStore;
      return [{ key: "", data: { value: 1 }, sources: [] }];
    } }],
    post: (message) => {
      if (message.type === "log") appendLedger(ledger.path, {
        run_id: "SERVE-fixture", task_id: "SERVE", step: message.step, ...message.extra,
      });
    },
  });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  ticker.tick();
  assert.ok(store);
  const db = store;
  const sample = () => ticker.shadow({ view: "sample", key: "", requests: 3,
    legacy: { data: { value: 1 }, asOfMs: Date.now() } });
  const counters = () => readShadowCounters(viewShadowPath(stateDir), true)?.states.sample;
  assert.equal(sample(), true, "positive control: the view is built and its first sample persisted");
  assert.equal(counters()?.samples, 1);

  function contend(releaseAfterFirstFailure: boolean) {
    using blocker = new DatabaseSync(db.path);
    db.exec("PRAGMA busy_timeout = 0");
    blocker.exec("BEGIN IMMEDIATE");
    const exec = db.exec.bind(db);
    const busyErrors: string[] = [];
    // The kernel supplies real SQLite lock errors; release deterministically at the retry boundary.
    const observedExec = t.mock.method(db, "exec", (sql: string) => {
      try { exec(sql); }
      catch (error) {
        assert.ok(error instanceof Error);
        assert.match(error.message, /database is locked .*\[operation=exec\.begin-immediate\]/);
        busyErrors.push(error.message);
        if (releaseAfterFirstFailure) blocker.exec("ROLLBACK");
        throw error;
      }
    });
    try { return { compared: sample(), busyErrors }; }
    finally {
      observedExec.mock.restore();
      if (blocker.isTransaction) blocker.exec("ROLLBACK");
    }
  }
  return { contend, sample, counters, failures: () => readLedgerLines(ledger.path).filter(row => row.step === "view.shadow_failed") };
}

test("W1-T19560: view.shadow_failed no longer recurs", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 3; i++) {
    const result = f.contend(true);
    assert.equal(result.busyErrors.length, 1);
    assert.equal(result.compared, true);
    assert.equal(f.counters()?.samples, i + 2);
    assert.equal(f.counters()?.requests, (i + 2) * 3, "retrying persistence never counts a request twice");
  }
  assert.deepEqual(f.failures(), []);
});

test("W1-T19560: the symptom is still recorded when its failure occurs", (t) => {
  const f = fixture(t);
  const result = f.contend(false);
  assert.equal(result.compared, false);
  assert.equal(result.busyErrors.length, 2);
  assert.equal(f.counters()?.samples, 1, "a failed save leaves committed evidence unchanged");
  const failures = f.failures();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].view, "sample");
  assert.equal(failures[0].key, "");
  assert.equal(failures[0].error, result.busyErrors[1]);
  assert.equal(f.sample(), true);
  assert.equal(f.counters()?.samples, 3, "the next save reconciles the sample whose persistence failed");
  assert.equal(f.counters()?.requests, 9);
});
