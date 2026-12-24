/**
 * W1-T18714 — A RESTART THAT A PAUSE OUTRANKED HOLDS NO MERGE BACK.
 *
 * 2026-12-24, core: a restart onto new code was decided at 16:47:02Z, 13 minutes into a container recycle's pause. The
 * pause outranks that restart, so it never happened, but its prepared exit stayed set. That reads as "a restart is
 * decided", so all 11 sweeps of the next 57 minutes ended before their walk, and passed pull requests waited.
 *
 * The real daemon and the real sweep run here, under a fake clock, with one build in flight.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";

import type { HandoffAttempt } from "#src/lib/daemon-handoff.js";
import { runDaemon, type DaemonDeps, type ReviewAdmissionGate } from "#src/lib/daemon.js";
import { DEPLOY_RESTART_SCORE_THRESHOLD, FRESHNESS_COALESCE_WINDOW_MS } from "#src/lib/deploy-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import { drainDetachedSweepActions, runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const RECYCLE = "PAUSE requested: container recycle (deploy/recycle-container.sh)";
const OPERATOR = "PAUSE requested: operator hold";
const windowMs = FRESHNESS_COALESCE_WINDOW_MS.value;
const stale = { stale: true as const, oldSha: "a".repeat(40), newSha: "b".repeat(40),
  changes: Array.from({ length: DEPLOY_RESTART_SCORE_THRESHOLD.value }, (_, index) => ({
    sha: index === 0 ? "b".repeat(40) : String(index).padStart(40, "e"), subject: "fix: refresh", files: ["src/lib/daemon.ts"],
  })) };

type RunResult = Awaited<ReturnType<DaemonDeps["runOne"]>>;

/** A daemon whose restart is decided while its one build runs, under a pause the loop reads before it can exit. */
async function decided(t: TestContext, pauseDetail?: string) {
  const planPath = join(ownedFixtureDir(t, "t18714").dir, "tasks.yaml");
  writeFileSync(planPath, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/a.ts]\n");
  const epoch = Date.now();
  let nowMs = epoch;
  let isStale = false;
  let pause: string | undefined;
  let done = false;
  let built = false;
  let finish: (result: RunResult) => void = () => {};
  let sleeps: Array<() => void> = [];
  const steps: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const armed: number[] = [];
  const standbys: string[] = [];
  const ready: OpenPrView = { prNumber: 1, prUrl: "url/1", taskId: "W1-T1", headSha: "head-1", checksState: "green",
    reviewState: "success", autoMergeArmed: false, priorStrikes: 0, unmetCriteria: [], lastActivityAt: new Date(epoch).toISOString() };
  const run = runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs),
    readLedgerLines: () => [],
    checkFreshness: () => isStale ? stale : { stale: false },
    checkStop: () => done ? "test done" : undefined,
    checkPause: () => pause,
    refreshMerged: () => () => built,
    // As in production, the build is a child process the successor adopts, so the decided restart prepares its exit at once.
    runOne: (_id, options) => {
      const settled = new Promise<RunResult>((resolve) => { finish = resolve; });
      options!.onChild!({ started: true, runId: "A-run", dir: "/runs/A-run", pid: process.pid, settled,
        abort: async () => { throw new Error("a restart never aborts a child"); } });
      return settled;
    },
    handoff: {
      enabled: () => true,
      begin: async (sha: string): Promise<HandoffAttempt> => {
        standbys.push(`begin ${sha.slice(0, 1)}`);
        return { runId: "STANDBY", pid: 1, slot: { dir: "/slot", sha }, ready: async () => false, yieldTo: () => {},
          abort: (criterion) => { standbys.push(criterion); } };
      },
    },
    sweep: async (gate?: ReviewAdmissionGate) => {
      const ledgerPath = writeLedger([{ ts: new Date(epoch).toISOString(), run_id: "REVIEW", task_id: "W1-T1", step: "review.posted",
        pr_url: "url/1", head_sha: "head-1", capped: false, plan_only: false }]).path;
      await runSweep([ready], { arm: (pr) => { armed.push(pr.prNumber); return "armed"; }, close: () => {}, dispatchFix: () => {},
        escalate: () => {}, ledgerPath, runId: "t18714", now: () => nowMs, continueReviewAdmissions: gate });
    },
    sleep: () => new Promise<void>((resolve) => { sleeps.push(resolve); }),
    log: (step, extra = {}) => {
      steps.push({ step, extra });
      if (step === "daemon.freshness_decision" && extra.action === "restart") pause = pauseDetail;
    },
  } as DaemonDeps, { freshnessMinLifetimeMs: 0, laneCount: 1, pollIntervalMs: 1_000, sweepRetriggerIntervalMs: 100 * windowMs });
  const tick = async (advanceMs = 1_000): Promise<void> => {
    nowMs += advanceMs;
    for (const wake of sleeps.splice(0)) wake();
    for (let i = 0; i < 60; i++) await flush();
  };
  const finishBuild = () => { built = true; finish({ taskId: "A", runId: "A-run", merged: true, verdict: "merged", costUsd: 0 } as RunResult); };
  t.after(async () => {
    done = true;
    finishBuild();
    for (let i = 0; i < 20; i++) await tick();
    await run;
    await drainDetachedSweepActions();
  });
  for (let i = 0; i < 3; i++) await tick();
  armed.length = 0;
  isStale = true;
  await tick();
  await tick(windowMs + 1);
  assert.ok(steps.some(({ step, extra }) => step === "daemon.freshness_decision" && extra.action === "restart"), "precondition: the restart is decided");
  return { run, tick, steps, armed, standbys, finishBuild, pause: (detail: string | undefined) => { pause = detail; } };
}

