import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlan } from "#src/lib/plan.js";
import { runDaemon } from "#src/lib/daemon.js";
import type { MergedSet } from "#src/lib/drain.js";

const NONE_MERGED: MergedSet = { ids: new Set(), prs: new Map() } as unknown as MergedSet;

async function runWithFailingSweep(message: string, stopping: boolean): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "sweep-failed-"));
  writeFileSync(join(root, "tasks.yaml"), "[]\n");
  const steps: string[] = [];
  let swept = false;
  await runDaemon(
    loadPlan(join(root, "tasks.yaml")) as never,
    {
      refreshMerged: () => NONE_MERGED,
      runOne: async () => { throw new Error("runOne must not be called"); },
      sleep: async () => {},
      sweep: async () => { swept = true; throw new Error(message); },
      checkStop: () => (swept && stopping ? "stop requested" : (swept ? "bail" : undefined)),
      log: (step: string) => { steps.push(step); },
    } as never,
    { pollIntervalMs: 5, sweepWallClockBoundMs: 1000 } as never,
  ).catch(() => undefined);
  return steps;
}

test("W1-T19108: daemon.sweep.failed no longer recurs", async () => {
  const steps = await runWithFailingSweep("read plane stopped", true);
  assert.ok(steps.includes("daemon.sweep.interrupted_by_stop"));
  assert.ok(!steps.includes("daemon.sweep.failed"));
});

test("W1-T19108: the symptom is still recorded when its failure occurs", async () => {
  const steps = await runWithFailingSweep("boom", true);
  assert.ok(steps.includes("daemon.sweep.failed"));
});
