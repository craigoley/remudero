import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { selectImplementSkills } from "#src/cli/commands/run-task-verb.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { createOpsCatalogShadowSource, opsCatalogLastGoodFile, type OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { renderImplementPrompt } from "#src/lib/prompt-render.js";
import { writePlanSnapshot } from "#src/lib/run-child.js";
import { renderSkillsPart } from "#src/lib/skill-workshop.js";
import { composeSecondaryPlan, findTaskInCatalogs, opsPlanForLookup } from "#src/lib/task-lookup.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { planSnapshotHandOver } from "#src/run-child-main.js";
import { runTask } from "#test/helpers/run-task-test.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OPS_ID = "W1-T990011";
const PUBLIC_ID = "W1-T990012";
const MONOLITH_ID = "W1-T990013";
const OPS_LABEL = `tasks.d/${OPS_ID}.yaml`;
const PUBLIC_PATH = `plan/tasks.d/${PUBLIC_ID}.yaml`;
const REPOSITORY = "fixture/ops";
const SOURCE_COMMIT = "a".repeat(40);

function record(id: string, title: string): string {
  return `- id: ${id}
  title: ${title}
  repo: remudero
  type: implement
  verify: auto
  status: queued
  risk: low
  origin: architect
  files: [src/fixture.ts]
  design: Keep the selected fixture contract.
  acceptance:
    - claim: the fixture claim holds
      proof: "unit test: fixture proof"
`;
}

function opsCatalog(stateDir: string, commit = SOURCE_COMMIT, shardTitle = "Ops shard fixture") {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: [] }));
  const base = `repos/${REPOSITORY}`;
  const rootTree = "b".repeat(40), planTree = "c".repeat(40), shardTree = "d".repeat(40);
  const routes = new Map<string, unknown>([
    [base, { id: 42, full_name: REPOSITORY, default_branch: "main" }],
    [`${base}/git/ref/heads/main`, { object: { type: "commit", sha: commit } }],
    [`${base}/git/commits/${commit}`, { sha: commit, tree: { sha: rootTree } }],
  ]);
  function blob(path: string, text: string) {
    const sha = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
    routes.set(`${base}/git/blobs/${sha}`, {
      sha, size: Buffer.byteLength(text), encoding: "base64", content: Buffer.from(text).toString("base64"),
    });
    return { path, sha, type: "blob", mode: "100644" };
  }
  const tree = (path: string, sha: string) => ({ path, sha, type: "tree", mode: "040000" });
  const treeBody = (sha: string, entries: unknown[]) => ({ sha, tree: entries, truncated: false });
  routes.set(`${base}/git/trees/${rootTree}`, treeBody(rootTree, [tree("plan", planTree)]));
  routes.set(`${base}/git/trees/${planTree}`, treeBody(planTree, [
    blob("tasks.yaml", record(MONOLITH_ID, "Ops monolith fixture")), tree("tasks.d", shardTree),
  ]));
  routes.set(`${base}/git/trees/${shardTree}`, treeBody(shardTree, [blob(`${OPS_ID}.yaml`, record(OPS_ID, shardTitle))]));
  const reads: string[] = [];
  const api: OpsCatalogApi = async path => {
    reads.push(path);
    assert.ok(routes.has(path), `unexpected catalog GET ${path}`);
    return routes.get(path);
  };
  return { stateDir, api, opsRead: { stateDir }, reads };
}

async function composedPlan(primary: Plan, catalog: ReturnType<typeof opsCatalog>): Promise<Plan> {
  const source = createOpsCatalogShadowSource({ repository: REPOSITORY }, catalog.api, catalog.opsRead);
  const snapshot = await source.refresh();
  assert.equal(snapshot.outcome, "ok");
  assert.ok(snapshot.plan);
  const composition = composeSecondaryPlan(primary, snapshot.plan);
  assert.equal(composition.outcome, "ok");
  return composition.plan;
}

function workerResult(text: string): WorkerResult {
  return {
    sessionId: "fixture", costUsd: 0, numTurns: 0, text, blocks: [], stderr: "", subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model: "default", effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  };
}

function implementContext(prompt: string): string | undefined {
  return /(?:^|\n)# CONTEXT\n([\s\S]*?)\n\n# TASK\n/.exec(prompt)?.[1];
}

async function dispatchedContext(t: TestContext, id: string) {
  const root = ownedFixtureDir(t, "composed-ops-run").dir;
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(dirname(repoDir), { recursive: true });
  originWithClone(repoDir, {
    scope: t,
    seed: { "plan/tasks.yaml": "[]\n", [PUBLIC_PATH]: record(PUBLIC_ID, "Public shard fixture"), "src/fixture.ts": "" },
  });
  const catalog = opsCatalog(join(root, "state"));
  const planPath = join(repoDir, "plan", "tasks.yaml");
  const plan = await composedPlan(loadPlan(planPath), catalog);
  const handover = planSnapshotHandOver(writePlanSnapshot(catalog.stateDir, plan.tasks).path);
  assert.ok("planSnapshot" in handover);
  let context: string | undefined;
  const result = await withGhShim([{ when: "", exit: 97 }], async shim => {
    const result = await withLiveWritesAllowed(() => runTask(id, {
      config: { root, claudeBin: "/bin/true", installRoot: REPO_ROOT },
      owner: "fixture",
      planPath,
      planSnapshot: handover.planSnapshot,
      maskLearnings: true,
      workerRuleHeadlinesEnabled: false,
      github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
      containmentExec: async token => ({
        transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0,
      }),
      isolationExec: async () => ({
        transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -",
        aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0,
      }),
      spawn: async ({ prompt }) => {
        if (id === OPS_ID) assert.ok(!String(prompt).includes(`RECORD IS AT ${OPS_LABEL}`));
        const block = implementContext(String(prompt));
        if (block === undefined) return workerResult("RECON REPORT\nOBSERVED: fixture observation\n");
        context = block;
        return workerResult("REPORT\nNo edits requested by this fixture.\n");
      },
    }));
    assert.deepEqual(shim.calls().filter(call => call.includes(`repos/${REPOSITORY}`)), []);
    return result;
  }, { parent: root });
  assert.ok(context !== undefined, `implement context was dispatched (verdict: ${result.verdict})`);
  const task = plan.byId.get(id);
  assert.ok(task);
  return { context, task, plan, stateDir: catalog.stateDir, root, runId: result.runId };
}

