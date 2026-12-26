import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { runDaemon, type DaemonDeps, type DaemonFreshness, type RestartAdmission } from "#src/lib/daemon.js";
import { OVERDUE_RESTART_LIMIT_MS } from "#src/lib/overdue-restart-hold.js";
import { loadPlan } from "#src/lib/plan.js";
import { reviewClaimHeartbeats } from "#src/lib/review.js";
import { trackInFlightReview } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// W1-T18808 — MEASURED 2026-12-24 23:53Z..00:14Z: a product's daemon held a green PR's first review 22 times as "restart
// likely" while one build and one review put the due restart off.

const MINUTE = 60_000;
const DRAIN_MS = 30 * MINUTE;
const LIFETIME_MS = 60 * MINUTE;
const QUIET_MS = 10 * MINUTE;
const LENGTH_MS = 40 * MINUTE;
const HEAD = "c".repeat(40);

/** Reviews and fix rounds on record that each took longer than the drain waits. */
function longWork(nowMs: number): string[] {
  const row = (atMs: number, step: string, extra: Record<string, unknown>) => JSON.stringify({ ts: new Date(atMs).toISOString(), step, ...extra });
  return Array.from({ length: 3 }, (_, i) => [
    row(nowMs - LENGTH_MS - MINUTE - i, "sweep.review_started", { pr_number: 900 + i }),
    row(nowMs - MINUTE - i, "review.posted", { pr_url: `https://github.com/acme/remudero/pull/${900 + i}` }),
    row(nowMs - 2 * MINUTE - i, "fix.dispatch", { round_id: `r${i}`, elapsed_ms: LENGTH_MS - MINUTE }),
    row(nowMs - MINUTE - i, "fix.done", { round_id: `r${i}` }),
  ]).flat();
}

/** One build and one review run, and the tree is behind. The test moves the clock and the standby switch. */
async function busyDaemon(standby: () => boolean) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}restart-put-off-`));
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "- id: T0\n  title: T0\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/a.ts]\n");
  let nowMs = Date.now();
  const lines = longWork(nowMs);
  const beat = () => lines.push(JSON.stringify({ ts: new Date(nowMs).toISOString(), step: "review.heartbeat", run_id: "R1", head_sha: HEAD, pr_number: 7, phase: "judge" }));
  const rows: Array<Record<string, unknown>> = [];
  const admits: RestartAdmission[] = [];
  const sleeps: Array<() => void> = [];
  let freshness: DaemonFreshness = { stale: false };
  let stop = false;
  let ended = false;
  let endBuild: (() => void) | undefined;
  let endReview = (): void => {};
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => (stop ? "the test is over" : undefined),
    checkFreshness: () => freshness,
    now: () => new Date(nowMs),
    sleep: () => (stop ? Promise.resolve() : new Promise<void>((wake) => sleeps.push(wake))),
    handoff: { enabled: standby, headroom: () => ({ ok: false, reason: "no standby here" }) } as unknown as DaemonDeps["handoff"],
    runInstall: () => {},
    readLedgerLines: () => lines,
    readReviewHeartbeats: async () => reviewClaimHeartbeats(lines.map((line) => JSON.parse(line) as Record<string, unknown>), nowMs),
    sweep: async () => {},
    sweepLight: async (scope) => { if (scope?.admit) admits.push(scope.admit); },
    log: (step, extra) => { rows.push({ step, ...extra }); },
    runOne: (id) => new Promise((done) => {
      endBuild = () => done({ taskId: id, runId: id, merged: false, verdict: "handed_off", costUsd: 0 });
    }),
  };
  void trackInFlightReview(new Promise<void>((done) => { endReview = done; }), { prNumber: 7, headSha: HEAD, admittedAtMs: nowMs });
  const run = runDaemon(loadPlan(path), deps, { laneCount: 1, pollIntervalMs: 10, freshnessMaxDrainWaitMs: DRAIN_MS,
    freshnessMinLifetimeMs: LIFETIME_MS, freshnessQuietWindowMs: QUIET_MS });
  void run.then(() => { ended = true; });
  const settle = async () => { for (let n = 0; n < 20; n++) await flush(); };
  const tick = async (elapsedMs = 0) => { nowMs += elapsedMs; beat(); await settle(); for (const wake of sleeps.splice(0)) wake(); await settle(); };
  await settle();
  freshness = { stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40), changes: Array.from({ length: 40 },
    (_, n) => ({ sha: n.toString(16).padStart(40, "b"), subject: "advance", files: [`src/lib/module-${n}.ts`] })) };
  await tick(LIFETIME_MS);
  await tick();
  return {
    tick, ask: (kind: Parameters<RestartAdmission>[0]) => admits.at(-1)!(kind, "light"),
    newest: (step: string) => rows.filter((row) => row.step === step).at(-1),
    cleanup: async () => {
      stop = true;
      endReview();
      for (let n = 0; n < 50 && !ended; n++) { endBuild?.(); for (const wake of sleeps.splice(0)) wake(); await settle(); }
      await run;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("W1-T18808 criterion 1: a long review starts while running work puts off a due restart and is held again once it is overdue", async () => {
  const d = await busyDaemon(() => false);
  try {
    assert.equal(d.ask("review"), false, "the commits still settle, so more than running work holds the restart");
    assert.equal(d.newest("daemon.admission_held")?.reason, "restart likely");
    assert.equal(d.newest("daemon.admission_held")?.measured_length_ms, LENGTH_MS);
    await d.tick(QUIET_MS);
    await d.tick();
    assert.equal(d.newest("daemon.freshness_decision")?.action, "defer");
    assert.equal(d.ask("review"), true);
    assert.equal(d.ask("plan-review"), true);
    await d.tick(OVERDUE_RESTART_LIMIT_MS);
    await d.tick();
    assert.equal(d.ask("review"), false, "the overdue restart gets its moment");
    assert.equal(d.ask("plan-review"), false);
    assert.ok(d.newest("daemon.overdue_restart.hold_started"));
  } finally { await d.cleanup(); }
});

test("W1-T18808 criterion 2: invariant:other-holds-stay - a fix round and a daemon with a standby are held as before", async () => {
  let standby = false;
  const d = await busyDaemon(() => standby);
  try {
    await d.tick(QUIET_MS);
    await d.tick();
    assert.equal(d.ask("review"), true);
    assert.equal(d.ask("fix-dispatch"), false, "nothing would hold a fix round later");
    assert.equal(d.newest("daemon.admission_held")?.reason, "restart likely");
    standby = true;
    assert.equal(d.ask("review"), false, "a hand-over can be decided while reviews run");
    assert.equal(d.ask("plan-review"), false);
    standby = false;
    assert.equal(d.ask("review"), true);
  } finally { await d.cleanup(); }
});
