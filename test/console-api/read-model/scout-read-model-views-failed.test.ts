import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { appendLedger } from "#src/lib/ledger.js";
import { openShadowCounterDb } from "#src/lib/read-model-db.js";
import { createReadModelWorker, readModelStatusView, readModelSwitchesPath } from "#src/lib/read-model-worker.js";
import { viewShadowPath } from "#src/lib/view-shadow.js";
import { saveShadowCounter, shadowCounterPath } from "#src/lib/view-shadow-store.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

async function until(check: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 60_000;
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
  // SQLite exposes the file before the writer's schema transaction commits.
  writeFileSync(shadowCounterPath(path), "");
  const logs: Array<{ step: string; error: unknown }> = [];
  const worker = createReadModelWorker({
    stateDir, instances: [{ name: "core", ledgerDir: stateDir }], tickMs: 20,
    log: (step, extra) => { logs.push({ step, error: extra?.error }); },
  });
  onReadModelClose(t, () => worker.stop());
  worker.start();

  const status = () => worker.body(statusView)?.body.data as { shadow?: Array<{ view: string }> } | undefined;
  const failed = () => logs.find(({ step }) => step === "read_model.views_failed");
  const refusal = (reason: string) => logs.some(({ step, error }) => step === "view.shadow_failed" && error === reason);
  await until(() => status() !== undefined || failed() !== undefined, "the view tick encountered the empty SQLite file");
  assert.equal(failed(), undefined);
  assert.ok(refusal("no such table: meta"));
  assert.equal(status()?.shadow, undefined);

  // The schema and the initial counter migration commit in separate transactions.
  const counters = openShadowCounterDb(shadowCounterPath(path));
  onReadModelClose(t, () => counters.close());
  await until(() => refusal("shadow counter migration is not committed") || failed() !== undefined, "the view tick encountered the schema before the counter migration");
  assert.equal(failed(), undefined);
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
  mkdirSync(join(stateDir, "read-model"));
  writeFileSync(shadowCounterPath(viewShadowPath(stateDir)), "this file is not a SQLite database");
  const worker = createReadModelWorker({
    stateDir, instances: [{ name: "core", ledgerDir: stateDir }], tickMs: 20,
    log: (step, extra) => appendLedger(ledger, { ...extra, step, run_id: "serve", task_id: "serve" }),
  });
  onReadModelClose(t, () => worker.stop());
  worker.start();
  const rows = () => readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  await until(() => rows().some(({ step }) => step === "read_model.views_failed"), "the worker error reached the ledger");
  assert.equal(rows().find(({ step }) => step === "read_model.views_failed")?.error, "file is not a database");
  assert.equal(rows().find(({ step }) => step === "read_model.views_failed")?.lane, "fast");
});
