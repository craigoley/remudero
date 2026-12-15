/**
 * W1-T17016 — A STOPPED REVIEW CLOCK'S RUNNING LIGHT PASSES STILL COUNT AGAINST THE NEXT CLOCK'S TWO-PASS SLOT.
 *
 * W1-T4732 keeps at most two light passes alive. The count used to live inside one review clock: a clock's stop waits
 * one second and returns with its passes running, and the next clock, the in-flight ticker, the paused pass and the
 * idle pass each started from an empty count. On 2026-12-15 the core daemon peaked at 2-5 light passes at once on
 * most boots, and 24 clock stops left 40 passes running. The count is now the daemon's, whichever launcher started
 * the pass.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  INTERPHASE_REVIEW_CLOCK_STOP_BOUND_MS as BOUND_MS, runDaemon, startInterphaseReviewClock, type DaemonDeps,
} from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import type { LightPassScope } from "#src/lib/daemon.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Light passes that run until the test releases them, and the most that ran at once. */
function hungPasses() {
  const pending: Array<ReturnType<typeof deferred>> = [];
  const state = { alive: 0, peak: 0, started: 0 };
  return {
    state, pending,
    sweepLight: async () => {
      state.started++;
      state.peak = Math.max(state.peak, ++state.alive);
      const pass = deferred();
      pending.push(pass);
      try { await pass.promise; } finally { state.alive--; }
    },
    releaseAll: () => { for (const pass of pending.splice(0)) pass.resolve(); },
  };
}

test("W1-T17016: a stopped review clock's running passes still count against the next clock's two-pass slot", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const passes = hungPasses();
  let waiter: ((result: "wake" | "timeout") => void) | undefined;
  const rows: Array<Record<string, unknown>> = [];
  const deps = {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(10_000),
    refreshMerged: () => () => false,
    runOne: async () => { throw new Error("the clock cannot dispatch"); },
    sleep: async () => { throw new Error("the clock uses its wake seam"); },
    sleepUntilSweepWake: () => new Promise((resolve) => { waiter = resolve; }),
    sweepLight: passes.sweepLight,
  } satisfies DaemonDeps;
  const wake = async (result: "wake" | "timeout" = "wake") => {
    const resolve = waiter;
    waiter = undefined;
    resolve?.(result);
    await settle();
    await settle();
  };
  const first = startInterphaseReviewClock(deps, 60_000, (step, extra) => rows.push({ step, ...extra }));
  await wake();
  await wake();
  assert.equal(passes.state.started, 2, "the first clock runs its two passes");
  const stopped = first.stop();
  await wake("timeout");
  t.mock.timers.tick(BOUND_MS);
  await stopped;
  assert.equal(rows.filter((row) => row.step === "daemon.review_clock.stop_bound_exceeded").length, 1,
    "the stop returned with both passes still running");

  const second = startInterphaseReviewClock(deps, 60_000, (step, extra) => rows.push({ step, ...extra }));
  try {
    await wake();
    await wake();
    assert.equal(passes.state.started, 2, "the next clock starts none while the stopped clock's two passes run");
    assert.equal(passes.state.peak, 2);
    passes.pending.shift()!.resolve();
    await settle();
    await wake();
    assert.equal(passes.state.started, 3, "a settled pass frees its slot for the next clock");
    assert.equal(passes.state.peak, 2, "never more than two at once");
  } finally {
    passes.releaseAll();
    const done = second.stop();
    await wake("timeout");
    t.mock.timers.tick(BOUND_MS);
    await done;
  }
});

/**
 * Fills the daemon's two light-pass slots the way the host did: a review clock on `deps` runs two passes that hang,
 * and its stop returns with both still running. Returns the clock's passes, to release one.
 */
async function leaveTwoClockPassesRunning(t: TestContext, deps: DaemonDeps) {
  const hung: Array<ReturnType<typeof deferred>> = [];
  let waiter: ((result: "wake" | "timeout") => void) | undefined;
  const clockDeps = { ...deps } as DaemonDeps;
  const clock = startInterphaseReviewClock(Object.assign(deps, {
    sleepUntilSweepWake: () => new Promise<"wake" | "timeout">((resolve) => { waiter = resolve; }),
    sweepLight: () => { const pass = deferred(); hung.push(pass); return pass.promise; },
  }), 60_000, () => {});
  const wake = async (result: "wake" | "timeout") => { const r = waiter; waiter = undefined; r?.(result); await settle(); await settle(); };
  await wake("wake");
  await wake("wake");
  assert.equal(hung.length, 2, "the clock runs its two passes");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = clock.stop();
  await wake("timeout");
  t.mock.timers.tick(BOUND_MS);
  await stopped;
  t.mock.timers.reset();
  Object.assign(deps, { sleepUntilSweepWake: clockDeps.sleepUntilSweepWake, sweepLight: clockDeps.sweepLight });
  return hung;
}

/** Arms the caller's `deps` so the daemon's one lane stays in flight (the ticker's ground); the caller runs the daemon on them. */
function holdLane(root: string, deps: DaemonDeps, stopWhen: () => boolean) {
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n" +
    "  status: queued\n  files: [src/A.ts]\n");
  const lane = deferred();
  Object.assign(deps, {
    checkStop: () => (stopWhen() ? "fixture complete" : undefined),
    runOne: async (id: string) => {
      await lane.promise;
      return { taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 };
    },
  });
  return { plan: loadPlan(path), lane };
}

