import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PreviewUnknown, selectPlanTaskMigration, taskOwned, type MigrationGraphqlReader,
} from "#src/lib/plan-task-migration.js";
import { moveWorld, OPS, PUBLIC, record, shard, type MoveWorld } from "#test/helpers/plan-move-world.js";

const ID = "W1-T1";
const FILES = ["src/run-task.ts", "src/lib/review.ts"];
const RECORD = shard(ID);
const taskRecord = record(ID, `  files: ${JSON.stringify(FILES)}\n`);
const page = <T>(nodes: T[]) => ({ totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes });
const pull = (headRefName: string, body: string, files = [FILES[0]!]) => ({
  number: 10, state: "OPEN", headRefName, body, headRefOid: "e".repeat(40),
  files: page(files.map(path => ({ path }))),
});

async function select(w: MoveWorld, reader: MigrationGraphqlReader = async query => w.answer(query)) {
  const previous = new Map(Object.keys(w.env).map(key => [key, process.env[key]]));
  Object.assign(process.env, w.env);
  try {
    return await selectPlanTaskMigration({
      publicRoot: w.pub.clone.dir, publicCommit: w.main("public"), publicRepo: PUBLIC,
      opsRoot: w.ops.clone.dir, opsCommit: w.main("ops"), opsRepo: OPS,
    }, reader);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("W1-T14796 criterion 1: another task's attributed pull request does not own shared declared files", async t => {
  const w = moveWorld(t, { [ID]: taskRecord });
  for (const [head, body] of [
    ["run-W1-T2-1795000000000", ""],
    ["operator-fix", "fix: another task\n\nRemudero-Task: W1-T2\n"],
    ["operator-fix", "Remudero-Task: W1-T2\r\n"],
  ]) {
    const pr = pull(head!, body!);
    w.pulls.length = 0;
    w.openPull("public", { head: pr.headRefName, body: pr.body, files: [...FILES] });
    const result = await select(w);
    assert.equal(result.outcome, "candidate");
    assert.deepEqual(result.batch.map(member => member.id), [ID]);
    assert.deepEqual(result.refused, []);
    assert.equal(taskOwned(ID, FILES, new Map(), [pr], RECORD), false);
  }
});

test("W1-T14796 criterion 2: own claims, task attribution, record edits and unattributed overlap retain ownership", async t => {
  const w = moveWorld(t, { [ID]: taskRecord });
  assert.equal((await select(w)).candidate?.id, ID, "positive control: the record can move without an owner");
  for (const ref of [`refs/rmd-dispatch/${ID}`, `refs/heads/run-${ID}-1795000000000`]) {
    assert.equal(taskOwned(ID, FILES, new Map([[ref, w.main("public")]]), [], RECORD), true);
    w.pub.origin.git("update-ref", ref, "main");
    try {
      assert.deepEqual((await select(w)).refused, [{ id: ID, reason: "owned" }]);
    } finally {
      w.pub.origin.git("update-ref", "-d", ref);
    }
  }
  for (const pr of [
    pull("operator-fix", "", [FILES[0]!]),
    pull("operator-fix", "human maintenance", [FILES[1]!]),
    pull(`run-${ID}-1795000000000`, "", []),
    pull("operator-fix", `Remudero-Task: ${ID}`, []),
    pull("run-W1-T2-1795000000000", `description\nRemudero-Task: ${ID}\r\nmore detail`, []),
    pull("run-W1-T2-1795000000000", "Remudero-Task: W1-T2", [RECORD]),
    pull("operator-fix", "", [RECORD]),
  ]) {
    assert.equal(taskOwned(ID, FILES, new Map(), [pr], RECORD), true, JSON.stringify(pr));
    w.pulls.length = 0;
    w.openPull("public", { head: pr.headRefName, body: pr.body, files: pr.files.nodes.map(file => file.path) });
    const result = await select(w);
    assert.equal(result.outcome, "none", JSON.stringify(pr));
    assert.deepEqual(result.refused, [{ id: ID, reason: "owned" }]);
  }
  w.pulls.length = 0;
  w.openPull("public", { head: "operator-fix", files: ["src/lib/unrelated.ts"] });
  assert.equal((await select(w)).candidate?.id, ID, "unattributed edits outside the declared files do not own it");
});

test("W1-T14796 criterion 2: an unattributed owner still blocks migration beside another task's overlapping pull request", async t => {
  const file = "src/lib/moved-task-code.ts";
  const w = moveWorld(t, { [ID]: record(ID, `  files:\n    - ${file}\n`) });
  const owner = w.openPull("public", { head: "operator-fix-2", body: "fix: something else", files: [file] });
  w.openPull("public", { head: "run-W1-T77-1795000000000", body: "Remudero-Task: W1-T77", files: [file, shard("W1-T77")] });
  const result = await select(w);
  assert.equal(result.outcome, "none");
  assert.deepEqual(result.refused, [{ id: ID, reason: "owned" }]);
  w.close(owner);
  const unowned = await select(w);
  assert.equal(unowned.outcome, "candidate");
  assert.deepEqual(unowned.batch.map(member => member.id), [ID]);
  assert.deepEqual(unowned.refused, []);
});

test("unattributed overlap acquired during a lookup or final re-read refuses a selected record", async t => {
  const w = moveWorld(t, { [ID]: taskRecord });
  for (const changedRead of [2, 3]) {
    w.pulls.length = 0;
    let reads = 0;
    await assert.rejects(select(w, async query => {
      if (++reads === changedRead) w.openPull("public", { head: "operator-fix", files: [FILES[0]!] });
      return w.answer(query);
    }), (error: unknown) => error instanceof PreviewUnknown && error.reason === "ownership_changed");
    assert.equal(reads, changedRead);
  }
});

test("records without declared files still move past unrelated unattributed edits", async t => {
  const w = moveWorld(t, { [ID]: record(ID), "W1-T2": record("W1-T2") });
  w.openPull("public", { head: "operator-fix", files: [FILES[0]!, RECORD] });
  const result = await select(w);
  assert.deepEqual(result.refused, [{ id: ID, reason: "owned" }]);
  assert.deepEqual(result.batch.map(member => member.id), ["W1-T2"]);
});
