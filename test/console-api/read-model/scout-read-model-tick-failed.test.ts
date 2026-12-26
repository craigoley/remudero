// W1-T19100: the scout's recurring `read_model.tick_failed`. Most of its rows were one fault: serve lists an
// instance from the checkout's registry before the host has installed it, and each try failed with ENOENT on
// `<instance>/state`. W1-T18787 ended that cause; these hold it ended, and hold that a real failure still records.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { READ_MODEL_MAX_BACKOFF_MS, createReadModelTicker, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { closeReadModelFixture, readModelFixtureDir, type ReadModelFixtureScope } from "#test/helpers/read-model-fixture.js";

const T0 = Date.parse("2026-12-24T20:00:00.000Z");

/** Core, installed, and `game`, listed where serve would mount it but with no folder yet. */
function fleet(t: ReadModelFixtureScope) {
  const stateDir = readModelFixtureDir(t, "tick-failed-state");
  const coreLedger = join(readModelFixtureDir(t, "tick-failed-core"), "core", "state");
  const gameLedger = join(readModelFixtureDir(t, "tick-failed-mounts"), "game", "state");
  const install = (dir: string): void => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ledger.ndjson"), `${JSON.stringify({ ts: new Date(T0).toISOString(), step: "run.start", run_id: "row" })}\n`);
  };
  install(coreLedger);
  let ms = T0;
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const ticker = createReadModelTicker({
    stateDir, instances: [{ name: "core", ledgerDir: coreLedger }, { name: "game", ledgerDir: gameLedger }],
    clock, holder: "tick-failed", oracle: "off", views: [],
    post: (m: ReadModelWorkerMessage) => { if (m.type === "log") logs.push({ step: m.step, extra: m.extra }); },
  });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  return {
    gameLedger, install,
    /** The clock passes the longest back-off each time, so every tick is a new try. */
    tries: (n: number): void => {
      for (let i = 0; i < n; i++) {
        ticker.tick();
        ms += READ_MODEL_MAX_BACKOFF_MS + 1;
      }
    },
    rows: (step: string) => logs.filter((l) => l.step === step).map((l) => l.extra),
  };
}

test("W1-T19100: read_model.tick_failed no longer recurs", (t) => {
  const f = fleet(t);
  f.tries(20);
  assert.deepEqual(f.rows("read_model.tick_failed"), [], "a listed instance with no folder yet fails no tick");
  assert.deepEqual(f.rows("read_model.not_installed").map((r) => r.instance), ["game"], "the wait is recorded once");
  f.install(f.gameLedger);
  f.tries(3);
  assert.deepEqual(f.rows("read_model.tick_failed"), [], "and none once it is installed");
});

test("W1-T19100: the symptom is still recorded when its failure occurs", (t) => {
  const f = fleet(t);
  f.install(f.gameLedger);
  f.tries(2);
  assert.deepEqual(f.rows("read_model.tick_failed"), []);
  rmSync(dirname(f.gameLedger), { recursive: true });
  f.tries(2);
  const failed = f.rows("read_model.tick_failed");
  assert.deepEqual(failed.map((r) => [r.instance, r.failures]), [["game", 1], ["game", 2]]);
  assert.match(String(failed[0]?.error), /^ENOENT/);
});