const LANE_HELD = { freshnessMinLifetimeMs: 0, laneCount: 1, pollIntervalMs: 5, max: 1 };

function daemonDeps(rows: Array<{ step: string; extra?: Record<string, unknown> }>, scopes: string[], counter: { sleeps: number }) {
  return {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async (taskId: string) => ({ taskId, runId: `${taskId}-run`, merged: true, costUsd: 0, verdict: "merged" as const }),
    sleep: async () => { counter.sleeps++; await settle(); },
    sleepUntilSweepWake: async () => { counter.sleeps++; await settle(); return "timeout" as const; },
    sweepLight: async (scope?: LightPassScope) => { scopes.push(scope?.scope ?? "ordinary"); },
    log: (step: string, data?: Record<string, unknown>) => rows.push({ step, extra: data }),
  } satisfies DaemonDeps;
}

const heldFull = (row: { step: string; extra?: Record<string, unknown> }) =>
  row.step === "daemon.sweep_light.held" && row.extra?.reason === "passes_in_flight";

test("W1-T17016: the in-flight ticker starts no light pass while a stopped clock's two still run", async (t: TestContext) => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const scopes: string[] = [];
  const counter = { sleeps: 0 };
  const deps: DaemonDeps = daemonDeps(rows, scopes, counter);
  const hung = await leaveTwoClockPassesRunning(t, deps);
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}light-slots-`));
  let release = false;
  const { plan, lane } = holdLane(root, deps, () => release && counter.sleeps > 400);
  const run = runDaemon(plan, deps, LANE_HELD);
  try {
    while (counter.sleeps < 200) await settle();
    assert.deepEqual(scopes.filter((s) => s === "ordinary"), [], "the ticker started no pass beside the clock's two");
    assert.ok(rows.some((row) => heldFull(row) && row.extra?.phase === "dispatch"), "the ticker names the passes holding it");
    hung.shift()!.resolve();
    const before = counter.sleeps;
    while (counter.sleeps < before + 100) await settle();
    assert.ok(scopes.includes("ordinary"), "a freed slot lets the ticker run its pass");
  } finally {
    release = true;
    for (const pass of hung) pass.resolve();
    lane.resolve();
    await run;
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T17016: the paused review pass starts none while a stopped clock's two still run", async (t: TestContext) => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const scopes: string[] = [];
  const counter = { sleeps: 0 };
  const deps: DaemonDeps = daemonDeps(rows, scopes, counter);
  const hung = await leaveTwoClockPassesRunning(t, deps);
  // The pause begins once the lane is in flight, the ground on which a paused ticker runs its review-only pass.
  let laneStarted = false;
  deps.checkPause = () => (laneStarted ? "operator pause" : undefined);
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}light-slots-pause-`));
  let release = false;
  const { plan, lane } = holdLane(root, deps, () => release);
  const runOne = deps.runOne;
  deps.runOne = async (...args) => { laneStarted = true; return runOne(...args); };
  const run = runDaemon(plan, deps, LANE_HELD);
  try {
    while (counter.sleeps < 200) await settle();
    assert.deepEqual(scopes.filter((s) => s === "pause"), [], "the paused pass started none beside the clock's two");
    assert.ok(rows.some(heldFull), JSON.stringify(rows.filter((r) => r.step.startsWith("daemon.sweep_light")).slice(0, 5)));
  } finally {
    release = true;
    for (const pass of hung) pass.resolve();
    lane.resolve();
    await run;
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T17016: the idle light pass starts none while a stopped clock's two still run", async (t: TestContext) => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const scopes: string[] = [];
  const counter = { sleeps: 0 };
  const deps: DaemonDeps = { ...daemonDeps(rows, scopes, counter),
    readIdleReviewDemand: () => ({ eligible: 2, cadenceMs: 1, medianReviewMs: 2, pushesPerPrHour: 0.5 }) };
  const hung = await leaveTwoClockPassesRunning(t, deps);
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}light-slots-idle-`));
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "- id: HOLD\n  title: no dispatch in this idle fixture\n  repo: remudero\n  type: implement\n" +
    "  verify: human\n  depends_on: []\n  status: queued\n");
  deps.checkStop = () => (counter.sleeps > 300 ? "fixture complete" : undefined);
  const run = runDaemon(loadPlan(path), deps, { max: 1, pollIntervalMs: 5, bootCadenceGateBoundMs: 60_000, sweepWallClockBoundMs: 60_000 });
  try {
    while (counter.sleeps <= 300) await settle();
    assert.deepEqual(scopes.filter((s) => s === "idle"), [], "the idle pass started none beside the clock's two");
    assert.ok(rows.some((row) => heldFull(row) && row.extra?.phase === "idle"),
      JSON.stringify(rows.filter((r) => r.step.startsWith("daemon.sweep_light") || r.step === "daemon.idle_light_pass").slice(0, 5)));
  } finally {
    for (const pass of hung) pass.resolve();
    await run;
    rmSync(root, { recursive: true, force: true });
  }
});
