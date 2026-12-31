import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock, systemClock } from "#src/lib/clock.js";
import { buildInstanceGatewayRoutes } from "#src/lib/instance-gateway.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { buildRepoDashboardRoutes, RepoTelemetryUnavailableError, type RepoDashboardResult } from "#src/lib/repo-dashboard-route.js";
import { adoptBoardCatalogs, readBoardCatalogs } from "#src/lib/serve-plan-reload.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const record = (id: string, repo = "o/a") => `- id: ${id}\n  title: private task narrative\n  repo: ${repo}\n  type: implement\n  depends_on: []\n  status: queued\n`;

// The external source answers the same pinned GitHub tree/blob protocol as the production reader.
function catalogApi(texts: Record<string, string>, calls: string[]): OpsCatalogApi {
  return async path => {
    calls.push(path);
    const repository = path.split("/").slice(1, 3).join("/");
    const text = texts[repository];
    if (text === undefined) throw new Error("upstream unavailable");
    const hash = (value: string) => createHash("sha1").update(value).digest("hex");
    const commit = hash(text), root = hash(commit + "root"), plan = hash(commit + "plan");
    const blob = hash(`blob ${Buffer.byteLength(text)}\0${text}`);
    const prefix = `repos/${repository}`;
    const entry = (path: string, sha: string, type: "tree" | "blob") => ({ path, sha, type, mode: type === "tree" ? "040000" : "100644" });
    if (path === prefix) return { id: repository === "private/alpha" ? 1 : 2, full_name: repository, default_branch: "main" };
    if (path === `${prefix}/git/ref/heads/main`) return { object: { type: "commit", sha: commit } };
    if (path === `${prefix}/git/commits/${commit}`) return { sha: commit, tree: { sha: root } };
    if (path === `${prefix}/git/trees/${root}`) return { sha: root, truncated: false, tree: [entry("plan", plan, "tree")] };
    if (path === `${prefix}/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [entry("tasks.yaml", blob, "blob")] };
    assert.equal(path, `${prefix}/git/blobs/${blob}`);
    return { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") };
  };
}

test("W1-T19331 criterion 2: mounted repo routes use their instance catalog", async t => {
  const { dir: stateBase } = readModelFixtureDir(t, "instance-repo-catalog");
  const clock = fixedClock(systemClock.now());
  const calls: string[] = [];
  const texts = { "private/alpha": record("OPS-T1") + record("OPS-T2"), "private/beta": record("OPS-T3", "o/b") + record("DECOY-T1"), "private/empty": "[]" };
  for (const name of ["alpha", "beta"]) {
    const root = join(stateBase, name);
    const repo = name === "alpha" ? "a" : "b";
    mkdirSync(join(root, "repos", repo, "plan"), { recursive: true });
    mkdirSync(join(root, "state"));
    writeFileSync(join(root, "repos", repo, "plan", "tasks.yaml"), record("PUBLIC-T1") + record("PUBLIC-T2", "o/b"));
    writeFileSync(join(root, "state", "ledger.ndjson"), "");
    writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: `private/${name}`, kinds: [] }));
  }
  const coreRoot = join(stateBase, "core"), coreState = join(coreRoot, "state");
  mkdirSync(coreState, { recursive: true });
  const coreLedger = join(coreState, "ledger.ndjson");
  writeFileSync(coreLedger, "");
  const corePlan = mergePlanBlobs([{ label: "public.yaml", text: record("PUBLIC-T1", "o/core") }]);
  const coreBoard = { plan: corePlan, ledgerPath: coreLedger };
  const api = catalogApi(texts, calls);
  const coreRoutes = buildRepoDashboardRoutes({ root: coreRoot, ledgerPath: coreLedger,
    instanceRepository: { owner: "o", repo: "core" }, readPlanSnapshot: () => corePlan, clock });
  const routes = buildInstanceGatewayRoutes(coreRoutes, {
    stateBase, clock, registryPath: join(stateBase, "registry.yaml"), opsCatalogApi: api, github: () => fakeGitHub(),
    readText: () => "instances:\n  core:\n    repo: core\n    github_repo: o/core\n    project: core\n  alpha:\n    repo: a\n    github_repo: o/a\n    project: a\n  beta:\n    repo: b\n    github_repo: o/b\n    project: b\n",
  });
  const read = async (name: string, suffix = "/summary"): Promise<RepoDashboardResult> => {
    const path = `/v1/i/${name}/repos${suffix}`;
    const route = routes.find(r => r.path === path)!;
    assert.ok(route, path);
    let json = "";
    await route.handler({ url: path } as never, {
      writeHead: (code: number) => assert.equal(code, 200),
      end: (text: string) => { json = text; },
    } as never, { params: {} });
    assert.doesNotMatch(json, /private task narrative|OPS-T/);
    return JSON.parse(json);
  };
  assert.equal((await read("alpha")).repos[0]!.health.queuedtasks, 3);
  assert.equal((await read("beta")).repos[0]!.health.queuedtasks, 2);
  assert.equal((await read("alpha", "")).repos[0]!.health.queued, 3);
  assert.ok(calls.some(path => path.startsWith("repos/private/alpha/git/blobs/")));
  assert.ok(calls.some(path => path.startsWith("repos/private/beta/git/blobs/")));

  const selection = join(stateBase, "alpha", "state", "plan-destination.json");
  writeFileSync(selection, JSON.stringify({ repository: "private/empty", kinds: [] }));
  assert.equal((await read("alpha")).repos[0]!.health.queuedtasks, 1, "catalog changes bypass a still-young telemetry cache");
  assert.equal((await read("beta")).repos[0]!.health.queuedtasks, 2);
  writeFileSync(selection, JSON.stringify({ repository: "private/broken", kinds: [] }));
  await assert.rejects(read("alpha"), RepoTelemetryUnavailableError, "failed catalogs cannot be complete public-only counts");
  unlinkSync(selection);
  assert.equal((await read("alpha")).repos[0]!.health.queuedtasks, 1, "an unconfigured instance keeps public-plan behavior");

  assert.equal((await read("core")).repos[0]!.health.queuedtasks, 1);
  writeFileSync(join(coreState, "plan-destination.json"), JSON.stringify({ repository: "private/broken", kinds: [] }));
  adoptBoardCatalogs(coreBoard, await readBoardCatalogs(() => corePlan, coreState, api, clock));
  await assert.rejects(read("core"), RepoTelemetryUnavailableError, "an unreadable adopted core catalog invalidates its cached public-only counts");
});
