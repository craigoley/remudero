import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Edges = Record<string, string[]>;
type Row = Record<string, unknown> & { step: string };
const admission: Edges = { A: [], B: [] };
const late: Edges = { ...admission, D: ["A"], E: ["D"] };
const unrelated: Edges = { ...admission, C: [] };

async function failureAcrossReload(before: Edges, after: Edges, verdict: RunResult["verdict"] = "failed") {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}late-dependents-`));
  const file = join(dir, "tasks.yaml");
  const writePlan = (edges: Edges) => writeFileSync(file, Object.entries(edges).map(([id, deps]) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  status: queued\n  depends_on: [${deps.join(", ")}]\n  files: [src/${id}.ts]\n`,
  ).join(""));
  const rows: Row[] = [];
  const ran: string[] = [];
  const escalations: string[][] = [];
  const merged = new Set<string>();
  let readyForReload = false;
  let reloaded = false;
  let waits = 0;
  let finish!: (result: RunResult) => void;
  const pending = new Promise<RunResult>((resolve) => { finish = resolve; });
  try {
    writePlan(before);
    const summary = await runDaemon(loadPlan(file), {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => (id) => merged.has(id),
      isOpenPr: (id) => reloaded && id === "A" ? "https://github.com/o/r/pull/1" : undefined,
      isCreditIndeterminate: () => false,
      checkStop: () => waits >= 10 || rows.some((row) => row.step === "daemon.block.parked" || row.step === "dispatch.blocked_independent")
        ? "block classified" : undefined,
      reloadPlan: () => {
        if (!readyForReload || reloaded) return null;
        writePlan(after);
        reloaded = true;
        return loadPlan(file);
      },
      onPlanReload: () => finish({ taskId: "A", runId: "A-run", merged: false, costUsd: 0, verdict,
        prUrl: "https://github.com/o/r/pull/1" }),
      runOne: async (id) => {
        ran.push(id);
        if (id === "A") return pending;
        assert.notEqual(id, "D", "a dependent must never start across the failed prerequisite");
        assert.notEqual(id, "E", "a transitive dependent must never start across the failed prerequisite");
        merged.add(id);
        // B frees a lane and reloads the plan while A still runs under its admission snapshot.
        readyForReload = true;
        return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" };
      },
      escalateBlock: async ({ dependents }) => { escalations.push(dependents); },
      sleep: async () => { waits++; },
      log: (step, extra = {}) => { rows.push({ step, ...extra }); },
    }, { laneCount: 2, max: 4 });
    assert.equal(reloaded, true, "the lane refill must read a plan after admission and before A settles");
    return { rows, ran, escalations, summary };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T8715: the dependent filed after admission makes the failure a genuine blocker", async () => {
  const { rows, ran, escalations, summary } = await failureAcrossReload(admission, late);
  assert.deepEqual(ran, ["A", "B"]);
  assert.deepEqual(escalations, [["D", "E"]]);
  assert.equal(summary.stopReason, "stopped");
  assert.equal(rows.some((row) => row.step === "dispatch.blocked_independent"), false);
  const parked = rows.filter((row) => row.step === "daemon.block.parked");
  assert.equal(parked.length, 1);
  assert.deepEqual(parked[0].dependents, ["D", "E"]);
});

test("W1-T8715: no dependent in either plan stays an independent failure", async () => {
  const { rows, escalations } = await failureAcrossReload(admission, unrelated);
  assert.deepEqual(escalations, []);
  assert.equal(rows.some((row) => row.step === "daemon.blocked" || row.step === "daemon.block.parked"), false);
  const independent = rows.filter((row) => row.step === "dispatch.blocked_independent");
  assert.equal(independent.length, 1);
  assert.equal(independent[0].task_id, "A");
  assert.equal(independent[0].snapshot_plan_tasks, 2);
  assert.equal(independent[0].current_plan_tasks, 3);
});

test("W1-T8715: the block rows name the plans they asked", async () => {
  const { rows } = await failureAcrossReload(admission, late);
  const blocked = rows.find((row) => row.step === "daemon.blocked");
  assert.ok(blocked);
  assert.equal(blocked.snapshot_plan_tasks, 2);
  assert.equal(blocked.current_plan_tasks, 4);
  assert.deepEqual(blocked.late_dependents, ["D", "E"]);
  const environmental = await failureAcrossReload(admission, late, "blocked_isolation");
  const independent = environmental.rows.find((row) => row.step === "dispatch.blocked_independent");
  assert.ok(independent);
  assert.equal(independent.environmental, true);
  assert.equal(independent.snapshot_plan_tasks, 2);
  assert.equal(independent.current_plan_tasks, 4);
});

test("test/a-blocked-runs-dependents-are-read-from-the-current-plan.test.ts: admission dependents survive removal", async () => {
  const { rows, escalations } = await failureAcrossReload(late, admission);
  assert.deepEqual(escalations, [["D", "E"]]);
  const blocked = rows.find((row) => row.step === "daemon.blocked");
  assert.ok(blocked);
  assert.equal(blocked.snapshot_plan_tasks, 4);
  assert.equal(blocked.current_plan_tasks, 2);
  assert.deepEqual(blocked.dependents, ["D", "E"]);
  assert.deepEqual(blocked.late_dependents, []);
});
