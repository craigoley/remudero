import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { loadPlan, PlanError } from "#src/lib/plan.js";
import { withTempDir } from "#src/lib/tmp.js";

function record(id: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, title: `task ${id}`, repo: "remudero", type: "implement", ...fields };
}

function writeShard(dir: string, ...records: Record<string, unknown>[]) {
  const path = join(dir, "tasks.yaml");
  const shardPath = join(dir, "tasks.d", "replacement.yaml");
  mkdirSync(join(dir, "tasks.d"));
  writeFileSync(path, "[]\n");
  writeFileSync(shardPath, stringify(records));
  return { path, shardPath };
}

test("a rebuilds value names a task id and loads onto the task", async () => {
  for (const rebuilds of ["OPS-T16704", "product-task-2", "A1-B2"]) {
    await withTempDir("plan-rebuilds", dir => {
      const { path } = writeShard(dir, record("TEST-T1", { rebuilds }), record("TEST-T2"));
      const plan = loadPlan(path);
      const replacement = plan.byId.get("TEST-T1")!;
      assert.equal(replacement.rebuilds, rebuilds);
      assert.equal(replacement.superseded_by, undefined);
      assert.equal(replacement.retirement, undefined);
      assert.equal(plan.byId.has(rebuilds), false, "the origin may live in another catalog");
      assert.equal(Object.hasOwn(plan.byId.get("TEST-T2")!, "rebuilds"), false);
    });
  }
});

test("a shard without a rebuilds field loads exactly as before", async () => {
  await withTempDir("plan-no-rebuilds", dir => {
    const { path, shardPath } = writeShard(dir, record("TEST-T1"));
    const plan = loadPlan(path);
    // Only the fields a task sets are pinned, so an unrelated new optional field on Task does not red this guard.
    const fieldsSet = (task: object) => Object.fromEntries(Object.entries(task).filter(([, value]) => value !== undefined));
    const expected = {
      id: "TEST-T1",
      title: "task TEST-T1",
      repo: "remudero",
      depends_on: [],
      type: "implement",
      verify: "auto",
      risk: "medium",
      status: "queued",
      attempts: 0,
      sourcePath: shardPath,
    };
    assert.deepEqual(plan.tasks.map(fieldsSet), [expected]);
    assert.deepEqual(fieldsSet(plan.byId.get("TEST-T1")!), expected);
    assert.equal(Object.hasOwn(plan.byId.get("TEST-T1")!, "rebuilds"), false, "no rebuilds key appears, not even undefined");
  });
});

test("a rebuilds value that is not a task id is refused at load", async () => {
  for (const rebuilds of ["", "T1", "W1-", "-T1", "W1 T1", " W1-T1", "W1-T1\nT2", 42, true, false, null, [], {}, { toString: null }]) {
    await withTempDir("plan-bad-rebuilds", dir => {
      const { path } = writeShard(dir, record("TEST-T1", { rebuilds }));
      assert.throws(() => loadPlan(path), error => {
        assert.ok(error instanceof PlanError);
        assert.equal(error.message, "task TEST-T1: rebuilds must be a task id");
        return true;
      });
    });
  }
});
