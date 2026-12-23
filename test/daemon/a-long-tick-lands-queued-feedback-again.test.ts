import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as daemon from "#src/lib/daemon.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// A tick waits for its whole lane pool, so it can last hours. The feedback landing ran once at its start, so on
// 2026-12-22 the core host landed nothing between 19:30Z and 21:12Z while 16 records waited in the queue.

function onePlanTask(): Plan {
  const file = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}landing-rearm-`)), "tasks.yaml");
  writeFileSync(file, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  return loadPlan(file);
}

async function within(predicate: () => boolean, boundMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return true;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One task whose lane stays in flight until `releaseLane`, so everything seen before that is inside tick 1. */
function heldTick(landing: () => Promise<void> = async () => {}) {
  const steps: string[] = [];
  const merged = new Set<string>();
  const seen = { landings: 0, orphanSweeps: 0, active: 0, mostActive: 0 };
  let releaseLane!: () => void;
  const laneHeld = new Promise<void>((resolve) => (releaseLane = resolve));
  const deps: daemon.DaemonDeps = {
    refreshMerged: () => (id: string) => merged.has(id),
    sweepOrphans: () => (seen.orphanSweeps++, { killed: [], leftAlone: [] }),
    sweepFeedbackLanding: async () => {
      seen.landings++;
      seen.mostActive = Math.max(seen.mostActive, ++seen.active);
      try { await landing(); } finally { seen.active--; }
      return { landed: false, files: [] };
    },
    runOne: async (id) => {
      await laneHeld;
      merged.add(id);
      return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0.5, verdict: "merged" };
    },
    checkStop: () => undefined,
    checkPause: () => undefined,
    sleep: () => pause(5),
    log: (step: string) => { steps.push(step); },
  };
  return { deps, seen, steps, releaseLane, ticks: () => steps.filter((step) => step === "daemon.tick").length };
}

const run = (h: ReturnType<typeof heldTick>, feedbackLandingRearmMs: number): Promise<unknown> =>
  daemon.runDaemon(onePlanTask(), { ...h.deps, ...hostIndependentDaemonDeps(), now: () => new Date() }, { max: 1, pollIntervalMs: 5, feedbackLandingRearmMs });

test("W1-T17994 criterion 1: queued feedback lands again while one tick's lane is still running", async () => {
  const h = heldTick();
  const running = run(h, 30);
  try {
    assert.ok(await within(() => h.seen.landings >= 3), `saw ${h.seen.landings} landing(s)`);
    assert.equal(h.ticks(), 1, "all of them inside tick 1");
    assert.equal(h.seen.orphanSweeps, 1, "the sweeps beside it keep their once-per-tick rule");
  } finally {
    h.releaseLane();
  }
  await running;
});

test("W1-T17994 criterion 2: a failed landing is reported and tried again after the interval", async () => {
  const h = heldTick(async () => { throw new Error("fixture: git is unreachable"); });
  const running = run(h, 30);
  try {
    assert.ok(await within(() => h.steps.filter((step) => step === "daemon.feedback_landing_sweep.failed").length >= 2));
    assert.equal(h.ticks(), 1);
  } finally {
    h.releaseLane();
  }
  await running;
});

test("W1-T17994 invariant: a landing never runs beside another, and not again before the interval", async () => {
  const slow = heldTick(() => pause(60));
  const first = run(slow, 1);
  try {
    assert.ok(await within(() => slow.seen.landings >= 3), "positive control: a slow landing is repeated");
    assert.equal(slow.seen.mostActive, 1);
  } finally {
    slow.releaseLane();
  }
  await first;

  const quiet = heldTick();
  const second = run(quiet, 60_000);
  try {
    assert.ok(await within(() => quiet.seen.landings >= 1));
    await pause(150);
    assert.equal(quiet.seen.landings, 1);
  } finally {
    quiet.releaseLane();
  }
  await second;

  // Short rounds: the top of a round asks for a landing too, so it must keep the same interval.
  for (const rearmMs of [undefined, 60_000]) {
    const short = heldTick();
    short.releaseLane();
    let stop = false;
    const idle = daemon.runDaemon(onePlanTask(), {
      ...short.deps, ...hostIndependentDaemonDeps(), now: () => new Date(), sleep: () => pause(1),
      checkStop: () => (stop ? "fixture: enough rounds seen" : undefined),
    }, { pollIntervalMs: 60_000, feedbackLandingRearmMs: rearmMs });
    try {
      assert.ok(await within(() => short.ticks() >= 4), `positive control: saw ${short.ticks()} round(s)`);
      assert.equal(short.seen.landings, 1, "later rounds inside the interval do not land again");
    } finally {
      stop = true;
    }
    await idle;
  }
});
