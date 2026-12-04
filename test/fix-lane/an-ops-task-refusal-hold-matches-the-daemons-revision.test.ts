import { test } from "node:test";
import assert from "node:assert/strict";
import { preDispatchContractRevision } from "#src/lib/dispatch-repair.js";
import type { Task } from "#src/lib/plan.js";

const task = {
  id: "W1-T1", title: "an ops task", repo: "remudero", type: "implement", verify: "auto", risk: "low",
  attempts: 0, depends_on: [], status: "queued", files: ["test/x.test.ts"], sourcePath: "plan/tasks.d/W1-T1-x.yaml",
} as unknown as Task;

test("an ops task's run-side revision equals the daemon's, so its refusal hold holds", () => {
  // task-lookup.ts tags an ops hit `catalog: "ops"`; the daemon's composed plan hashes the untagged record.
  const runSide = preDispatchContractRevision({ ...task, catalog: "ops" } as unknown as Task);
  assert.equal(runSide, preDispatchContractRevision(task));
});

test("a changed contract field still changes the revision", () => {
  assert.notEqual(preDispatchContractRevision({ ...task, files: ["src/y.ts"] } as Task), preDispatchContractRevision(task));
});
