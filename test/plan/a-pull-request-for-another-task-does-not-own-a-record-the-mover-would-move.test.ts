import assert from "node:assert/strict";
import { test } from "node:test";
import { PreviewUnknown, selectPlanTaskMigration, taskOwned, type MigrationGraphqlReader } from "#src/lib/plan-task-migration.js";
import { moveWorld, OPS, PUBLIC, record, shard, type MoveWorld } from "#test/helpers/plan-move-world.js";

const id = "W1-T1", other = "W1-T2", hotFile = "src/run-task.ts";
const declaredFiles = [hotFile, "src/lib/plan-task-migration.ts"];
const taskRecord = () => record(id, `  files: ${JSON.stringify(declaredFiles)}\n`);
const openPull = (headRefName: string, body = "", files = [hotFile]) => ({
  headRefName, body,
  files: { totalCount: files.length, pageInfo: { hasNextPage: false }, nodes: files.map(path => ({ path })) },
});

async function select(w: MoveWorld, beforeRead: (n: number) => void = () => undefined) {
  const previous = new Map(Object.keys(w.env).map(key => [key, process.env[key]]));
  Object.assign(process.env, w.env);
  let reads = 0;
  const reader: MigrationGraphqlReader = async query => { beforeRead(++reads); return w.answer(query); };
  try {
    return await selectPlanTaskMigration({ publicRoot: w.pub.clone.dir, publicCommit: w.main("public"), publicRepo: PUBLIC,
      opsRoot: w.ops.clone.dir, opsCommit: w.main("ops"), opsRepo: OPS }, reader);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test("W1-T14796 criterion 1: another task's branch or trailer does not own a record through declared files", async t => {
  const w = moveWorld(t, { [id]: taskRecord() });
  const pr = w.openPull("public", { head: `run-${other}-1795000000000`, files: [hotFile] });
  const attributions = [
    { head: `run-${other}-1795000000000`, body: "" },
    { head: "operator-fix", body: `fix: another task\n\nRemudero-Task: ${other}` },
    { head: "operator-fix", body: `Remudero-Task: ${other}\r\nMore body text` },
  ];
  for (const attribution of attributions) {
    Object.assign(pr, attribution);
    assert.equal(taskOwned(id, [shard(id)], new Map(), [openPull(pr.head, pr.body)]), false);
    const selected = await select(w);
    assert.equal(selected.outcome, "candidate");
    assert.deepEqual(selected.batch.map(task => task.id), [id]);
    assert.deepEqual(selected.refused, []);
  }
  pr.state = "CLOSED";
  let changed = false;
  const selected = await select(w, n => {
    if (n === 2) { pr.state = "OPEN"; changed = true; }
  });
  assert.equal(changed, true, "the other task's overlapping PR opens during the candidate lookup");
  assert.deepEqual(selected.batch.map(task => task.id), [id]);
});

test("W1-T14796 criterion 2: claims, task attribution and record edits keep ownership", async t => {
  const w = moveWorld(t, { [id]: taskRecord() });
  const pr = w.openPull("public", { head: "operator-fix" });
  const owners = [
    { head: `run-${id}-1795000000000`, body: "", files: ["src/unrelated.ts"] },
    { head: "operator-fix", body: `fix: own task\n\nRemudero-Task: ${id}`, files: [] },
    { head: `run-${other}-1795000000000`, body: `Remudero-Task: ${id}\r\nMore body text`, files: [] },
    { head: `run-${other}-1795000000000`, body: "", files: [shard(id)] },
    { head: "operator-fix", body: `Remudero-Task: ${other}`, files: [shard(id)] },
  ];
  for (const owner of owners) {
    Object.assign(pr, owner);
    assert.equal(taskOwned(id, [shard(id)], new Map(), [openPull(pr.head, pr.body, pr.files)]), true);
    const selected = await select(w);
    assert.equal(selected.outcome, "none");
    assert.deepEqual(selected.refused, [{ id, reason: "owned" }]);
  }
  pr.state = "CLOSED";
  for (const ref of [`refs/rmd-dispatch/${id}`, `refs/heads/run-${id}-1795000000000`]) {
    const sha = w.main("public");
    assert.equal(taskOwned(id, [shard(id)], new Map([[ref, sha]]), []), true);
    w.pub.origin.git("update-ref", ref, sha);
    const selected = await select(w);
    assert.deepEqual(selected.refused, [{ id, reason: "owned" }]);
    w.pub.origin.git("update-ref", "-d", ref);
  }
  assert.equal(taskOwned(id, [shard(id)], new Map(), [openPull("operator-fix", "", ["src/unrelated.ts"])]), false);
  assert.equal((await select(w)).outcome, "candidate", "positive control after the owners disappear");
});

test("unattributed declared-file overlap allows migration initially, during lookup and on the final read", async t => {
  const w = moveWorld(t, { [id]: taskRecord() });
  const pr = w.openPull("public", { head: "operator-fix", files: ["src/unrelated.ts"] });
  for (const read of [1, 2, 3]) {
    pr.files = ["src/unrelated.ts"];
    let changed = false;
    const selected = await select(w, n => {
      if (n === read) { pr.files = [hotFile]; changed = true; }
    });
    assert.equal(changed, true);
    assert.equal(selected.outcome, "candidate");
    assert.deepEqual(selected.batch.map(task => task.id), [id]);
    assert.deepEqual(selected.refused, []);
  }
});

test("a PR touching the record during lookup or final read stops migration regardless of attribution", async t => {
  const w = moveWorld(t, { [id]: taskRecord() });
  const pr = w.openPull("public", { head: "operator-fix", files: [hotFile] });
  for (const head of ["operator-fix", `run-${other}-1795000000000`]) {
    pr.head = head;
    for (const read of [2, 3]) {
      pr.files = [hotFile];
      let changed = false;
      await assert.rejects(select(w, n => {
        if (n === read) { pr.files = [shard(id)]; changed = true; }
      }), (error: unknown) => error instanceof PreviewUnknown && error.reason === "ownership_changed");
      assert.equal(changed, true);
    }
  }
});

test("history group members keep record ownership without acquiring declared-file ownership", async t => {
  const retired = "W1-T3";
  const historyRecord = record(retired, `  depends_on: [${id}]\n  files: [${hotFile}]\n  retirement: retired\n`);
  const w = moveWorld(t, { [id]: record(id), [retired]: historyRecord });
  const pr = w.openPull("public", { head: "operator-fix", files: [hotFile] });
  const selected = await select(w);
  assert.deepEqual(selected.batch.map(task => task.id).sort(), [id, retired]);
  pr.files = [shard(retired)];
  const owned = await select(w);
  assert.equal(owned.outcome, "none");
  assert.ok(owned.refused.some(task => task.id === id && task.reason === "public_dependants"));
});
