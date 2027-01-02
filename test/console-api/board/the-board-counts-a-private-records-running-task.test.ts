import assert from "node:assert/strict";
import { test } from "node:test";
import { computeBoardSnapshot } from "#src/lib/board.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { adoptBoardCatalogs } from "#src/lib/serve-plan-reload.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const taskId = "OPS-T1";
const acceptance = [{ claim: "The task has a proof", proof: "unit test: fixture proof" }];

function runningOpsSnapshot() {
  const publicPlan = mergePlanBlobs([]);
  const plan = mergePlanBlobs([{ label: "ops.yaml", text: `
- id: ${taskId}
  title: Private task
  repo: remudero
  type: implement
  depends_on: []
  acceptance: ${JSON.stringify(acceptance)}
` }]);
  const now = Date.parse("2026-12-01T12:00:00Z");
  const ts = new Date(now - 1_000).toISOString();
  const deps = {
    plan: publicPlan,
    ledgerPath: "/unused-board-fixture/ledger.ndjson",
    github: fakeGitHub({ listOpenHeadBranches: () => [] }),
    now: () => now,
    readLedger: () => [{ step: "run.start", task_id: taskId, run_id: "ops-run", ts }],
  };
  adoptBoardCatalogs(deps, { outcome: "ok", observedAt: ts, taskCount: 1, plan, publicPlan, opsIds: new Set([taskId]) });
  return computeBoardSnapshot(deps);
}

test("W1-T20831 criterion 1: a running ops task counts in the running number", () => {
  const snapshot = runningOpsSnapshot();
  assert.equal(snapshot.tasks.find(row => row.taskId === taskId)?.status, "running");
  assert.equal(snapshot.counts.running, 1);
});

test("W1-T20831 criterion 2: the row of a running ops task carries no phase, worker or time", () => {
  const snapshot = runningOpsSnapshot();
  const row = snapshot.tasks.find(task => task.taskId === taskId);
  assert.deepEqual(row, {
    taskId, title: "Private task", acceptance, catalog: "ops", status: "running", merged: false, source: "none",
  });
  assert.equal(snapshot.counts.running, 1, "the aggregate includes the task represented by the whitelisted row");
});
