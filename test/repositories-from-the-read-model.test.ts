import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { serialize } from "node:v8";
import { gunzipSync, gzipSync } from "node:zlib";
import { fixedClock, systemClock } from "#src/lib/clock.js";
import { daemonInstanceRegistryPath } from "#src/lib/deployer.js";
import { pauseFilePath } from "#src/lib/fleet-control.js";
import { createLedgerProjector, LEDGER_PROJECTOR_SCHEMA_VERSION, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { acquireLease, flushReadModelTransactions, openReadModel, READ_MODEL_DB_DIR_ENV } from "#src/lib/read-model-db.js";
import {
  createReadModelTicker,
  ledgerSource,
  readModelLaneViews,
  type ReadModelViewFactory,
  readModelSwitchesPath,
  type ReadModelBodyEntry,
  type ReadModelInstanceState,
} from "#src/lib/read-model-worker.js";
import { mergePlanBlobs, type Plan } from "#src/lib/plan.js";
import { planDestinationRepository } from "#src/lib/plan-destination.js";
import { createWorkerBoardCatalogClient, type BoardCatalogReply } from "#src/lib/serve-plan-reload.js";
import { threadStrictPlan } from "#src/lib/thread-plan.js";
import { createDemandBook } from "#src/lib/view-demand.js";
import { projectRepoTelemetry, repoSummarySync } from "#src/lib/repo-dashboard-route.js";
import {
  createRepositoriesReadModelView,
  createRepositoriesSourcePublisher,
  groupRepositoryProjects,
  readRepoRows,
  repositoriesShadowPairing,
  startRepositoriesSourcePublisher,
  type RepositoriesData,
  type RepositoriesSources,
  type RepositoriesSummary,
  unstampedSummary,
} from "#src/lib/repositories-view.js";
import { buildServeServer, repositoriesSources, type ServeDeps } from "#src/lib/serve.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { createViewShadow, readShadowEvidence } from "#src/lib/view-shadow.js";
import type { ViewBody, ViewSource } from "#src/lib/views.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

// P1-08: the repositories view is #7926's repos summary for every instance, computed from each instance's
// read-model `repo_row` table, counted once however many rotations carry a row, and dark until switched.

const NOW = systemClock.now();
const CORE = { owner: "craigoley", repo: "remudero" };
const CONSOLE = { owner: "craigoley", repo: "remudero-console" };
const SILENT_WORKER = new URL("data:text/javascript,setInterval(() => {}, 1000)");

type TestCtx = { after: (fn: () => void) => void };

const scratchDirs: string[] = [];

async function removeSettledScratch(dir: string, flush = flushReadModelTransactions): Promise<void> {
  // Closing SQLite queues diagnostic publication; it does not synchronously stop that writer.
  await flush();
  rmSync(dir, { recursive: true, force: true });
}

// Per-test after hooks release their DBs/tickers first. Only then may the file remove fixtures;
// otherwise a late diagnostic publication can recreate a deleted root or race rmSync (ENOTEMPTY).
after(async () => {
  for (const dir of scratchDirs) await removeSettledScratch(dir);
});

function scratch(_t: TestCtx, kind: string): string {
  const dir = makeTempDir(kind);
  scratchDirs.push(dir);
  return dir;
}

test("repositories fixture cleanup settles the real transaction writer before removing its scratch root", async (t) => {
  const root = scratch(t, "repositories-cleanup");
  const db = openReadModel({ stateDir: join(root, "state"), instance: "core", schemaVersion: LEDGER_PROJECTOR_SCHEMA_VERSION });
  db.close();
  await removeSettledScratch(root);
  assert.equal(existsSync(root), false);
  await flushReadModelTransactions();
  assert.equal(existsSync(root), false, "an acknowledged closed writer must not resurrect the removed fixture");
});

test("repositories fixture cleanup keeps scratch until the publication barrier resolves", async (t) => {
  const root = scratch(t, "repositories-cleanup-barrier");
  let entered = false;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const retired = removeSettledScratch(root, async () => {
    entered = true;
    await pending;
  });
  try {
    assert(entered, "cleanup must enter the publication barrier");
    assert(existsSync(root), "cleanup must not remove state while publication can still write");
    release();
    await retired;
    assert(!existsSync(root));
  } finally {
    release();
    await retired;
  }
});

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

function planYaml(repo: string, ids: string[]): string {
  return ids.map((id, i) => `- id: ${id}
  title: t
  repo: ${repo}
  depends_on: []
  type: implement
  verify: auto
  files: [src/x.ts]
  status: ${i === 0 ? "queued" : "blocked"}
  acceptance:
    - claim: c
      proof: "grep: x in y"
`).join("");
}

/** A repository's week: a merge, a CI failure, a failure a later merge superseded, api and subscription
 *  calls, an assignment with a usage window, a heartbeat, and noise the projection must not keep. */
function week(repo: string, tag: string): string[] {
  const rows: Array<Record<string, unknown>> = [
    { ts: iso(6 * 3_600_000), step: "run.start", run_id: `${tag}1`, task_id: `${tag}-T1`, repo },
    { ts: iso(5 * 3_600_000), step: "verdict", run_id: `${tag}1`, task_id: `${tag}-T1`, verdict: "merged" },
    { ts: iso(4 * 3_600_000), step: "run.start", run_id: `${tag}2`, task_id: `${tag}-T2`, repo },
    { ts: iso(3 * 3_600_000), step: "verdict", run_id: `${tag}2`, task_id: `${tag}-T2`, verdict: "blocked_ci" },
    { ts: iso(3 * 3_500_000), step: "verdict", run_id: `${tag}3`, task_id: `${tag}-T3`, verdict: "no_pr", repo },
    { ts: iso(3 * 3_400_000), step: "verdict.merged", run_id: `${tag}4`, task_id: `${tag}-T3`, repo },
    { ts: iso(2 * 3_600_000), step: "implement.done", run_id: `${tag}1`, billing_mode: "api", total_cost_usd: 1.25, served_model: "claude-sonnet-5-5", tokens: { input: 100, output: 50, cacheRead: 7 } },
    { ts: iso(2 * 3_500_000), step: "implement.done", run_id: `${tag}2`, billing_mode: "subscription", total_cost_usd: 0.5, tokens: { input: 10, output: 5 } },
    { ts: iso(3_600_000), step: "worker.assignment", run_id: `${tag}2`, repo, worker_assignment: { selected: { model: "claude-opus-5-5" }, candidates: [{ provider: "claude", windows: [{ name: "5h", usedPercent: 42, resetsAt: "2026-10-01T00:00:00.000Z" }] }] } },
    { ts: iso(60_000), step: "daemon.tick" },
    { ts: iso(30_000), step: "worker.activity", run_id: `${tag}2` },
  ];
  return rows.map((row) => JSON.stringify(row));
}

function archiveName(msAgo: number): string {
  return `ledger.${iso(msAgo).replace(/[:.]/g, "-")}.ndjson.gz`;
}

/** The same rows in two gzip rotations and again in the live file, as compaction and the carried core leave them. */
function writeTripled(dir: string, lines: string[]): void {
  mkdirSync(dir, { recursive: true });
  const text = `${lines.join("\n")}\n`;
  writeFileSync(join(dir, archiveName(20_000)), gzipSync(text));
  writeFileSync(join(dir, archiveName(10_000)), gzipSync(text));
  writeFileSync(join(dir, "ledger.ndjson"), text);
}

interface Fixture {
  root: string;
  stateDir: string;
  consoleRoot: string;
  sources: RepositoriesSources["instances"];
}

function fixture(t: TestCtx): Fixture {
  const root = scratch(t, "repositories-rm");
  const stateDir = join(root, "state");
  mkdirSync(join(root, ".remudero"), { recursive: true });
  writeFileSync(daemonInstanceRegistryPath(root), [
    "instances:",
    "  core:",
    "    repo: remudero",
    "    github_repo: craigoley/remudero",
    "    project: remudero",
    "  console:",
    "    repo: remudero-console",
    "    github_repo: craigoley/remudero-console",
    "    project: remudero",
    "",
  ].join("\n"));
  writeFileSync(join(root, ".remudero", "managed-repos.json"), JSON.stringify({ repos: ["craigoley/remudero-site"] }));
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), planYaml("craigoley/remudero", ["W1-T1", "W1-T2", "c-T1"]));
  writeTripled(stateDir, week("craigoley/remudero", "c"));

  const consoleRoot = join(root, "instances", "console");
  const consolePlan = join(consoleRoot, "repos", "remudero-console", "plan", "tasks.yaml");
  mkdirSync(join(consolePlan, ".."), { recursive: true });
  writeFileSync(consolePlan, planYaml("craigoley/remudero-console", ["CONSOLE-T1"]));
  writeTripled(join(consoleRoot, "state"), week("craigoley/remudero-console", "k"));
  writeFileSync(pauseFilePath(consoleRoot), "");

  const sources: RepositoriesSources["instances"] = [
    { instanceId: "core", options: { root, repoRegistryPath: daemonInstanceRegistryPath(root), ownInstance: "core", controlRoot: root, incidentsDir: stateDir, ledgerPath: join(stateDir, "ledger.ndjson"), planPath: join(root, "plan", "tasks.yaml") } },
    { instanceId: "console", options: { root: consoleRoot, ledgerPath: join(consoleRoot, "state", "ledger.ndjson"), planPath: consolePlan, instanceRepository: CONSOLE, controlRoot: consoleRoot, incidentsDir: join(consoleRoot, "state") } },
  ];
  return { root, stateDir, consoleRoot, sources };
}

