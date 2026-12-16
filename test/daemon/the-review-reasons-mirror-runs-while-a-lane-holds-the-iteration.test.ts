/**
 * W1-T17036 — THE REVIEW-REASONS MIRROR STARTS ON THE DUE-RUNGS TIMER, NOT ONLY AT AN ITERATION TOP.
 *
 * A dispatch iteration awaits its whole lane pool, and the pool refills in place, so one iteration can last as long as
 * its lanes stay busy. The mirror used to start only at an iteration top. From 2026-12-15T22:26Z the core daemon
 * mirrored nothing for hours: on most boots the iteration that ran into its lanes outlived the process, so no later
 * top came. The mirror now also starts on each due-rungs tick, single-flight as before.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("W1-T17036: the review-reasons mirror keeps starting while one lane holds the iteration", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}mirror-lane-held-`));
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n" +
    "  status: queued\n  files: [src/A.ts]\n");
  let release!: () => void;
  const lane = new Promise<void>((done) => { release = done; });
  let laneStarted = false;
  let stop = false;
  const mirror = { passes: 0, passesWhenLaneStarted: 0 };
  const deps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async (id: string) => {
      laneStarted = true;
      mirror.passesWhenLaneStarted = mirror.passes;
      await lane;
      return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" as const };
    },
    mirrorReviewReasons: async () => { mirror.passes++; await settle(); },
    checkStop: () => (stop ? "fixture complete" : undefined),
    sleep: async () => { await settle(); },
    sleepUntilSweepWake: async () => { await settle(); return "timeout" as const; },
    log: () => {},
  };
  const run = runDaemon(loadPlan(plan), deps, { freshnessMinLifetimeMs: 0, laneCount: 1, pollIntervalMs: 5, max: 1 });
  try {
    for (let waited = 0; !laneStarted && waited < 10_000; waited += 5) await pause(5);
    assert.ok(laneStarted, "the lane is in flight");
    // The lane holds this iteration open; a mirror that starts only at an iteration top runs no more until it ends.
    for (let waited = 0; mirror.passes < mirror.passesWhenLaneStarted + 3 && waited < 10_000; waited += 5) await pause(5);
    assert.ok(mirror.passes >= mirror.passesWhenLaneStarted + 3,
      `the mirror ran ${mirror.passes - mirror.passesWhenLaneStarted} more pass(es) while the lane held the iteration`);
  } finally {
    stop = true;
    release();
    await run;
    rmSync(root, { recursive: true, force: true });
  }
});
