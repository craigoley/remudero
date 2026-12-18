import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { parseTasksFromYaml, taskIntentDigest, type Plan } from "#src/lib/plan.js";
import { adoptBoardCatalogs, readBoardCatalogs } from "#src/lib/serve-plan-reload.js";
import { computeBoardSnapshot } from "#src/lib/board.js";
import { buildStatusBoardAsync } from "#src/lib/status-board.js";
import { readCatalogStatusContext } from "#src/lib/status.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const repository = "fixture-private/ops";
const publicCommit = "a".repeat(40);
const movedFrom = `remudero@${publicCommit}`;
const movedId = "W1-T900001";
const publicId = "W1-T900002";
const opsId = "W1-T900003";
const movedFile = `${movedId}.yaml`;

function record(id: string, dependencies: string[] = []): string {
  return `- id: ${id}\n  verify: human\n  title: Task ${id}\n  repo: remudero\n  type: implement\n  depends_on: [${dependencies.join(", ")}]\n`;
}

const secret = "PRIVATE_CATALOG_MOVE_SENTINEL";
const movedCopy = `${record(movedId)}  prompt: ${secret}\n  moved_from: ${movedFrom}\n`;

function publicPlan(dependencies: string[] = []): Plan {
  const tasks = [
    ...parseTasksFromYaml(`${record(movedId)}  prompt: ${secret}\n`, `${publicCommit}:plan/tasks.d/${movedFile}`),
    ...parseTasksFromYaml(record(publicId, dependencies), `${publicCommit}:plan/tasks.d/${publicId}.yaml`),
  ];
  return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
}