function ticker(f: Fixture, opts: { now?: number; holder?: string; view?: ReturnType<typeof createRepositoriesReadModelView<ReadModelInstanceState>> } = {}): { tick: () => ReadModelBodyEntry | undefined; release: () => void; logs: Array<{ step: string; extra: Record<string, unknown> }>; at: (ms: number) => void } {
  let last: ReadModelBodyEntry | undefined;
  const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
  let now = opts.now ?? NOW;
  const view = opts.view ?? createRepositoriesReadModelView(ledgerSource);
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  switchViewsOn(f.stateDir, ["repositories"], "shadow");
  const inner = createReadModelTicker({
    stateDir: f.stateDir,
    instances: [{ name: "core", ledgerDir: f.stateDir }, { name: "console", ledgerDir: join(f.consoleRoot, "state") }],
    views: [view], clock, holder: opts.holder ?? "serve-a",
    post: (m) => void (m.type === "body" ? (last = m.entry) : m.type === "log" && logs.push({ step: m.step, extra: m.extra })),
  });
  return {
    tick: () => {
      last = undefined;
      inner.tick();
      now += 0;
      return last;
    },
    release: () => void inner.release(),
    logs,
    at: (ms) => void (now = ms),
  };
}

function repositories(entry: ReadModelBodyEntry | undefined): RepositoriesData {
  assert.ok(entry, "the worker posted a repositories body");
  return entry.body.data as RepositoriesData;
}

