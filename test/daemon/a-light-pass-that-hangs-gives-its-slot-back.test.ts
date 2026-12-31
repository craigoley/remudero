/**
 * W1-T19778 — a light pass that hangs gives its slot back. While one was alive, every later pass could only review: on
 * 2026-12-28 no repair and no safety ruling started for hours. The daemon now goes on without a pass past its limit, says so
 * in a row, and what the old pass does later is refused.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { LIGHT_PASS_LIMIT_MS, runDaemon, startInterphaseReviewClock, type DaemonDeps, type LightPassScope } from "#src/lib/daemon.js";
import { leftBehindReason } from "#src/lib/left-behind-work.js";
import { loadPlan } from "#src/lib/plan.js";
import { currentLightPassProgress } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = { step: string } & Record<string, unknown>;
const LEFT = "daemon.light_pass_left_behind";
const START = Date.UTC(2026, 11, 28, 21, 26, 31);
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

test("W1-T19778: a daemon goes on without the light pass that hangs, and runs a full one again", async (t: TestContext) => {
  const rows: Row[] = [];
  const clock = { ms: START };
  const hung = gate();
  const lane = gate();
  const scopes: Array<LightPassScope | undefined> = [];
  let sleeps = 0;
  let heldRows = 0;
  let lateRefusal: string | undefined;
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(clock.ms),
    refreshMerged: () => () => false,
    checkStop: () => (scopes.length > 1 || sleeps > 5_000 ? "fixture complete" : undefined),
    runOne: async (taskId: string) => {
      await lane.opened;
      return { taskId, runId: `${taskId}-run`, merged: true, costUsd: 0, verdict: "merged" as const };
    },
    sleep: async () => { sleeps++; await settle(); },
    sleepUntilSweepWake: async () => { sleeps++; await settle(); return "timeout" as const; },
    sweepLight: async (scope?: LightPassScope) => {
      if (scope?.scope !== undefined) return; // the boot, idle and review-only passes
      scopes.push(scope);
      if (scopes.length > 1) { hung.open(); lane.open(); return; }
      currentLightPassProgress()?.({ prNumber: 25197, step: "walk" });
      await hung.opened;
      lateRefusal = leftBehindReason();
    },
    log: (step: string, extra?: Record<string, unknown>) => {
      rows.push({ step, ...extra });
      // The pass is seen running at its limit's edge first: until then it keeps its slot.
      if (step === "daemon.sweep_light.held" && ++heldRows === 3) clock.ms = START + LIGHT_PASS_LIMIT_MS - 1;
      if (step === "daemon.sweep_light.held" && heldRows === 6) {
        assert.equal(rows.some((row) => row.step === LEFT), false, "a pass within its limit is left alone");
        clock.ms = START + LIGHT_PASS_LIMIT_MS + 60_000;
      }
    },
  };
  const path = join(ownedFixtureDir(t, "rmd-pass-slot-").dir, "tasks.yaml");
  writeFileSync(path, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/A.ts]\n");
  await runDaemon(loadPlan(path), deps, { freshnessMinLifetimeMs: 0, laneCount: 1, pollIntervalMs: 5, max: 1 });
  await settle();

  const left = rows.filter((row) => row.step === LEFT);
  assert.equal(left.length, 1);
  assert.deepEqual(left[0]!.unsettled, [{ pr_number: 25197, step: "walk" }]);
  assert.equal(left[0]!.limit_ms, LIGHT_PASS_LIMIT_MS);
  assert.equal(scopes.length, 2, "a second ordinary pass ran");
  assert.notEqual(scopes[1]?.reviewOnly, true, "and it may repair and rule again");
  assert.match(String(lateRefusal), /its daemon went on after 24\d\ds/, "the old pass is refused when it wakes up");
});

test("W1-T19778: the review clock takes back the slots of passes that hang", async () => {
  const rows: Row[] = [];
  const clock = { ms: START };
  let passes = 0;
  let waiter: ((result: "wake" | "timeout") => void) | undefined;
  const reviewClock = startInterphaseReviewClock({
    ...hostIndependentDaemonDeps(),
    now: () => new Date(clock.ms),
    sleepUntilSweepWake: () => new Promise<"wake" | "timeout">((resolve) => { waiter = resolve; }),
    sweepLight: () => (++passes <= 2 ? new Promise<void>(() => {}) : Promise.resolve()),
  } as unknown as DaemonDeps, 60_000, (step, extra) => { rows.push({ step, ...extra }); });
  const wake = async (result: "wake" | "timeout" = "wake") => {
    const resolve = waiter;
    waiter = undefined;
    resolve?.(result);
    for (let i = 0; i < 4; i++) await settle();
  };
  await wake(); await wake(); await wake();
  assert.equal(passes, 2, "both slots are held");
  clock.ms += LIGHT_PASS_LIMIT_MS;
  await wake();
  assert.equal(rows.filter((row) => row.step === LEFT).length, 2);
  assert.equal(passes, 3, "the next wake runs a pass again");
  const stopped = reviewClock.stop();
  await wake("timeout");
  await stopped;
});
