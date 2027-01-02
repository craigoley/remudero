import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { systemClock } from "#src/lib/clock.js";
import { daemonInstanceRegistryPath } from "#src/lib/deployer.js";
import { LEDGER_ROW_PROJECTIONS, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { flushReadModelTransactions } from "#src/lib/read-model-db.js";
import { createReadModelTicker, ledgerSource, type ReadModelBodyEntry } from "#src/lib/read-model-worker.js";
import * as routeModule from "#src/lib/repo-dashboard-route.js";
import { computeRepoTelemetrySync, repoSummarySync, type RepoDashboardResult } from "#src/lib/repo-dashboard-route.js";
import { REPO_ROW_PROJECTION } from "#src/lib/repo-row-projection.js";
import {
  buildRepositoriesViewRoutes,
  createRepositoriesReadModelView,
  createRepositoriesSourcePublisher,
  readRepoRows,
  type RepositoriesData,
  type RepositoriesSources,
} from "#src/lib/repositories-view.js";
import { buildServeRoutes, type ServeDeps } from "#src/lib/serve.js";
import type { Route } from "#src/lib/service.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T5063: `/v1/repos` and `/v1/repos/summary` answer from the repositories view (its `repo_row` table), and the
// repo ledger index and its telemetry worker are gone.

const NOW = systemClock.now();
const CORE = "craigoley/remudero";
const CONSOLE = { owner: "craigoley", repo: "remudero-console" };

const scratchDirs: string[] = [];
after(async () => {
  await flushReadModelTransactions();
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

function planYaml(repo: string, ids: string[]): string {
  return ids.map((id, i) => `- id: ${id}\n  title: t\n  repo: ${repo}\n  depends_on: []\n  type: implement\n  verify: auto\n  files: [src/x.ts]\n  status: ${i === 0 ? "queued" : "blocked"}\n  acceptance:\n    - claim: c\n      proof: "grep: x in y"\n`).join("");
}

/** A repository's week: a merge, a CI failure, a failure a later merge superseded, api and subscription calls, an
 *  assignment with a usage window and a heartbeat. */
function week(repo: string, tag: string): string[] {
  return [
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
  ].map((row) => JSON.stringify(row));
}

/** The same rows in a gzip rotation and again in the live file, as compaction leaves them. */
function writeRows(dir: string, lines: string[]): void {
  mkdirSync(dir, { recursive: true });
  const text = `${lines.join("\n")}\n`;
  writeFileSync(join(dir, `ledger.${iso(20_000).replace(/[:.]/g, "-")}.ndjson.gz`), gzipSync(text));
  writeFileSync(join(dir, "ledger.ndjson"), text);
}

interface Fixture {
  root: string;
  stateDir: string;
  consoleRoot: string;
  sources: RepositoriesSources["instances"];
}

function fixture(): Fixture {
  const root = makeTempDir("retire-repo-index");
  scratchDirs.push(root);
  const stateDir = join(root, "state");
  mkdirSync(join(root, ".remudero"), { recursive: true });
  writeFileSync(daemonInstanceRegistryPath(root), [
    "instances:", "  core:", "    repo: remudero", `    github_repo: ${CORE}`, "    project: remudero",
    "  console:", "    repo: remudero-console", "    github_repo: craigoley/remudero-console", "    project: remudero", "",
  ].join("\n"));
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), planYaml(CORE, ["W1-T1", "W1-T2", "c-T1"]));
  writeRows(stateDir, week(CORE, "c"));
  const consoleRoot = join(root, "instances", "console");
  const consolePlan = join(consoleRoot, "repos", "remudero-console", "plan", "tasks.yaml");
  mkdirSync(join(consolePlan, ".."), { recursive: true });
  writeFileSync(consolePlan, planYaml("craigoley/remudero-console", ["CONSOLE-T1"]));
  writeRows(join(consoleRoot, "state"), week("craigoley/remudero-console", "k"));
  const sources: RepositoriesSources["instances"] = [
    { instanceId: "core", options: { root, repoRegistryPath: daemonInstanceRegistryPath(root), ownInstance: "core", controlRoot: root, incidentsDir: stateDir, ledgerPath: join(stateDir, "ledger.ndjson"), planPath: join(root, "plan", "tasks.yaml") } },
    { instanceId: "console", options: { root: consoleRoot, ledgerPath: join(consoleRoot, "state", "ledger.ndjson"), planPath: consolePlan, instanceRepository: CONSOLE, controlRoot: consoleRoot, incidentsDir: join(consoleRoot, "state") } },
  ];
  return { root, stateDir, consoleRoot, sources };
}

/** One read-model tick over the fixture's instances: the `repositories` body the worker would publish. */
function builtBody(f: Fixture): ReadModelBodyEntry {
  createRepositoriesSourcePublisher({ stateDir: f.stateDir, instances: () => f.sources })();
  switchViewsOn(f.stateDir, ["repositories"], "serve");
  let last: ReadModelBodyEntry | undefined;
  const ticker = createReadModelTicker({
    stateDir: f.stateDir,
    instances: [{ name: "core", ledgerDir: f.stateDir }, { name: "console", ledgerDir: join(f.consoleRoot, "state") }],
    views: [createRepositoriesReadModelView(ledgerSource)],
    clock: { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() },
    holder: "serve-a",
    post: (m) => void (m.type === "body" && (last = m.entry)),
  });
  try {
    ticker.tick();
  } finally {
    ticker.release();
  }
  assert.ok(last, "the worker posted a repositories body");
  return last;
}

async function read(routes: Route[], path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const route = routes.find((r) => r.path === path);
  assert.ok(route, `${path} is mounted`);
  let status = 0;
  let text = "";
  await route.handler({ url: path, headers: {} } as never, { writeHead: (code: number) => { status = code; }, end: (chunk: string) => { text += chunk; } } as never, { params: {} });
  return { status, body: JSON.parse(text) as Record<string, unknown> };
}

test("W1-T5063: the repo ledger index retired route answers from its view", async () => {
  const f = fixture();
  const entry = builtBody(f);
  const data = entry.body.data as RepositoriesData;
  const viewSummary = (instanceId: string) => data.instances.find((i) => i.instanceId === instanceId)!.summary!;
  const asOf = (instanceId: string) => entry.body.sources.find((s) => s.name === `repositories:${instanceId}`)!.asOf;
  const source = { body: () => entry as never };

  const core = buildRepositoriesViewRoutes({ source, instanceId: "core", portfolio: true });
  const summary = await read(core, "/v1/repos/summary");
  assert.equal(summary.status, 200);
  const { generated_at, ...figures } = summary.body as unknown as RepoDashboardResult;
  assert.equal(generated_at, asOf("core"), "the body is stamped with its source's as-of, as the route stamped it");
  assert.deepEqual(figures, viewSummary("core"), "the route's body IS the view's summary for the instance");
  assert.equal(viewSummary("core").repos[0]!.telemetry.cash_usd_7d, 1.25, "positive control: the summary holds the ledger's figures");

  const portfolio = await read(core, "/v1/repos");
  assert.equal(portfolio.status, 200);
  assert.deepEqual((portfolio.body.repos as Array<{ id: string }>).map((r) => r.id), [CORE, "craigoley/remudero-console"], "the portfolio lists each instance's repository once, core's first");
  assert.deepEqual(portfolio.body.repos, [...viewSummary("core").repos, ...viewSummary("console").repos]);

  const instance = buildRepositoriesViewRoutes({ source, instanceId: "console", portfolio: false });
  for (const path of ["/v1/repos", "/v1/repos/summary"]) {
    const { body } = await read(instance, path);
    assert.deepEqual((body.repos as unknown[]), viewSummary("console").repos, `${path} of an instance is that instance's summary`);
  }

  // An instance the view holds no summary for, or no view body at all: the reason, never a body of empty figures.
  const missing = await read(buildRepositoriesViewRoutes({ source, instanceId: "nowhere", portfolio: false }), "/v1/repos/summary");
  assert.deepEqual([missing.status, missing.body.error, missing.body.repos], [404, "view_not_ready", undefined]);
  assert.match(String(missing.body.reason), /holds no summary for nowhere/);
  const absent = await read(buildRepositoriesViewRoutes({ source: { body: () => undefined }, instanceId: "core", portfolio: true }), "/v1/repos");
  assert.deepEqual([absent.status, absent.body.error, absent.body.reason, absent.body.repos], [404, "view_not_ready", "the repositories view has no body yet", undefined]);
  const unmounted = await read(buildRepositoriesViewRoutes({ source: undefined, instanceId: "core", portfolio: true }), "/v1/repos/summary");
  assert.equal(unmounted.status, 404);
});

test("W1-T5063: serve assembles no repo ledger index", async () => {
  const f = fixture();
  // The module, its worker and their exports are gone.
  assert.equal(existsSync(join(REPO_ROOT, "src", "lib", "repo-ledger-index.ts")), false);
  for (const name of ["computeRepoTelemetryOffThread", "serveRepoTelemetry"]) assert.equal(name in routeModule, false, `${name} is retired`);
  // Serve's own portfolio route reads no ledger: with the ledger and plan of a live week beside it and no read model, it reports no figures.
  const deps = {
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath: join(f.stateDir, "ledger.ndjson"), github: {} },
    panelGraph: { root: f.root, planPath: join(f.root, "plan", "tasks.yaml"), ledgerPath: join(f.stateDir, "ledger.ndjson"), github: { prView: () => null }, statusGithub: {}, ratify: { approve() {}, reframe() {} } },
    issues: { close() {} },
    ledgerPath: join(f.stateDir, "ledger.ndjson"),
    fleetControlRoot: f.root,
    questionsRoot: f.root,
    tokens: { read: "r", write: "w" },
    githubAppRefresh: { start: () => ({ armed: false }) },
    log: () => {},
    registry: { repoRegistryPath: daemonInstanceRegistryPath(f.root) },
  } as unknown as ServeDeps;
  const routes = buildServeRoutes(deps);
  for (const path of ["/v1/repos", "/v1/repos/summary"]) {
    const answer = await read(routes, path);
    assert.deepEqual([answer.status, answer.body.error, answer.body.repos], [404, "view_not_ready", undefined], path);
  }
  // A telemetry pass handed no ledger reader fails by name, never as empty figures.
  const outcome = computeRepoTelemetrySync({ kind: "remudero-repo-telemetry", repos: [{ owner: "craigoley", repo: "remudero" }], ledgerPath: join(f.stateDir, "ledger.ndjson"), planPath: join(f.root, "plan", "tasks.yaml"), nowMs: NOW });
  assert.deepEqual(outcome.ok, false);
  assert.match(outcome.ok ? "" : outcome.reason, /no ledger reader was supplied/);
});

