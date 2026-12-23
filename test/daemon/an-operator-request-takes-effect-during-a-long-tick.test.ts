import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { test } from "node:test";
import { runDaemon, type DaemonDeps, type DaemonKick } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// A tick waits for its whole lane pool and the pool refills in place, so a tick can last hours. The Console's "run this
// task" press and the daily cost ceiling were read only at a tick's top. Both are now read before a freed lane refills.

type Record_ = { id: string; file?: string; verify?: string };

function planOf(records: Record_[]) {
  const file = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t18006-`)), "tasks.yaml");
  writeFileSync(file, records.map(({ id, file: path, verify }) => `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n` +
    `  depends_on: []\n  status: queued\n  verify: ${verify ?? "auto"}\n  files: [${path ?? `src/${id}.ts`}]\n`).join(""));
  return loadPlan(file);
}

const settle = async (): Promise<void> => { for (let i = 0; i < 60; i++) await drainMicrotasks(); };

/** Two lanes over `records`; each task runs until `finish` names it, so everything before `end` is inside tick 1. */
async function longTick(records: Record_[], over: Partial<DaemonDeps> = {}) {
  const steps: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const started: string[] = [];
  const merged = new Set<string>();
  const finishers = new Map<string, () => void>();
  let kicks: DaemonKick[] = [];
  let stop: string | undefined;
  const running = runDaemon(planOf(records), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id: string) => merged.has(id),
    refreshMergedAsync: async () => (id: string) => merged.has(id),
    log: (step: string, extra: Record<string, unknown> = {}) => { steps.push({ step, extra }); },
    runOne: (id: string) => {
      started.push(id);
      return new Promise<RunResult>((resolve) => finishers.set(id, () => {
        finishers.delete(id);
        merged.add(id);
        resolve({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0.5, verdict: "merged" });
      }));
    },
    sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 5)),
    checkStop: () => stop,
    checkPause: () => undefined,
    pendingKicks: () => kicks,
    clearKick: (id: string) => { kicks = kicks.filter((kick) => kick.taskId !== id); },
    ...over,
  } as DaemonDeps, { laneCount: 2, pollIntervalMs: 5 });
  await settle();
  return {
    started,
    rows: (step: string) => steps.filter((row) => row.step === step).map((row) => row.extra),
    press: (taskId: string) => { kicks.push({ taskId, origin: "console-test" }); },
    pending: () => kicks.map((kick) => kick.taskId),
    finish: async (id: string) => { finishers.get(id)!(); await settle(); },
    end: async () => {
      stop = "test over";
      while (finishers.size > 0) { for (const finish of [...finishers.values()]) finish(); await settle(); }
      await running;
    },
  };
}

const ids = (...names: string[]): Record_[] => names.map((id) => ({ id }));

test("W1-T18006 criterion 1: a task the operator asks to run takes the next free lane while the tick still runs", async () => {
  const h = await longTick(ids("A", "B", "C", "D", "E"));
  try {
    assert.deepEqual(h.started, ["A", "B"], "positive control: both lanes are busy");
    h.press("E");
    await h.finish("A");
    assert.deepEqual(h.started, ["A", "B", "E"], "E starts ahead of C and D");
    assert.equal(h.rows("daemon.tick").length, 1, "inside tick 1");
    assert.equal(h.rows("console.kick_dispatched")[0]?.task, "E");
    assert.deepEqual(h.pending(), [], "the request is cleared once it starts");
    await h.finish("E");
    assert.equal(h.started.at(-1), "C", "the ordinary order resumes");
  } finally {
    await h.end();
  }
});

test("W1-T18006 criterion 2: a lowered daily cost ceiling holds the next refill of a tick that is still running", async () => {
  let ceiling = 100;
  const h = await longTick(ids("A", "B", "C", "D"), {
    reloadDailyCostCeilingUsd: () => ceiling,
    checkCostGovernor: (ceilingUsd?: number) =>
      (ceilingUsd !== undefined && ceilingUsd < 50 ? { deferred: true, observedDayCostUsd: 50, ceilingUsd } : undefined),
  } as Partial<DaemonDeps>);
  try {
    await h.finish("A");
    assert.deepEqual(h.started, ["A", "B", "C"], "positive control: under the ceiling a freed lane refills");
    ceiling = 10;
    await h.finish("B");
    assert.deepEqual(h.started, ["A", "B", "C"], "D does not start past the new ceiling");
    assert.equal(h.rows("daemon.tick").length, 1, "inside tick 1");
  } finally {
    ceiling = 100;
    await h.end();
  }
});

test("W1-T18006 invariant: a request never starts beside a task that changes the same file, and only a tick's top refuses one", async () => {
  const h = await longTick([{ id: "A" }, { id: "B", file: "src/shared.ts" }, { id: "C" }, { id: "D", file: "src/shared.ts" }, { id: "H", verify: "human" }]);
  try {
    assert.deepEqual(h.started, ["A", "B"]);
    h.press("D");
    h.press("H");
    h.press("B");
    await h.finish("A");
    assert.deepEqual(h.started, ["A", "B", "C"], "D overlaps the running B, H needs a release, B already runs");
    assert.deepEqual(h.pending(), ["D", "H", "B"], "every request still waits");
    assert.deepEqual(h.rows("console.kick_held").map((row) => [row.task, row.reason]), [["D", "file overlap with a running task"]]);
    assert.deepEqual(h.rows("console.kick_refused"), []);
    await h.finish("B");
    assert.deepEqual(h.started, ["A", "B", "C", "D"], "D starts once B is done");
    assert.equal(h.rows("daemon.tick").length, 1, "all inside tick 1");
  } finally {
    await h.end();
  }
});
