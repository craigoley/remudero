import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlan } from "#src/lib/plan.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { requestStop, stopDetail } from "#src/lib/fleet-control.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { MergedSet } from "#src/lib/drain.js";

const NONE_MERGED: MergedSet = () => false;
const REAL_SLEEP = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A sweep that outlives its wall-clock bound while still reading a "plane" the way the real one reads the read plane. The plane
 * is closed the way the CLI closes it: right after runDaemon returns (`closeAfterExit`), or by someone else mid-pass (`closeMidPass`).
 */
async function run(mode: "closeAfterExit" | "closeMidPass"): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}sweep-failed-`));
  writeFileSync(join(root, "tasks.yaml"), "[]\n");
  const steps: string[] = [];
  let planeStopped = false;
  const sweep = async (): Promise<void> => {
    await REAL_SLEEP(1_500); // longer than the bound, so the pass is abandoned
    if (planeStopped) throw new Error("read plane stopped");
  };
  const deps: DaemonDeps = {
    refreshMerged: () => NONE_MERGED,
    runOne: async () => { throw new Error("runOne must not be called"); },
    sleep: REAL_SLEEP,
    sweep,
    checkStop: () => stopDetail(root),
    log: (step: string) => {
      steps.push(step);
      if (step === "daemon.sweep.abandoned") {
        if (mode === "closeMidPass") planeStopped = true;
        requestStop(root, "test: stop while the pass is still reading");
      }
    },
  } as DaemonDeps;
  await runDaemon(loadPlan(join(root, "tasks.yaml")), deps, { pollIntervalMs: 20, sweepWallClockBoundMs: 1_000 });
  planeStopped = true; // the CLI's cleanup closes the read plane once runDaemon has returned
  await REAL_SLEEP(700);
  return steps;
}

test("W1-T19108: daemon.sweep.failed no longer recurs", async () => {
  const steps = await run("closeAfterExit");
  assert.ok(steps.includes("daemon.sweep.abandoned"), `the pass must outlive its bound, saw: ${steps.join(", ")}`);
  assert.ok(!steps.includes("daemon.sweep.failed"), "the exit waits out the abandoned pass before the plane closes under it");
});

test("W1-T19108: the symptom is still recorded when its failure occurs", async () => {
  const steps = await run("closeMidPass");
  assert.ok(steps.includes("daemon.sweep.failed"), `a pass whose plane stopped under it is still ledgered, saw: ${steps.join(", ")}`);
});
