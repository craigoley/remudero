/**
 * W1-T18104 — THE DAEMON'S HEARTBEAT STARTS ITS HELPERS AND WAITS FOR NONE.
 * 2026-12-23: core's `daemon.alive` fell silent for 1,182 s while its event loop ran, because one tick awaited one helper.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { buildDoctorReport, judgeTickStep, type DoctorInputs } from "#src/lib/doctor.js";
import { loadPlan } from "#src/lib/plan.js";
import { decideProgressWatchdog, PROGRESS_WATCHDOG_READ_STEPS, RESTART_IN_PLACE_ACTION } from "#src/lib/progress-watchdog.js";
import { createTickSteps, stuckTickStep, TICK_STEP_SETTLED, TICK_STEP_SLOW } from "#src/lib/tick-steps.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Row = { step: string; extra?: Record<string, unknown> };
const START = Date.parse("2026-12-23T01:00:00.000Z");
const MIN = 60_000;
const never = (): Promise<never> => new Promise<never>(() => {});

/** One lane held in flight; each `tick()` moves the clock one interval and lets one heartbeat run. */
async function harness(over: (h: { inLane: () => boolean; rows: Row[] }) => Partial<DaemonDeps>, max = 1) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}tick-steps-`));
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n" +
    "  status: queued\n  files: [src/A.ts]\n");
  const plan = loadPlan(path);
  const rows: Row[] = [];
  const sleeps: Array<() => void> = [];
  let nowMs = START, stop = false, inLane = false, complete = false;
  let endLane!: () => void;
  const lane = new Promise<void>((resolve) => { endLane = resolve; });
  let laneStarted!: () => void;
  const started = new Promise<void>((resolve) => { laneStarted = resolve; });
  const merged = new Set<string>();
  const run = runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs),
    refreshMerged: () => (id) => merged.has(id),
    checkStop: () => stop ? "fixture cleanup" : undefined,
    sleep: () => stop ? Promise.resolve() : new Promise<void>((resolve) => sleeps.push(resolve)),
    sweepLight: async () => { rows.push({ step: "test.light_pass" }); },
    log: (step, extra) => rows.push({ step, extra }),
    runOne: async (id) => {
      inLane = true;
      laneStarted();
      await lane;
      inLane = false;
      merged.add(id);
      return { taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 };
    },
    ...over({ inLane: () => inLane, rows }),
  }, { freshnessMinLifetimeMs: 0, laneCount: 1, pollIntervalMs: MIN, max });
  void run.then(() => { complete = true; }, () => { complete = true; });
  await started;
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await flush(); };
  return {
    plan, rows, run, settle,
    count: (step: string) => rows.filter((row) => row.step === step).length,
    tick: async () => { await settle(); nowMs += MIN; for (const wake of sleeps.splice(0)) wake(); await settle(); },
    endLane: () => endLane(),
    cleanup: async () => {
      stop = true;
      endLane();
      for (let i = 0; i < 200 && !complete; i++) { for (const wake of sleeps.splice(0)) wake(); await flush(); }
      assert.ok(complete, "the fixture daemon ended");
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("W1-T18104: the heartbeat and the light pass go on while the freshness read hangs", async () => {
  let reads = 0;
  const h = await harness(({ inLane }) => ({ checkFreshness: () => inLane() ? (reads++, never()) : { stale: false } }));
  try {
    for (let i = 0; i < 5; i++) await h.tick();
    assert.ok(h.count("daemon.alive") >= 5, `each tick beats (${h.count("daemon.alive")})`);
    assert.ok(h.count("test.light_pass") >= 4, `each tick still runs its light pass (${h.count("test.light_pass")})`);
    assert.equal(reads, 1, "a tick that finds the read running starts no second one");
    const slow = h.rows.filter((row) => row.step === TICK_STEP_SLOW);
    assert.ok(slow.length >= 3, "the running step is named once an interval");
    assert.equal(slow.at(-1)!.extra!.tick_step, "dispatch");
    assert.equal(slow.at(-1)!.extra!.stage, "freshness_read");
    assert.ok(Number(slow.at(-1)!.extra!.age_ms) >= 3 * MIN);
  } finally { await h.cleanup(); }
});

test("W1-T18104: a hung review-tree sweep, usage read or disk alarm holds no heartbeat", async () => {
  const h = await harness(({ inLane }) => ({
    sweepStrandedReviewWorktrees: () => never(),
    readUsage: () => inLane() ? never() : Promise.resolve(undefined),
    readDiskHeadroom: () => ({ freeBytes: 1, verdict: "FAIL" }),
    onDiskHeadroomBreach: () => never(),
  }) as Partial<DaemonDeps>);
  try {
    for (let i = 0; i < 12; i++) await h.tick();
    assert.ok(h.count("daemon.alive") >= 12, `each tick beats (${h.count("daemon.alive")})`);
    const named = new Set(h.rows.filter((row) => row.step === TICK_STEP_SLOW).map((row) => row.extra!.tick_step));
    assert.deepEqual([...named].sort(), ["disk_alarm", "review_worktree_sweep", "usage_read"]);
  } finally { await h.cleanup(); }
});

test("W1-T18104: a freshness answer that lands after the dispatch is read again and still restarts the daemon", async () => {
  const stale = { stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40) } as const;
  let answer!: (value: typeof stale) => void;
  let laneReads = 0, readsAfter = 0, ended = false;
  const h = await harness(({ inLane }) => ({ checkFreshness: () => {
    if (inLane()) { laneReads++; return new Promise((resolve) => { answer = resolve; }); }
    if (!ended) return { stale: false };
    readsAfter++;
    return stale;
  } }), 5);
  try {
    await h.tick();
    assert.equal(laneReads, 1);
    ended = true;
    h.endLane();
    await h.settle();
    answer(stale);
    let done = false;
    void h.run.then(() => { done = true; });
    for (let i = 0; i < 10 && !done; i++) await h.tick();
    assert.ok(readsAfter >= 1, "the main loop read freshness itself");
    assert.ok(h.count("daemon_selfrestart_for_freshness") + h.count("daemon.freshness_exit") >= 1,
      `the restart was decided (${[...new Set(h.rows.map((row) => row.step))].join(",")})`);
  } finally { await h.cleanup(); }
});

test("W1-T18104: a plan change whose read lands after the dispatch is loaded by the next cycle", async () => {
  let release!: (value: { stale: false }) => void;
  let ended = false, reloads = 0;
  let fresh: ReturnType<typeof loadPlan> | null = null;
  const h = await harness(({ inLane }) => ({
    checkFreshness: () => inLane() ? new Promise<{ stale: false }>((resolve) => { release = resolve; }) : { stale: false },
    reloadPlan: async () => { if (ended) reloads++; const next = ended ? fresh : null; if (next) fresh = null; return next; },
  }), 5);
  try {
    fresh = h.plan;
    await h.tick();
    ended = true;
    h.endLane();
    await h.settle();
    release({ stale: false });
    for (let i = 0; i < 4; i++) await h.tick();
    assert.ok(reloads >= 1, "the next cycle asked for the plan");
    assert.equal(h.count("daemon.plan_reloaded"), 1, "the change was loaded once and not lost");
  } finally { await h.cleanup(); }
});

test("W1-T18104: a requested restart is answered while the dispatch step hangs", async () => {
  let request: { origin: string; requestedAt: string } | undefined;
  const h = await harness(({ inLane }) => ({
    checkFreshness: () => inLane() ? never() : { stale: false },
    consumeRestartRequest: () => { const taken = request; request = undefined; return taken; },
  }) as Partial<DaemonDeps>);
  try {
    await h.tick();
    request = { origin: "progress-watchdog", requestedAt: new Date(START + 2 * MIN).toISOString() };
    await h.tick();
    const consumed = h.rows.find((row) => row.step === "daemon.restart_request_consumed");
    assert.equal(consumed?.extra?.at, "dispatch_tick");
  } finally { await h.cleanup(); }
});

test("W1-T18104: a step that fails is named, and a new owner never waits for the last one's step", async () => {
  let nowMs = 0;
  const rows: Row[] = [];
  const steps = createTickSteps({ now: () => nowMs }, MIN, () => "dispatch", (step, extra) => rows.push({ step, extra }));
  let fail!: (error: Error) => void;
  const first = steps.start("dispatch", "one", (stage) => { stage("plan_reload"); return new Promise((_, reject) => { fail = reject; }); });
  assert.equal(steps.start("dispatch", "one", () => {}), undefined);
  nowMs = MIN;
  steps.report();
  steps.report();
  assert.equal(rows.filter((row) => row.step === TICK_STEP_SLOW).length, 1, "one row an interval");
  fail(new Error("boom"));
  await first;
  assert.deepEqual(rows.slice(1), [
    { step: "daemon.in_flight_ticker.failed", extra: { phase: "dispatch", surface: "dispatch", error: "boom" } },
    { step: TICK_STEP_SETTLED, extra: { phase: "dispatch", tick_step: "dispatch", took_ms: MIN, error: "boom" } },
  ]);
  let endOld!: () => void;
  const old = steps.start("dispatch", "two", () => new Promise<void>((resolve) => { endOld = resolve; }));
  assert.ok(steps.start("dispatch", "three", () => never()), "the next dispatch starts its own");
  endOld();
  await old;
  assert.equal(steps.start("dispatch", "three", () => {}), undefined, "the old step's end does not free the new one's name");
});

const HOST = "core", PID = 4_118_104;
const iso = (ms: number): string => new Date(ms).toISOString();
const row = (ms: number, step: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ ts: iso(ms), step, run_id: "DAEMON-1", actor_pid: PID, host: HOST, ...extra });

/** A daemon whose light passes keep writing progress while its dispatch step has run for `ageMin`. */
function hungRows(ageMin: number, now: number, name = "dispatch"): Array<Record<string, unknown>> {
  return [row(now - 90 * MIN, "daemon.paths"), row(now - 90 * MIN + 1, "daemon.boot"),
    row(now - 2 * MIN, "daemon.pulse"), row(now - MIN, "sweep.pass", { enumerated: 9, surface: "full" }),
    row(now - MIN / 2, TICK_STEP_SLOW, { tick_step: name, stage: "freshness_read", age_ms: ageMin * MIN })];
}

test("W1-T18104: the watchdog catches a hung dispatch step although progress rows keep landing", () => {
  const now = START;
  const decide = (rows: Array<Record<string, unknown>>) => decideProgressWatchdog({ rows, nowMs: now, openPrCount: 9, revivalLog: "" });
  assert.ok([TICK_STEP_SLOW, TICK_STEP_SETTLED].every((step) => PROGRESS_WATCHDOG_READ_STEPS.includes(step)), "the verb reads the rows");
  assert.equal(decide(hungRows(10, now)).state, "PROGRESSING");
  assert.deepEqual([decide(hungRows(20, now)).state, decide(hungRows(20, now)).action], ["STALLED", "capture-diagnostics"]);
  const hung = decide(hungRows(31, now));
  assert.deepEqual([hung.state, hung.action], ["STALLED", RESTART_IN_PLACE_ACTION]);
  assert.match(hung.reason, /freshness_read/);
  const inPass = decide([...hungRows(31, now), row(now - 5 * MIN, "daemon.sweep.started", { bound_ms: 60 * MIN })]);
  assert.equal(inPass.action, "capture-diagnostics", "a full pass in flight is not cut short");
  assert.equal(decide([...hungRows(31, now), row(now, TICK_STEP_SETTLED, { tick_step: "dispatch" })]).state, "PROGRESSING");
  assert.equal(decide([...hungRows(31, now), row(now, "daemon.boot")]).action, "none", "a new boot has no hung step");
});

test("W1-T18104: any other hung helper gets diagnostics and never a restart", () => {
  const decide = (rows: Array<Record<string, unknown>>) => decideProgressWatchdog({ rows, nowMs: START, openPrCount: 9, revivalLog: "" });
  for (const name of ["usage_read", "review_worktree_sweep", "disk_alarm"]) {
    assert.equal(decide(hungRows(10, START, name)).action, "none");
    for (const ageMin of [20, 31, 600]) {
      const said = decide(hungRows(ageMin, START, name));
      assert.deepEqual([said.state, said.action], ["STALLED", "capture-diagnostics"], `${name} at ${ageMin} min`);
      assert.match(said.reason, new RegExp(name));
    }
    const both = decide([...hungRows(600, START, name), ...hungRows(31, START).slice(-1)]);
    assert.equal(both.action, RESTART_IN_PLACE_ACTION, "an older helper does not hide a hung dispatch step");
  }
});

test("W1-T18104: rmd doctor names a helper that is still running", () => {
  const rows = hungRows(20, START);
  const stuck = stuckTickStep(rows, START, 10 * MIN);
  assert.deepEqual(stuck, { name: "dispatch", stage: "freshness_read", ageMs: 20 * MIN, reportedMs: START - MIN / 2 });
  assert.equal(stuckTickStep(rows, START + 11 * MIN, 10 * MIN), undefined, "an old report is not evidence");
  assert.equal(judgeTickStep(stuck).verdict, "WARN");
  assert.equal(judgeTickStep(undefined).verdict, "OK");
  const report = buildDoctorReport({ ledgerLines: rows, nowMs: START, candidateCount: 0, totalLocks: 0, deadLocks: [], gitLocks: [],
    workerCount: 0, runningNodeVersion: "24.0.0", mem: { availableBytes: 1, totalBytes: 1, swapTotalBytes: 1 } } satisfies DoctorInputs);
  assert.match(report.checks.find((check) => check.name === "tick-step")!.measured, /dispatch \(freshness_read\) running for 1200 s/);
});
