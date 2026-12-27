/**
 * W1-T18790: serve's read-model process ran its threads at V8's default heap growth, so each held several times what it
 * used. It now takes the daemons' own growth percent (plan/policy.yaml `daemonMemory`); a worker thread, which shares
 * serve's V8 flags, does not.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createReadModelWorker, READ_MODEL_PROCESS_MODE_STEP, READ_MODEL_PROCESS_SWITCH, readModelSwitchesPath } from "#src/lib/read-model-worker.js";
import { buildServeServer, type ServeDeps } from "#src/lib/serve.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

type TestCtx = { after: (fn: () => void | Promise<void>) => void };
type Said = { step: string; extra?: Record<string, unknown> };

async function until(done: () => boolean, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await sleep(10);
  assert.ok(done(), what);
}

function withSwitch(t: TestCtx, value: "on" | "off"): void {
  const saved = process.env[READ_MODEL_PROCESS_SWITCH];
  t.after(() => { if (saved === undefined) delete process.env[READ_MODEL_PROCESS_SWITCH]; else process.env[READ_MODEL_PROCESS_SWITCH] = saved; });
  process.env[READ_MODEL_PROCESS_SWITCH] = value;
}

/** A read model with one view, built from `source`, on a thread of the read-model process. */
function world(t: TestCtx, kind: string, source: string) {
  const stateDir = readModelFixtureDir(t, `${kind}-state`).dir;
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  writeFileSync(join(stateDir, "ledger.ndjson"), `${JSON.stringify({ ts: new Date().toISOString(), step: "run.start", task_id: "W1-T1", run_id: "boot" })}\n`);
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { heap: "shadow" } }));
  const modulePath = join(readModelFixtureDir(t, `${kind}-module`).dir, "module.mjs");
  writeFileSync(modulePath, source);
  return { stateDir, instances: [{ name: "core", ledgerDir: stateDir }], viewsModule: pathToFileURL(modulePath).href };
}

/** Parses the same text again and again and keeps only the newest copy, as a lane that reads its files again does. */
const CHURN = `import { getHeapStatistics } from "node:v8";
let data;
const churn = () => {
  const text = JSON.stringify(Array.from({ length: 200000 }, (_, i) => ({ i, name: "row " + i, near: [i, i + 1] })));
  let peak = 0, held;
  for (let pass = 0; pass < 40; pass++) {
    held = JSON.parse(text);
    peak = Math.max(peak, getHeapStatistics().used_heap_size);
  }
  return { rows: held.length, peak };
};
export default [{ name: "heap", version: 1, materialize: () => [{ key: "", data: (data ??= churn()), sources: [] }] }];
`;

test("W1-T18790 criterion 1: under the growth percent a thread of the read-model process peaks lower for the same work", async (t) => {
  withSwitch(t, "on");
  const peakUnder = async (kind: string, processHeapGrowingPercent?: number): Promise<{ rows: number; peak: number }> => {
    const handle = createReadModelWorker({ ...world(t, kind, CHURN), every: () => () => undefined, ...(processHeapGrowingPercent === undefined ? {} : { processHeapGrowingPercent }) });
    onReadModelClose(t, () => void handle.stop());
    handle.start();
    await until(() => handle.body("heap") !== undefined, `${kind}: the view's body arrived`);
    return handle.body("heap")!.body.data as { rows: number; peak: number };
  };
  // A collection that starts late lets one run overshoot, so a pair that shows no lower peak is measured again. Without the
  // percent both threads collect alike, and no pair shows it.
  const pairs: string[] = [];
  let lower = false;
  for (let pair = 1; pair <= 3 && !lower; pair++) {
    const [byDefault, early] = await Promise.all([peakUnder(`growth-default-${pair}`), peakUnder(`growth-early-${pair}`, 50)]);
    assert.deepEqual([byDefault.rows, early.rows], [200_000, 200_000], "control: both did the work");
    lower = early.peak < byDefault.peak * 0.75;
    pairs.push(`${early.peak} of ${byDefault.peak} bytes`);
  }
  assert.ok(lower, `the peak fell in one of ${pairs.length} pairs: ${pairs.join(", ")}`);
});

/** The rows a handle logs about where it runs. */
const modes = (said: readonly Said[]) => said.filter((row) => row.step === READ_MODEL_PROCESS_MODE_STEP).map((row) => row.extra);

test("W1-T18790 criterion 2: a read model on a thread of serve never takes the growth percent", async (t) => {
  const quiet = `export default [{ name: "heap", version: 1, materialize: () => [{ key: "", data: { pid: process.pid }, sources: [] }] }];\n`;
  const said: Said[] = [];
  const started = async (kind: string, value: "on" | "off"): Promise<number> => {
    withSwitch(t, value);
    const handle = createReadModelWorker({ ...world(t, kind, quiet), every: () => () => undefined, processHeapGrowingPercent: 50, log: (step, extra) => void said.push({ step, ...(extra ? { extra } : {}) }) });
    onReadModelClose(t, () => void handle.stop());
    handle.start();
    await until(() => handle.body("heap") !== undefined, `${kind}: the view's body arrived`);
    return (handle.body("heap")!.body.data as { pid: number }).pid;
  };
  assert.equal(await started("growth-thread", "off"), process.pid, "control: the thread runs in this process");
  assert.notEqual(await started("growth-child", "on"), process.pid, "control: the child does not");
  assert.deepEqual(modes(said), [{ mode: "thread", source: "env" }, { mode: "child", source: "env", heap_growing_percent: 50 }]);
});

test("W1-T18790 criterion 3: serve hands its read-model process the percent that policy.yaml sets for the daemons", async (t) => {
  withSwitch(t, "on");
  const root = readModelFixtureDir(t, "growth-serve").dir;
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  mkdirSync(join(root, "plan"));
  writeFileSync(join(root, "plan", "policy.yaml"), "daemonMemory:\n  heapGrowingPercent:\n    value: 40\n");
  const [ledgerPath, planPath, initPath] = [join(stateDir, "ledger.ndjson"), join(root, "plan.yaml"), join(root, "init.json")];
  writeFileSync(ledgerPath, "");
  writeFileSync(planPath, "[]\n");
  const entry = join(root, "child.mjs");
  writeFileSync(entry, `import { writeFileSync } from "node:fs";
process.once("message", (init) => writeFileSync(${JSON.stringify(initPath)}, JSON.stringify({ type: init.type, percent: init.heapGrowingPercent ?? null })));
process.on("disconnect", () => process.exit(0));
`);
  const said: Said[] = [];
  const github = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
  const deps: ServeDeps = {
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath, issues: { close: () => {} }, fleetControlRoot: root, questionsRoot: root, tokens: { read: "r", write: "w" }, consoleSha: "aaaaaaaa",
    resolveCurrentSha: () => "aaaaaaaa", gatewayCheckout: async () => ({ state: "clean" }) as never, githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
    analytics: { readSnapshot: () => new Promise(() => {}) },
    readModel: { workerUrl: pathToFileURL(entry), stopWaitMs: 50, every: () => () => {} },
    log: (step, extra) => void said.push({ step, ...(extra ? { extra } : {}) }),
  };
  const server = buildServeServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    assert.ok((server.address() as AddressInfo).port > 0);
    const init = (): string => { try { return readFileSync(initPath, "utf8"); } catch { return ""; } };
    await until(() => init().endsWith("}"), "the child received its init");
    assert.deepEqual(JSON.parse(init()), { type: "init", percent: 40 });
    assert.deepEqual(modes(said), [{ mode: "child", source: "env", heap_growing_percent: 40 }], "the start's row names it");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
