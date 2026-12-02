import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { parseTasksFromYaml, type Plan } from "#src/lib/plan.js";
import { readBoardCatalogs } from "#src/lib/serve-plan-reload.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const repository = "fixture-private/ops";
const publicCommit = "a".repeat(40);
const movedFrom = `remudero@${publicCommit}`;
const movedId = "W1-T900001";
const publicId = "W1-T900002";
const opsId = "W1-T900003";
const movedFile = `${movedId}.yaml`;

function record(id: string, dependencies: string[] = []): string {
  return `- id: ${id}\n  title: Task ${id}\n  repo: remudero\n  type: implement\n  depends_on: [${dependencies.join(", ")}]\n`;
}

const movedCopy = `${record(movedId)}  moved_from: ${movedFrom}\n`;

function publicPlan(dependencies: string[] = []): Plan {
  const tasks = [
    ...parseTasksFromYaml(record(movedId), `${publicCommit}:plan/tasks.d/${movedFile}`),
    ...parseTasksFromYaml(record(publicId, dependencies), `${publicCommit}:plan/tasks.d/${publicId}.yaml`),
  ];
  return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
}

function stateDir(t: TestContext): string {
  const dir = ownedFixtureDir(t, "w1-t14829-board").dir;
  writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository, kinds: [] }));
  return dir;
}

function opsApi(shards: Record<string, string>): OpsCatalogApi {
  const repo = `repos/${repository}`;
  const commit = "b".repeat(40);
  const root = "c".repeat(40);
  const plan = "d".repeat(40);
  const tasks = "e".repeat(40);
  const responses = new Map<string, unknown>();
  const blob = (path: string, text: string) => {
    const bytes = Buffer.from(text);
    const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    responses.set(`${repo}/git/blobs/${sha}`, { sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") });
    return { path, sha, type: "blob", mode: "100644" };
  };
  const tree = (path: string, sha: string) => ({ path, sha, type: "tree", mode: "040000" });
  responses.set(repo, { id: 14829, full_name: repository, default_branch: "main" });
  responses.set(`${repo}/git/ref/heads/main`, { object: { type: "commit", sha: commit } });
  responses.set(`${repo}/git/commits/${commit}`, { sha: commit, tree: { sha: root } });
  responses.set(`${repo}/git/trees/${root}`, { sha: root, truncated: false, tree: [tree("plan", plan)] });
  responses.set(`${repo}/git/trees/${plan}`, { sha: plan, truncated: false, tree: [blob("tasks.yaml", "[]\n"), tree("tasks.d", tasks)] });
  responses.set(`${repo}/git/trees/${tasks}`, { sha: tasks, truncated: false, tree: Object.entries(shards).map(([path, text]) => blob(path, text)) });
  return async path => {
    assert.ok(responses.has(path), `unexpected ops API request ${path}`);
    return responses.get(path);
  };
}

test("W1-T14829 criterion 1: the board catalog keeps the ops copy once during a move", async t => {
  const primary = publicPlan();
  const api = opsApi({ [movedFile]: movedCopy, [`${opsId}.yaml`]: record(opsId, [movedId]) });
  const catalog = await readBoardCatalogs(() => primary, stateDir(t), api);

  assert.equal(catalog?.outcome, "ok", catalog?.outcome === "unreadable" ? catalog.reason : undefined);
  assert.equal(catalog.taskCount, 2);
  assert.deepEqual(catalog.plan?.tasks.map(task => task.id), [publicId, movedId, opsId]);
  assert.equal(catalog.plan?.byId.get(movedId)?.moved_from, movedFrom);
  assert.equal(catalog.plan?.tasks.find(task => task.id === movedId), catalog.plan?.byId.get(movedId));
  assert.deepEqual([...catalog.opsIds], [movedId, opsId]);
  assert.deepEqual(catalog.publicPlan?.tasks.map(task => task.id), [publicId]);
  assert.equal(catalog.publicPlan?.byId.has(movedId), false);
  assert.equal(primary.byId.has(movedId), true);
});

test("W1-T14829 criterion 2: unexplained duplicates and invalid cross-catalog edges still drop ops", async t => {
  const state = stateDir(t);
  const cases: Array<{ primary: Plan; shards: Record<string, string>; reason: string }> = [
    { primary: publicPlan(), shards: { [movedFile]: record(movedId) }, reason: "duplicate_task_id" },
    { primary: publicPlan(), shards: { "renamed.yaml": movedCopy }, reason: "duplicate_task_id" },
    { primary: publicPlan([opsId]), shards: { [`${opsId}.yaml`]: record(opsId) }, reason: "invalid_cross_catalog_dependency" },
    { primary: publicPlan(), shards: { [`${opsId}.yaml`]: record(opsId, ["W1-T999999"]) }, reason: "invalid_cross_catalog_dependency" },
  ];
  for (const { primary, shards, reason } of cases) {
    const catalog = await readBoardCatalogs(() => primary, state, opsApi({ ...shards, "ops-only.yaml": record("W1-T900004") }));
    assert.equal(catalog?.outcome, "unreadable");
    assert.equal(catalog.reason, reason);
    assert.equal(catalog.plan, primary);
    assert.equal(catalog.publicPlan, primary);
    assert.equal(catalog.opsIds.size, 0);
  }
});
