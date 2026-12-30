/**
 * W1-T18477 — A POSTED PASS IS MERGED WHILE A RESTART IS ONLY LIKELY.
 *
 * 2026-12-23, core's first 41 minutes with the posted-pass lane (W1-T18328): 10 of the 11 passes that reached it were
 * dropped as `restart_latch` and none was merged by it, though every freshness decision said "defer" and the ordinary
 * passes merged 8 pull requests. The lane read "a restart is likely" as "a restart is latched".
 *
 * The real daemon runs one build lane under a fake clock. The score limit is 18: a tree stale for 30 minutes scores 10
 * (likely, not decided), one stale for 120 minutes is decided at once.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";

import { runDaemon, type DaemonDeps, type LightPassScope, type SignalDrain } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { drainDetachedSweepActions } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MINUTE = 60_000;
const EARLY = "1".repeat(40);
const LATER = "2".repeat(40);

type RunResult = Awaited<ReturnType<DaemonDeps["runOne"]>>;

/** Run `body` while a build runs in a daemon whose tree goes stale one minute in. `leftover` waits in the file at boot. */
async function withStaleDaemon(
  t: TestContext, staleMinutes: number, leftover: string[],
  body: (h: { post: (head: string) => Promise<void>; signal: SignalDrain; merged: string[]; decided: unknown[]; step: (name: string) => Array<Record<string, unknown>> }) => Promise<void>,
): Promise<void> {
  const planPath = join(ownedFixtureDir(t, "t18477").dir, "tasks.yaml");
  writeFileSync(planPath, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/a.ts]\n");
  const start = Date.now();
  let nowMs = start;
  t.mock.method(Date, "now", () => nowMs);
  const rows: Array<Record<string, unknown>> = [];
  const merged: string[] = [];
  const decided: unknown[] = [];
  let signal: SignalDrain = async () => {};
  let finish: (result: RunResult) => void = () => {};
  let started = false;
  let done = false;
  let isStale = false;
  let sleeps: Array<() => void> = [];
  let onPass: (head: string) => void = () => {};
  const sleep = async (): Promise<void> => { if (done) await flush(); else await new Promise<void>((resolve) => sleeps.push(resolve)); };
  const tick = async (): Promise<void> => {
    const due = sleeps;
    sleeps = [];
    for (const wake of due) wake();
    for (let i = 0; i < 50; i++) await flush();
  };
  const daemon = runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs),
    readLedgerLines: () => [],
    refreshMerged: () => () => done,
    checkFreshness: () => isStale ? { stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40), staleSinceMs: start - staleMinutes * MINUTE,
      changes: [{ sha: "b".repeat(40), subject: "fix: update worker", files: ["src/lib/worker.ts"] }] } : { stale: false },
    log: (step, extra = {}) => { rows.push({ step, ...extra }); },
    runOne: () => { started = true; return new Promise<RunResult>((resolve) => { finish = resolve; }); },
    sleep, sleepUntilSweepWake: async () => { await sleep(); return "timeout"; },
    sweepLight: async (scope?: LightPassScope) => {
      if (scope?.scope !== "posted-pass") return;
      merged.push(scope.postedHead!);
      decided.push(scope.admit?.decided);
    },
    registerSignalDrain: (drain) => { signal = drain; return () => {}; },
    watchPostedPasses: (listener) => { onPass = listener; for (const head of leftover) listener(head); return () => {}; },
  } as DaemonDeps, { freshnessMinLifetimeMs: 0, laneCount: 1, max: 1, sweepWallClockBoundMs: 10 * MINUTE, sweepRetriggerIntervalMs: MINUTE,
    freshnessStalenessHorizonMs: 60 * MINUTE, freshnessMaxDrainWaitMs: 30 * MINUTE });
  try {
    for (let i = 0; i < 20 && !started; i++) await tick();
    assert.ok(started, "precondition: the build started");
    nowMs = start + MINUTE;
    isStale = true;
    await tick();
    await tick();
    await body({ merged, decided, signal, step: (name) => rows.filter((row) => row.step === name),
      post: async (head) => { onPass(head); for (let i = 0; i < 50; i++) await flush(); } });
  } finally {
    done = true;
    finish({ taskId: "A", runId: "A-run", merged: true, verdict: "merged", costUsd: 0 } as RunResult);
    for (const wake of sleeps) wake();
    await daemon;
    await drainDetachedSweepActions();
    t.mock.restoreAll();
  }
}

test("W1-T18477 criterion 1: a pass reported while a restart is only likely is merged at once", async (t) => {
  await withStaleDaemon(t, 30, [], async (h) => {
    const decision = h.step("daemon.freshness_decision").at(-1);
    assert.equal(decision?.action, "defer", "precondition: no restart is decided");
    assert.ok(Number(decision?.pressure) >= 9, `precondition: a restart is likely, at half the score limit: ${JSON.stringify(decision)}`);
    await h.post(LATER);
    assert.deepEqual(h.merged, [LATER]);
    assert.deepEqual(h.step("daemon.sweep_light.held").filter((row) => row.phase === "posted-pass"), []);
  });
});

test("W1-T20051: a pass reported while a decided restart waits for a build is merged at once, and starts no judge's question", async (t) => {
  await withStaleDaemon(t, 120, [], async (h) => {
    assert.equal(h.step("daemon.freshness_decision").at(-1)?.action, "restart", "precondition: the restart is decided");
    await h.post(LATER);
    assert.deepEqual(h.merged, [LATER]);
    assert.deepEqual(h.decided, [true], "the pass knows that the restart is decided");
    assert.deepEqual(h.step("daemon.sweep_light.held").filter((row) => row.phase === "posted-pass"), []);
  });
});

test("W1-T20051: a pass reported after a signal to stop still starts no merge", async (t) => {
  await withStaleDaemon(t, 120, [], async (h) => {
    void h.signal("SIGTERM");
    await h.post(LATER);
    assert.deepEqual(h.merged, []);
    assert.deepEqual(h.step("daemon.sweep_light.held").filter((row) => row.phase === "posted-pass").map((row) => [row.head_sha, row.reason]),
      [[LATER, "restart_latch"]]);
  });
});

test("W1-T18477: a pass left in the file from before the boot is merged as the daemon starts", async (t) => {
  await withStaleDaemon(t, 30, [EARLY], async (h) => {
    assert.deepEqual(h.merged, [EARLY]);
  });
});
