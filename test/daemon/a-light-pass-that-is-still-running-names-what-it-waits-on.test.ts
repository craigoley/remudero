/**
 * W1-T17033 — A LIGHT PASS THAT IS STILL RUNNING NAMES THE PULL REQUEST AND THE STEP IT WAITS ON.
 *
 * Two light passes that never settled held both of the daemon's light-pass slots (W1-T17016), and every
 * `daemon.sweep_light.held` row named only their launchers. A held row now names, for each running pass, its launcher,
 * its age, the newest step it entered with that step's pull request, and every pull request it still waits on. The
 * naming is evidence only: the slots, the passes started and held, and each pull request's outcome are unchanged.
 *
 * The daemon tests run the real daemon and review clock with a light pass supplied by the test; the light-pass tests
 * drive the real `buildSweepLightHook` through its io ports, as W1-T12267's suite does. The daemon hands a pass its
 * progress callback as a context (`withLightPassProgress`), never an argument, because its production wiring wraps the
 * hook in the retirement guard, which forwards the scope alone; one test drives the hook through that guard.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import {
  INTERPHASE_REVIEW_CLOCK_STOP_BOUND_MS as BOUND_MS, LIGHT_PASS_WAITS_NAMED, LightPassWaits, runDaemon,
  startInterphaseReviewClock, type DaemonDeps, type LightPassScope,
} from "#src/lib/daemon.js";
import { createDaemonRetirement } from "#src/cli/commands/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { currentLightPassProgress, withLightPassProgress, type LightPassProgress, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ghShim } from "#test/helpers/gh-shim.js";
// The run-task test seam, not a direct `src/run-task.ts` import: the reach ratchet caps direct importers.
import { buildSweepLightHook } from "#test/helpers/run-task-test.js";

type Row = { step: string; extra?: Record<string, unknown> };

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type Deferred<T = void> = { promise: Promise<T>; resolve: (value: T) => void };

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// ─────────────────────────────── the daemon's held rows ───────────────────────────────

/** A clock the test moves: the passes start at one time and the held row is written at a later one. */
function movableNow(startMs: number) {
  const clock = { ms: startMs };
  return { clock, now: () => new Date(clock.ms) };
}

/**
 * Fills the daemon's two light-pass slots the way the host did: a review clock on `deps` runs two passes that hang,
 * and its stop returns with both still running. Each pass first tells the daemon what it waits on, through the
 * progress callback the daemon runs it with. Returns the passes, to release.
 */