test("a composed ops task keeps its inline contract in the implement context", async t => {
  const { context } = await dispatchedContext(t, OPS_ID);
  assert.match(context, /YOUR TASK'S OWN CONTRACT/);
  assert.ok(context.includes("Ops shard fixture"));
  assert.ok(context.includes("src/fixture.ts"));
  assert.ok(context.includes("Keep the selected fixture contract."));
  assert.ok(context.includes("the fixture claim holds"));
  assert.ok(context.includes("proof: unit test: fixture proof"));
  assert.ok(!context.includes(`RECORD IS AT ${OPS_LABEL}`));
});

test("a public task's implement context is byte-identical to before the fix", async t => {
  const { context, task, plan, stateDir, root, runId } = await dispatchedContext(t, PUBLIC_ID);
  const pointer = `- YOUR TASK'S OWN RECORD IS AT ${PUBLIC_PATH} — READ IT FIRST. It carries the design, ` +
    "rationale and acceptance criteria that recon would otherwise have relayed, and nothing else in this prompt " +
    `contains them. [src: plan#${PUBLIC_ID}]`;
  const skills = renderSkillsPart(selectImplementSkills(root, REPO_ROOT, task).selected);
  const before = renderImplementPrompt(task, `${pointer}\n- fixture observation [src: recon#${PUBLIC_ID}]`, runId,
    "", "", "", skills);
  assert.equal(context, implementContext(before));
  const neighbor = await findTaskInCatalogs(OPS_ID, { byId: plan.byId, stateDir });
  assert.equal(neighbor.catalog, "ops", "the mixed plan still classifies its ops neighbor as ops");
});

test("a task missing from the composed plan still resolves through the ops lookup", async t => {
  const catalog = opsCatalog(ownedFixtureDir(t, "ops-lookup-miss").dir);
  const empty: Plan = { tasks: [], byId: new Map() };
  const composed = await composedPlan(empty, catalog);
  const withoutTask = composeSecondaryPlan(empty, empty);
  assert.equal(withoutTask.outcome, "ok");
  const readsBeforeMiss = catalog.reads.length;
  const lookup = await findTaskInCatalogs(OPS_ID, { ...catalog, byId: withoutTask.plan.byId });
  assert.equal(lookup.outcome, "found");
  assert.equal(lookup.catalog, "ops");
  assert.equal(lookup.commit, SOURCE_COMMIT);
  assert.equal(lookup.task.sourcePath, OPS_LABEL);
  assert.equal(opsPlanForLookup(lookup)?.byId.get(MONOLITH_ID)?.sourcePath, "tasks.yaml");
  assert.ok(catalog.reads.length > readsBeforeMiss);
  assert.deepEqual(await findTaskInCatalogs(OPS_ID, { ...catalog, byId: composed.byId }), lookup);
});

test("a composed ops task's lookup adds no remote read", async t => {
  const catalog = opsCatalog(ownedFixtureDir(t, "composed-ops-local").dir);
  const plan = await composedPlan({ tasks: [], byId: new Map() }, catalog);
  const readsAtDispatch = [...catalog.reads];
  assert.ok(readsAtDispatch.some(path => path.includes("/git/blobs/")));
  for (const id of [OPS_ID, MONOLITH_ID]) {
    const lookup = await findTaskInCatalogs(id, { ...catalog, byId: plan.byId });
    assert.equal(lookup.outcome, "found");
    assert.equal(lookup.catalog, "ops");
    assert.equal(lookup.commit, SOURCE_COMMIT);
  }
  unlinkSync(opsCatalogLastGoodFile(catalog.stateDir, REPOSITORY));
  assert.deepEqual(await findTaskInCatalogs(OPS_ID, { ...catalog, byId: plan.byId }),
    { outcome: "unreadable", reason: "composed-ops-source-unavailable" });
  assert.deepEqual(catalog.reads, readsAtDispatch);

  const newer = opsCatalog(catalog.stateDir, "e".repeat(40), "Edited ops shard fixture");
  await composedPlan({ tasks: [], byId: new Map() }, newer);
  const readsAfterRefresh = [...newer.reads];
  assert.deepEqual(await findTaskInCatalogs(OPS_ID, { ...newer, byId: plan.byId }),
    { outcome: "unreadable", reason: "composed-ops-source-unavailable" });
  assert.deepEqual(newer.reads, readsAfterRefresh);
});