/** W1-T5063: the summary the retired route gave, computed from the ledger files themselves: every rotation and the live file,
 *  read in full with no index, through the same `repoSummarySync` the view calls. Less the `generated_at` stamp that view
 *  version 2 moves to the instance's source. */
function directSummary(options: RepositoriesSources["instances"][number]["options"]): RepositoriesSummary {
  const dir = dirname(options.ledgerPath ?? join(options.root, "state", "ledger.ndjson"));
  const rows = readdirSync(dir).filter((name) => /^ledger(\..+)?\.ndjson(\.gz)?$/.test(name)).sort().flatMap((name) => {
    const raw = readFileSync(join(dir, name));
    return (name.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  });
  const outcome = repoSummarySync({ ...options, clock: fixedClock(NOW), readLedger: () => rows }, NOW);
  assert.ok(outcome.ok, outcome.ok ? "" : outcome.reason);
  return unstampedSummary(outcome.summary);
}

test("repositories from the read model equal the repos summary of each instance", (t) => {
  const f = fixture(t);
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  const run = ticker(f);
  const data = repositories(run.tick());
  run.release();

  assert.deepEqual(data.instances.map((i) => i.instanceId), ["core", "console"]);
  for (const { instanceId, options } of f.sources) {
    const legacy = directSummary(options);
    assert.equal(legacy.repos.length, 1, `${instanceId}'s route measures its own repository`);
    assert.deepEqual(data.instances.find((i) => i.instanceId === instanceId)?.summary, legacy, `${instanceId}'s summary`);
  }
  const paused = data.instances[1].summary!.repos[0];
  assert.equal(paused.active, false, "the console instance is paused");
  assert.equal(paused.health.condition, "paused");
  assert.equal(paused.telemetry.modelsused?.includes("claude-opus-5-5"), true);
});

test("with its DB on the scratch disk the read-model repositories view still reads the sources serve published to the state disk", (t) => {
  const f = fixture(t);
  const saved = process.env[READ_MODEL_DB_DIR_ENV];
  process.env[READ_MODEL_DB_DIR_ENV] = `${f.stateDir}:${join(scratch(t, "repos-nvme"), "read-model")}`;
  t.after(() => {
    if (saved === undefined) delete process.env[READ_MODEL_DB_DIR_ENV];
    else process.env[READ_MODEL_DB_DIR_ENV] = saved;
  });
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  const run = ticker(f);
  const data = repositories(run.tick());
  run.release();
  assert.deepEqual(data.instances.map((i) => i.instanceId), ["core", "console"]);
});

test("condition is derived from the run counts only when legacy's signals reproduce the view's", () => {
  const facts = (condition: string) => ({ core: { "o/r": { counts: {}, sums: { "telemetry.cash_usd_7d": { rows: [], precision: 0.01 } }, lastRun: null, condition: () => ({ condition, reasons: [] }) } } });
  const view = { instances: [{ instanceId: "core", summary: { repos: [{ id: "o/r", health: { runs7d: { succeeded: 1, failed: 0, superseded: 0 }, condition: "healthy", reasons: [] } }] } }], projects: [] } as unknown as RepositoriesData;
  const base = "instances[instanceId=core].summary.repos[id=o/r].health";
  const same = repositoriesShadowPairing(facts("healthy") as never, {}, view);
  assert.deepEqual(same.derived[`${base}.condition`], [`${base}.runs7d.succeeded`, `${base}.runs7d.failed`]);
  assert.equal(same.sums["instances[instanceId=core].summary.repos[id=o/r].telemetry.cash_usd_7d"]!.precision, 0.01);
  const down = repositoriesShadowPairing(facts("down") as never, {}, view);
  assert.equal(down.derived[`${base}.condition`], undefined, "a heartbeat the counts cannot explain leaves condition real");
  assert.equal(down.derived[`${base}.reasons`], undefined);
  assert.deepEqual(down.latest[`${base}.last_run`], { legacy: null, view: null });
});

test("a row carried by several rotations is counted once", (t) => {
  const f = fixture(t);
  const raw = [archiveName(20_000), archiveName(10_000)].map((name) => gunzipSync(readFileSync(join(f.stateDir, name))).toString("utf8"))
    .concat(readFileSync(join(f.stateDir, "ledger.ndjson"), "utf8")).join("");
  assert.equal(raw.split('"step":"verdict"').length - 1, 9, "positive control: each of three verdicts sits in three files");
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  const run = ticker(f);
  const core = repositories(run.tick()).instances[0].summary!.repos[0];
  run.release();
  assert.deepEqual(core.health.runs7d, { succeeded: 2, failed: 1, superseded: 1 });
  assert.equal(core.health.errorrate, 1 / 3);
  assert.equal(core.telemetry.cash_usd_7d, 1.25, "api dollars once, not three times");
  assert.deepEqual(core.telemetry.subscription && { calls7d: core.telemetry.subscription.calls7d, tokens7d: core.telemetry.subscription.tokens7d }, { calls7d: 1, tokens7d: 15 });
  assert.equal(core.telemetry.tokens7d, 165);
  assert.equal(core.telemetry.cache_read_tokens7d, 7);
  assert.equal(core.health.queuedtasks, 2, "the merged task leaves the queue");
  assert.equal(core.health.condition, "healthy");

  const db = openProjectorReadModel(f.stateDir, "core");
  t.after(() => db.close());
  const rows = readRepoRows(db, NOW);
  assert.equal(rows.filter((row) => row.step === "verdict").length, 3);
  assert.equal(rows.filter((row) => row.step === "daemon.heartbeat").length, 1, "the heartbeat rides as one row");
  assert.equal(rows.some((row) => row.step === "worker.activity"), false);
});

test("each instance's summary and ledger carry their own staleness", (t) => {
  const f = fixture(t);
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  const view = createRepositoriesReadModelView(ledgerSource);
  const first = ticker(f, { view });
  const fresh = first.tick()!;
  first.release();
  assert.equal(fresh.body.stale, false);
  assert.deepEqual(fresh.body.sources.map((s) => `${s.name}:${s.state}`), ["ledger:core:fresh", "repositories:core:fresh", "ledger:console:fresh", "repositories:console:fresh"]);

  // Console's plan becomes unreadable: its recompute fails, the last good summary stays and says why.
  rmSync(f.sources[1].options.planPath!);
  const later = ticker(f, { view, now: NOW + 61_000, holder: "serve-b" });
  const failed = later.tick()!;
  later.release();
  const consoleSource = failed.body.sources.find((s) => s.name === "repositories:console")!;
  assert.equal(consoleSource.state, "stale");
  assert.match(consoleSource.reason ?? "", /plan read failed/);
  assert.equal(failed.body.sources.find((s) => s.name === "repositories:core")?.state, "fresh", "core is judged on its own");
  assert.deepEqual(repositories(failed).instances[1].summary, repositories(fresh).instances[1].summary);

  // The plan comes back: the next recompute clears the staleness.
  writeFileSync(f.sources[1].options.planPath!, planYaml("craigoley/remudero-console", ["CONSOLE-T1"]));
  const healed = ticker(f, { view, now: NOW + 122_000, holder: "serve-c" });
  const recovered = healed.tick()!;
  healed.release();
  assert.equal(recovered.body.sources.find((s) => s.name === "repositories:console")?.state, "fresh");
  const ledgerState: ReadModelInstanceState = { instance: "core", generation: 1, lease: "held", failures: 0, newestTs: null, tickedAt: NOW };
  assert.equal(ledgerSource(ledgerState, NOW + 60_000).state, "stale", "a projector a minute behind makes its ledger source stale");
});

test("an instance with no read model or no summary yet is absent with a reason", (t) => {
  const f = fixture(t);
  const view = createRepositoriesReadModelView(ledgerSource);
  assert.deepEqual(view.materialize({ now: NOW, instances: [] }), []);
  const run = ticker(f, { view });
  assert.deepEqual(repositories(run.tick()), { instances: [], projects: [], reason: "serve has not published the repository sources yet" });
  run.release();

  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => [...f.sources, { instanceId: "site", options: { root: f.root } }] })();
  const dbPath = join(f.stateDir, "read-model", "core.v1.sqlite");
  const unticked = view.materialize({ now: NOW, instances: [{ state: { instance: "core", generation: 0, lease: "none", failures: 0, newestTs: null }, db: { path: dbPath } as never }] })[0];
  const byId = new Map(unticked.data.instances.map((i) => [i.instanceId, i]));
  assert.deepEqual(byId.get("core"), { instanceId: "core", reason: "the read model has not projected this instance's ledger yet" });
  assert.deepEqual(byId.get("site"), { instanceId: "site", reason: "the read model does not project this instance" });
  assert.equal(unticked.sources.find((s) => s.name === "repositories:core")?.state, "unavailable");
  assert.equal(unticked.sources.find((s) => s.name === "repositories:core")?.phase, "warming", "a projector that never ticked is warming, so the comparator skips the sample");
  assert.equal(unticked.sources.find((s) => s.name === "repositories:site")?.phase, undefined, "an instance the read model does not project is not warming");

  const broken = view.materialize({ now: NOW + 300_000, instances: [{ state: { instance: "core", generation: 3, lease: "held", failures: 0, newestTs: null, tickedAt: NOW }, db: { path: dbPath, prepare: () => { throw new Error("no such table: repo_row"); } } as never }] })[0];
  assert.match(broken.data.instances[0].reason ?? "", /repository rows unreadable: no such table/);
});

