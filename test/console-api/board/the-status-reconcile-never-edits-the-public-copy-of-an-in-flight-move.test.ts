import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildPlanReconcileCadenceInput, planReconcileCadence } from "#src/lib/measurement-cadence.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { parseTasksFromYaml, type TaskStatus } from "#src/lib/plan.js";
import * as status from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MOVING = "W1-T900011";
const PUBLIC_QUEUED = "W1-T900012";
const PUBLIC_MERGED = "W1-T900013";
const OPS = "fixture/status-reconcile-ops";
const PUBLIC_COMMIT = "a".repeat(40);

const record = (id: string, value: TaskStatus) =>
  `- id: ${id}\n  title: status reconcile fixture ${id}\n  repo: remudero\n  type: implement\n  priority: 1\n  depends_on: []\n  status: ${value}\n`;

function opsApi(text: string): OpsCatalogApi {
  const prefix = `repos/${OPS}`;
  const replies = new Map<string, unknown>();
  const hash = (kind: string, body: string) => createHash("sha1").update(`${kind} ${Buffer.byteLength(body)}\0${body}`).digest("hex");
  const blob = (body: string) => {
    const sha = hash("blob", body);
    replies.set(`/git/blobs/${sha}`, { sha, encoding: "base64", size: Buffer.byteLength(body), content: Buffer.from(body).toString("base64") });
    return sha;
  };
  const entry = (path: string, sha: string, type: "blob" | "tree") => ({ path, sha, type, mode: type === "blob" ? "100644" : "040000" });
  const tree = (...entries: ReturnType<typeof entry>[]) => {
    const sha = hash("tree", JSON.stringify(entries));
    replies.set(`/git/trees/${sha}`, { sha, truncated: false, tree: entries });
    return sha;
  };
  const shards = tree(entry(`${MOVING}.yaml`, blob(text), "blob"));
  const root = tree(entry("plan", tree(entry("tasks.d", shards, "tree"), entry("tasks.yaml", blob("[]\n"), "blob")), "tree"));
  const commit = hash("commit", root);
  replies.set("", { id: 48157, full_name: OPS, default_branch: "main" });
  replies.set("/git/ref/heads/main", { object: { type: "commit", sha: commit } });
  replies.set(`/git/commits/${commit}`, { sha: commit, tree: { sha: root } });
  return async path => {
    const reply = path.startsWith(prefix) && replies.get(path.slice(prefix.length));
    assert.ok(reply, `unexpected ops API request ${path}`);
    return reply;
  };
}

async function fixture(t: TestContext, movingStatus: TaskStatus) {
  const root = ownedFixtureDir(t, "status-reconcile-move").dir;
  const shard = (taskId: string, value: TaskStatus) => ({ taskId, path: join(root, "plan", "tasks.d", `${taskId}.yaml`), text: record(taskId, value) });
  const moving = shard(MOVING, movingStatus);
  const ordinary = [shard(PUBLIC_QUEUED, "queued"), shard(PUBLIC_MERGED, "merged")];
  const tasks = [moving, ...ordinary].flatMap(row => parseTasksFromYaml(row.text, row.path));
  writeFileSync(join(root, "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: [] }));
  const opsCopy = moving.text.replace(`- id: ${MOVING}\n`, `- id: ${MOVING}\n  moved_from: remudero@${PUBLIC_COMMIT}\n`);
  const context = await status.readCatalogStatusContext({ tasks, byId: new Map(tasks.map(task => [task.id, task])) }, root, opsApi(opsCopy));
  assert.equal(context.outcome, "ok");
  const lost = (taskId: string) => ({ taskId, merged: false, revertedCredit: { pr: 123, revertSha: "b".repeat(40) } });
  const credited = Object.assign(new Set([PUBLIC_QUEUED, ...(movingStatus === "queued" ? [MOVING] : [])]), {
    requeue: [lost(PUBLIC_MERGED), ...(movingStatus === "merged" ? [lost(MOVING)] : [])],
  });
  const landings: Array<Array<{ relPath: string; content: string }>> = [];
  const build = (records: typeof ordinary) => buildPlanReconcileCadenceInput({
    checkoutRoot: root,
    readShards: () => records,
    creditedMergedIds: () => credited,
    lint: () => new Map(),
    land: inputs => { landings.push(inputs.map(({ relPath, content }) => ({ relPath, content }))); },
  });
  return { context, moving, ordinary, build, landings };
}

test("W1-T14857 criterion 1: a moving task has only its ops status row and neither status direction writes its public shard", async t => {
  for (const value of ["queued", "merged"] as const) {
    const { context, moving, build, landings } = await fixture(t, value);
    const publicInput = build([moving]);
    assert.equal(publicInput.shards[0].path, moving.path);
    assert.equal(planReconcileCadence(publicInput).status, "landed");
    assert.equal(landings.length, 1);

    assert.deepEqual(context.inFlightMovedIds, new Set([MOVING]));
    assert.equal(context.plan.byId.get(MOVING)?.moved_from, `remudero@${PUBLIC_COMMIT}`);
    assert.equal(context.opsPlan?.byId.has(MOVING), false);
    const input = { ...publicInput, ...status.protectInFlightCatalogMoves(publicInput, context.plan, context.inFlightMovedIds) };
    assert.deepEqual(input.shards, [{ taskId: MOVING, text: `- id: ${MOVING}\n  status: ${value}\n` }]);
    assert.equal(planReconcileCadence(input).status, "clear");
    assert.equal(landings.length, 1, "the protected input never calls the landing for either copy");
  }
});

test("W1-T14857 criterion 2: ordinary public flips and requeues land with the same bytes beside an in-flight move", async t => {
  const { context, moving, ordinary, build, landings } = await fixture(t, "merged");
  const baseline = planReconcileCadence(build(ordinary));
  const publicInput = build([moving, ...ordinary]);
  const input = { ...publicInput, ...status.protectInFlightCatalogMoves(publicInput, context.plan, context.inFlightMovedIds) };
  assert.deepEqual(planReconcileCadence(input), baseline);
  assert.equal(baseline.status, "landed");
  assert.deepEqual(baseline.taskIds, [PUBLIC_QUEUED]);
  assert.deepEqual(baseline.requeued, [PUBLIC_MERGED]);
  assert.equal(landings.length, 2);
  assert.deepEqual(landings[1], landings[0]);
});
