import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { fixedClock } from "#src/lib/clock.js";
import {
  configGardenSpec, configInventory, configMeasurementOffLoop, randomisedRecommendationSource, readConfigGardenLedgerRows,
  runConfigGarden, serveConfigMeasurement, startConfigGarden, type ConfigInventory,
} from "#src/lib/config-gardener.js";
import { gardenStatePath, type GardenerDeps } from "#src/lib/gardener.js";
import type { MountHeadroomCell } from "#src/lib/mount-recommender.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildRegisteredGarden, type GardenBuildContext } from "#src/run-task.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const execFileAsync = promisify(execFile);
const NOW = Date.parse("2026-10-01T12:00:00.000Z");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}config-offloop-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const deps: GardenerDeps = {
    repoRoot: root, stateDir, clock: fixedClock(NOW), seed: 7,
    log: (step, extra) => void events.push({ step, extra }),
    openWorkspace: () => { throw new Error("empty inventory must not open a workspace"); },
  };
  return { root, stateDir, deps, events };
}

function settledRun(i: number): Array<Record<string, unknown>> {
  return [
    { step: "run.start", run_id: `r${i}`, task_id: `W1-T${i}`, type: "implement", risk: "low", task_class: "src", ts: fixedClock(NOW).iso() },
    { step: "implement.done", run_id: `r${i}`, model: "sonnet", effort: "high", cost_usd: 3, num_turns: 4, ts: fixedClock(NOW).iso() },
    { step: "verdict", run_id: `r${i}`, verdict: "merged", cost_usd: 3, ts: fixedClock(NOW).iso() },
  ];
}


// A real default ledger read, with both archive forms and live rows, rather than an async fake.
test("W1-T4969: a timer keeps firing while the config inventory reads the ledger", async (t) => {
  const f = fixture(t);
  const rows = Array.from({ length: 8000 }, (_, i) => settledRun(i)).flat();
  writeLedger(rows.slice(16000), { dir: f.stateDir, rotations: [
    { at: "2026-09-29T00:00:00.000Z", rows: rows.slice(0, 8000), gz: true },
    { at: "2026-09-30T00:00:00.000Z", rows: rows.slice(8000, 16000) },
  ] });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 2);
  t.after(() => clearInterval(timer));
  const control = readConfigGardenLedgerRows(f.stateDir);
  assert.equal(ticks, 0, "positive control: the synchronous read holds the loop");
  assert.equal(control.length, rows.length, "the read sees both rotations and live rows");
  const inventory = await configInventory(f.deps);
  clearInterval(timer);
  assert.ok(ticks > 0, `a timer fired ${ticks} times before the inventory completed`);
  assert.equal(inventory.runs.length, 8000);
  assert.deepEqual(inventory.queued, []);
  let inline: unknown;
  await serveConfigMeasurement({ kind: "inventory", repoRoot: f.root, stateDir: f.stateDir, nowMs: NOW, recommendations: [] }, { postMessage: (reply) => { inline = reply; } });
  assert.deepEqual(inline, { ok: true, value: inventory }, "the worker preserves every inventory field");
});

test("W1-T4969: measurement failures reject, and unavailable mount evidence is logged", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.stateDir, "ledger.2026-09-30T00-00-00-000Z.ndjson.gz"), "not gzip");
  await assert.rejects(() => configInventory(f.deps), /incomplete ledger union/);
  let reply: unknown;
  await serveConfigMeasurement({ kind: "inventory", repoRoot: f.root, stateDir: f.stateDir, nowMs: NOW, recommendations: [] }, { postMessage: (r) => { reply = r; } });
  assert.match(JSON.stringify(reply), /"ok":false.*incomplete ledger union/);
  const input = { kind: "randomised" as const, stateDir: f.stateDir, sinceTs: "2026-09-01T00:00:00.000Z" };
  await assert.rejects(() => configMeasurementOffLoop(input, pathToFileURL(join(f.root, "no-worker.mjs"))), /Cannot find module/);
  const emptyWorker = join(f.root, "empty-worker.mjs");
  writeFileSync(emptyWorker, "process.exit(0);\n");
  await assert.rejects(() => configMeasurementOffLoop(input, pathToFileURL(emptyWorker)), /exited before answering/);
  await assert.rejects(() => configMeasurementOffLoop(input, new URL("https://example.invalid/worker")), /scheme file/);
  const source = randomisedRecommendationSource({ stateDir: f.stateDir, mountsFile: "absent.yaml", codexModel: undefined, log: f.deps.log });
  assert.deepEqual(await source(), []);
  assert.ok(f.events.some((e) => e.step === "config.randomised_recommendations_unread" && typeof e.extra?.error === "string"));
});

test("W1-T4969: the registered config pass awaits its inventory and records async failure", async (t) => {
  const f = fixture(t);
  const ctx: GardenBuildContext = { config: { root: f.root, claudeBin: "/bin/true", overflow: "none" } as GardenBuildContext["config"], repoRoot: f.root, owner: "acme", repo: "remudero", log: f.deps.log, raiseDuplicate: () => "" };
  const pass = await buildRegisteredGarden("config", ctx);
  const pending = pass();
  assert.ok(pending instanceof Promise, "the production caller returns the outstanding inventory completion");
  assert.equal(existsSync(gardenStatePath(f.stateDir, "config")), false);
  await pending;
  assert.ok(f.events.some((e) => e.step === "config.scorecard"), "the scorecard is written before completion is reported");
  rmSync(gardenStatePath(f.stateDir, "config"));
  writeFileSync(join(f.stateDir, "ledger.2026-09-30T00-00-00-000Z.ndjson.gz"), "not gzip");
  await pass();
  assert.ok(f.events.some((e) => e.step === "config.gardener_failed" && /incomplete ledger union/.test(String(e.extra?.error))));
});

test("W1-T4969: the config timer holds its overlap guard until async completion", async (t) => {
  const f = fixture(t);
  const inv: ConfigInventory = { nowIso: fixedClock(NOW).iso(), runs: [], queued: [], recommendations: [], active: [], cooling: [] };
  let calls = 0;
  let release!: (value: ConfigInventory) => void;
  const spec = { ...configGardenSpec(f.deps), inventory: () => { calls++; return new Promise<ConfigInventory>((resolve) => { release = resolve; }); } };
  const garden = startConfigGarden(spec, f.deps, {}, 5);
  t.after(garden.stop);
  await pause(40);
  assert.equal(calls, 1, "ticks cannot overlap a pending inventory");
  release(inv);
  await pause(20);
  assert.equal(calls, 1, "unchanged ticks skip inventory after the completed pass");
  garden.stop();
  const broken = startConfigGarden({ ...spec, cheapFingerprint: () => "changed", inventory: async () => { throw new Error("async inventory failed"); } }, f.deps, {}, 60_000);
  broken.stop();
  await pause(10);
  assert.ok(f.events.some((e) => e.step === "config.gardener_failed" && e.extra?.error === "async inventory failed"));
  const before = f.events.filter((e) => e.step === "config.scorecard").length;
  await assert.rejects(() => runConfigGarden({ ...spec, cheapFingerprint: () => "changed", inventory: async () => { throw new Error("read refused"); } }, f.deps), /read refused/);
  assert.equal(f.events.filter((e) => e.step === "config.scorecard").length, before, "a failed measurement records no successful pass");
});
