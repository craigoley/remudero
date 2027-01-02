import { legacyHostScript, withoutRegistrySelection } from "#test/helpers/gh-shim.js";
/**
 * test/one-gateway-serves-every-instance.test.ts — W1-T4228.
 *
 * One `rmd serve` gateway reads the W1-T4227 registry and serves every live instance under
 * `/v1/i/<instance>/…` from that instance's own state root and plan, while every unprefixed route
 * keeps answering for the core instance. Each fixture is a temp tree: a core root (the gateway's
 * own), a registry in the core checkout, and one state root per other instance under a state base.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { daemonInstanceRegistryPath, type DeployDeps } from "#src/lib/deployer.js";
import { DEFAULT_INSTANCE_STATE_BASE, instancePath, probeInstanceState, type InstanceGatewayOptions } from "#src/lib/instance-gateway.js";
import { buildServeServer, type ServeDeps } from "#src/lib/serve.js";
import { loadPlan } from "#src/lib/plan.js";
import { runServePolicyCycle, SERVE_REPLACE_HELD_EXIT } from "#src/lib/serve-policy-convergence.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { createGardenerRuntimeWriter } from "#src/lib/gardener-runtime.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

import { buildInstanceGatewayRoutes } from "#src/lib/instance-gateway.js";
import { createService } from "#src/lib/service.js";
import { computeRecentActivity, createRecentActivityCache, feedRecentActivity, recentActivityEntries } from "#src/lib/board.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const READ = "one-gateway-read-token";
const WRITE = "one-gateway-write-token";
const CAPABILITY = "example.com/cap/remudero-w1t4228";

function task(id: string, repo: string): string {
  return `- id: ${id}\n  title: ${id} title\n  repo: ${repo}\n  type: implement\n  depends_on: []\n  status: queued\n`;
}

/** One instance's state root in the daemon's own layout: `state/ledger.ndjson` and `repos/<repo>/plan/tasks.yaml`. */
function stateRoot(root: string, repo: string, taskIds: string[]): { ledgerPath: string; planPath: string; checkout: string } {
  mkdirSync(join(root, "state"), { recursive: true });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(
    ledgerPath,
    taskIds.map((id, i) => JSON.stringify({ ts: `2026-09-23T10:0${i}:00.000Z`, run_id: `r-${id}`, task_id: id, step: "verdict", verdict: "FAIL" })).join("\n") + "\n",
  );
  const checkout = join(root, "repos", repo);
  mkdirSync(join(checkout, "plan"), { recursive: true });
  const planPath = join(checkout, "plan", "tasks.yaml");
  writeFileSync(planPath, taskIds.map((id) => task(id, repo)).join(""));
  return { ledgerPath, planPath, checkout };
}

function registryRow(name: string, repo: string): string {
  return [`  ${name}:`, `    repo: ${repo}`, `    project: remudero`, `    github_repo: craigoley/${repo}`, `    state_dir: /host/${name}-state`].join("\n");
}

interface Fleet {
  base: string;
  stateBase: string;
  deps: ServeDeps;
}

/** core (the gateway's own root) + site (readable) + console (declared, never mounted). */
function fleet(t: FixtureScope, instances: InstanceGatewayOptions = {}): Fleet {
  const { dir: base } = ownedFixtureDir(t, "w1t4228");
  const coreRoot = join(base, "core-root");
  const core = stateRoot(coreRoot, "remudero", ["CORE-T1", "CORE-T2"]);
  const stateBase = join(base, "instances");
  stateRoot(join(stateBase, "site"), "remudero-site", ["SITE-T1"]);
  mkdirSync(join(core.checkout, ".remudero"), { recursive: true });
  writeFileSync(
    daemonInstanceRegistryPath(core.checkout),
    ["instances:", registryRow("core", "remudero"), registryRow("site", "remudero-site"), registryRow("console", "remudero-console"), ""].join("\n"),
  );
  const github = fakeGitHub();
  const deps: ServeDeps = {
    board: { plan: loadPlan(core.planPath), ledgerPath: core.ledgerPath, github },
    panelGraph: { root: core.checkout, planPath: core.planPath, ledgerPath: core.ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve() {}, reframe() {} } },
    ledgerPath: core.ledgerPath,
    issues: { close() {} },
    fleetControlRoot: coreRoot,
    questionsRoot: core.checkout,
    tokens: { read: READ, write: WRITE },
    identity: { trustedLocalAddress: "127.0.0.1", capability: CAPABILITY },
    consoleSha: "test-sha",
    resolveCurrentSha: () => "test-sha",
    gatewayCheckout: async () => ({ state: "clean" }) as never,
    githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
    instances: { stateBase, github: () => github, ...instances },
  };
  return { base, stateBase, deps };
}

async function withServer<T>(deps: ServeDeps, fn: (url: string) => Promise<T>): Promise<T> {
  const server = buildServeServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await fn(url);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function get(url: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${READ}` } });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function post(url: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "tailscale-app-capabilities": JSON.stringify({ [CAPABILITY]: [{ role: "member" }] }), "content-type": "application/json" },
    body: JSON.stringify({ reason: "w1-t4228 fixture" }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function taskIds(body: Record<string, unknown>): string[] {
  return ((body.tasks ?? []) as Array<{ taskId: string }>).map((t) => t.taskId).sort();
}

function recentIds(body: Record<string, unknown>): string[] {
  return [...new Set(((body.entries ?? []) as Array<{ taskId: string }>).map((e) => e.taskId))].sort();
}

test("cached host approvals capture loaded startup configuration through the real HTTP route", async (t) => {
  const { deps } = fleet(t);
  const approvedAt = "2026-01-01T00:00:00.000Z";
  const rows = [{ model: "host-model", approvedBy: "operator", approvedAt, privateNote: "private-sentinel" }];
  deps.modelApprovals = rows;
  await withServer(deps, async (url) => {
    const first = await get(url, "/v1/views/analytics");
    assert.equal(first.status, 200);
    const data = first.body.data as { modelApprovals: { state: string; capturedAt: string; approvals: unknown[]; scope: string } };
    assert.equal(data.modelApprovals.state, "reported");
    assert.equal(data.modelApprovals.scope, "serving-host");
    assert.ok(Number.isFinite(Date.parse(data.modelApprovals.capturedAt)));
    assert.deepEqual(data.modelApprovals.approvals, [{ model: "host-model", approvedBy: "operator", approvedAt }]);
    assert.equal(JSON.stringify(first.body).includes("private-sentinel"), false);
    rows[0]!.model = "changed-after-startup";
    const second = await get(url, "/v1/views/analytics");
    assert.deepEqual((second.body.data as Record<string, unknown>).modelApprovals, data.modelApprovals,
      "reads retain the same immutable startup source, not a request-time configuration reread");
    assert.equal((await fetch(`${url}/v1/views/analytics`)).status, 401);
  });
});

test("cached host approvals distinguish an absent startup source from an optional empty loaded list", async (t) => {
  const { deps } = fleet(t);
  await withServer(deps, async (url) => {
    const read = await get(url, "/v1/views/analytics");
    assert.equal(read.status, 200);
    assert.equal(Object.hasOwn(read.body.data as object, "modelApprovals"), false);
  });
  await withServer({ ...deps, modelApprovals: undefined }, async (url) => {
    const read = await get(url, "/v1/views/analytics");
    assert.equal(read.status, 200);
    const evidence = (read.body.data as Record<string, unknown>).modelApprovals as { state: string; approvals: unknown[] };
    assert.equal(evidence.state, "reported");
    assert.deepEqual(evidence.approvals, [], "the CLI supplied the optional list after a successful config load");
  });
});

test("each registered instance is served under its own prefix from its own state", async (t) => {
  const { deps } = fleet(t);
  const serviceFailures: Record<string, unknown>[] = [];
  deps.log = (step, extra) => { if (step === "service.error") serviceFailures.push(extra ?? {}); };
  await withServer(deps, async (url) => {
    const site = await get(url, "/v1/i/site/status");
    assert.equal(site.status, 200);
    assert.deepEqual(taskIds(site.body), ["SITE-T1"], "the site prefix reads the site plan");
    const siteRecent = await get(url, "/v1/i/site/recent");
    assert.equal(siteRecent.status, 200);
    assert.deepEqual(recentIds(siteRecent.body), ["SITE-T1"], "the site prefix reads the site ledger");
    const card = await get(url, "/v1/i/site/task?id=SITE-T1");
    assert.equal(card.status, 200);

    const core = await get(url, "/v1/i/core/status");
    assert.equal(core.status, 200, JSON.stringify(core.body));
    assert.deepEqual(taskIds(core.body), ["CORE-T1", "CORE-T2"], "the core prefix is the gateway's own state");

    // Controls land in the instance's OWN state root and are read back from it.
    const paused = await post(url, "/v1/i/site/control/pause");
    assert.equal(paused.status, 200, JSON.stringify({ body: paused.body, serviceFailures }));
    assert.equal((await get(url, "/v1/i/site/control/status")).body.paused, true);
    assert.equal((await get(url, "/v1/control/status")).body.paused, false, "pausing site never pauses core");
    assert.equal((await post(url, "/v1/i/site/control/stop")).status, 200);
    assert.equal((await get(url, "/v1/i/site/control/status")).body.stopped, true);
    assert.equal((await post(url, "/v1/i/site/control/resume")).status, 200);
    assert.equal((await get(url, "/v1/i/site/control/status")).body.paused, false);
  });
});

/** W1-T5063: the repository routes answer from the repositories view, so a fleet that reads them runs a real read model. */
async function getFromView(url: string, path: string): ReturnType<typeof get> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const result = await get(url, path);
    if (result.status === 200 && Array.isArray(result.body.repos)) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${path} did not answer from the repositories view within sixty seconds`);
}

