// An idle restart closes no dispatch latch, so W1-T14824's ruling ("End it once the standby is ready") never reached it: it
// waited for a running pass up to the drain limit, then handed over to a standby that had long been ready.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { DaemonHandoff, HandoffAttempt, HandoffSlot } from "#src/lib/daemon-handoff.js";
import { runDaemon } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { drainDetachedSweepActions, drainInFlightReviews, inFlightReviewCount } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function pump() { for (let i = 0; i < 40; i++) await flush(); }

const limitMs = 1_000;

function standby(ready: () => Promise<boolean>): DaemonHandoff {
  const attempt: HandoffAttempt = { runId: "standby-1", pid: 4242, slot: { dir: "/slots/b", sha: "b".repeat(40) } as HandoffSlot,
    ready, yieldTo: () => {}, abort: () => {} };
  return { enabled: () => true, begin: async () => attempt };
}

/** An idle daemon (its one task is merged) that decides to restart while a full pass runs and does not end. */
async function idleRestart(t: TestContext, handoff?: DaemonHandoff) {
  assert.equal(inFlightReviewCount(), 0);
  const path = join(ownedFixtureDir(t, "idle-standby").dir, "tasks.yaml");
  writeFileSync(path, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/A.ts]\n");
  const epoch = Date.now();
  let nowMs = epoch;
  t.mock.method(Date, "now", () => nowMs);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pass = deferred<void>();
  const sleeps: Array<ReturnType<typeof deferred<void>>> = [];
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  let calls = 0, stale = false, finished = false;
  const material = { stale: true as const, oldSha: "a".repeat(40), newSha: "b".repeat(40), staleSinceMs: epoch - 7_200_000,
    changes: [{ sha: "b".repeat(40), subject: "fix: refresh worker", files: ["src/lib/worker.ts"] }] };
  const daemon = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs),
    refreshMerged: () => () => true,
    checkFreshness: () => stale ? material : { stale: false },
    checkStop: () => undefined,
    runOne: async () => { throw new Error("an idle daemon starts no build"); },
    log: (step, extra = {}) => rows.push({ step, extra }),
    sleep: () => { const wait = deferred<void>(); sleeps.push(wait); return wait.promise; },
    sweep: async () => { calls++; await pass.promise; },
    ...(handoff ? { handoff } : {}),
  }, { freshnessMinLifetimeMs: 0, laneCount: 1, sweepWallClockBoundMs: 10 * limitMs, sweepRetriggerIntervalMs: 20,
    freshnessMaxDrainWaitMs: limitMs });
  void daemon.then(() => { finished = true; });
  const wake = async () => { for (const wait of sleeps.splice(0)) wait.resolve(); await pump(); };
  t.after(async () => {
    pass.resolve(); stale = true;
    for (let i = 0; i < 5; i++) await wake();
    t.mock.timers.tick(1_000_000);
    await daemon;
    await drainInFlightReviews({ boundMs: 0 });
    await drainDetachedSweepActions({ boundMs: 0 });
    t.mock.restoreAll(); t.mock.timers.reset();
  });
  const advance = async (byMs: number) => { nowMs += byMs; t.mock.timers.tick(byMs); await pump(); t.mock.timers.tick(0); await pump(); };
  const row = (step: string) => rows.find((r) => r.step === step)?.extra;
  await pump();
  assert.equal(calls, 1, "a full pass is running");
  await advance(10);
  return { daemon, row, rows, advance, wake, finished: () => finished, passEnds: () => pass.resolve(),
    decide: async () => {
      stale = true;
      await wake(); await wake();
      assert.equal(row("daemon.freshness_decision")?.action, "restart", JSON.stringify(rows.map((r) => r.step)));
      assert.equal(row("daemon.freshness_drain.started"), undefined, "the exit is waiting for the pass, with no dispatch latch");
    } };
}

test("an idle restart stops waiting for a running pass once its standby is ready", async (t) => {
  const marker = deferred<boolean>();
  const h = await idleRestart(t, standby(() => marker.promise));
  await h.decide();
  await h.advance(50);
  assert.equal(h.finished(), false, "the standby is not ready yet, so the exit waits for the pass");
  marker.resolve(true);
  await h.advance(1);
  assert.equal(h.finished(), true, "the ready standby ends the wait, well before the 1,000 ms limit");
  assert.equal((await h.daemon).handedOff, true);
  assert.equal(h.row("daemon.freshness_pre_exit_pass_abandoned")?.ended_by, "standby_ready");
});

test("an idle restart without a ready standby waits for the running pass, up to its limit", async (t) => {
  for (const handoff of [standby(async () => false), undefined]) {
    await t.test(handoff ? "a standby that is not ready: the pass ends first" : "no hand-over: the limit ends the wait", async (tt) => {
      const h = await idleRestart(tt, handoff);
      await h.decide();
      await h.advance(limitMs - 1);
      assert.equal(h.finished(), false, "the exit still waits for the pass");
      if (handoff) { h.passEnds(); await h.advance(0); }
      else await h.advance(1);
      assert.equal(h.finished(), true);
      assert.equal((await h.daemon).handedOff, undefined);
      const abandoned = h.row("daemon.freshness_pre_exit_pass_abandoned");
      assert.equal(abandoned === undefined, handoff !== undefined, "only the limit gives up on the pass");
      assert.equal(abandoned?.ended_by, undefined);
    });
  }
});
