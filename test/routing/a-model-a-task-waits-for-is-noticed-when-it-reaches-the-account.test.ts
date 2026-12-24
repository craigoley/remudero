import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildModelReleaseWatch } from "#src/lib/claude-release-watch.js";
import type { Config } from "#src/lib/config.js";
import type { Escalation } from "#src/lib/escalate.js";
import { watchSuccessorModels } from "#src/lib/model-availability.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { parseWantedModels, readWantedModels, WANTED_MODEL_STATE_FILENAME, wantedModelState, watchWantedModels } from "#src/lib/wanted-models.js";
import { buildWantedModelAlertHandler } from "#test/helpers/run-task-test.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// Every model and task here is made up.
const WANTED = { task: "W9-T1", model: "Acme-Code-2-Flash", control: "Acme-Code-1.1-Flash" };
const FILE = "wanted:\n  - task: W9-T1\n    model: Acme-Code-2-Flash\n    control: Acme-Code-1.1-Flash\n";
const CONTROL = "acme-code-1.1-flash-2026-05-01";
type Row = { step: string; [key: string]: unknown };

function host(t: TestContext): { root: string; stateDir: string; config: Config } {
  const { dir: root } = ownedFixtureDir(t, "wanted-models");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  return { root, stateDir, config: { claudeBin: "/unused", root, workerProviders: { enabled: ["cash", "codex"], cashEndpoint: "https://cash.example.test/" } } as unknown as Config };
}

/** One daily pass over `models`, through the watch the measurement cadence runs. */
async function pass(at: ReturnType<typeof host>, models: string[] | Error, alertWanted?: (task: string) => string | null): Promise<Row[]> {
  const rows: Row[] = [];
  const watch = buildModelReleaseWatch({ checkoutRoot: at.root, stateDir: at.stateDir, readDoc: async () => "", readWanted: async () => [WANTED], alertWanted });
  await watch({ config: at.config, routedModels: [], statePath: join(at.stateDir, "successors.json"), readCash: async () => { if (models instanceof Error) throw models; return models; },
    readCodex: async () => { throw new Error("codex is down"); }, ledger: (row) => void rows.push(row) });
  return rows.filter((row) => row.source === "wanted-models" || String(row.sources) === "wanted-models");
}

test("a wanted model that reaches the account is announced once, by its task and never by its name", async (t) => {
  const at = host(t);
  const asks: string[] = [];
  const answers = [null, "https://github.test/issues/1"];
  const alert = (task: string) => { asks.push(task); return answers.shift() ?? null; };
  const waiting = await pass(at, [CONTROL], alert);
  assert.deepEqual(waiting.map(({ step, waiting_task, state }) => ({ step, waiting_task, state })), [{ step: "model.successor.read", waiting_task: "W9-T1", state: "not-listed" }]);
  assert.deepEqual(asks, []);
  const listed = [CONTROL, "acme-code-2-flash-2026-11-17"];
  await pass(at, listed, alert);
  const delivered = await pass(at, listed, alert);
  const quiet = await pass(at, listed, alert);
  assert.deepEqual(asks, ["W9-T1", "W9-T1"], "an undelivered ask is raised again and a delivered one is not");
  assert.deepEqual(delivered.map((row) => row.step), ["model.successor.read", "model.successor.alerted"]);
  assert.deepEqual(quiet.map((row) => row.state), ["listed"]);
  assert.doesNotMatch(JSON.stringify([waiting, delivered, quiet]), /acme/i, "no row names the model");
  assert.match(readFileSync(join(at.stateDir, WANTED_MODEL_STATE_FILENAME), "utf8"), /W9-T1/);
});

test("the ask a person reads names the task and never the model", () => {
  const raised: Escalation[] = [];
  const alert = buildWantedModelAlertHandler({ ledgerPath: "/unused", runId: "run", resolveOwnerRepo: () => ({ owner: "o", repo: "r" }),
    issueGateway: (() => ({})) as never, successorEscalate: (escalation) => { raised.push(escalation); return "https://github.test/issues/2"; } });
  assert.equal(alert("W9-T1"), "https://github.test/issues/2");
  assert.equal(raised[0]?.taskId, "W9-T1");
  assert.match(raised[0]!.detail, /W9-T1 waits for/);
});