test("a store built before the repo_row projection is re-read so its history is not lost", (t) => {
  const f = fixture(t);
  const db = openProjectorReadModel(f.stateDir, "core");
  t.after(() => db.close());
  const got = acquireLease(db, { holder: "old-serve" });
  assert.ok(got.ok);
  createLedgerProjector({ ledgerDir: f.stateDir, db, lease: got.lease, projections: [] }).tick();
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM fact").get()?.n) > 0, true, "the old store holds facts");
  const reread = createLedgerProjector({ ledgerDir: f.stateDir, db, lease: got.lease }).tick();
  assert.ok(reread.fresh > 0, "every row is read again");
  assert.equal(readRepoRows(db, NOW).filter((row) => row.step === "verdict").length, 3);
  assert.equal(createLedgerProjector({ ledgerDir: f.stateDir, db, lease: got.lease }).tick().fresh, 0, "a built projection is not rebuilt");
});

function serveDeps(root: string, stateDir: string, every: (run: () => void) => () => void): ServeDeps {
  const ledgerPath = join(stateDir, "ledger.ndjson");
  const planPath = join(root, "plan", "tasks.yaml");
  const github = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
  return {
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath,
    issues: { close: () => {} },
    fleetControlRoot: root,
    questionsRoot: root,
    tokens: { read: "r", write: "w" },
    consoleSha: "aaaaaaaa",
    resolveCurrentSha: () => "aaaaaaaa",
    gatewayCheckout: async () => ({ state: "clean" }) as never,
    githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
    instances: { stateBase: join(root, "instances") },
    readModel: { workerUrl: SILENT_WORKER, every },
  };
}