const settledEarly = (steps: Array<{ step: string; extra: Record<string, unknown> }>) =>
  steps.filter(({ step, extra }) => step === "daemon.sweep.settled" && extra.ended_early === true).length;

test("W1-T18714 criterion 1: a sweep in a container restart's wait merges a passed pull request after the daemon's own restart was outranked", async (t) => {
  const h = await decided(t, RECYCLE);
  h.finishBuild();
  for (let i = 0; i < 4; i++) await h.tick();
  assert.ok(h.steps.some(({ step }) => step === "daemon.pause"), "precondition: the pause outranked the restart");
  assert.ok(h.armed.includes(1), "the passed pull request is merged while the recycle waits");
  assert.equal(settledEarly(h.steps), 0, "no sweep of the wait ends early");
});

test("W1-T18714 criterion 2: the restart is decided anew once the pause lifts, with its own drain and its own standby", async (t) => {
  const h = await decided(t, OPERATOR);
  h.finishBuild();
  for (let i = 0; i < 4; i++) await h.tick();
  assert.deepEqual(h.standbys, ["begin b", "restart_withdrawn"], "the standby of the outranked restart is ended");
  h.pause(undefined);
  for (let i = 0; i < 6; i++) await h.tick(windowMs + 1);
  assert.equal((await h.run).stopReason, "stale", "the daemon restarts onto the new code");
  assert.deepEqual(h.standbys, ["begin b", "restart_withdrawn", "begin b"], "the new decision starts its own standby");
});

test("W1-T18714 criterion 3: invariant:a-decided-restart-still-ends-a-sweep-early", async (t) => {
  const h = await decided(t);
  h.finishBuild();
  for (let i = 0; i < 4; i++) await h.tick();
  assert.equal((await h.run).stopReason, "stale", "with no pause the restart goes ahead");
  assert.deepEqual(h.armed, [], "and no pull request is acted on after the decision");
});

test("W1-T18714 criterion 4: invariant:an-operators-pause-still-merges-nothing", async (t) => {
  const h = await decided(t, OPERATOR);
  h.finishBuild();
  for (let i = 0; i < 4; i++) await h.tick();
  assert.ok(h.steps.some(({ step }) => step === "daemon.pause"), "precondition: the operator's pause is held");
  assert.deepEqual(h.armed, []);
});