function stateDir(t: TestContext): string {
  const dir = ownedFixtureDir(t, "w1-t14196-catalog").dir;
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

test("W1-T14196 criterion 1: a pure move holds only its id on the board and in the Inbox", async t => {
  const primary = publicPlan();
  const state = stateDir(t);
  const dependentId = "W1-T900004";
  const api = opsApi({ [movedFile]: movedCopy, [`${opsId}.yaml`]: record(opsId),
    [`${dependentId}.yaml`]: record(dependentId, [movedId]) });
  const catalog = await readBoardCatalogs(() => primary, state, api);
  assert.equal(catalog?.outcome, "ok");
  assert.equal(catalog.reason, `duplicate_task_id: ${movedId}`);
  assert.equal(catalog.taskCount, 2);
  const expected = [publicId, opsId, dependentId];
  assert.deepEqual(catalog.plan?.tasks.map(task => task.id), expected);
  assert.deepEqual([...catalog.plan!.byId.keys()], expected);
  assert.deepEqual([...catalog.opsIds], [opsId, dependentId]);
  assert.deepEqual(catalog.publicPlan?.tasks.map(task => task.id), [publicId]);
  assert.equal(primary.byId.has(movedId), true, "the source plan is not mutated");
  assert.doesNotMatch(JSON.stringify(catalog), new RegExp(secret));

  const ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const holder = { plan: primary, ledgerPath };
  adoptBoardCatalogs(holder, catalog);
  const github = fakeGitHub({});
  const board = computeBoardSnapshot({ ...holder, github, readLedger: () => [], now: () => 0 });
  assert.deepEqual(board.tasks.map(task => task.taskId), expected);
  const statusBoard = await buildStatusBoardAsync(state, ledgerPath, {
    plan: primary, opsCatalogApi: api, github, repoDir: "/unused-fixture-checkout",
    queryService: () => ({ running: false, pid: null }), now: () => 0,
    resolveOriginMainSha: () => undefined, isPidAlive: () => true,
    readProposalRegistry: () => [publicId, opsId, movedId].map(id => ({
      id: `verify-human:${id}`, summary: `Release ${id}`, evidenceAnchors: [],
    })), readDraftCache: () => ({}), grepAnchorTrue: () => true,
  });
  const inbox = statusBoard.inbox;
  assert.equal(inbox.readyCount, 2, "only the public and remaining ops task's asks are ready");
  assert.doesNotMatch(JSON.stringify({ board, inbox }), new RegExp(secret));

  const status = await readCatalogStatusContext(primary, state, api);
  assert.equal(status.outcome, "ok");
  assert.equal(status.reason, `duplicate_task_id: ${movedId}`);
  assert.deepEqual(status.plan.tasks.map(task => task.id), expected);
  assert.deepEqual([...status.inFlightMovedIds], [movedId]);
  assert.deepEqual(status.opsPlan?.tasks.map(task => task.id), [opsId, dependentId]);
  assert.doesNotMatch(JSON.stringify(status), new RegExp(secret));
  // The hold reason lives on the composed contexts asserted above; the board and the Inbox keep the catalog itself,
  // never today's whole-catalog refusal, and carry every remaining ops task.
  const boardCatalog = board.opsCatalog;
  assert.ok(boardCatalog?.outcome === "ok", "the board keeps the ops catalog instead of refusing it whole");
  assert.equal(boardCatalog.taskCount, 2);
  const inboxCatalog = statusBoard.opsCatalog;
  assert.ok(inboxCatalog?.outcome === "ok", "the Inbox keeps the ops catalog instead of refusing it whole");
  assert.deepEqual(inboxCatalog.rows.map(row => row.taskId), [opsId, dependentId]);
});

test("W1-T14196 criterion 2: a changed private contract refuses the catalog without disclosing it", async t => {
  const primary = publicPlan();
  const state = stateDir(t);
  for (const copy of [movedCopy.replace(secret, `${secret}_CHANGED`),
    movedCopy.replace(`title: Task ${movedId}`, `title: ${secret}`),
    movedCopy.replace("verify: human", "verify: 'human'"),
    movedCopy.replace("  title:", "  status: merged\n  title:"),
    `${movedCopy}  description: ${secret}\n`]) {
    const api = opsApi({ [movedFile]: copy, [`${opsId}.yaml`]: record(opsId) });
    const catalog = await readBoardCatalogs(() => primary, state, api);
    const status = await readCatalogStatusContext(primary, state, api);
    assert.ok(catalog);
    assert.deepEqual([catalog?.outcome, status.outcome], ["unreadable", "duplicate_task_id"]);
    assert.equal(catalog.reason, "duplicate_task_id");
    assert.equal(catalog.plan, primary);
    assert.equal(catalog.opsIds.size, 0);
    assert.equal(status.outcome, "duplicate_task_id");
    assert.equal(status.plan, primary);
    assert.equal(status.opsPlan, undefined);
    assert.doesNotMatch(JSON.stringify({ catalog, status }), new RegExp(secret));
  }
});

test("move identity survives worker transfer and refuses a read without source evidence", async t => {
  const state = stateDir(t);
  const primary = structuredClone(publicPlan());
  const api = opsApi({ [movedFile]: movedCopy, [`${opsId}.yaml`]: record(opsId) });
  assert.equal((await readBoardCatalogs(() => primary, state, api))?.outcome, "ok");
  assert.equal((await readCatalogStatusContext(primary, state, api)).outcome, "ok");
  const intent = taskIntentDigest(primary.byId.get(movedId)!);
  delete primary.byId.get(movedId)!.sourceContractDigest;
  assert.equal(taskIntentDigest(primary.byId.get(movedId)!), intent, "source evidence does not change approval pins");
  assert.equal((await readBoardCatalogs(() => primary, state, api))?.outcome, "unreadable");
  assert.equal((await readCatalogStatusContext(primary, state, api)).outcome, "duplicate_task_id");
});

test("ambiguous reads still refuse and a completed move composes normally", async t => {
  const state = stateDir(t);
  const primary = publicPlan();
  const refusedShards: Record<string, string>[] = [{ "renamed.yaml": movedCopy },
    { [movedFile]: movedCopy, "duplicate.yaml": movedCopy },
    { [movedFile]: record(movedId) }];
  for (const shards of refusedShards) {
    const api = opsApi({ ...shards, [`${opsId}.yaml`]: record(opsId) });
    const board = await readBoardCatalogs(() => primary, state, api);
    assert.equal(board?.outcome, "unreadable");
    assert.equal(board.reason, "duplicate_task_id");
    assert.equal((await readCatalogStatusContext(primary, state, api)).outcome, "duplicate_task_id");
  }
  const tasks = primary.tasks.filter(task => task.id !== movedId);
  const after = { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
  const api = opsApi({ [movedFile]: movedCopy, [`${opsId}.yaml`]: record(opsId) });
  const board = await readBoardCatalogs(() => after, state, api);
  assert.equal(board?.outcome, "ok");
  assert.equal(board.reason, undefined);
  assert.deepEqual(board.plan?.tasks.map(task => task.id), [publicId, movedId, opsId]);
  const status = await readCatalogStatusContext(after, state, api);
  assert.equal(status.outcome, "ok");
  assert.equal(status.reason, undefined);
  assert.deepEqual(status.plan.tasks.map(task => task.id), [publicId, movedId, opsId]);
});