async function listen(t: TestCtx, server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("serve publishes every instance's summary options and keeps repositories dark until switched", async (t) => {
  const f = fixture(t);
  const deps = serveDeps(f.root, f.stateDir, (run) => (runs.push(run), () => {}));
  const runs: Array<() => void> = [];
  assert.deepEqual(repositoriesSources(deps).map((s) => ({ ...s.options, instanceId: s.instanceId })), f.sources.map((s) => ({ ...s.options, instanceId: s.instanceId })));
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  const run = ticker(f);
  run.tick();
  run.release();

  const url = await listen(t, buildServeServer(deps));
  const get = async (): Promise<{ status: number; body?: ViewBody<RepositoriesData> }> => {
    const res = await fetch(`${url}/v1/views/repositories`, { headers: { authorization: "Bearer r" } });
    return { status: res.status, ...(res.status === 200 ? { body: (await res.json()) as ViewBody<RepositoriesData> } : {}) };
  };
  assert.equal((await get()).status, 404, "dark: no route answers from the read model");
  writeFileSync(readModelSwitchesPath(f.stateDir), JSON.stringify({ views: { repositories: "serve" } }));
  for (const each of runs) each();
  const served = await get();
  assert.equal(served.status, 200);
  assert.deepEqual(served.body?.data.instances.map((i) => i.instanceId), ["core", "console"]);
});

test("the repositories source publisher writes only on change and logs a failed write", (t) => {
  const root = scratch(t, "repositories-pub");
  const instances = [{ instanceId: "core", options: { root } }];
  const publish = createRepositoriesSourcePublisher({ stateDir: root, instances: () => instances });
  assert.equal(publish(), true);
  assert.equal(publish(), false);
  writeFileSync(join(root, "blocker"), "");
  const logs: string[] = [];
  const stop = startRepositoriesSourcePublisher({ stateDir: join(root, "blocker"), instances: () => instances, log: (step) => void logs.push(step), every: () => () => undefined });
  stop();
  assert.deepEqual(logs, ["read_model.repositories_sources_failed"]);
});

test("an unreadable registry or a half-written sources file is named and never guessed", async (t) => {
  const f = fixture(t);
  const missing = { ...f.sources[0], options: { ...f.sources[0].options, repoRegistryPath: join(f.root, "no-registry.yaml") } };
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => [missing] })();
  const run = ticker(f);
  const core = repositories(run.tick()).instances[0].summary!;
  run.release();
  assert.deepEqual(core.registry, { state: "unavailable", reason: "unreadable" });
  assert.deepEqual(core, directSummary(missing.options), "the route names the same reason");

  writeFileSync(join(f.stateDir, "read-model", "repositories-sources.json"), "{\"instances\": [");
  const torn = ticker(f, { holder: "serve-b" });
  assert.match(repositories(torn.tick()).reason ?? "", /not published/);
  torn.release();
});

test("the repositories view names the worst repository per project", (t) => {
  const f = fixture(t);
  writeFileSync(daemonInstanceRegistryPath(f.root), `${readFileSync(daemonInstanceRegistryPath(f.root), "utf8")}  site:\n    github_repo: craigoley/remudero-site\n    project: remudero\n  wiki:\n    github_repo: craigoley/wiki\n`);
  const site = { instanceId: "site", options: { root: f.root, instanceRepository: { owner: "craigoley", repo: "remudero-site" } } };
  const wiki = { instanceId: "wiki", options: { root: f.root } };
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => [...f.sources, site, wiki] })();
  const view = createRepositoriesReadModelView(ledgerSource);
  const first = ticker(f, { view });
  const data = repositories(first.tick());
  first.release();
  assert.equal(data.projectsReason, undefined, "the registry was read");
  assert.deepEqual(data.projects, [
    {
      project: "remudero",
      repos: [
        { id: "craigoley/remudero", reponame: "remudero", instanceId: "core", state: "verified" },
        { id: "craigoley/remudero-console", reponame: "remudero-console", instanceId: "console", state: "verified" },
        { id: "craigoley/remudero-site", reponame: "remudero-site", instanceId: "site", state: "unavailable" },
      ],
      worst: { state: "unavailable", repoId: "craigoley/remudero-site", repoName: "remudero-site" },
    },
    { project: "default", repos: [{ id: "craigoley/wiki", reponame: "wiki", instanceId: "wiki", state: "unavailable" }], worst: { state: "unavailable", repoId: "craigoley/wiki", repoName: "wiki" } },
  ]);

  // Console's recompute fails: its last summary stays, and its project's worst is the stale one, the first found.
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  rmSync(f.sources[1].options.planPath!);
  const later = ticker(f, { view, now: NOW + 61_000, holder: "serve-b" });
  const stale = repositories(later.tick());
  later.release();
  assert.deepEqual(stale.projects.map((p) => [p.project, p.repos.map((r) => r.state), p.worst.repoName]), [["remudero", ["verified", "stale"], "remudero-console"]]);
});

