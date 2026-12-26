import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: alert-1443-indentation-regression checks indentation itself, alongside real dispatch.
function assertDispatchIndentation(): void {
  const source = readFileSync(join(REPO_ROOT, "src/lib/daemon.ts"), "utf8");
  const guard = source.split("\n").find((line) => line.trim() === "if (admitted.length === 0) {");
  const statement = source.split("\n").find((line) => line.trim().startsWith("const interphaseWakeSeen ="));
  assert.ok(guard);
  assert.ok(statement);
  assert.equal(statement.match(/^ */)![0], guard.match(/^ */)![0],
    "stopping the review clock is outside the empty-admission guard");
}

async function dispatch(wake: boolean, hasTask = true) {
  const plan = loadPlanFromYaml(hasTask ? `
- id: W1-T1
  title: one dispatch
  repo: remudero
  type: implement
  status: queued
  files: [src/example.ts]
` : "[]", "alert-1443");
  const started: string[] = [];
  const merged = new Set<string>();
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  let stop = false;
  const summary = await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => merged.has(id),
    checkStop: () => stop ? "fixture complete" : undefined,
    sleep: async () => { stop = true; },
    ...(wake ? { sleepUntilSweepWake: async () => "wake" as const, sweepLight: async () => {} } : {}),
    runOne: async (id) => {
      started.push(id);
      merged.add(id);
      stop = true;
      return { taskId: id, runId: "alert-1443", merged: true, verdict: "merged" as const, costUsd: 0 };
    },
    log: (step, fields = {}) => { rows.push({ step, fields }); },
  }, { max: 1, laneCount: 1 });
  return { started, rows, summary };
}

test("alert 1443 statement after control statement runs as indented", async () => {
  assertDispatchIndentation();
  const run = await dispatch(false);
  assert.deepEqual(run.started, ["W1-T1"]);
  assert.deepEqual(run.summary.attempted, ["W1-T1"]);
  assert.deepEqual(run.summary.merged, ["W1-T1"]);
});

test("alert 1443 flagged code keeps existing control flow", async () => {
  const run = await dispatch(true);
  assert.deepEqual(run.started, ["W1-T1"]);
  assert.deepEqual(run.summary.merged, ["W1-T1"]);
  assert.deepEqual(run.rows.filter((row) => row.step === "daemon.dispatch.wake_deferred").map((row) => row.fields.tasks), [["W1-T1"]]);
  const empty = await dispatch(false, false);
  assert.deepEqual(empty.started, []);
  assert.deepEqual(empty.summary.attempted, []);
});