async function leaveTwoClockPassesRunning(t: TestContext, deps: DaemonDeps, says: Array<(progress?: LightPassProgress) => void>) {
  const hung: Deferred[] = [];
  let waiter: ((result: "wake" | "timeout") => void) | undefined;
  const saved = { sleepUntilSweepWake: deps.sleepUntilSweepWake, sweepLight: deps.sweepLight };
  const clock = startInterphaseReviewClock(Object.assign(deps, {
    sleepUntilSweepWake: () => new Promise<"wake" | "timeout">((resolve) => { waiter = resolve; }),
    sweepLight: () => {
      says[hung.length]?.(currentLightPassProgress());
      const pass = deferred();
      hung.push(pass);
      return pass.promise;
    },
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
  Object.assign(deps, saved);
  return hung;
}

/** Arms `deps` so the daemon's one lane stays in flight (the ticker's ground). */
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

function daemonDeps(rows: Row[], scopes: string[], counter: { sleeps: number }, now: () => Date): DaemonDeps {
  return {
    ...hostIndependentDaemonDeps(),
    now,
    refreshMerged: () => () => false,
    runOne: async (taskId: string) => ({ taskId, runId: `${taskId}-run`, merged: true, costUsd: 0, verdict: "merged" as const }),
    sleep: async () => { counter.sleeps++; await settle(); },
    sleepUntilSweepWake: async () => { counter.sleeps++; await settle(); return "timeout" as const; },
    sweepLight: async (scope?: LightPassScope) => { scopes.push(scope?.scope ?? "ordinary"); },
    log: (step: string, data?: Record<string, unknown>) => rows.push({ step, extra: data }),
  } satisfies DaemonDeps;
}

const heldFull = (row: Row) => row.step === "daemon.sweep_light.held" && row.extra?.reason === "passes_in_flight";

/** Two clock passes that hang on the named waits, then the daemon's ticker finding both slots full. */
async function twoStuckPasses(t: TestContext, says: Array<(progress?: LightPassProgress) => void>) {
  const rows: Row[] = [];
  const scopes: string[] = [];
  const counter = { sleeps: 0 };
  const { clock, now } = movableNow(Date.UTC(2026, 11, 18, 9, 0, 0));
  const deps = daemonDeps(rows, scopes, counter, now);
  const hung = await leaveTwoClockPassesRunning(t, deps, says);
  clock.ms += 90_000;
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}light-waits-`));
  let release = false;
  const { plan, lane } = holdLane(root, deps, () => release && counter.sleeps > 400);
  const run = runDaemon(plan, deps, LANE_HELD);
  return { rows, scopes, counter, hung, deps,
    async finish() {
      release = true;
      for (const pass of hung) pass.resolve();
      lane.resolve();
      await run;
      rmSync(root, { recursive: true, force: true });
    } };
}

test("W1-T17033 criterion 1: a held row lists each pass filling the slots with its launcher, age, pull request and step", async (t) => {
  const f = await twoStuckPasses(t, [
    (progress) => {
      progress?.({ step: "list_read" });
      progress?.({ prNumber: 501, step: "walk" });
      progress?.({ prNumber: 501, step: "arm_or_merge" });
    },
    (progress) => {
      progress?.({ prNumber: 502, step: "plan_merge_turn" });
      progress?.({ prNumber: 503, step: "walk" });
      progress?.({ prNumber: 503, step: "github_read" });
    },
  ]);
  try {
    while (f.counter.sleeps < 200) await settle();
    const held = f.rows.find((row) => heldFull(row) && row.extra?.phase === "dispatch");
    assert.ok(held, "the ticker wrote a held row naming the passes holding it");
    const extra = held.extra!;
    const running = extra.running as string[];
    assert.equal(running.length, 2, "the launchers are still listed as before");
    for (const launcher of running) assert.match(launcher, /^review_clock:/);
    assert.deepEqual(extra.passes, [
      { launcher: (extra.running as string[])[0], age_ms: 90_000, step: "arm_or_merge", pr_number: 501,
        unsettled: [{ pr_number: 501, step: "arm_or_merge" }] },
      { launcher: (extra.running as string[])[1], age_ms: 90_000, step: "github_read", pr_number: 503,
        unsettled: [{ pr_number: 502, step: "plan_merge_turn" }, { pr_number: 503, step: "github_read" }] },
    ], JSON.stringify(extra));
  } finally {
    await f.finish();
  }
});

test("W1-T17033 criterion 1: a pass waiting on more pull requests than the row names counts the rest", () => {
  const waits = new LightPassWaits();
  const prs = Array.from({ length: LIGHT_PASS_WAITS_NAMED + 3 }, (_, i) => 700 + i);
  for (const pr of prs) waits.report({ prNumber: pr, step: "walk" });
  waits.report({ prNumber: 700, step: "settled" });
  waits.report({ prNumber: 702, step: "arm_or_merge" });
  const row = waits.describe("ticker:dispatch", 1_000, 61_000);
  assert.equal(row.age_ms, 60_000);
  assert.equal(row.step, "arm_or_merge");
  assert.equal(row.pr_number, 702);
  const named = row.unsettled as Array<{ pr_number: number; step: string }>;
  assert.equal(named.length, LIGHT_PASS_WAITS_NAMED, "the row names a bounded number of pull requests");
  assert.equal(row.unsettled_more, prs.length - 1 - LIGHT_PASS_WAITS_NAMED, "and counts the rest, a settled one not among them");
  assert.ok(!named.some((entry) => entry.pr_number === 700), "a settled pull request is no longer waited on");
  assert.deepEqual(named[0], { pr_number: 701, step: "walk" }, "the longest unchanged wait comes first");
});

// ─────────────────────────────── the ticker's own pass ───────────────────────────────

test("W1-T17033 criterion 2: the row written while the ticker's own pass runs names that pass's pull request and step", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}light-waits-own-`));
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n" +
    "  status: queued\n  files: [src/A.ts]\n");
  const rows: Row[] = [];
  const sleeps: Deferred[] = [];
  const lane = deferred();
  const started = deferred();
  const { clock, now } = movableNow(Date.UTC(2026, 11, 18, 9, 0, 0));
  let stop = false;
  let complete = false;
  let passes = 0;
  const run = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    now,
    refreshMerged: () => () => false,
    checkStop: () => (stop ? "fixture cleanup" : undefined),
    sleep: () => {
      if (stop) return Promise.resolve();
      const sleep = deferred();
      sleeps.push(sleep);
      return sleep.promise;
    },
    sweepLight: () => {
      passes++;
      const progress = currentLightPassProgress();
      progress?.({ step: "list_read" });
      progress?.({ prNumber: 77, step: "walk" });
      progress?.({ prNumber: 77, step: "github_read" });
      return new Promise<void>(() => {});
    },
    log: (step, extra) => rows.push({ step, extra }),
    runOne: async (id) => {
      started.resolve();
      await lane.promise;
      return { taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 };
    },
  }, { freshnessMinLifetimeMs: 0, laneCount: 1, pollIntervalMs: 10, max: 1 });
  void run.then(() => { complete = true; });
  try {
    await started.promise;
    clock.ms += 45_000;
    for (let i = 0; i < 6; i++) { await settle(); sleeps.shift()?.resolve(); await settle(); await settle(); }
    assert.equal(passes, 1, "a tick that finds its own pass running starts no second one");
    const held = rows.find((row) => row.step === "daemon.sweep_light.held" && row.extra?.reason === "pass_in_flight");
    assert.ok(held, "the ticker held on its own pass");
    const ownPass = (held.extra!.passes as Array<Record<string, unknown>>)?.[0];
    assert.ok(ownPass, `the row names the running pass: ${JSON.stringify(held.extra)}`);
    assert.equal(ownPass.launcher, "ticker:dispatch");
    assert.ok(typeof ownPass.age_ms === "number" && ownPass.age_ms >= 0, JSON.stringify(ownPass));
    assert.equal(ownPass.step, "github_read");
    assert.equal(ownPass.pr_number, 77);
    assert.deepEqual(ownPass.unsettled, [{ pr_number: 77, step: "github_read" }]);
    assert.deepEqual(held.extra!.running, ["ticker:dispatch"]);
  } finally {
    stop = true;
    lane.resolve();
    for (let i = 0; i < 20 && !complete; i++) {
      for (const sleep of sleeps.splice(0)) sleep.resolve();
      await settle();
    }
    await run;
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T17033 criterion 1: a ticker held on its own pass still lists the clock pass filling the other slot", async (t) => {
  const f = await twoStuckPasses(t, [
    (progress) => {
      progress?.({ step: "list_read" });
      progress?.({ prNumber: 81, step: "walk" });
      progress?.({ prNumber: 81, step: "github_read" });
    },
    () => {},
  ]);
  const tickerPass = deferred();
  f.deps.sweepLight = () => {
    const progress = currentLightPassProgress();
    progress?.({ step: "list_read" });
    progress?.({ prNumber: 82, step: "walk" });
    progress?.({ prNumber: 82, step: "refill" });
    return tickerPass.promise;
  };
  f.hung[1].resolve();
  try {
    for (let i = 0; i < 30 && !f.rows.some((row) => row.step === "daemon.sweep_light.held" && row.extra?.reason === "pass_in_flight"); i++) {
      await settle();
    }
    const held = f.rows.find((row) => row.step === "daemon.sweep_light.held" && row.extra?.reason === "pass_in_flight");
    assert.ok(held, "the ticker records the hold on its own pass");
    assert.deepEqual(held.extra!.running, ["review_clock:interphase", "ticker:dispatch"]);
    assert.deepEqual(held.extra!.passes, [
      { launcher: "review_clock:interphase", age_ms: 90_000, step: "github_read", pr_number: 81,
        unsettled: [{ pr_number: 81, step: "github_read" }] },
      { launcher: "ticker:dispatch", age_ms: 0, step: "refill", pr_number: 82,
        unsettled: [{ pr_number: 82, step: "refill" }] },
    ]);
  } finally {
    tickerPass.resolve();
    await f.finish();
  }
});