test("an unreadable registry makes every repository its own project and says why", (t) => {
  const f = fixture(t);
  writeFileSync(daemonInstanceRegistryPath(f.root), "instances:\n  core:\n    project: remudero\n");
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  const run = ticker(f);
  const data = repositories(run.tick());
  run.release();
  assert.match(data.projectsReason ?? "", /could not be parsed: .*missing_repo/);
  assert.deepEqual(data.projects.map((p) => [p.project, p.worst.state, p.worst.repoName]), [["core", "unavailable", "core"], ["remudero-console", "verified", "remudero-console"]],
    "core resolves no repository without its registry, so it is listed unavailable under its instance name, never dropped");
  assert.deepEqual(groupRepositoryProjects([]), [], "no repository is no project");
  const bare = { ...f.sources[0], options: { ...f.sources[0].options, repoRegistryPath: undefined } };
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => [bare] })();
  const again = ticker(f, { holder: "serve-b", now: NOW + 61_000 });
  assert.equal(repositories(again.tick()).projectsReason, "no instance names a registry");
  again.release();
});

test("a cold repositories build reads each plan and each summary as a step of its own", (t) => {
  const f = fixture(t);
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  const run = ticker(f);
  const whole = repositories(run.tick());
  run.release();
  const dbs = ["core", "console"].map((name) => openProjectorReadModel(f.stateDir, name));
  t.after(() => dbs.forEach((db) => db.close()));
  const instances = dbs.map((db, i) => ({ state: { instance: ["core", "console"][i], generation: 1, lease: "held" as const, failures: 0, newestTs: null, tickedAt: NOW }, db }));
  const view = createRepositoriesReadModelView(ledgerSource);
  const stepsUntilDone = (now: number): number => {
    let steps = 0;
    for (let done = false, calls = 0; !done && calls < 20; calls++) {
      let allowed = true;
      done = view.prepare({ now, instances }, () => {
        if (!allowed) return false;
        allowed = false;
        steps += 1;
        return true;
      });
    }
    return steps;
  };
  assert.equal(stepsUntilDone(NOW), 4, "core's plan, core's summary, console's plan, console's summary");
  assert.deepEqual(view.materialize({ now: NOW, instances })[0].data.instances, whole.instances, "the stepped summaries are the one-unit build's");
  assert.equal(stepsUntilDone(NOW + 1_000), 0, "nothing is due inside the cadence");
  assert.equal(stepsUntilDone(NOW + 61_000), 2, "a recompute over unchanged plans is the two summaries");
});

test("a usage window's percent_used is explained by the newer reading it is", () => {
  // Captured 2026-10-01T05:39:01Z: ...telemetry.subscription.windows[1].percent_used read real beside a timing observed_at;
  // the readings are the core ledger's worker.assignment windows at 05:54:45.422Z (58) and 06:04:56.451Z (59).
  const at = (percent: number, observed: string) => ({ provider: "claude", window: "weekly (all models)", percent_used: percent, resets_at: "2026-10-04T05:00:00.441142+00:00", observed_at: observed });
  const data = (window: ReturnType<typeof at>) => ({ instances: [{ instanceId: "core", summary: { repos: [{ id: "craigoley/remudero", telemetry: { subscription: { calls7d: 1, tokens7d: 1, windows: [window] } } }] } }], projects: [] });
  const judge = (legacy: ReturnType<typeof at>, view: ReturnType<typeof at>): Array<[string, string]> => {
    const shadow = createViewShadow({ clock: fixedClock(Date.parse("2026-10-01T06:05:00.000Z")), log: () => {}, evidence: (input) => readShadowEvidence([], input) });
    const pairing = repositoriesShadowPairing({}, {}, data(view) as unknown as RepositoriesData);
    const legacySide = { data: data(legacy), asOfMs: Date.parse("2026-10-01T06:05:00.000Z"), derived: pairing.derived };
    const got = shadow.compare({ view: "repositories", key: "", requests: 0, legacy: legacySide, body: { data: data(view), asOf: "2026-10-01T05:55:00.000Z" } });
    return got.diffs.map((d) => [d.path.replace(/^.*windows\[0\]\./, ""), d.classification]);
  };
  assert.deepEqual(judge(at(59, "2026-10-01T06:04:56.451Z"), at(58, "2026-10-01T05:54:45.422Z")), [["observed_at", "timing"], ["percent_used", "timing"]]);
  assert.deepEqual(judge(at(59, "2026-10-01T05:54:45.422Z"), at(58, "2026-10-01T05:54:45.422Z")), [["percent_used", "real"]], "one reading two percentages is a bug");
});

/** A worker cost row, as `projectRepoTelemetry` sums it into tokens7d, cache reads and the subscription split. */
function costRow(ts: number, taskId: string, step: string, input: number): string {
  return JSON.stringify({ ts: new Date(ts).toISOString(), step, task_id: taskId, run_id: `${taskId}-run`, billing_mode: "subscription", total_cost_usd: 0.1, tokens: { input, output: 0, cacheRead: input } });
}

const WEEK_MS = 7 * 24 * 3_600_000;

