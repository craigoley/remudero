import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { appendLedger } from "#src/lib/ledger.js";
import { openShadowCounterDb } from "#src/lib/read-model-db.js";
import { createReadModelWorker, readModelStatusView, readModelSwitchesPath, threadViews } from "#src/lib/read-model-worker.js";
import { viewShadowPath } from "#src/lib/view-shadow.js";
import { saveShadowCounter, shadowCounterPath } from "#src/lib/view-shadow-store.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

async function until(check: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check() && Date.now() < deadline) await sleep(10);
  assert.ok(check(), description);
}

test("W1-T19114: read_model.views_failed no longer recurs", async (t) => {
  const { dir: stateDir } = readModelFixtureDir(t, "views-migration");
  const statusView = readModelStatusView.name;
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  mkdirSync(join(stateDir, "read-model"));
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { [statusView]: "serve" } }));
  const path = viewShadowPath(stateDir);
  // The real writer opens the database before saveShadowCounter commits the migration.
  const counters = openShadowCounterDb(shadowCounterPath(path));
  onReadModelClose(t, () => counters.close());
  const logs: Array<{ step: string; error: unknown }> = [];
  const worker = createReadModelWorker({
    stateDir, instances: [{ name: "core", ledgerDir: stateDir }], tickMs: 20,
    log: (step, extra) => { logs.push({ step, error: extra?.error }); },
  });
  onReadModelClose(t, () => worker.stop());
  worker.start();

  const status = () => worker.body(statusView)?.body.data as { shadow?: Array<{ view: string }> } | undefined;
  const failed = () => logs.find(({ step }) => step === "read_model.views_failed");
  await until(() => status() !== undefined || failed() !== undefined, "the view tick attempted to read uncommitted counters");
  assert.equal(failed(), undefined);
  assert.ok(logs.some(({ step, error }) => step === "view.shadow_failed" && error === "shadow counter migration is not committed"));
  assert.equal(status()?.shadow, undefined);

  saveShadowCounter(path, {}, "repositories", {
    requests: 0, firstRequestMs: null, samples: 0, diffs: { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 },
    streakSamples: 0, streakSinceMs: null, lastRealMs: null,
  }, undefined, counters);
  await until(() => status()?.shadow?.some(({ view }) => view === "repositories") === true, "the running lane picked up the committed counters");
  assert.equal(failed(), undefined);
});

test("W1-T19114: the symptom is still recorded when its failure occurs", async (t) => {
  const { dir: stateDir } = readModelFixtureDir(t, "views-crash");
  const ledger = join(stateDir, "ledger.ndjson");
  writeFileSync(ledger, "");
  const lane = threadViews({
    data: { stateDir, instances: [], tickMs: 1_000, holder: "fixture" },
    workerUrl: new URL("data:text/javascript,throw new Error('view worker crashed')"),
    relay: () => {},
    log: (step, extra) => appendLedger(ledger, { ...extra, step, run_id: "serve", task_id: "serve" }),
  });
  onReadModelClose(t, () => lane.close());
  const rows = () => readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  await until(() => rows().some(({ step }) => step === "read_model.views_failed"), "the worker error reached the ledger");
  assert.equal(rows().find(({ step }) => step === "read_model.views_failed")?.error, "view worker crashed");
  assert.equal(rows().find(({ step }) => step === "read_model.views_failed")?.lane, "fast");
});