/** What the core repository's summary said for this week's rows before the index was retired (its route and the view agreed). */
const CORE_WEEK = {
  runs7d: { succeeded: 2, failed: 1, superseded: 1 },
  errorrate: 1 / 3,
  tokens7d: 165,
  cache_read_tokens7d: 7,
  cash_usd_7d: 1.25,
  cost_7d: 1.25,
  subscription: { calls7d: 1, tokens7d: 15 },
  queuedtasks: 2,
  condition: "healthy",
} as const;

test("W1-T5063: invariant:repositories-view-figures-unchanged — the view gives the same figures over the same ledger and plan", () => {
  const f = fixture();
  const data = builtBody(f).body.data as RepositoriesData;
  const core = data.instances.find((i) => i.instanceId === "core")!.summary!.repos[0]!;
  assert.deepEqual(core.health.runs7d, CORE_WEEK.runs7d);
  assert.equal(core.health.errorrate, CORE_WEEK.errorrate);
  assert.equal(core.health.queuedtasks, CORE_WEEK.queuedtasks, "the merged task leaves the queue");
  assert.equal(core.health.condition, CORE_WEEK.condition);
  assert.equal(core.telemetry.tokens7d, CORE_WEEK.tokens7d);
  assert.equal(core.telemetry.cache_read_tokens7d, CORE_WEEK.cache_read_tokens7d);
  assert.equal(core.telemetry.cash_usd_7d, CORE_WEEK.cash_usd_7d, "api dollars once, though the week sits in two files");
  assert.equal(core.telemetry.cost_7d, CORE_WEEK.cost_7d);
  assert.deepEqual(core.telemetry.subscription && { calls7d: core.telemetry.subscription.calls7d, tokens7d: core.telemetry.subscription.tokens7d }, CORE_WEEK.subscription);
  assert.deepEqual(core.telemetry.subscription?.windows, [{ provider: "claude", window: "5h", percent_used: 42, resets_at: "2026-10-01T00:00:00.000Z", observed_at: iso(3_600_000) }]);
  assert.deepEqual(core.telemetry.modelsused, ["claude-opus-5-5", "claude-sonnet-5-5"]);
  // The other instance's week is the same rows under its own repository: the same figures, each from its own ledger.
  const other = data.instances.find((i) => i.instanceId === "console")!.summary!.repos[0]!;
  assert.deepEqual([other.health.runs7d, other.health.errorrate, other.telemetry.tokens7d, other.telemetry.cash_usd_7d], [CORE_WEEK.runs7d, CORE_WEEK.errorrate, CORE_WEEK.tokens7d, CORE_WEEK.cash_usd_7d]);
});