test("a repository projection reads the selected instance's ledger and plan, not core's", { timeout: 120_000 }, async (t) => {
  const { deps, stateBase } = fleet(t);
  const siteLedger = join(stateBase, "site", "state", "ledger.ndjson");
  writeFileSync(siteLedger, readFileSync(siteLedger, "utf8") + JSON.stringify({
    ts: new Date().toISOString(), step: "worker.finished", run_id: "site-worker",
    repo: "craigoley/remudero-site", billing_mode: "api", total_cost_usd: 1.25,
    served_model: "site-served-model", tokens: { input: 13, output: 0, cacheRead: 0, cacheCreation: 0 },
  }) + "\n");
  deps.readModel = { tickMs: 50 };
  switchViewsOn(dirname(deps.ledgerPath), ["repositories"], "serve");
  await withServer(deps, async (url) => {
    const scoped = await getFromView(url, "/v1/i/site/repos");
    const rows = scoped.body.repos as Array<{ id: string; source: string; health: { queuedtasks: number | null }; telemetry: { tokens7d: number | null; modelsused: string[] | null } }>;
    assert.deepEqual(rows.map((row) => row.id), ["craigoley/remudero-site"]);
    assert.equal(rows[0]?.source, "instance-registry");
    assert.equal(rows[0]?.health.queuedtasks, 1, "the site plan owns its task count");
    assert.deepEqual(rows[0]?.telemetry, {
      measurementClass: "observed", tokens7d: 13, cache_read_tokens7d: 0, cash_usd_7d: 1.25, cost_7d: 1.25,
      subscription: { calls7d: 0, tokens7d: 0, windows: [] }, modelsused: ["site-served-model"],
    });
    const summary = await getFromView(url, "/v1/i/site/repos/summary");
    const card = (summary.body.repos as Array<{ id: string; active: boolean | null; actions: Array<{ id: string; path?: string }> }>)[0];
    assert.equal(card?.id, "craigoley/remudero-site");
    assert.equal(card?.active, true, "the site card reads the site's own fleet-control root");
    assert.equal(card?.actions[0]?.path, "control/pause");
    const core = await getFromView(url, "/v1/repos");
    const coreRows = core.body.repos as Array<{ id: string; telemetry: { tokens7d: number | null } }>;
    assert.equal(coreRows[0]?.id, "craigoley/remudero", "the core route lists core's own repository first");
    assert.equal(coreRows.find((row) => row.id === "craigoley/remudero")?.telemetry.tokens7d, 0, "core's own figures never include the site's worker costs");
    assert.equal(coreRows.find((row) => row.id === "craigoley/remudero-site")?.telemetry.tokens7d, 13, "the site's row is the site's own summary from the view");
    assert.equal((await fetch(`${url}/v1/i/site/repos`)).status, 401, "scoped telemetry still requires the read bearer");
  });
});

test("an instance's routes never return another instance's tasks", async (t) => {
  const { deps } = fleet(t);
  await withServer(deps, async (url) => {
    const site = await get(url, "/v1/i/site/status");
    const core = await get(url, "/v1/status");
    assert.ok(taskIds(site.body).length > 0 && taskIds(core.body).length > 0, "positive control: both boards carry tasks");
    for (const id of taskIds(site.body)) assert.ok(!taskIds(core.body).includes(id), `${id} leaked into core`);
    for (const id of taskIds(core.body)) assert.ok(!taskIds(site.body).includes(id), `${id} leaked into site`);
    assert.ok(!recentIds((await get(url, "/v1/i/site/recent")).body).some((id) => id.startsWith("CORE-")));
    assert.equal((await get(url, "/v1/i/site/task?id=CORE-T1")).status, 404, "a core task is not a site task");
    assert.equal((await get(url, "/v1/i/core/task?id=SITE-T1")).status, 404, "a site task is not a core task");
    assert.equal((await get(url, "/v1/i/nowhere/status")).status, 404, "an unregistered instance has no routes");
  });
});

test("the unprefixed routes still answer for the core instance", async (t) => {
  const { deps } = fleet(t);
  await withServer(deps, async (url) => {
    const status = await get(url, "/v1/status");
    assert.equal(status.status, 200);
    assert.deepEqual(taskIds(status.body), ["CORE-T1", "CORE-T2"]);
    assert.deepEqual(recentIds((await get(url, "/v1/recent")).body), ["CORE-T1", "CORE-T2"]);
    assert.equal((await get(url, "/v1/task?id=CORE-T1")).status, 200);
    assert.equal((await get(url, "/v1/registry")).status, 200, "an existing route outside the instance set still answers");
  });
  assert.equal(instancePath("site", "/"), undefined, "the shell document is never re-mounted under a prefix");
  assert.equal(instancePath("site", "/v1/i/core/status"), undefined, "a prefixed path is never prefixed twice");
});