test("a cost row at the window edge or written after the summary instant does not move the seven-day figures", () => {
  // 2026-10-01T07:57:45Z, 14:02:14Z: the view's summary is evaluated at its own instant, so a row that had aged out of the
  // week, or was written after it, is counted by neither a later nor an earlier read of the same rows.
  const edge = JSON.parse(costRow(NOW - WEEK_MS - 10_000, "RETRO", "retro.synthesized", 458_255)) as Record<string, unknown>;
  const fresh = JSON.parse(costRow(NOW + 10_000, "TRIAGE-fb-1789303258903-a19164", "triage.synthesized", 814_006)) as Record<string, unknown>;
  const inside = JSON.parse(costRow(NOW - 3_600_000, "c-T7", "implement.done", 1_234)) as Record<string, unknown>;
  const got = projectRepoTelemetry({ owner: "o", repo: "r" }, { ledger: [{ ...edge, repo: "o/r" }, { ...fresh, repo: "o/r" }, { ...inside, repo: "o/r" }], nowMs: NOW, own: true });
  assert.equal(got.tokens7d, 1_234, "only the row inside the window counts");
  assert.equal(got.cache_read_tokens7d, 1_234);
  assert.equal(got.subscription?.calls7d, 1);
});

test("a summary computed while the projector catches up says so until it is recomputed", (t) => {
  // 2026-10-01T17:39:04Z: core caught up at 17:39:00.6, but the summary computed mid-catch-up (0 runs, heartbeat
  // 09-10) was still cached and its source read fresh, so the comparator counted "down" vs "healthy" as real.
  const f = fixture(t);
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources.slice(0, 1) })();
  const view = createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource);
  const db = { path: join(f.stateDir, "read-model", "core.v1.sqlite"), prepare: () => ({ all: () => [], get: () => undefined }) } as never;
  const state: ReadModelInstanceState = { instance: "core", generation: 1, lease: "held", failures: 0, newestTs: null, tickedAt: NOW, catchUp: { rowsBehind: 9, etaMs: 1_000, at: NOW } };
  const source = (now: number, s: ReadModelInstanceState): ViewSource => view.materialize({ now, instances: [{ state: s, db }] })[0]!.sources.find((x) => x.name === "repositories:core")!;
  assert.deepEqual([source(NOW, state).state, source(NOW, state).phase], ["stale", "catching_up"]);
  const { catchUp: _done, ...rest } = state;
  const caughtUp: ReadModelInstanceState = { ...rest, generation: 2 };
  assert.deepEqual([source(NOW + 5_000, caughtUp).state, source(NOW + 5_000, caughtUp).phase], ["stale", "catching_up"], "the cached summary is still the partial one");
  assert.deepEqual([source(NOW + 61_000, caughtUp).state, source(NOW + 61_000, caughtUp).phase], ["fresh", undefined], "recomputed once caught up");
});

test("a configured instance whose store is not open yet is warming and its summary says why", (t) => {
  // 2026-10-02T23:14:01Z, minutes after a serve handoff: core's ledger source read fresh but the new views thread had not
  // attached core's store, so core read "does not project this instance" and was unavailable.
  const f = fixture(t);
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  const built = ticker(f);
  repositories(built.tick());
  built.release();
  const consoleDb = openProjectorReadModel(f.stateDir, "console");
  t.after(() => consoleDb.close());
  const held = (instance: string): ReadModelInstanceState => ({ instance, generation: 1, lease: "held", failures: 0, newestTs: null, tickedAt: NOW });
  const body = (instances: Array<{ state: ReadModelInstanceState; db?: never }>) => createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource).materialize({ now: NOW, instances })[0]!;
  const unopened = body([{ state: held("core") }, { state: held("console"), db: consoleDb as never }]);
  assert.deepEqual(unopened.data.instances[0], { instanceId: "core", reason: "the read model has not opened this instance's store yet" });
  assert.equal(unopened.sources.find((s) => s.name === "ledger:core")?.phase, undefined, "core's ledger reads fresh: only its summary says why it is absent");
  assert.equal(unopened.sources.find((s) => s.name === "repositories:core")?.phase, "warming");
  // The negative control: an instance the worker is not configured to project is structural, not warming.
  const unconfigured = body([{ state: held("console"), db: consoleDb as never }]);
  assert.equal(unconfigured.data.instances[0]?.reason, "the read model does not project this instance");
  assert.equal(unconfigured.sources.find((s) => s.name === "repositories:core")?.phase, undefined);
  // Once core's store is open its summary is built from it.
  const coreDb = openProjectorReadModel(f.stateDir, "core");
  t.after(() => coreDb.close());
  const opened = body([{ state: held("core"), db: coreDb as never }, { state: held("console"), db: consoleDb as never }]);
  assert.ok(opened.data.instances[0].summary, "core is summarized from its open store");
  // A store closed for a reopen keeps its last summary, stale and still warming until it is attached again.
  const view = createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource);
  view.materialize({ now: NOW, instances: [{ state: held("core"), db: coreDb as never }, { state: held("console"), db: consoleDb as never }] });
  const reopening = view.materialize({ now: NOW + 61_000, instances: [{ state: held("core") }, { state: held("console"), db: consoleDb as never }] })[0]!;
  assert.deepEqual(reopening.sources.filter((s) => s.name === "repositories:core").map((s) => [s.state, s.phase]), [["stale", "warming"]]);
});