test("an absent model is unknown while its control is missing or an account is unreadable", async (t) => {
  assert.equal(wantedModelState(WANTED, { models: [], complete: true }), "unknown");
  assert.equal(wantedModelState(WANTED, { models: [CONTROL], complete: false }), "unknown");
  assert.equal(wantedModelState(WANTED, { models: [CONTROL], complete: true }), "not-listed");
  assert.equal(wantedModelState(WANTED, { models: ["Acme-Code-2-Flash-Lite"], complete: true }), "unknown", "another model whose name starts the same is not it");
  assert.equal(wantedModelState(WANTED, { models: ["ACME-CODE-2-FLASH"], complete: false }), "listed", "a listed model is listed whatever else failed");

  // The daily pass writes that answer: with the control missing, and with no account readable at all.
  const at = host(t);
  for (const catalog of [["another-model-1"], new Error("cash model catalog failed with HTTP 503")]) {
    const rows = await pass(at, catalog, () => assert.fail("an unknown state asks nobody"));
    assert.deepEqual(rows.map(({ step, waiting_task, state }) => ({ step, waiting_task, state })), [{ step: "model.successor.read", waiting_task: "W9-T1", state: "unknown" }]);
  }

  // The live catalog reader says which it was: one account answers and the other has no key here.
  const { config, stateDir } = at;
  const two = { ...config, workerProviders: { ...config.workerProviders, enabled: ["cash"], cashDeploymentEndpoints: { x: { endpoint: "https://second.example.test/", keyEnv: "RMD_TEST_ABSENT_KEY" } } } } as unknown as Config;
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: [{ id: CONTROL }] })));
  const before = process.env.RMD_OPENWEIGHT_API_KEY;
  process.env.RMD_OPENWEIGHT_API_KEY = "test-key";
  t.after(() => { if (before === undefined) delete process.env.RMD_OPENWEIGHT_API_KEY; else process.env.RMD_OPENWEIGHT_API_KEY = before; });
  const seen: unknown[] = [];
  await watchSuccessorModels({ config: two, routedModels: [], statePath: join(stateDir, "s.json"), onCashCatalog: async (catalog) => void seen.push(catalog) });
  assert.deepEqual(seen, [{ models: [CONTROL], complete: false }]);
  delete process.env.RMD_OPENWEIGHT_API_KEY;
  const heard: unknown[] = [];
  const refused = await watchSuccessorModels({ config: two, routedModels: [], statePath: join(stateDir, "s.json"), onCashCatalog: async (catalog) => void heard.push(catalog) });
  assert.equal(refused.status, "refused");
  assert.deepEqual(heard, [{ models: [], complete: false }], "no account answered, and the wanted check still hears it");
});

test("a wanted list that cannot be read is one refused row that quotes nothing, and the catalog watch goes on", async (t) => {
  const { stateDir, config } = host(t);
  const read = (file: () => Promise<string>) => () => readWantedModels(stateDir, file);
  assert.equal(await read(async () => FILE)(), undefined, "a host with no private plan repository waits for nothing");
  writeFileSync(planDestinationPath(stateDir), "{torn");
  await assert.rejects(read(async () => FILE), /host file is unreadable/);
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: "owner/private-plan", kinds: [] }));
  assert.deepEqual(await read(async () => FILE)(), [WANTED]);

  // The production reader: one GET of one file, in the repository this host names.
  const shim = ghShim([{ when: "repos/owner/private-plan/contents/plan/wanted-models.yaml", stdout: FILE }]);
  const saved = { path: process.env.PATH, cache: process.env.RMD_GH_CACHE_HOME };
  process.env.PATH = `${shim.dir}:${saved.path ?? ""}`;
  process.env.RMD_GH_CACHE_HOME = join(stateDir, "gh-cache");
  t.after(() => {
    process.env.PATH = saved.path;
    if (saved.cache === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = saved.cache;
    rmSync(shim.dir, { recursive: true, force: true });
  });
  assert.deepEqual(await readWantedModels(stateDir), [WANTED]);

  const rows: Row[] = [];
  const watch = (readWanted: () => ReturnType<typeof readWantedModels>) => watchWantedModels({ catalog: { models: [CONTROL], complete: true },
    statePath: join(stateDir, "w.json"), readWanted, ledger: (row) => void rows.push(row) });
  await watch(read(async () => { throw new Error("HTTP 404 owner/private-plan"); }));
  await watch(read(async () => "wanted: [Acme-Code-2-Flash"));
  await watch(read(async () => "models: []"));
  await watch(read(async () => "wanted:\n  - task: W9-T1\n    model: Acme-Code-2-Flash\n"));
  assert.deepEqual(rows.map((row) => row.step), Array(4).fill("model.successor.refused"));
  assert.doesNotMatch(JSON.stringify(rows), /acme|private-plan/i);
  assert.throws(() => parseWantedModels(FILE.replace("1.1-Flash", "2-Flash")), /entry 1 .* different control model/, "a model is not its own control");

  const reading = await watchSuccessorModels({ config, routedModels: [], statePath: join(stateDir, "s.json"), readCash: async () => [CONTROL], readCodex: async () => [],
    onCashCatalog: () => watch(async () => { throw new Error("down"); }) });
  assert.equal(reading.status, "measured");
});