test("the full serve lifecycle refreshes a non-core answer cache from that instance's ledger", async (t) => {
  const { deps, stateBase } = fleet(t);
  const ledger = join(stateBase, "site", "state", "ledger.ndjson");
  const now = Date.now();
  writeFileSync(ledger, readFileSync(ledger, "utf8") + JSON.stringify({
    ts: new Date(now).toISOString(), step: "scheduler.capacity", repo: "craigoley/remudero-site",
    configured_capacity: 3, admitted_lanes: 3, active_workers: 2, queued_work: 1,
    window_start: new Date(now - 60_000).toISOString(), window_end: new Date(now).toISOString(),
  }) + "\n");
  await withServer(deps, async (url) => {
    let answer: { status: number; body: { coverage: string; answer: string; repository: string } } | undefined;
    for (let attempt = 0; attempt < 30; attempt++) {
      const response = await fetch(`${url}/v1/i/site/operator-agent/ask`, {
        method: "POST", headers: { authorization: `Bearer ${READ}`, "content-type": "application/json" },
        body: JSON.stringify({ question: "What is worker capacity?" }),
      });
      answer = { status: response.status, body: await response.json() as { coverage: string; answer: string; repository: string } };
      if (answer.body.coverage === "verified") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(answer?.status, 200);
    assert.equal(answer.body.coverage, "verified", "listening starts the site's independent cache refresh");
    assert.equal(answer.body.repository, "craigoley/remudero-site");
    assert.match(answer.body.answer, /2 of 3 workers/);
  });
});

test("an instance whose state is unreadable answers unavailable with the reason", async (t) => {
  const { deps, stateBase } = fleet(t);
  await withServer(deps, async (url) => {
    // `console` is declared in the registry but its state root was never mounted.
    const absent = await get(url, "/v1/i/console/status");
    assert.equal(absent.status, 503);
    assert.equal(absent.body.error, "instance_unavailable");
    assert.equal(absent.body.instance, "console");
    assert.match(String(absent.body.reason), /plan .*remudero-console.*unreadable/);
    assert.equal((await get(url, "/v1/i/console/repos")).status, 503, "a missing instance cannot fall back to core's repository projection");
    assert.equal((await post(url, "/v1/i/console/control/pause")).status, 503, "a control on an unavailable instance writes nothing");

    // A state directory that disappears after startup is noticed per request.
    await removeWhileWritten(join(stateBase, "site", "state"));
    const gone = await get(url, "/v1/i/site/status");
    assert.equal(gone.status, 503);
    assert.match(String(gone.body.reason), /state directory .*site.*unreadable: ENOENT/);
    assert.equal((await get(url, "/v1/status")).status, 200, "the rest of the gateway keeps serving");
  });
  const probed = await probeInstanceState({ instance: "x", root: join(stateBase, "x"), ledgerPath: "", planPath: "" });
  assert.equal(probed.ok, false);
});

test("the gateway serves core alone when the registry is absent or malformed", async (t) => {
  const steps: string[] = [];
  const missing = fleet(t, { registryPath: "/nonexistent/registry.yaml" });
  missing.deps.log = (step) => void steps.push(step);
  await withServer(missing.deps, async (url) => {
    assert.equal((await get(url, "/v1/i/site/status")).status, 404);
    assert.equal((await get(url, "/v1/status")).status, 200);
  });
  const malformed = fleet(t, { readText: () => "not a registry\n" });
  malformed.deps.log = (step) => void steps.push(step);
  await withServer(malformed.deps, async (url) => {
    assert.equal((await get(url, "/v1/i/site/status")).status, 404);
  });
  assert.ok(steps.includes("serve.instance_registry_absent"), steps.join(","));
  assert.ok(steps.includes("serve.instance_registry_malformed"), steps.join(","));
});

test("the default instance GitHub gateway is the batched one and is built without a request", async (t) => {
  const { deps } = fleet(t);
  const { github: _omit, ...rest } = deps.instances!;
  await withServer({ ...deps, instances: rest }, async (url) => {
    assert.equal((await get(url, "/v1/i/site/control/status")).status, 200);
  });
});

test("the shared gateway launch mounts each registered instance's state read-only except its state directory", (t) => {
  const base = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t4228-deploy-`));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, "bin");
  mkdirSync(bin, { recursive: true });
  const docker = join(bin, "docker");
  writeFileSync(docker, '#!/usr/bin/env bash\nif [ "${1:-}" = "network" ]; then exit 0; fi\nexit 1\n');
  chmodSync(docker, 0o755);
  const coreState = join(base, "core-state");
  const siteState = join(base, "site-state");
  const retiredState = join(base, "old-state");
  for (const dir of [coreState, siteState, retiredState]) mkdirSync(join(dir, "state"), { recursive: true });
  const registry = join(base, "daemon-instances.yaml");
  writeFileSync(
    registry,
    [
      "instances:",
      "  core:",
      `    state_dir: ${coreState}`,
      "  site:",
      "    repo: remudero-site   # trailing comment",
      `    state_dir: ${siteState}`,
      "  console:",
      `    state_dir: ${join(base, "never-mounted")}`,
      "  old:",
      `    state_dir: ${retiredState}`,
      "    retired: true",
      "other:",
      "  ignored: yes",
      "",
    ].join("\n"),
  );
  const code = join(base, "serve-code");
  mkdirSync(code, { recursive: true });
  const result = spawnSync("bash", [legacyHostScript(base, join(REPO_ROOT, "deploy", "serve-container.sh"), registry), "--dry-run"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...withoutRegistrySelection(process.env),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GH_TOKEN: "test-token",
      RMD_STATE_DIR: coreState,
      RMD_SERVE_REPO_DIR: code,
      RMD_SERVE_DOCKER_NETWORK: "rmd-test-net",
      RMD_SERVE_DOCKERENV_PATH: join(base, "no-dockerenv"),
    },
  });
  const out = String(result.stdout);
  assert.equal(result.status, 0, `${out}\n${String(result.stderr)}`);
  assert.ok(out.includes(`-v ${siteState}:${DEFAULT_INSTANCE_STATE_BASE}/site:ro`), out);
  assert.ok(out.includes(`-v ${siteState}/state:${DEFAULT_INSTANCE_STATE_BASE}/site/state `), out);
  assert.ok(!out.includes(`${DEFAULT_INSTANCE_STATE_BASE}/core`), "core is the gateway's own root, never mounted twice");
  assert.ok(!out.includes(`${DEFAULT_INSTANCE_STATE_BASE}/old`), "a retired instance is not served");
  assert.ok(!out.includes(`${DEFAULT_INSTANCE_STATE_BASE}/console:`), "an absent state root is not mounted");
  assert.match(String(result.stderr), /instance console's state .* is absent here/);
});

async function saveGatewayGardenerEvidence(stateDir: string, repository: string) {
  const at = new Date().toISOString();
  const writer = createGardenerRuntimeWriter({ stateDir, repository, daemonRunId: "gateway-gardener-test",
    gardens: [{ name: "plan", enabled: true, cadenceMs: 60_000, scope: "repository" }], log: () => {} });
  await writer.flush();
  writeFileSync(join(stateDir, "opportunity-outcomes.json"), JSON.stringify([{
    candidate: { repo: repository, key: "gateway-evidence", observedAt: at }, key: `${repository}/gateway-evidence`,
    proposalId: "gateway-proposal", sourceIds: ["gateway-source"], at, state: "pending", reason: "private source detail",
  }]));
}

test("core gardener routes bind saved evidence to the serving repository at both root and instance URLs", async (t) => {
  const { deps, stateBase } = fleet(t);
  deps.assistantRepository = "craigoley/remudero";
  await saveGatewayGardenerEvidence(dirname(deps.ledgerPath), "craigoley/remudero");
  await saveGatewayGardenerEvidence(join(stateBase, "site", "state"), "craigoley/remudero-site");
  await withServer(deps, async (url) => {
    for (const [path, repository] of [["/v1/gardeners", "craigoley/remudero"], ["/v1/i/core/gardeners", "craigoley/remudero"],
      ["/v1/i/site/gardeners", "craigoley/remudero-site"]]) {
      const result = await get(url, path!);
      assert.equal(result.status, 200);
      assert.equal(result.body.repository, repository);
      const evidence = result.body.opportunityEvidence as { state: string; repository: string; total: number; counts: { pending: number } };
      assert.equal(evidence.state, "reported", path);
      assert.equal(evidence.repository, repository);
      assert.equal(evidence.total, 1);
      assert.equal(evidence.counts.pending, 1);
      assert.equal(result.body.spend, null);
      assert.equal(result.body.outcomeAssessment, "not_collected");
      assert.ok(!JSON.stringify(result.body).includes("private source detail"));
      assert.equal((await fetch(`${url}${path}`)).status, 401, "a scoped read still needs the read credential");
    }
  });
});

test("core gardener routes refuse another repository runtime rather than trusting its saved identity", async (t) => {
  const { deps } = fleet(t);
  deps.assistantRepository = "craigoley/remudero";
  await saveGatewayGardenerEvidence(dirname(deps.ledgerPath), "craigoley/remudero-site");
  await withServer(deps, async (url) => {
    for (const path of ["/v1/gardeners", "/v1/i/core/gardeners"]) {
      const result = await get(url, path);
      assert.equal(result.status, 503, path);
      assert.equal(result.body.reason, "repository_mismatch");
      assert.equal(result.body.opportunityEvidence, undefined);
    }
  });
});

test("core gardener routes without authoritative checkout scope preserve runtime but never certify saved totals", async (t) => {
  const { deps } = fleet(t);
  await saveGatewayGardenerEvidence(dirname(deps.ledgerPath), "craigoley/remudero");
  await withServer(deps, async (url) => {
    for (const path of ["/v1/gardeners", "/v1/i/core/gardeners"]) {
      const result = await get(url, path);
      assert.equal(result.status, 200);
      assert.equal((result.body.gardens as unknown[]).length, 1);
      const evidence = result.body.opportunityEvidence as { state: string; reason: string; total?: number };
      assert.equal(evidence.state, "unavailable");
      assert.equal(evidence.reason, "scope_unavailable");
      assert.equal(evidence.total, undefined);
    }
  });
});

// W1-T6012: exercise the mounted files and existing route handlers; no live daemon or decision.
interface ReloadFixturePaths { planPath: string; ledgerPath: string; checkout: string }
async function withReloadGateway(
  t: { after(fn: () => void): void },
  options: InstanceGatewayOptions,
  prepare: ((paths: ReloadFixturePaths) => void) | undefined,
  run: (request: (path: string) => Promise<{ status: number; body: Record<string, unknown>; stale: string | null }>, paths: ReloadFixturePaths) => Promise<void>,
): Promise<void> {
  const f = fleet(t, options);
  const checkout = join(f.stateBase, "site", "repos", "remudero-site");
  const paths = { checkout, planPath: join(checkout, "plan", "tasks.yaml"), ledgerPath: join(f.stateBase, "site", "state", "ledger.ndjson") };
  prepare?.(paths);
  const routes = buildInstanceGatewayRoutes([], { ...f.deps.instances,
    registryPath: daemonInstanceRegistryPath(join(f.base, "core-root", "repos", "remudero")), stateBase: f.stateBase });
  const server = createService({ tokens: { read: READ, write: WRITE }, routes });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(async path => {
      const response = await fetch(origin + path, { headers: { authorization: `Bearer ${READ}` }, signal: AbortSignal.timeout(5000) });
      return { status: response.status, body: await response.json() as Record<string, unknown>, stale: response.headers.get("x-rmd-stale-source") };
    }, paths);
  } finally {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections(); await closed;
  }
}

test("W1-T6012: a current instance plan reloads while malformed changes retain the last good board", async t => {
  const logs: Array<{ step: string; instance?: unknown }> = [];
  await withReloadGateway(t, { log: (step, extra) => logs.push({ step, instance: extra?.instance }) }, undefined, async (get, paths) => {
    const initial = await get("/v1/i/site/status"); assert.equal(initial.status, 200); assert.deepEqual(taskIds(initial.body), ["SITE-T1"]);
    writeFileSync(paths.planPath, task("SITE-T1", "remudero-site") + task("SITE-T2", "remudero-site"));
    const updated = await get("/v1/i/site/status"); assert.equal(updated.status, 200); assert.deepEqual(taskIds(updated.body), ["SITE-T1", "SITE-T2"]);
    assert.equal(updated.stale, null);
    writeFileSync(paths.planPath, "- id: [malformed private plan\n");
    const retained = await get("/v1/i/site/status"); assert.equal(retained.status, 200); assert.deepEqual(taskIds(retained.body), ["SITE-T1", "SITE-T2"]);
    assert.match(retained.stale ?? "", /plan/i, "retained data must be explicitly stale");
    const failures = logs.filter(x => x.step === "serve.instance_plan_reload_failed" && x.instance === "site").length;
    assert.equal(failures, 1);
    await get("/v1/i/site/status");
    assert.equal(logs.filter(x => x.step === "serve.instance_plan_reload_failed" && x.instance === "site").length, failures);
    writeFileSync(paths.planPath, task("SITE-T3", "remudero-site"));
    const recovered = await get("/v1/i/site/status"); assert.equal(recovered.status, 200); assert.deepEqual(taskIds(recovered.body), ["SITE-T3"]); assert.equal(recovered.stale, null);
    assert.ok(logs.some(x => x.step === "serve.instance_plan_reloaded" && x.instance === "site"));
    const other = await get("/v1/i/console/status"); assert.equal(other.status, 503); assert.equal(JSON.stringify(other.body).includes("SITE-T3"), false);
  });
});

test("W1-T6012: a changed or unavailable instance plan source never publishes a fresh replacement", async t => {
  await t.test("real monolith and same-count shard edits, additions and removals", async t => {
    await withReloadGateway(t, {}, paths => {
      writeFileSync(paths.planPath, "[]\n"); mkdirSync(join(paths.checkout, "plan", "tasks.d"));
      writeFileSync(join(paths.checkout, "plan", "tasks.d", "one.yaml"), task("SITE-T1", "remudero-site"));
    }, async (get, paths) => {
      assert.deepEqual(taskIds((await get("/v1/i/site/status")).body), ["SITE-T1"]);
      const shard = join(paths.checkout, "plan", "tasks.d", "one.yaml");
      writeFileSync(shard, task("SITE-T2", "remudero-site"));
      assert.deepEqual(taskIds((await get("/v1/i/site/status")).body), ["SITE-T2"]);
      const extra = join(paths.checkout, "plan", "tasks.d", "two.yaml"); writeFileSync(extra, task("SITE-T3", "remudero-site"));
      assert.deepEqual(taskIds((await get("/v1/i/site/status")).body), ["SITE-T2", "SITE-T3"]);
      unlinkSync(shard); assert.deepEqual(taskIds((await get("/v1/i/site/status")).body), ["SITE-T3"]);
      unlinkSync(paths.planPath); const absent = await get("/v1/i/site/status"); assert.equal(absent.status, 503);
      writeFileSync(paths.planPath, task("SITE-T4", "remudero-site"));
      assert.deepEqual(taskIds((await get("/v1/i/site/status")).body), ["SITE-T3", "SITE-T4"]);
    });
  });
  await t.test("a source mutation during the real load cannot publish its discarded parse", async t => {
    let siteReads = 0;
    await withReloadGateway(t, { loadPlan: path => {
      const plan = loadPlan(path);
      if (path.includes("remudero-site") && ++siteReads === 2) writeFileSync(path, task("SITE-T3", "remudero-site"));
      return plan;
    } }, undefined, async (get, paths) => {
      assert.deepEqual(taskIds((await get("/v1/i/site/status")).body), ["SITE-T1"]);
      writeFileSync(paths.planPath, task("SITE-T2", "remudero-site"));
      const changed = await get("/v1/i/site/status"); assert.equal(changed.status, 200); assert.deepEqual(taskIds(changed.body), ["SITE-T1"]); assert.ok(changed.stale);
      const latest = await get("/v1/i/site/status"); assert.deepEqual(taskIds(latest.body), ["SITE-T3"]); assert.equal(latest.stale, null);
    });
  });
  await t.test("a non-file shard preserves evidence until its file is restored", async t => {
    await withReloadGateway(t, {}, paths => { mkdirSync(join(paths.checkout, "plan", "tasks.d")); }, async (get, paths) => {
      assert.deepEqual(taskIds((await get("/v1/i/site/status")).body), ["SITE-T1"]);
      const shard = join(paths.checkout, "plan", "tasks.d", "denied.yaml"); mkdirSync(shard);
      const refused = await get("/v1/i/site/status"); assert.equal(refused.status, 200); assert.deepEqual(taskIds(refused.body), ["SITE-T1"]); assert.ok(refused.stale);
      rmSync(shard, { recursive: true }); writeFileSync(shard, task("SITE-T2", "remudero-site"));
      const recovered = await get("/v1/i/site/status"); assert.deepEqual(taskIds(recovered.body), ["SITE-T1", "SITE-T2"]); assert.equal(recovered.stale, null);
    });
  });
});

test("W1-T6012: retained recent activity follows its instance plan identity", async t => {
  let decorations = 0; const github = fakeGitHub(), original = github.prByRef;
  github.prByRef = ref => { decorations++; return original(ref); };
  await withReloadGateway(t, { github: () => github }, paths => {
    const line = { ts: new Date().toISOString(), run_id: "retained-private-run", task_id: "SITE-T2", step: "verdict", verdict: "FAIL", pr_url: "https://github.com/fixture/site/pull/7" };
    writeFileSync(paths.ledgerPath, readFileSync(paths.ledgerPath, "utf8") + JSON.stringify(line) + "\n");
  }, async (get, paths) => {
    assert.deepEqual(recentIds((await get("/v1/i/site/recent")).body), ["SITE-T1"]);
    writeFileSync(paths.planPath, task("SITE-T1", "remudero-site") + task("SITE-T2", "remudero-site"));
    const replayed = await get("/v1/i/site/recent"); assert.equal(replayed.status, 200); assert.deepEqual(recentIds(replayed.body), ["SITE-T1", "SITE-T2"]);
    assert.equal((replayed.body.entries as Array<{ taskId: string; title: string }>).find(x => x.taskId === "SITE-T2")?.title, "SITE-T2 title");
    const after = decorations; await get("/v1/i/site/recent"); assert.equal(decorations, after, "unchanged reads neither reclassify nor redecorate retained rows");
    writeFileSync(paths.planPath, task("SITE-T1", "remudero-site") + task("SITE-T2", "remudero-site").replace("SITE-T2 title", "New retained task title"));
    const renamed = await get("/v1/i/site/recent");
    assert.equal((renamed.body.entries as Array<{ taskId: string; title: string }>).find(x => x.taskId === "SITE-T2")?.title, "New retained task title");
  });
});

test("W1-T6012: instance plan refresh coalesces and recovers without a restart", async t => {
  await t.test("concurrent readers share one parse and unchanged and failed identities reuse it", async t => {
    let loads = 0;
    await withReloadGateway(t, { loadPlan: path => { if (path.includes("remudero-site")) loads++; return loadPlan(path); } }, undefined, async (get, paths) => {
      assert.equal((await get("/v1/i/site/status")).status, 200); const initial = loads;
      writeFileSync(paths.planPath, task("SITE-T2", "remudero-site"));
      const replies = await Promise.all(Array.from({ length: 6 }, () => get("/v1/i/site/status")));
      assert.ok(replies.every(r => r.status === 200 && taskIds(r.body).join() === "SITE-T2")); assert.equal(loads, initial + 1);
      await get("/v1/i/site/status"); assert.equal(loads, initial + 1);
      writeFileSync(paths.planPath, "- id: [bad unchanged source\n"); await get("/v1/i/site/status"); const failed = loads;
      await Promise.all(Array.from({ length: 4 }, () => get("/v1/i/site/status"))); assert.equal(loads, failed);
    });
  });
  await t.test("broken boot stays unavailable until a verified successful parse", async t => {
    await withReloadGateway(t, {}, paths => writeFileSync(paths.planPath, "- id: [bad boot\n"), async (get, paths) => {
      const broken = await get("/v1/i/site/status"); assert.equal(broken.status, 503); assert.equal(JSON.stringify(broken.body).includes("CORE-T"), false);
      writeFileSync(paths.planPath, task("SITE-T5", "remudero-site"));
      const healed = await get("/v1/i/site/status"); assert.equal(healed.status, 200); assert.deepEqual(taskIds(healed.body), ["SITE-T5"]);
      assert.equal(healed.stale, null);
    });
  });
});

test("W1-T6012: a transient read failure can recover without another source edit", async t => {
  let now = Date.now(), fail = false, reads = 0;
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  await withReloadGateway(t, { clock, loadPlan: path => {
    if (path.includes("remudero-site")) { reads++; if (fail) { fail = false; throw Object.assign(new Error("controlled transient source read"), { code: "EIO" }); } }
    return loadPlan(path);
  } }, undefined, async (get, paths) => {
    assert.deepEqual(taskIds((await get("/v1/i/site/status")).body), ["SITE-T1"]);
    writeFileSync(paths.planPath, task("SITE-T2", "remudero-site")); fail = true;
    const retained = await get("/v1/i/site/status"); assert.equal(retained.status, 200); assert.deepEqual(taskIds(retained.body), ["SITE-T1"]); assert.ok(retained.stale);
    const failedReads = reads; await get("/v1/i/site/status"); assert.equal(reads, failedReads, "an immediate repeat does not storm a failing source");
    now += 60_001;
    const recovered = await get("/v1/i/site/status"); assert.deepEqual(taskIds(recovered.body), ["SITE-T2"]); assert.equal(recovered.stale, null); assert.equal(reads, failedReads + 1);
  });
});

test("W1-T6012: retained candidates are bounded projections and preserve previously visible history", t => {
  const f = fleet(t), path = join(f.stateBase, "site", "repos", "remudero-site", "plan", "tasks.yaml");
  const deps = { plan: loadPlan(path), ledgerPath: join(f.stateBase, "site", "state", "ledger.ndjson"), github: fakeGitHub() };
  const cache = createRecentActivityCache();
  const row = { ts: new Date().toISOString(), task_id: "SITE-T2", step: "verdict", verdict: "FAIL", rawPrivatePayload: "controlled-unretained-payload".repeat(40_000) };
  feedRecentActivity(deps, cache, [row]);
  assert.deepEqual(recentActivityEntries(cache), []);
  assert.equal(JSON.stringify(cache.state).includes("rawPrivatePayload"), false, "the cache must not hold the input's raw worker/tool payload");
  assert.ok(Buffer.byteLength(JSON.stringify(cache.state)) < 16_384);
  writeFileSync(path, task("SITE-T1", "remudero-site") + task("SITE-T2", "remudero-site")); deps.plan = loadPlan(path); feedRecentActivity(deps, cache, []);
  assert.deepEqual(recentActivityEntries(cache).map(e => e.taskId), ["SITE-T2"]);
  feedRecentActivity(deps, cache, Array.from({ length: 205 }, (_, i) => ({ ts: new Date().toISOString(), task_id: `SITE-T${20 + i}`, step: "verdict", verdict: "FAIL" })));
  writeFileSync(path, task("SITE-T20", "remudero-site") + task("SITE-T224", "remudero-site")); deps.plan = loadPlan(path); feedRecentActivity(deps, cache, []);
  const ids = recentActivityEntries(cache, 200).map(e => e.taskId);
  assert.equal(ids.includes("SITE-T20"), false, "an evicted unknown candidate cannot be invented later");
  assert.equal(ids.includes("SITE-T224"), true, "the retained unknown candidate becomes visible after its real task appears");
  assert.equal(ids.includes("SITE-T2"), true, "a plan change does not delete previously visible history");
});

test("W1-T6012: newly recognized history keeps its event position and never displaces newer history", t => {
  const f = fleet(t), path = join(f.stateBase, "site", "repos", "remudero-site", "plan", "tasks.yaml");
  const deps = { plan: loadPlan(path), ledgerPath: join(f.stateBase, "site", "state", "ledger.ndjson"), github: fakeGitHub() };
  const cache = createRecentActivityCache();
  feedRecentActivity(deps, cache, [
    { ts: "2026-01-01T00:00:00.000Z", task_id: "SITE-T2", step: "verdict", verdict: "FAIL" },
    { ts: "2026-01-01T00:01:00.000Z", task_id: "SITE-T1", step: "verdict", verdict: "FAIL" },
  ]);
  writeFileSync(path, task("SITE-T1", "remudero-site") + task("SITE-T2", "remudero-site")); deps.plan = loadPlan(path); feedRecentActivity(deps, cache, []);
  assert.deepEqual(recentActivityEntries(cache).map(e => e.taskId), ["SITE-T1", "SITE-T2"], "recognition time must not replace the original event time");
  writeFileSync(path, task("SITE-T1", "remudero-site")); deps.plan = loadPlan(path);
  const full = createRecentActivityCache();
  feedRecentActivity(deps, full, Array.from({ length: 200 }, (_, i) => ({ ts: new Date(Date.UTC(2026, 0, 2) + i * 1000).toISOString(), task_id: "SITE-T1", step: "verdict", verdict: "FAIL" })));
  const before = recentActivityEntries(full, 200).map(e => e.ts);
  feedRecentActivity(deps, full, [{ ts: "2026-01-01T00:00:00.000Z", task_id: "SITE-T2", step: "verdict", verdict: "FAIL" }]);
  writeFileSync(path, task("SITE-T1", "remudero-site") + task("SITE-T2", "remudero-site")); deps.plan = loadPlan(path); feedRecentActivity(deps, full, []);
  assert.deepEqual(recentActivityEntries(full, 200).map(e => e.ts), before, "an older backfilled row cannot evict any of the two hundred newer visible events");
});

test("W1-T6012: an unreadable shard directory recovers on the next qualified read", async t => {
  await withReloadGateway(t, {}, paths => mkdirSync(join(paths.checkout, "plan", "tasks.d")), async (get, paths) => {
    assert.deepEqual(taskIds((await get("/v1/i/site/status")).body), ["SITE-T1"]);
    const dir = join(paths.checkout, "plan", "tasks.d"); rmSync(dir, { recursive: true }); writeFileSync(dir, "not a directory\n");
    const retained = await get("/v1/i/site/status"); assert.equal(retained.status, 200); assert.deepEqual(taskIds(retained.body), ["SITE-T1"]); assert.ok(retained.stale);
    unlinkSync(dir); mkdirSync(dir);
    const recovered = await get("/v1/i/site/status"); assert.equal(recovered.status, 200); assert.deepEqual(taskIds(recovered.body), ["SITE-T1"]); assert.equal(recovered.stale, null);
  });
});


test("W1-T6012: a rewritten ledger cannot resurrect events from its previous recent source", t => {
  const f = fleet(t), planPath = join(f.stateBase, "site", "repos", "remudero-site", "plan", "tasks.yaml");
  const ledgerPath = join(f.stateBase, "site", "state", "ledger.ndjson");
  const deps = { plan: loadPlan(planPath), ledgerPath, github: fakeGitHub() };
  const cache = createRecentActivityCache();
  const former = [
    { ts: "2026-01-01T00:00:00.000Z", task_id: "SITE-T2", step: "verdict", verdict: "FAIL", run_id: "former-unknown" },
    { ts: "2026-01-01T00:01:00.000Z", task_id: "SITE-T1", step: "verdict", verdict: "FAIL", run_id: "former-visible" },
  ];
  writeFileSync(ledgerPath, former.map(row => JSON.stringify(row)).join("\n") + "\n");
  assert.deepEqual(computeRecentActivity(deps, cache).map(entry => entry.taskId), ["SITE-T1"]);
  writeFileSync(ledgerPath, "");
  assert.deepEqual(computeRecentActivity(deps, cache), [], "replacing the source clears its formerly visible history");
  writeFileSync(planPath, task("SITE-T1", "remudero-site") + task("SITE-T2", "remudero-site"));
  deps.plan = loadPlan(planPath);
  assert.deepEqual(computeRecentActivity(deps, cache), [], "a later plan cannot resurrect retained rows from the replaced ledger");
  const current = { ...former[0], ts: "2026-01-01T00:02:00.000Z", run_id: "current-source" };
  writeFileSync(ledgerPath, JSON.stringify(current) + "\n");
  const visible = computeRecentActivity(deps, cache);
  assert.deepEqual(visible.map(entry => entry.taskId), ["SITE-T2"]);
  assert.equal(visible[0]?.ts, current.ts, "only the current source's event becomes visible");
});


// W1-T12126: private host fixtures exercise the shipped launcher, never a live Docker daemon.
import { repoRoot as foreignReposRepoRoot } from "#test/helpers/repo-root.js";
import { realpathSync as foreignReposRealpath } from "node:fs";
import { ownedFixtureDir, removeWhileWritten, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";

function foreignGatewayLauncher(t: { after: (fn: () => void) => void }, options: {
  legacy?: boolean; scratch?: boolean; replace?: boolean;
} = {}) {
  const owned = ownedFixtureDir(t, "foreign-gateway");
  const base = foreignReposRealpath(owned.dir);
  const core = join(base, "core"), site = join(base, "site"), repos = join(base, "scratch-repos");
  const alternate = join(base, "alternate-repos"), bin = join(base, "bin"), calls = join(base, "calls");
  for (const dir of [join(core, "state"), join(site, "state"), repos, alternate, bin, join(base, "code")]) mkdirSync(dir, { recursive: true });
  for (const [dir, title] of [[repos, "actual scratch plan"], [join(site, "repos"), "stale durable decoy"]]) {
    mkdirSync(join(dir!, "remudero-site", "plan"), { recursive: true });
    writeFileSync(join(dir!, "remudero-site", "plan", "tasks.yaml"), title!);
  }
  const mountsFile = join(base, "mounts.json"), configFile = join(base, "fixture.json");
  const mount = (source: string, destination: string, type = "bind") => ({ Type: type, Source: source, Destination: destination });
  const mounts = [mount(site, "/home/node/Remudero"), mount(repos, "/home/node/Remudero/repos")];
  writeFileSync(mountsFile, JSON.stringify(mounts));
  const config = { mountsFile, calls, inspect: "ok", replace: !!options.replace, alternate, changeOnPull: false, replaceDirectoryOnPull: false,
    inspectAfterPull: "", inspectAfterStop: "" };
  writeFileSync(configFile, JSON.stringify(config)); writeFileSync(calls, "");
  const docker = join(bin, "docker");
  writeFileSync(docker, [
    "#!" + process.execPath,
    'const fs = require("node:fs");',
    "const configPath = " + JSON.stringify(configFile) + ";",
    'const c = JSON.parse(fs.readFileSync(configPath, "utf8")), a = process.argv.slice(2);',
    'fs.appendFileSync(c.calls, JSON.stringify(a) + "\\n");',
    'if (a[0] === "network") process.exit(0);',
    'if (a[0] === "inspect" && a.includes("declared-site-daemon") && a.includes("{{json .Mounts}}")) {',
    '  if (c.inspect === "unreadable") process.exit(1);',
    '  if (c.inspect === "malformed") { console.log("{torn"); process.exit(0); }',
    '  process.stdout.write(fs.readFileSync(c.mountsFile)); process.exit(0);',
    '}',
    'if (a[0] === "inspect" && a[1] === "remudero-serve" && a.length === 2) process.exit(c.replace ? 0 : 1);',
    'const inspectNow = answer => fs.writeFileSync(configPath, JSON.stringify({ ...c, inspect: answer }));',
    'if (a[0] === "pull") {',
    '  if (c.inspectAfterPull) inspectNow(c.inspectAfterPull);',
    '  if (c.changeOnPull) { const m = JSON.parse(fs.readFileSync(c.mountsFile)); m[1].Source = c.alternate; fs.writeFileSync(c.mountsFile, JSON.stringify(m)); }',
    '  if (c.replaceDirectoryOnPull) { const m = JSON.parse(fs.readFileSync(c.mountsFile)); fs.renameSync(m[1].Source, m[1].Source + ".old"); fs.mkdirSync(m[1].Source); }',
    '  process.exit(0);',
    '}',
    'if (c.inspectAfterStop && (a[0] === "stop" || a[0] === "rm")) { inspectNow(c.inspectAfterStop); process.exit(0); }',
    'if (a[0] === "stop" || a[0] === "run") process.exit(42);',
    'process.exit(1);', "",
  ].join("\n"), { mode: 0o755 });
  writeFileSync(join(bin, "az"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const registry = join(base, "registry.yaml");
  writeFileSync(registry, [
    "instances:", "  core:", "    state_dir: " + core, "  site:", "    state_dir: " + site,
    ...(options.legacy ? [] : ["    container_name: declared-site-daemon"]),
    "  absent:", "    state_dir: " + base + "/absent", "    container_name: absent-daemon",
    "  retired:", "    state_dir: " + site, "    container_name: retired-daemon", "    retired: true", "",
  ].join("\n"));
  const root = foreignReposRepoRoot();
  const script = legacyHostScript(base, join(root, "deploy", "serve-container.sh"), registry);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(RMD_|GH_|GITHUB_)/.test(name)));
  Object.assign(env, {
    PATH: bin + ":" + (process.env.PATH ?? ""), HOME: base, GH_TOKEN: "fixture-only",
    RMD_STATE_DIR: core, RMD_SERVE_REPO_DIR: join(base, "code"),
    RMD_SERVE_DOCKER_NETWORK: "private-fixture-net", RMD_SERVE_DOCKERENV_PATH: join(base, "no-dockerenv"),
    RMD_SERVE_SUPERVISOR: "off", RMD_SCRATCH: options.scratch ? "on" : "off",
    RMD_SCRATCH_ROOT: join(base, "scratch"), RMD_SCRATCH_SWITCH: join(base, "no-switch"),
    RMD_SCRATCH_CHECKOUTS: "off", RMD_SERVE_GENS_DIR: join(base, "generations"),
  });
  return {
    base, site, repos, alternate, mounts, mount, mountsFile, config,
    configure() { writeFileSync(configFile, JSON.stringify(config)); },
    calls() { return readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s) as string[]); },
    run() {
      const result = spawnSync("bash", [script, ...(options.replace ? ["--replace"] : ["--dry-run"])], { cwd: root, env, encoding: "utf8", timeout: 20_000 });
      if (result.error || result.signal) owned.retain("launcher child closure is unproven after spawn error or signal");
      assert.equal(result.error, undefined);
      assert.equal(result.signal, null);
      return result;
    },
  };
}

test("W1-T12126 criterion 1: the real launcher exposes only the actual managed repos read-only, ahead of a durable decoy", (t) => {
  const f = foreignGatewayLauncher(t, { scratch: true });
  const r = f.run(), out = String(r.stdout);
  assert.equal(r.status, 0, out + r.stderr);
  const dest = DEFAULT_INSTANCE_STATE_BASE + "/site";
  assert.ok(out.includes("-v " + f.repos + ":" + dest + "/repos:ro"), out);
  assert.ok(out.includes("-v " + f.site + ":" + dest + ":ro"), out);
  assert.ok(out.includes("-v " + f.site + "/state:" + dest + "/state "), out);
  const source = out.split(" -v ").map(s => s.split(" ")[0]).find(s => s?.endsWith(":" + dest + "/repos:ro"))!.split(":")[0]!;
  assert.equal(readFileSync(join(source, "remudero-site/plan/tasks.yaml"), "utf8"), "actual scratch plan");
  assert.equal(readFileSync(join(f.site, "repos/remudero-site/plan/tasks.yaml"), "utf8"), "stale durable decoy");
  assert.ok(!out.includes(f.base + ":/home/node/rmd-instances"), "never expose a whole scratch/workspace root");
  assert.ok(f.calls().some(a => a.includes("declared-site-daemon") && a.includes("{{json .Mounts}}")));
  assert.ok(!f.calls().some(a => a.includes("absent-daemon") || a.includes("retired-daemon")));
});

test("W1-T12126 criterion 2: an unreadable declared daemon is explicitly unavailable without a durable fallback", (t) => {
  const f = foreignGatewayLauncher(t); f.config.inspect = "unreadable"; f.configure();
  const r = f.run(), out = String(r.stdout);
  assert.equal(r.status, 0, out + r.stderr);
  assert.match(String(r.stderr), /instance site.*repos.*unavailable/i);
  assert.ok(!out.includes(DEFAULT_INSTANCE_STATE_BASE + "/site:"), out);
  assert.ok(!f.calls().some(a => ["stop", "rm", "run", "pull"].includes(a[0]!)));
});

test("W1-T12126 criterion 2: malformed, ambiguous, non-bind, missing and shadowed placement refuse before replacement", async (t) => {
  for (const kind of ["malformed", "duplicate", "volume", "missing", "wrong-root", "nested"] as const) await t.test(kind, (t) => {
    const f = foreignGatewayLauncher(t, { replace: true });
    if (kind === "malformed") { f.config.inspect = "malformed"; f.configure(); }
    else {
      const m = f.mounts.map(row => ({ ...row }));
      if (kind === "duplicate") m.push(f.mount(f.alternate, "/home/node/Remudero/repos"));
      if (kind === "volume") m[1]!.Type = "volume";
      if (kind === "missing") m[1]!.Source = join(f.base, "does-not-exist");
      if (kind === "wrong-root") m[0]!.Source = f.alternate;
      if (kind === "nested") m.push(f.mount(f.alternate, "/home/node/Remudero/repos/remudero-site"));
      writeFileSync(f.mountsFile, JSON.stringify(m));
    }
    const r = f.run();
    assert.notEqual(r.status, 0, String(r.stdout) + r.stderr);
    assert.match(String(r.stderr), /repos.*(unavailable|refus)|refus.*repos/i);
    assert.ok(!f.calls().some(a => ["stop", "rm", "run", "pull"].includes(a[0]!)), JSON.stringify(f.calls()));
  });
});

test("W1-T12126 criterion 2: a source changed during the image pull is refused before stopping the old gateway", (t) => {
  const f = foreignGatewayLauncher(t, { replace: true });
  f.config.changeOnPull = true; f.configure();
  const r = f.run();
  assert.notEqual(r.status, 0, String(r.stdout) + r.stderr);
  assert.ok(f.calls().some(a => a[0] === "pull"), "the replacement reached its real image-pull boundary");
  assert.match(String(r.stderr), /repos.*changed|changed.*repos/i);
  assert.ok(!f.calls().some(a => ["stop", "rm", "run"].includes(a[0]!)), JSON.stringify(f.calls()));
});

test("W1-T12126 criterion 3: scratch-off legacy selection and durable-only daemon mounts preserve parent/state permissions", async (t) => {
  for (const legacy of [true, false]) await t.test(legacy ? "legacy without a declared container" : "qualified durable parent", (t) => {
    const f = foreignGatewayLauncher(t, { legacy });
    if (!legacy) writeFileSync(f.mountsFile, JSON.stringify([f.mounts[0]]));
    const r = f.run(), out = String(r.stdout), dest = DEFAULT_INSTANCE_STATE_BASE + "/site";
    assert.equal(r.status, 0, out + r.stderr);
    assert.ok(out.includes("-v " + f.site + ":" + dest + ":ro"), out);
    assert.ok(out.includes("-v " + f.site + "/state:" + dest + "/state "), out);
    assert.ok(!out.includes(dest + "/repos:"), out);
    assert.ok(!out.includes(DEFAULT_INSTANCE_STATE_BASE + "/absent:"), out);
    assert.ok(!out.includes(DEFAULT_INSTANCE_STATE_BASE + "/retired:"), out);
  });
});

test("W1-T12126 criterion 2: replacing a repos directory at the same path is detected by identity before stop", (t) => {
  const f = foreignGatewayLauncher(t, { replace: true });
  f.config.replaceDirectoryOnPull = true; f.configure();
  const r = f.run();
  assert.notEqual(r.status, 0, String(r.stdout) + r.stderr);
  assert.ok(f.calls().some(a => a[0] === "pull"));
  assert.match(String(r.stderr), /repos.*changed|changed.*repos/i);
  assert.ok(!f.calls().some(a => ["stop", "rm", "run"].includes(a[0]!)), JSON.stringify(f.calls()));
});

test("a daemon container swapped during a console replace holds the replace and stops nothing", async (t) => {
  for (const [name, before, after] of [["it goes", "ok", "unreadable"], ["it comes back", "unreadable", "ok"]] as const) await t.test(name, (t) => {
    const f = foreignGatewayLauncher(t, { replace: true });
    f.config.inspect = before; f.config.inspectAfterPull = after; f.configure();
    const r = f.run();
    assert.equal(r.status, SERVE_REPLACE_HELD_EXIT, String(r.stdout) + r.stderr);
    assert.match(String(r.stderr), /HELD \(instance_swap\) — the site daemon's container was absent .*remudero-serve was left untouched/);
    assert.ok(f.calls().some(a => a[0] === "pull"), "the replacement reached its real image-pull boundary");
    assert.ok(!f.calls().some(a => ["stop", "rm", "run"].includes(a[0]!)), JSON.stringify(f.calls()));
  });
});

test("a daemon container gone after the old console stopped is a failure, not a hold", (t) => {
  const f = foreignGatewayLauncher(t, { replace: true });
  f.config.inspectAfterStop = "unreadable"; f.configure();
  const r = f.run();
  assert.equal(r.status, 1, String(r.stdout) + r.stderr);
  assert.match(String(r.stderr), /REFUSING — instance site repos placement changed or became unavailable/);
  assert.doesNotMatch(String(r.stderr), /HELD/);
  assert.ok(f.calls().some(a => a[0] === "stop"), "the old console was stopped first");
});

test("a replace held by a container swap records no failure and names the swap", () => {
  const rows: Array<[string, Record<string, unknown>]> = [];
  const failures: string[] = [];
  const result = runServePolicyCycle({
    servePolicyDrift: () => [{ field: "CpuShares", expected: 1024, actual: 512 }], serveHealthy: () => true,
    stopPresent: () => false, pausePresent: () => false, serveHandoffInProgress: () => false, servePolicyLastFailedAtMs: () => undefined,
    now: () => new Date("2026-12-27T00:08:10Z"), log: (step: string, extra: Record<string, unknown>) => { rows.push([step, extra]); },
    replaceServe: () => ({ held: "instance_swap", detail: "the site daemon's container was absent at one of two readings" }),
    recordServePolicyFailure: (reason: string) => { failures.push(reason); }, escalate: (reason: string) => { failures.push(reason); },
  } as unknown as DeployDeps, { imageDriftOnly: true });
  assert.equal(result.replaced, false);
  const held = rows.find(([step]) => step === "deploy.serve_policy_held")![1];
  assert.equal(held.hold, "instance_swap");
  assert.match(String(held.reason), /but another daemon's container was being replaced \(instance_swap: the site daemon/);
  assert.doesNotMatch(String(held.reason), /pressure/);
  assert.deepEqual([failures, rows.filter(([step]) => step === "deploy.serve_policy_failed")], [[], []]);
});

test("W1-T12126 criterion 3: scratch-on legacy placement without a declared daemon is unavailable instead of guessed", (t) => {
  const f = foreignGatewayLauncher(t, { legacy: true, scratch: true });
  const r = f.run();
  assert.equal(r.status, 0, String(r.stdout) + r.stderr);
  assert.match(String(r.stderr), /instance site.*repos.*unavailable/i);
  assert.ok(!String(r.stdout).includes(DEFAULT_INSTANCE_STATE_BASE + "/site:"));
});

// W1-T12192: the fleet host's daemons have the coverage overlay that scratch_plan binds under repos.
const COVERAGE_OVERLAY_DEST = "/home/node/Remudero/repos/.remudero-coverage";

/** The mount table of the fleet host: the state root, repos on scratch and the coverage overlay. */
function fleetHostMounts(f: ReturnType<typeof foreignGatewayLauncher>) {
  const coverage = join(f.base, "scratch-repos-coverage");
  mkdirSync(coverage, { recursive: true });
  const mounts = [...f.mounts.map(row => ({ ...row })), f.mount(coverage, COVERAGE_OVERLAY_DEST)];
  writeFileSync(f.mountsFile, JSON.stringify(mounts));
  return { coverage, mounts };
}

test("W1-T12192 criterion 1: the fleet host's mount table with the coverage overlay refuses nothing and plans the repos bind", (t) => {
  const f = foreignGatewayLauncher(t, { scratch: true });
  const { coverage } = fleetHostMounts(f);
  const r = f.run(), out = String(r.stdout), dest = DEFAULT_INSTANCE_STATE_BASE + "/site";
  assert.equal(r.status, 0, out + r.stderr);
  assert.doesNotMatch(String(r.stderr), /REFUSING|repos placement unavailable/);
  assert.ok(out.includes("-v " + f.repos + ":" + dest + "/repos:ro"), out);
  assert.ok(out.includes("-v " + f.site + ":" + dest + ":ro"), out);
  assert.ok(!out.includes(coverage + ":"), "serve does not bind the coverage overlay of another instance");
});

test("W1-T12192 criterion 2: a serve replace on the fleet host's mount table passes the placement check and stops the old container", (t) => {
  const f = foreignGatewayLauncher(t, { replace: true });
  fleetHostMounts(f);
  const r = f.run(), err = String(r.stderr);
  assert.doesNotMatch(err, /repos placement|repos.*changed/i, String(r.stdout) + err);
  const steps = f.calls().map(a => a[0]);
  assert.ok(steps.includes("pull"), "the replace reached the image pull: " + JSON.stringify(f.calls()));
  assert.ok(steps.includes("stop"), "the replace reached the stop of the old container: " + JSON.stringify(f.calls()));
  assert.ok(steps.indexOf("pull") < steps.indexOf("stop"), "the last placement check runs after the pull");
});

test("W1-T12192 criterion 3: a mount under repos that is not the one coverage bind still refuses before the stop", async (t) => {
  for (const kind of ["unknown-beside-overlay", "overlay-volume", "overlay-twice", "below-overlay", "similar-name"] as const) await t.test(kind, (t) => {
    const f = foreignGatewayLauncher(t, { replace: true });
    const { mounts } = fleetHostMounts(f);
    if (kind === "unknown-beside-overlay") mounts.push(f.mount(f.alternate, "/home/node/Remudero/repos/remudero-site"));
    if (kind === "overlay-volume") mounts[2]!.Type = "volume";
    if (kind === "overlay-twice") mounts.push(f.mount(f.alternate, COVERAGE_OVERLAY_DEST));
    if (kind === "below-overlay") mounts.push(f.mount(f.alternate, COVERAGE_OVERLAY_DEST + "/tmp"));
    if (kind === "similar-name") mounts[2]!.Destination = COVERAGE_OVERLAY_DEST + "-2";
    writeFileSync(f.mountsFile, JSON.stringify(mounts));
    const r = f.run();
    assert.notEqual(r.status, 0, String(r.stdout) + r.stderr);
    assert.match(String(r.stderr), /REFUSING — foreign repos placement unavailable: ambiguous or unsupported repos placement/);
    assert.ok(!f.calls().some(a => ["stop", "rm", "run", "pull"].includes(a[0]!)), JSON.stringify(f.calls()));
  });
});

test("W1-T12192 criterion 4: scratch-mounts.sh names the coverage overlay once and the launcher reads that name", () => {
  const root = foreignReposRepoRoot(), lib = join(root, "deploy", "scratch-mounts.sh");
  const named = spawnSync("bash", ["-c", '. "$1"; printf "%s" "$SCRATCH_REPOS_COVERAGE_DEST"', "name", lib], { encoding: "utf8" });
  assert.equal(named.status, 0, named.stderr);
  assert.equal(named.stdout, COVERAGE_OVERLAY_DEST);
  const libText = readFileSync(lib, "utf8");
  assert.ok(libText.includes("/repos-coverage\t${SCRATCH_REPOS_COVERAGE_DEST}\n"), "the scratch plan binds the coverage directory at the name");
  const launcher = readFileSync(join(root, "deploy", "serve-container.sh"), "utf8");
  assert.ok(launcher.includes("SCRATCH_REPOS_COVERAGE_DEST"), "the placement check reads the name");
  assert.ok(!launcher.includes(".remudero-coverage"), "the launcher does not type the path again");
});