test("a later worker attempt does not drop the recon row inside the window", () => {
  // Captured 2026-10-01T18:27:18Z: cache_read_tokens7d off by exactly W1-T5017#recon.done@18:18:34.607 (114816). A costed
  // worker.attempt written after the summary instant made the unwindowed run pass drop the earlier recon.done.
  const run = "W1-T5017-1790877166949";
  const at = NOW - 600_000;
  const base = { task_id: "W1-T5017", run_id: run, repo: "o/r", billing_mode: "subscription" };
  const attempt = { ...base, ts: new Date(at).toISOString(), step: "worker.attempt", tokens: { input: 143_259, output: 1_757, cacheRead: 114_816 } };
  const recon = { ...base, ts: new Date(at).toISOString(), step: "recon.done", total_cost_usd: 0, tokens: { input: 143_259, output: 1_757, cacheRead: 114_816 } };
  const later = { ...base, ts: new Date(NOW + 10_000).toISOString(), step: "worker.attempt", total_cost_usd: 1.63, tokens: { input: 1, output: 1, cacheRead: 4_232_695 } };
  const got = projectRepoTelemetry({ owner: "o", repo: "r" }, { ledger: [attempt, recon, later], nowMs: NOW, own: true });
  assert.equal(got.cache_read_tokens7d, 114_816);
  assert.equal(got.tokens7d, 143_259 + 1_757);
});

test("W1-T19331 criterion 1: repositories view counts catalog tasks per instance", (t) => {
  const f = fixture(t);
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  const clock = fixedClock(NOW);
  const requests: string[] = [];
  const catalogs = createWorkerBoardCatalogClient(true, request => requests.push(request.root), clock);
  const accept = (root: string, plan: Plan | undefined, sequence: number): void => {
    const bytes = serialize({ observedAt: clock.iso(), ...(plan ? { plan } : { reason: "snapshot-unreadable" }) });
    const buffer = new SharedArrayBuffer(bytes.length);
    Buffer.from(buffer).set(bytes);
    const reply: BoardCatalogReply = { type: "ops_catalog_snapshot", version: 1, root, sequence, buffer,
      selection: createHash("sha256").update(JSON.stringify(planDestinationRepository(root))).digest("hex"),
      sha256: createHash("sha256").update(bytes).digest("hex") };
    catalogs.accept(reply);
  };
  for (const { instanceId, options } of f.sources) {
    const state = join(options.root, "state");
    writeFileSync(join(state, "plan-destination.json"), JSON.stringify({ repository: `private/${instanceId}`, kinds: [] }));
    catalogs.current(threadStrictPlan(options.planPath!), state);
  }
  assert.deepEqual(requests, [f.stateDir, join(f.consoleRoot, "state")]);
  const factory = readModelLaneViews({ instances: [] }, clock, () => {}, createDemandBook({ clock }), catalogs)
    .find(view => view.name === "repositories") as ReadModelViewFactory;
  const view = factory.create() as ReturnType<typeof createRepositoriesReadModelView<ReadModelInstanceState>>;
  const run = ticker(f, { view });
  t.after(() => run.release());
  const pending = repositories(run.tick());
  for (const instance of pending.instances) {
    assert.equal(instance.summary, undefined, "a pending catalog cannot certify public-only counts");
    assert.match(instance.reason!, /task catalog unavailable: catalog-pending/);
  }
  for (const { instanceId, options } of f.sources) {
    const state = join(options.root, "state");
    const repo = instanceId === "core" ? "craigoley/remudero" : "craigoley/remudero-console";
    const ids = instanceId === "core" ? ["OPS-T1", "OPS-T2"] : ["OPS-T3", "OPS-T4", "OPS-T5"];
    accept(state, mergePlanBlobs([{ label: "ops.yaml", text: planYaml(repo, ids) }]), 1);
  }
  run.at(NOW + 2_000);
  const first = repositories(run.tick());
  assert.deepEqual(first.instances.map(i => i.summary!.repos[0]!.health.queuedtasks), [4, 4]);
  assert.deepEqual(first.instances.map(i => i.summary!.repos[0]!.health.queued), [2, 2]);

  accept(f.stateDir, mergePlanBlobs([{ label: "empty.yaml", text: "[]" }]), 2);
  run.at(NOW + 4_000);
  const changed = repositories(run.tick());
  assert.deepEqual(changed.instances.map(i => i.summary!.repos[0]!.health.queuedtasks), [2, 4], "catalog-only changes rebuild the right instance");

  accept(f.stateDir, undefined, 3);
  run.at(NOW + 6_000);
  const failed = run.tick()!;
  const kept = repositories(failed).instances.find(i => i.instanceId === "core")!;
  assert.equal(kept.summary!.repos[0]!.health.queuedtasks, 2);
  assert.match(kept.reason!, /task catalog unavailable: snapshot-unreadable/);
  assert.equal(failed.body.sources.find(s => s.name === "repositories:core")!.state, "stale");

  unlinkSync(join(f.stateDir, "plan-destination.json"));
  run.at(NOW + 8_000);
  const unconfigured = run.tick()!;
  const core = repositories(unconfigured).instances.find(i => i.instanceId === "core")!;
  assert.equal(core.summary!.repos[0]!.health.queuedtasks, 2);
  assert.equal(core.reason, undefined);
  assert.equal(unconfigured.body.sources.find(s => s.name === "repositories:core")!.state, "fresh");
});
