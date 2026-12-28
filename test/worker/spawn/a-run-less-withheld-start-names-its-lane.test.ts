import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnWorker, type SpawnWorkerArgs, type WorkerAdmissionHold } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

async function withheldStart(
  t: TestContext,
  requested: Pick<SpawnWorkerArgs, "memoryLane" | "taskId" | "runId"> = {},
) {
  const { dir: root } = ownedFixtureDir(t, "withheld-worker-start");
  const hold: WorkerAdmissionHold = { control: "PAUSE", detail: "recycle requested" };
  const rows: Record<string, unknown>[] = [];
  const result = await spawnWorker({
    ...requested,
    cwd: root,
    config: { root, claudeBin: "/unused", dailyCapUsd: 25 },
    settingsFile: join(REPO_ROOT, "settings/worker.json"),
    permissionMode: "bypassPermissions",
    prompt: "fixture work",
    workerClass: "fix",
    admitWorkerMemory: async () => ({ kind: "admitted", tier: "fits", waitedMs: 0, attempts: 1 }),
    readWorkerAdmissionHold: () => hold,
    logWorkerSpawnWithheld: (row) => rows.push(row),
  });
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.ok(row);
  return { row, result, hold };
}

test("W1-T19121 criterion 1: a withheld non-dispatch start names its lane on the row", async (t) => {
  const { row } = await withheldStart(t, { memoryLane: "head-rehome" });

  assert.deepEqual(row, {
    step: "worker.spawn_withheld",
    memory_lane: "head-rehome",
    hold: "fleet PAUSE hold: recycle requested",
  });
});

test("W1-T19121 criterion 2: a withheld start with a runId keeps its run_id and task_id on the row", async (t) => {
  const { row } = await withheldStart(t, {
    taskId: "W1-T19121",
    runId: "W1-T19121-fixture",
  });

  assert.equal(row.run_id, "W1-T19121-fixture");
  assert.equal(row.task_id, "W1-T19121");
});

test("W1-T19121 criterion 3: a withheld start still returns its not-started result with the hold it was given", async (t) => {
  const { result, hold } = await withheldStart(t, { memoryLane: "head-rehome" });

  assert.equal(result.notStarted, "fleet-hold");
  assert.equal(result.subtype, "spawn_withheld");
  assert.equal(result.spawnWithheld, hold);
});

test("W1-T19121 criterion 4: a withheld start with no memoryLane writes no memory_lane field", async (t) => {
  const tagged = await withheldStart(t, { memoryLane: "head-rehome" });
  const untagged = await withheldStart(t);

  assert.equal(Object.hasOwn(untagged.row, "memory_lane"), false);
  assert.equal(Object.hasOwn(tagged.row, "memory_lane"), true);
});
