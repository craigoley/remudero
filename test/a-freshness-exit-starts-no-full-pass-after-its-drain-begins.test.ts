import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runDaemon } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { trackInFlightReview } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("test/a-freshness-exit-starts-no-full-pass-after-its-drain-begins.test.ts — W1-T13893 exit drain on 2026-11-20: no new full pass before freshness exit", async () => {
  const claims = deferred();
  const review = deferred();
  const drain = deferred();
  const steps: string[] = [];
  let paused = true;
  let requested = false;
  let sweepCalls = 0;
  let wakeAcknowledgements = 0;
  const now = new Date();
  void trackInFlightReview(review.promise, { taskId: "in-flight-review" });
  const daemon = runDaemon(loadPlanFromYaml("[]\n", "freshness exit fixture"), {
    ...hostIndependentDaemonDeps(),
    now: () => now,
    claimSweepSettled: claims.promise,
    checkPause: () => paused ? "PAUSE requested: container recycle (deploy/recycle-container.sh)" : undefined,
    consumeRestartRequest: () => {
      if (requested) return null;
      requested = true;
      return { origin: "console", requestedAt: now.toISOString() };
    },
    refreshMerged: () => () => true,
    runOne: async () => assert.fail("the fixture cannot dispatch"),
    sweep: () => { sweepCalls++; },
    sleepUntilSweepWake: async () => { paused = false; return "timeout"; },
    sleep: async () => { await flush(); },
    acknowledgeSweepWake: () => { wakeAcknowledgements++; },
    log: (step, extra) => {
      steps.push(step);
      if (step === "daemon.freshness_drain.started" && extra?.started_at === "exit") drain.resolve();
    },
  }, { freshnessMaxDrainWaitMs: 0 });

  try {
    await Promise.race([drain.promise, daemon]);
    assert.ok(steps.includes("daemon.freshness_pre_exit_pass_abandoned"), "the exit hit its wait limit on the queued pass");
    const drainStart = steps.indexOf("daemon.freshness_drain.started");
    assert.ok(drainStart >= 0, "the in-flight review keeps the exit drain open");
    claims.resolve();
    await flush();
    review.resolve();
    assert.equal((await daemon).stopReason, "stale");
    const exit = steps.indexOf("daemon.freshness_exit");
    assert.ok(exit > drainStart, "the daemon recorded its freshness exit after the drain began");
    assert.deepEqual(steps.slice(drainStart, exit).filter((step) => step === "daemon.sweep.started"), [],
      "no daemon.sweep.started row between drain start and freshness exit");
    assert.equal(sweepCalls, 0, "the queued sweep never entered the reconciler");
    assert.equal(wakeAcknowledgements, 0, "the queued sweep leaves the event wake for the successor");
  } finally {
    claims.resolve();
    review.resolve();
    await daemon;
  }
});