test("W1-T5063: the repositories view still builds its summary from repo_row after the deletion", () => {
  const f = fixture();
  const entry = builtBody(f);
  const viewCore = (entry.body.data as RepositoriesData).instances.find((i) => i.instanceId === "core")!.summary!.repos[0]!;
  assert.ok(LEDGER_ROW_PROJECTIONS.includes(REPO_ROW_PROJECTION), "the ledger projector still fills repo_row");
  assert.equal(REPO_ROW_PROJECTION.name, "repo_row");
  const db = openProjectorReadModel(f.stateDir, "core");
  try {
    const rows = readRepoRows(db, NOW);
    assert.ok(rows.length > 0, "repo_row holds the week's kept rows");
    assert.equal(rows.filter((row) => row.step === "verdict").length, 3, "a row that sits in two files is one row");
    const { core } = { core: f.sources[0]!.options };
    const summaryOver = (ledgerRows: Array<Record<string, unknown>>) => {
      const outcome = repoSummarySync({ ...core, readLedger: () => ledgerRows, readPlan: () => ({ tasks: [], byId: new Map() }) as never }, NOW);
      assert.ok(outcome.ok);
      return outcome.summary.repos[0]!;
    };
    const fromRepoRow = summaryOver(rows);
    assert.equal(fromRepoRow.telemetry.cash_usd_7d, viewCore.telemetry.cash_usd_7d, "the view's cash is what repo_row's rows sum to");
    assert.equal(fromRepoRow.telemetry.tokens7d, viewCore.telemetry.tokens7d);
    assert.deepEqual(fromRepoRow.health.runs7d, viewCore.health.runs7d);
    // Negative control: with repo_row empty the summary has nothing to report.
    const emptied = summaryOver([]);
    assert.equal(emptied.telemetry.cash_usd_7d, 0);
    assert.equal(emptied.telemetry.tokens7d, 0);
    assert.notEqual(emptied.telemetry.tokens7d, viewCore.telemetry.tokens7d);
  } finally {
    db.close();
  }
});