// ─────────────────────────────── the real light-pass entry ───────────────────────────────

const NOW = Date.now();
const at = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

function planPr(prNumber: number): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headSha: `head-${prNumber}`, headRefName: `run-unfiled-${prNumber}`, lastActivityAt: at(60_000),
    reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    mergeState: "clean", isPlanFiling: true, changedFiles: [`plan/tasks.d/W1-T${prNumber}-a-task.yaml`],
  };
}

/** Ready plan PRs each held once at review, so one light pass takes every one of them in turn under its one claim. */
function hookFixture(prs: OpenPrView[], seams: {
  arm?: (pr: OpenPrView) => Promise<"direct-merged">;
  readLiveState?: SweepDeps["readLiveState"];
} = {}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}light-waits-hook-`));
  const shim = ghShim([{ when: "", stdout: "[]" }]);
  const keys = ["PATH", "RMD_GH_CACHE_HOME", "RMD_GH_TRANSPORT_FLOOR", "RMD_GH_SHARED_READ_GAP_MS"] as const;
  const oldEnv = keys.map((key) => [key, process.env[key]] as const);
  process.env.PATH = `${shim.dir}:${process.env.PATH}`;
  process.env.RMD_GH_CACHE_HOME = join(root, "gh-cache");
  process.env.RMD_GH_TRANSPORT_FLOOR = "advisory";
  process.env.RMD_GH_SHARED_READ_GAP_MS = "0";
  const rows: Array<Record<string, unknown>> = [
    ...prs.map((p) => ({ ts: at(120_000), step: "review.posted", task_id: p.taskId, pr_url: p.prUrl, head_sha: p.headSha,
      state: "success", capped: false, plan_only: true })),
    ...prs.map((p, i) => ({ ts: at(30 * 60_000 - i * 1000), run_id: "review-held", task_id: p.taskId,
      step: "automerge.plan_pr_held", pr_number: p.prNumber, pr_url: p.prUrl, head_sha: p.headSha,
      mergeable_state: "blocked", remedy: "retry-later" })),
  ];
  const merged: number[] = [];
  const effects: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "T17033", readLedger: () => rows,
    appendLine: (_path, row) => { rows.push({ ts: new Date().toISOString(), ...row }); },
    readLedgerUnion: () => ({ complete: true, lines: rows }),
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
    arm: async (p): Promise<"direct-merged"> => {
      merged.push(p.prNumber);
      return seams.arm ? seams.arm(p) : "direct-merged";
    },
    postReview: () => {}, close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => {},
    readMainTip: async () => "main-1",
    readLiveState: seams.readLiveState ?? ((p) => ({ ok: true, state: "OPEN", headSha: p.headSha })),
    rereadPrAtAct: async () => undefined,
    readActionsStatusSummary: async () => ({ components: [], incidents: [] }),
    readBranchProtectionStrict: async () => false,
    updateBranch: () => assert.fail("unexpected update-branch"),
  };
  const io: NonNullable<Parameters<typeof buildSweepLightHook>[12]> = {
    openPrViews: async () => prs,
    effects: () => effects,
    readCompare: async () => ({ ahead_by: 0, files: [] }),
  };
  const log = (step: string, extra: Record<string, unknown> = {}): void => {
    rows.push({ ts: new Date().toISOString(), run_id: "T17033", task_id: "SWEEP", step, ...extra });
  };
  const hook = buildSweepLightHook("o", "r", { root } as never, effects.ledgerPath, "T17033",
    { tasks: [], byId: new Map() } as never, log,
    undefined, undefined, undefined, undefined, undefined, io);
  return { rows, merged, hook,
    /** What each pull request's walk decided, in the fields a pass's progress could never have changed. */
    outcomes: () => rows.filter((r) => r.step === "sweep.disposed" && r.run_id === "T17033")
      .map((r) => ({ pr_number: r.pr_number, disposition: r.disposition, acted: r.acted, arm_outcome: r.arm_outcome,
        plan_merge_outcome: r.plan_merge_outcome }))
      .sort((a, b) => Number(a.pr_number) - Number(b.pr_number)),
    cleanup: () => {
      for (const [key, value] of oldEnv) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(shim.dir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    } };
}

/** Waits, in real time, until `waits` holds `pr` at `step`; fails naming what it holds instead. */
async function untilWaiting(waits: LightPassWaits, pr: number, step: string): Promise<void> {
  for (let i = 0; i < 1_000 && waits.unsettled.get(pr) !== step; i++) await sleep(5);
  assert.equal(waits.unsettled.get(pr), step, `pull request ${pr} at ${step}: ${JSON.stringify(waits.describe("t", 0, 0))}`);
}

test("W1-T17033 criterion 3: a pass whose GitHub read never settles is named with that read and its pull request", async () => {
  const live = deferred<{ ok: true; state: "OPEN"; headSha: string }>();
  const pr = planPr(1703301);
  const f = hookFixture([pr], { readLiveState: () => live.promise });
  const waits = new LightPassWaits();
  let pass: Promise<void> | undefined;
  try {
    // The daemon's production wiring: the retirement guard forwards the scope alone, and the progress still arrives.
    const retirement = createDaemonRetirement(() => {});
    const wired = retirement.refuse("sweep_light", (scope?: LightPassScope) => f.hook(retirement.lightPassScope(scope)));
    pass = withLightPassProgress(waits.report, () => wired(undefined)).then(() => {});
    await untilWaiting(waits, pr.prNumber, "github_read");
    const row = waits.describe("ticker:dispatch", 0, 1);
    assert.equal(row.step, "github_read");
    assert.equal(row.pr_number, pr.prNumber);
    assert.deepEqual(f.merged, [], "the merge waits on the read");
    live.resolve({ ok: true, state: "OPEN", headSha: pr.headSha });
    await pass;
    assert.deepEqual(f.merged, [pr.prNumber], "released, the pass goes on as before");
    assert.deepEqual(row.unsettled, [{ pr_number: pr.prNumber, step: "github_read" }]);
    assert.deepEqual([...waits.unsettled], [], "a settled pass waits on no pull request");
  } finally {
    // A failed assertion must not leave this pass holding the process-wide plan-merge claim for the next test.
    live.resolve({ ok: true, state: "OPEN", headSha: pr.headSha });
    await pass;
    f.cleanup();
  }
});

test("W1-T17033 criterion 3: a pass whose merge call never settles, and the plan PR waiting its turn behind it, are named", async () => {
  const merge = deferred<"direct-merged">();
  const first = planPr(1703311);
  const second = planPr(1703312);
  const f = hookFixture([first, second], { arm: (p) => p.prNumber === first.prNumber ? merge.promise : Promise.resolve("direct-merged") });
  const waits = new LightPassWaits();
  let pass: Promise<void> | undefined;
  try {
    pass = withLightPassProgress(waits.report, () => f.hook(undefined));
    await untilWaiting(waits, first.prNumber, "arm_or_merge");
    await untilWaiting(waits, second.prNumber, "plan_merge_turn");
    const row = waits.describe("review_clock:dispatch", 0, 1);
    const unsettled = [...row.unsettled as Array<{ pr_number: number; step: string }>].sort((a, b) => a.pr_number - b.pr_number);
    assert.deepEqual(unsettled, [
      { pr_number: first.prNumber, step: "arm_or_merge" },
      { pr_number: second.prNumber, step: "plan_merge_turn" },
    ], JSON.stringify(row));
    assert.deepEqual(f.merged, [first.prNumber], "the second plan PR waits for the first's merge");
    merge.resolve("direct-merged");
    await pass;
    assert.deepEqual(f.merged, [first.prNumber, second.prNumber], "released, the second merges in its turn as before");
    assert.equal(waits.last?.step, "final_settle", "the pass's last step is its final settle");
  } finally {
    merge.resolve("direct-merged");
    await pass;
    f.cleanup();
  }
});

// ─────────────────────────────── naming changes no pass ───────────────────────────────

test("W1-T17033 criterion 4: a progress callback that throws ends no pass, and every pull request's outcome is as without one", async () => {
  const prs = [planPr(1703321), planPr(1703322)];
  const without = hookFixture(prs);
  let calls = 0;
  const throwing = hookFixture(prs);
  try {
    await without.hook(undefined);
    await withLightPassProgress(() => { calls++; throw new Error("progress reporter broke"); }, () => throwing.hook(undefined));
    assert.ok(calls > 0, "the pass told its progress callback each wait it entered");
    assert.equal(throwing.rows.filter((r) => r.step === "sweep_light.error").length, 0, "the throw ended no pass");
    assert.deepEqual(throwing.merged, without.merged, "the same plan PRs merged, in the same order");
    assert.deepEqual(throwing.merged, prs.map((p) => p.prNumber));
    assert.deepEqual(throwing.outcomes(), without.outcomes(), "every pull request's walk decided as without the callback");
    assert.ok(throwing.outcomes().length >= prs.length, JSON.stringify(throwing.outcomes()));
  } finally {
    without.cleanup();
    throwing.cleanup();
  }
});

test("W1-T17033 criterion 4: passes that name their waits fill the same two slots, and a freed slot starts the next", async (t) => {
  const f = await twoStuckPasses(t, [
    (progress) => progress?.({ prNumber: 601, step: "arm_or_merge" }),
    (progress) => progress?.({ prNumber: 602, step: "github_read" }),
  ]);
  try {
    while (f.counter.sleeps < 200) await settle();
    assert.deepEqual(f.scopes.filter((s) => s === "ordinary"), [], "the ticker started no pass beside the two");
    assert.ok(f.rows.some((row) => heldFull(row) && row.extra?.phase === "dispatch"), "and held, as before");
    f.hung.shift()!.resolve();
    const before = f.counter.sleeps;
    while (f.counter.sleeps < before + 100) await settle();
    assert.ok(f.scopes.includes("ordinary"), "a freed slot lets the ticker run its pass");
  } finally {
    await f.finish();
  }
});
