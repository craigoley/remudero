import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fixedClock } from "#src/lib/clock.js";
import { runDaemon, type DaemonDeps, type OpsTaskDispatchRead } from "#src/lib/daemon.js";
import { createSweepWakeSignal } from "#src/lib/github-event-wake.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { createRefillReader } from "#src/lib/refill-snapshot-reuse.js";
import { PRECEDENCE_WIDTH_REASON, recordBuildDemandSince, yieldingFixClaim } from "#src/lib/review-precedence.js";
import { checkQueueGovernor, DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { assertLintClean } from "#src/lib/task-linter.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const BOOT = Date.UTC(2026, 10, 30);
const HELD = "dispatch.ops_catalog_held";
const CLEARED = "dispatch.ops_catalog_hold_cleared";
const WAIT = "dispatch.ops_pending_wait";
const PENDING = { outcome: "unavailable", reason: "source_pending" } as const;
const OFF = { outcome: "off" } as const;
const PUBLIC = "W1-T9001";
const RESUME = "W1-T9002";
const OTHER_RESUME = "W1-T9003";
const OPS = "W1-T9004";
const EXPEDITE = "W1-T9006";

function catalog(...entries: [id: string, priority: number][]): Plan {
  const tasks = entries.map(([id, priority]): Task => ({
    id, priority, title: `fixture task ${id}`, repo: "remudero", type: "implement", verify: "auto", risk: "low",
    status: "queued", attempts: 0, origin: "architect", depends_on: [], files: [`src/${id}.ts`],
    acceptance: [{ claim: "the fixture is runnable", proof: "grep: runnableCandidates in src/lib/drain.ts" }],
  }));
  for (const task of tasks) assertLintClean(task);
  return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
}

const COMPOSED: OpsTaskDispatchRead = {
  outcome: "selected", publicCommit: "a".repeat(40),
  source: { outcome: "ok", plan: catalog([OPS, 0.2]), opsCommit: "b".repeat(40), identityDigest: "c".repeat(64) },
};

function holdRow(step: string, offset: number, runId: string, outcome = "source_pending"): string {
  return JSON.stringify({ step, ts: new Date(BOOT + offset).toISOString(), run_id: runId, outcome });
}

const HISTORY = [100, 200, 300, 400, 500].flatMap((span, i) => [
  holdRow(HELD, -6_000 + i * 1_000, `boot-${i}`), holdRow(CLEARED, -6_000 + i * 1_000 + span, `boot-${i}`),
]);

function checkpoint(id: string) {
  return JSON.stringify({ step: "implement.checkpoint_kept", task_id: id, source_branch: `run-${id}-123`, head_sha: "a".repeat(40) });
}

interface Scenario {
  ops?: (elapsedMs: number) => OpsTaskDispatchRead;
  history?: readonly string[];
  archived?: readonly string[];
  resume?: string[];
  laneCount?: number;
  max?: number;
  idleTicks?: number;
  advanceMs?: number;
  unmetDeps?: boolean;
  publicBlocked?: boolean;
  publicAlternative?: string;
  onStart?: (id: string) => Promise<void>;
  onSleep?: (elapsedMs: number) => void;
  afterRefreshMerged?: (elapsedMs: number) => void;
  onLog?: (step: string, fields: Record<string, unknown>) => void;
  onStarvation?: () => void;
  expedite?: { after?: string };
  deps?: Partial<Pick<DaemonDeps, "sleep" | "sleepUntilSweepWake" | "acknowledgeSweepWake" | "sweep" | "sweepLight" |
    "checkStop" | "checkPause" | "checkQueueGovernor" | "readExpeditePastWipHistory" | "openPrCount" | "onNoTaskStarted" | "refreshMergedAsync" |
    "refreshMergedForRefill" | "restorePublicDispatchProjection" | "isCreditIndeterminate" | "readPushedRunBranches" | "checkFreshness" | "now">>;
}

async function dispatch(scenario: Scenario = {}) {
  const rows: { step: string; fields: Record<string, unknown> }[] = [];
  const starts: { id: string; elapsedMs: number }[] = [];
  const merged = new Set<string>();
  let starvationCalls = 0;
  const resume = scenario.resume ?? [];
  const archived = scenario.archived;
  let elapsedMs = 0;
  let sleeps = 0;
  const plan = catalog([PUBLIC, 3], ...resume.map((id): [string, number] => [id, 4]));
  if (scenario.publicAlternative) {
    const alternate = catalog([scenario.publicAlternative, 3]).tasks[0]!;
    plan.byId.get(PUBLIC)!.files = [`src/${PUBLIC}.ts`, `src/${alternate.id}.ts`];
    plan.tasks.push(alternate);
    plan.byId.set(alternate.id, alternate);
  }
  if (scenario.publicBlocked) plan.byId.get(PUBLIC)!.depends_on = ["W1-T9999"];
  if (scenario.expedite) {
    const expedite = catalog([EXPEDITE, 10]).tasks[0]!;
    expedite.expedite = "operator request";
    if (scenario.expedite.after) expedite.depends_on = [scenario.expedite.after];
    plan.tasks.push(expedite);
    plan.byId.set(expedite.id, expedite);
  }
  if (scenario.unmetDeps) {
    const blocked = catalog(["W1-T9005", 5]).tasks[0]!;
    blocked.depends_on = ["W1-T9999"];
    plan.tasks.push(blocked);
    plan.byId.set(blocked.id, blocked);
  }
  const summary = await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(BOOT + elapsedMs),
    targetRepo: "remudero",
    refreshMerged: () => id => merged.has(id),
    refreshMergedAsync: async () => {
      scenario.afterRefreshMerged?.(elapsedMs);
      return id => merged.has(id);
    },
    readOpsTaskDispatch: () => scenario.ops?.(elapsedMs) ?? PENDING,
    readLedgerLines: () => [...(scenario.history ?? HISTORY), ...resume.map(checkpoint)],
    readRestartHistory: archived && (() => archived),
    checkStop: () => sleeps >= (scenario.idleTicks ?? 5) ? "fixture stop" : undefined,
    sleep: async () => { sleeps++; elapsedMs += scenario.advanceMs ?? 500; scenario.onSleep?.(elapsedMs); },
    log: (step, fields = {}) => { rows.push({ step, fields }); scenario.onLog?.(step, fields); },
    onStarvation: () => { starvationCalls++; scenario.onStarvation?.(); },
    runOne: async id => {
      starts.push({ id, elapsedMs });
      await scenario.onStart?.(id);
      merged.add(id);
      return { taskId: id, runId: id, merged: true, costUsd: 0, verdict: "merged" };
    },
    ...scenario.deps,
  }, { laneCount: scenario.laneCount ?? 1, max: scenario.max ?? 1 });
  return { starts, waits: rows.filter(row => row.step === WAIT).map(row => row.fields), rows, starvationCalls,
    stopReason: summary.stopReason };
}

const waited = { outcome: "wait", bound_ms: 1_500, basis: "observed_passes", samples: 5, elapsed_ms: 0 };

test("W1-T15197 criterion 1: pending holds measure through their next clear in the same daemon run", async () => {
  const { opsPendingHoldSpans, opsPendingWaitDecision } = await import("#src/lib/ops-pending-wait.js");
  const rows = [
    holdRow(HELD, -2_000, "stopped-before-clear"),
    holdRow(HELD, -900, "refused", "unreadable"), holdRow(CLEARED, -800, "refused", "unreadable"),
    holdRow(HELD, -700, "first"), holdRow(HELD, -600, "first"), holdRow(CLEARED, -500, "first"),
    holdRow(CLEARED, -450, "first"), holdRow(HELD, -400, "second"), holdRow(CLEARED, -300, "second"),
    holdRow(HELD, -2_000, "recovered"), holdRow(HELD, -1_500, "recovered", "unreadable"),
    holdRow(CLEARED, -1_000, "recovered", "unreadable"),
    holdRow(HELD, -500, "new-episode"), holdRow(HELD, -400, "new-episode", "unreadable"),
    holdRow(HELD, -300, "new-episode"), holdRow(CLEARED, -200, "new-episode"),
    holdRow(HELD, -200, "still-pending"), `{"step":"${CLEARED}",`,
    JSON.stringify({ step: CLEARED, ts: "invalid", run_id: "still-pending" }),
  ];
  assert.deepEqual(opsPendingHoldSpans(rows.reverse()), [1_000, 200, 100, 100, 300, 100]);
  assert.equal(opsPendingWaitDecision(100, 10, 109), "wait");
  assert.equal(opsPendingWaitDecision(100, 10, 110), "expired");
  assert.equal(opsPendingWaitDecision(0, 10, 10), "expired");
});

test("W1-T15197 criterion 2: a pending source holds fresh builds and records the learned wait once", async () => {
  const scenario = { idleTicks: 2, unmetDeps: true };
  const baseline = await dispatch({ ...scenario, history: [] });
  assert.deepEqual(baseline.starts, [{ id: PUBLIC, elapsedMs: 0 }], "the daemon starts the public candidate in its first tick without a learned wait");
  assert.deepEqual(baseline.waits, []);
  // Exercise the idle producer with an unrelated recoverable blocker present. The ops wait owns
  // this empty selection: it must neither page queue starvation nor charge the idle lane with the
  // unrelated selection refusal.
  const result = await dispatch(scenario);
  assert.deepEqual(result.starts, []);
  assert.deepEqual(result.waits, [waited]);
  assert.equal(result.starvationCalls, 0);
  assert.ok(result.rows.some(row => row.step === "lane.idle_changed" &&
    (row.fields.hold as { reason?: string } | undefined)?.reason === "source_pending"));
});

test("a pending source preserves the stale daemon's first-cycle dispatch", async (t) => {
  for (const { name, learned, staleAtBoot } of [
    { name: "stale at cycle entry", learned: true, staleAtBoot: true },
    { name: "stale at first admission", learned: true, staleAtBoot: false },
    { name: "zero-bound control", learned: false, staleAtBoot: true },
  ]) {
    await t.test(name, async () => {
      let freshnessReads = 0;
      const result = await dispatch({
        history: learned ? HISTORY : [],
        max: 2,
        advanceMs: 60_000,
        deps: { checkFreshness: () => ++freshnessReads === 1 && !staleAtBoot
          ? { stale: false } : { stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40) } },
      });
      assert.deepEqual(result.starts.map(start => start.id), [PUBLIC]);
      const firstStart = result.rows.findIndex(row => row.step === "daemon.iteration");
      assert.equal(result.rows.slice(0, firstStart).filter(row => row.step === "daemon.tick").length, 1);
      assert.deepEqual(result.waits, []);
      assert.equal(result.stopReason, "stale");
      const preCycleDeferrals = result.rows.filter(row => row.step === "daemon.freshness_deferred" && row.fields.phase === "pre_cycle");
      assert.equal(preCycleDeferrals.length, staleAtBoot ? 1 : 0);
    });
  }
});

test("W1-T15197 criterion 2: a public candidate held by review remains older than a later fix admission", async () => {
  const width = { step: "review.capacity", reason: PRECEDENCE_WIDTH_REASON };
  const available = () => ({ admitted: true as const });
  try {
    yieldingFixClaim("light", available, [
      width,
      { step: "sweep.disposed", pr_number: 1, blocker: "awaiting-review",
        blocker_since: new Date(BOOT - 120_000).toISOString(), head_sha: "d".repeat(40) },
    ], BOOT, undefined, [{ prNumber: 1, headSha: "d".repeat(40), checksState: "green" }]);
    const result = await dispatch({ idleTicks: 1 });
    assert.deepEqual(result.starts, []);
    const claim = yieldingFixClaim("light", available, [
      width,
      { step: "sweep.disposed", pr_number: 2, blocker: "own-red",
        blocker_since: new Date(BOOT + 1).toISOString() },
    ], BOOT + 500, undefined, []);
    const fixAdmission = claim({ prNumber: 2 });
    assert.equal(fixAdmission.admitted, false);
    assert.match(fixAdmission.admitted ? "" : fixAdmission.reason, /build demand has waited/);
  } finally {
    recordBuildDemandSince(undefined);
    yieldingFixClaim("light", available, [], BOOT, undefined, []);
  }
});

test("W1-T15197 criterion 3: a source that clears before the bound gets the next tick's first lane", async () => {
  const result = await dispatch({ ops: elapsed => elapsed === 0 ? PENDING : COMPOSED });
  assert.deepEqual(result.starts, [{ id: OPS, elapsedMs: 500 }]);
  assert.deepEqual(result.waits, [waited]);
});

test("W1-T15197 criterion 3: an ops catalog published during the merged read wins before wait expiration", async () => {
  let published = false;
  const result = await dispatch({
    advanceMs: 800,
    max: 1,
    ops: () => published ? COMPOSED : PENDING,
    afterRefreshMerged: elapsed => { if (elapsed >= 1_500) published = true; },
  });
  assert.deepEqual(result.starts, [{ id: OPS, elapsedMs: 1_600 }]);
  assert.deepEqual(result.waits, [waited]);
});

test("W1-T15197 criterion 4: a still-pending source releases public builds at the bound and records expiration once", async () => {
  const result = await dispatch({ history: [], archived: HISTORY, advanceMs: 800, max: 2 });
  assert.deepEqual(result.starts, [{ id: PUBLIC, elapsedMs: 1_600 }]);
  assert.deepEqual(result.waits, [waited, { ...waited, outcome: "expired", elapsed_ms: 1_600 }]);
});

test("W1-T15197 criterion 5: other holds, dispatch off, a resumable handoff and a zero bound preserve their starts", async () => {
  for (const scenario of [{ ops: () => OFF }, { ops: () => ({ outcome: "unavailable", reason: "unreadable" } as const) },
    { history: [holdRow(HELD, -200, "still-pending")] }]) {
    const result = await dispatch(scenario);
    assert.deepEqual(result.starts, [{ id: PUBLIC, elapsedMs: 0 }]);
    assert.deepEqual(result.waits, []);
  }
  const result = await dispatch({ resume: [RESUME] });
  assert.deepEqual(result.starts, [{ id: RESUME, elapsedMs: 0 }]);
  assert.deepEqual(result.waits, [waited]);

  let published = false;
  const zeroBound = await dispatch({
    history: [],
    ops: () => published ? COMPOSED : PENDING,
    afterRefreshMerged: () => { published = true; },
  });
  assert.deepEqual(zeroBound.starts, [{ id: PUBLIC, elapsedMs: 0 }]);
  assert.deepEqual(zeroBound.waits, []);
});

const wipHold = checkQueueGovernor(3, { ...DEFAULT_SWEEP_POLICY, wipLimit: 3 });
const emptyExpediteHistory = async () => [];

test("an expedite admitted past the WIP hold still starts while the catalog is pending", async () => {
  const scenario: Scenario = {
    expedite: {}, laneCount: 2, idleTicks: 1,
    deps: {
      checkQueueGovernor: () => wipHold,
      openPrCount: () => 3,
      readExpeditePastWipHistory: emptyExpediteHistory,
    },
  };
  for (const ops of [() => OFF, () => PENDING]) {
    const result = await dispatch({ ...scenario, ops });
    assert.deepEqual(result.starts, [{ id: EXPEDITE, elapsedMs: 0 }]);
    assert.deepEqual(result.rows.filter(row => row.step === "dispatch.expedite_past_wip").map(row => row.fields.task_id),
      [EXPEDITE]);
  }
});

test("a refill admits an expedite past the WIP hold while the catalog is pending", { timeout: 5_000 }, async () => {
  let releaseSibling!: () => void;
  const sibling = new Promise<void>(resolve => { releaseSibling = resolve; });
  let finished = false;
  let released = false;
  let expeditedDuringSibling = false;
  const release = () => { released = true; releaseSibling(); };
  try {
    const result = await dispatch({
      resume: [RESUME, OTHER_RESUME], expedite: { after: RESUME }, laneCount: 2, max: 3, idleTicks: 1,
      deps: {
        checkQueueGovernor: () => finished ? wipHold : undefined,
        openPrCount: () => finished ? 3 : 0,
        readExpeditePastWipHistory: emptyExpediteHistory,
      },
      onStart: async id => {
        if (id === RESUME) finished = true;
        if (id === OTHER_RESUME) await sibling;
        if (id === EXPEDITE) {
          expeditedDuringSibling = !released;
          release();
        }
      },
      onLog: step => {
        if (step === "dispatch.lane_parked" || step === "dispatch.lane_refill_held") release();
      },
    });
    assert.equal(expeditedDuringSibling, true);
    assert.deepEqual(result.starts.map(start => start.id), [RESUME, OTHER_RESUME, EXPEDITE]);
    assert.deepEqual(result.rows.filter(row => row.step === "dispatch.expedite_past_wip").map(row => row.fields.task_id),
      [EXPEDITE]);
  } finally {
    release();
  }
});

test("the no-start detector does not page during a learned pending-source hold", async () => {
  const recentStarts = Array.from({ length: 9 }, (_, index) => {
    const identity = {
      ts: new Date(BOOT - (9 - index) * 60_000).toISOString(),
      run_id: `earlier-${index}`,
      task_id: `earlier-task-${index}`,
    };
    return [
      JSON.stringify({ ...identity, step: "run.start" }),
      JSON.stringify({ ...identity, step: "dispatch.claim", outcome: "created", proceed: true }),
    ];
  }).flat();
  let pages = 0;
  const result = await dispatch({
    advanceMs: 60_000,
    history: [...recentStarts, holdRow(HELD, -180_000, "earlier-boot"), holdRow(CLEARED, -120_000, "earlier-boot")],
    deps: { onNoTaskStarted: () => { pages++; } },
  });
  assert.deepEqual(result.starts, [{ id: PUBLIC, elapsedMs: 180_000 }]);
  assert.deepEqual(result.waits.map(row => [row.outcome, row.bound_ms, row.elapsed_ms]),
    [["wait", 180_000, 0], ["expired", 180_000, 180_000]]);
  assert.equal(pages, 0);
});

test("a lane freed by a completed handoff still waits for the pending ops source", async () => {
  let release!: () => void;
  const sibling = new Promise<void>(resolve => { release = resolve; });
  const result = await dispatch({
    resume: [RESUME, OTHER_RESUME], laneCount: 2, max: 3, idleTicks: 1,
    onStart: async id => { if (id === OTHER_RESUME) await sibling; else if (id === PUBLIC) release(); },
    onLog: step => { if (step === "dispatch.lane_refill_held" || step === "dispatch.lane_parked") release(); },
  });
  assert.deepEqual(result.starts, [{ id: RESUME, elapsedMs: 0 }, { id: OTHER_RESUME, elapsedMs: 0 }]);
  assert.deepEqual(result.waits, [waited]);
  assert.ok(result.rows.some(row => row.step === "dispatch.lane_parked" && row.fields.reason === "source_pending"));
});

test("a refill lane parked for source_pending is re-offered when the source composes before the bound", async () => {
  let release!: () => void;
  const sibling = new Promise<void>(resolve => { release = resolve; });
  const result = await dispatch({
    ops: elapsed => elapsed === 0 ? PENDING : COMPOSED,
    resume: [RESUME, OTHER_RESUME], laneCount: 2, max: 3, idleTicks: 8,
    onStart: async id => { if (id === OTHER_RESUME) await sibling; else if (id === OPS) release(); },
  });
  assert.deepEqual(result.starts, [
    { id: RESUME, elapsedMs: 0 }, { id: OTHER_RESUME, elapsedMs: 0 }, { id: OPS, elapsedMs: 500 },
  ]);
  assert.deepEqual(result.waits, [waited]);
  assert.ok(result.rows.some(row => row.step === "dispatch.lane_parked" && row.fields.reason === "source_pending"));
});

test("a refill lane parked for source_pending is re-offered after the learned bound expires", async () => {
  let release!: () => void;
  const sibling = new Promise<void>(resolve => { release = resolve; });
  const result = await dispatch({
    history: [], archived: HISTORY, resume: [RESUME, OTHER_RESUME], laneCount: 2, max: 3, idleTicks: 8,
    onStart: async id => { if (id === OTHER_RESUME) await sibling; else if (id === PUBLIC) release(); },
  });
  assert.deepEqual(result.starts, [
    { id: RESUME, elapsedMs: 0 }, { id: OTHER_RESUME, elapsedMs: 0 }, { id: PUBLIC, elapsedMs: 1_500 },
  ]);
  assert.deepEqual(result.waits, [waited, { ...waited, outcome: "expired", elapsed_ms: 1_500 }]);
  assert.ok(result.rows.some(row => row.step === "dispatch.lane_parked" && row.fields.reason === "source_pending"));
});

test("a parked pending-source refill leaves successive GitHub wakes for the dispatch sweep", { timeout: 5_000 }, async () => {
  const wake = createSweepWakeSignal(false, {
    // Expire the short interphase clock's waits, with dispatch waits driven only by deliveries.
    setTimer: (callback, ms) => ms < 60_000 ? setImmediate(callback) : undefined,
    clearTimer: handle => clearImmediate(handle as NodeJS.Immediate),
  });
  let releaseSibling!: () => void;
  const sibling = new Promise<void>(resolve => { releaseSibling = resolve; });
  let stopped = false;
  let sweeps = 0;

  try {
    const result = await dispatch({
      resume: [RESUME, OTHER_RESUME], laneCount: 2, max: 3,
      onStart: async id => { if (id === OTHER_RESUME) await sibling; },
      deps: {
        sleep: () => nextTurn(),
        sleepUntilSweepWake: wake.sleep,
        acknowledgeSweepWake: wake.acknowledge,
        sweep: async () => { sweeps++; },
        sweepLight: async () => {},
        checkStop: () => stopped ? "fixture stop" : undefined,
      },
      onLog: step => {
        if (step !== "dispatch.lane_parked") return;
        void (async () => {
          await nextTurn();
          wake.wake();
          // Let the first sweep finish and its ticker subscribe again before the next delivery.
          await nextTurn();
          await nextTurn();
          wake.wake();
          await nextTurn();
          await nextTurn();
          stopped = true;
          releaseSibling();
        })();
      },
    });
    assert.deepEqual(result.starts.map(start => start.id), [RESUME, OTHER_RESUME]);
    assert.equal(result.rows.filter(row => row.step === "dispatch.lane_parked" && row.fields.reason === "source_pending").length, 1);
    assert.equal(result.rows.filter(row => row.step === "daemon.sweep.retriggered" && row.fields.trigger === "github-event").length, 2, "both deliveries retrigger the sweep while the refill is parked");
    assert.equal(sweeps, 3, "the initial sweep and one full sweep for each GitHub delivery");
  } finally {
    releaseSibling();
    wake.close();
  }
});

test("a short history uses the settled maximum and a lost ledger write cannot release admission", async () => {
  const result = await dispatch({
    history: HISTORY.slice(0, 2),
    onLog: step => { if (step === WAIT) throw new Error("fixture ledger write failed"); },
  });
  assert.deepEqual(result.starts, [{ id: PUBLIC, elapsedMs: 500 }]);
  assert.deepEqual(result.waits, [
    { outcome: "wait", bound_ms: 300, basis: "settled_max_fallback", samples: 1, elapsed_ms: 0 },
    { outcome: "expired", bound_ms: 300, basis: "settled_max_fallback", samples: 1, elapsed_ms: 500 },
  ]);
});

test("a failed pending-source wake is recorded and the running sibling can finish", async () => {
  let release!: () => void;
  const sibling = new Promise<void>(resolve => { release = resolve; });
  const result = await dispatch({
    resume: [RESUME, OTHER_RESUME], laneCount: 2, max: 3, idleTicks: 1,
    onStart: async id => { if (id === OTHER_RESUME) await sibling; },
    onSleep: elapsed => {
      if (elapsed !== 500) return;
      release();
      throw new Error("fixture wake failed");
    },
  });
  assert.deepEqual(result.starts, [{ id: RESUME, elapsedMs: 0 }, { id: OTHER_RESUME, elapsedMs: 0 }]);
  assert.deepEqual(result.rows.filter(row => row.step === "dispatch.lane_wake_failed").map(row => row.fields), [
    { reason: "source_pending", error: "fixture wake failed" },
  ]);
});

test("after a pending-source wait expires, a failed starvation notification leaves the daemon running", async () => {
  const result = await dispatch({
    max: 2, unmetDeps: true,
    onStarvation: () => { throw new Error("fixture escalation failed"); },
  });
  assert.deepEqual(result.starts, [{ id: PUBLIC, elapsedMs: 1_500 }]);
  assert.equal(result.starvationCalls, 1);
  assert.deepEqual(result.rows.filter(row => row.step === "daemon.escalation.failed").map(row => row.fields), [
    { task: "daemon", error: "fixture escalation failed" },
  ]);
});

test("an ops catalog published during the tick read beats the public candidate", async () => {
  let elapsedMs = 0;
  const mergedReads: boolean[] = [];
  const result = await dispatch({
    ops: () => elapsedMs >= 750 ? COMPOSED : PENDING,
    advanceMs: 100, idleTicks: 3,
    deps: {
      now: () => new Date(BOOT + elapsedMs),
      refreshMergedAsync: async currentPlan => {
        assert.ok(currentPlan);
        mergedReads.push(currentPlan.byId.has(OPS));
        await nextTurn();
        elapsedMs = 1_600;
        return () => false;
      },
    },
  });
  assert.deepEqual(result.starts.map(row => row.id), [OPS]);
  assert.equal(mergedReads[0], false);
  assert.ok(mergedReads.includes(true), "the composed catalog received its own merge eligibility read");
});

test("the composed tick services GitHub wakes through its existing review clock", { timeout: 5_000 }, async (t) => {
  for (const stage of ["projection", "freshness"] as const) {
    await t.test(stage, async () => {
      const wake = createSweepWakeSignal(false, {
        setTimer: callback => setImmediate(callback),
        clearTimer: handle => clearImmediate(handle as NodeJS.Immediate),
      });
      let composed = false;
      let projected = false;
      let sentWake = false;
      let reading = false;
      let lightPassesDuringRead = 0;
      let fullSweeps = 0;
      const deliverWake = async () => {
        sentWake = true;
        reading = true;
        wake.wake();
        await nextTurn();
        reading = false;
      };
      try {
        const result = await dispatch({
          ops: () => composed ? COMPOSED : PENDING,
          deps: {
            sleep: () => nextTurn(),
            sleepUntilSweepWake: wake.sleep,
            acknowledgeSweepWake: wake.acknowledge,
            sweep: async () => { fullSweeps++; },
            sweepLight: async () => { if (reading) lightPassesDuringRead++; },
            refreshMergedAsync: async currentPlan => {
              projected = currentPlan?.byId.has(OPS) ?? false;
              if (projected && stage === "projection" && !sentWake) await deliverWake();
              composed = true;
              return () => false;
            },
            checkFreshness: async () => {
              if (projected && stage === "freshness" && !sentWake) await deliverWake();
              return { stale: false };
            },
          },
        });
        assert.deepEqual(result.starts.map(row => row.id), [OPS]);
        assert.equal(lightPassesDuringRead, 1);
        assert.equal(fullSweeps, 1);
      } finally {
        wake.close();
      }
    });
  }
});

test("catalog reselection preserves the current tick's handoff and full sweep", { timeout: 5_000 }, async (t) => {
  for (const { name, resume, publicBlocked, expected } of [
    { name: "composed priority wins", resume: [], publicBlocked: false, expected: OPS },
    { name: "a resumable handoff keeps its place", resume: [RESUME], publicBlocked: false, expected: RESUME },
    { name: "an empty public selection can start ops work", resume: [], publicBlocked: true, expected: OPS },
  ]) {
    await t.test(name, async () => {
      let composed = false;
      let fullSweeps = 0;
      let ticks = 0;
      const startsAt: { sweeps: number; ticks: number }[] = [];
      const result = await dispatch({
        resume, publicBlocked,
        ops: () => composed ? COMPOSED : PENDING,
        onLog: step => { if (step === "daemon.tick") ticks++; },
        onStart: async () => { startsAt.push({ sweeps: fullSweeps, ticks }); },
        deps: {
          sleep: () => nextTurn(),
          sweep: async () => { fullSweeps++; },
          refreshMergedAsync: async currentPlan => {
            if (!currentPlan?.byId.has(OPS)) composed = true;
            return () => false;
          },
        },
      });
      assert.deepEqual(result.starts.map(row => row.id), [expected]);
      assert.deepEqual(startsAt, [{ sweeps: 1, ticks: 1 }], "the updated catalog still dispatches in the original tick");
    });
  }
});

test("a revoked ops catalog re-offers public work on the same tick", async (t) => {
  const unreadable = { outcome: "unavailable", reason: "unreadable" } as const;
  for (const { name, revoked, duringProjection } of [
    { name: "dispatch disabled during projection", revoked: OFF, duringProjection: true },
    { name: "source unreadable during projection", revoked: unreadable, duringProjection: true },
    { name: "dispatch disabled during late freshness", revoked: OFF, duringProjection: false },
  ]) {
    await t.test(name, async () => {
      let observation: OpsTaskDispatchRead = PENDING;
      let projectedOps = false;
      let supplementalCredit = false;
      let ticks = 0;
      let noStartPages = 0;
      const startedAt: number[] = [];
      const result = await dispatch({
        ops: () => observation,
        onLog: step => { if (step === "daemon.tick") ticks++; },
        onStart: async () => { startedAt.push(ticks); },
        deps: {
          onNoTaskStarted: () => { noStartPages++; },
          isCreditIndeterminate: id => id === PUBLIC && supplementalCredit,
          restorePublicDispatchProjection: () => { supplementalCredit = false; },
          refreshMergedAsync: async currentPlan => {
            projectedOps = currentPlan?.byId.has(OPS) ?? false;
            supplementalCredit = projectedOps;
            if (projectedOps && duringProjection) observation = revoked;
            else if (observation === PENDING) observation = COMPOSED;
            return () => false;
          },
          checkFreshness: async () => {
            if (projectedOps && !duringProjection) observation = revoked;
            return { stale: false };
          },
        },
      });
      assert.deepEqual(result.starts.map(row => row.id), [PUBLIC]);
      assert.deepEqual(startedAt, [1]);
      assert.equal(noStartPages, 0);
    });
  }
});

test("disabling ops during the review clock handoff still offers public work in that tick", { timeout: 5_000 }, async () => {
  const wake = createSweepWakeSignal();
  let observation: OpsTaskDispatchRead = PENDING;
  let projectedOps = false;
  let queuedRevocation = false;
  let sentFallbackWake = false;
  let readingFallbackFreshness = false;
  let fallbackLightPasses = 0;
  let tick = 0;
  const startedAt: number[] = [];
  try {
    const result = await dispatch({
      ops: () => observation,
      onLog: step => { if (step === "daemon.tick") tick++; },
      onStart: async () => { startedAt.push(tick); },
      deps: {
        sleep: () => nextTurn(),
        sleepUntilSweepWake: wake.sleep,
        acknowledgeSweepWake: wake.acknowledge,
        sweep: async () => {},
        sweepLight: async () => { if (readingFallbackFreshness) fallbackLightPasses++; },
        refreshMergedAsync: async currentPlan => {
          projectedOps = currentPlan?.byId.has(OPS) ?? false;
          if (observation === PENDING) observation = COMPOSED;
          return () => false;
        },
        checkFreshness: () => {
          if (projectedOps && !queuedRevocation) {
            queuedRevocation = true;
            setImmediate(() => {
              observation = OFF;
              wake.close();
            });
          }
          if (queuedRevocation && observation === OFF && !sentFallbackWake) {
            sentFallbackWake = true;
            readingFallbackFreshness = true;
            wake.wake();
            return nextTurn().then(() => {
              readingFallbackFreshness = false;
              return { stale: false as const };
            });
          }
          return { stale: false };
        },
      },
    });
    assert.ok(queuedRevocation);
    assert.deepEqual(result.starts.map(row => row.id), [PUBLIC]);
    assert.deepEqual(startedAt, [1]);
    assert.equal(fallbackLightPasses, 1, "the public fallback services its GitHub wake");
  } finally {
    wake.close();
  }
});

test("initial admission re-offers public work when a supplemental ops pick is revoked at launch", async (t) => {
  for (const learned of [true, false]) {
    await t.test(learned ? "learned wait" : "zero-bound control", async () => {
      let observation: OpsTaskDispatchRead = PENDING;
      let projected = false;
      let tick = 0;
      const startsAt: number[] = [];
      const result = await dispatch({
        history: learned ? HISTORY : [],
        ops: () => observation,
        onLog: step => {
          if (step === "daemon.tick") tick++;
          if (step === "dispatch.refill_bound") observation = OFF;
        },
        onStart: async () => { startsAt.push(tick); },
        deps: {
          refreshMergedForRefill: async () => assert.fail("the original public projection is still available"),
          refreshMergedAsync: async currentPlan => {
            projected ||= currentPlan?.byId.has(OPS) ?? false;
            if (observation === PENDING) observation = COMPOSED;
            return () => false;
          },
        },
      });
      assert.equal(projected, learned);
      assert.deepEqual(result.starts.map(row => row.id), [PUBLIC]);
      assert.deepEqual(startsAt, [1]);
    });
  }
});

test("revoking a two-lane supplemental batch preserves the public first pick and max", async (t) => {
  for (const learned of [true, false]) {
    await t.test(learned ? "learned wait" : "zero-bound control", async () => {
      const alternate = "W1-T9010";
      const ops = catalog([OPS, 0.2]);
      ops.byId.get(OPS)!.files = [`src/${PUBLIC}.ts`];
      let observation: OpsTaskDispatchRead = PENDING;
      let tick = 0;
      const startedAt: { id: string; tick: number }[] = [];
      await dispatch({
        laneCount: 2, max: 1, publicAlternative: alternate, history: learned ? HISTORY : [],
        ops: () => observation,
        onLog: step => {
          if (step === "daemon.tick") tick++;
          if (step === "dispatch.refill_bound") observation = OFF;
        },
        onStart: async id => { startedAt.push({ id, tick }); },
        deps: {
          refreshMergedAsync: async () => {
            if (observation === PENDING) observation = { ...COMPOSED, source: { ...COMPOSED.source, plan: ops } };
            return () => false;
          },
        },
      });
      assert.deepEqual(startedAt, [{ id: PUBLIC, tick: 1 }]);
    });
  }
});

test("a refill projects a newly composed catalog instead of reusing the public merge cache", { timeout: 5_000 }, async (t) => {
  const dependencyId = "W1-T9007";
  const ops = catalog([OPS, 0.2], [dependencyId, 5]);
  ops.byId.get(OPS)!.depends_on = [dependencyId];
  const composed: OpsTaskDispatchRead = {
    ...COMPOSED,
    source: { ...COMPOSED.source, plan: ops },
  };
  for (const { name, learned, readyAtCapture } of [
    { name: "active wait refreshes the projection after an in-flight read", learned: true, readyAtCapture: false },
    { name: "active wait refreshes the projection at the first refill capture", learned: true, readyAtCapture: true },
    { name: "zero-bound refill retains cache reuse", learned: false, readyAtCapture: true },
  ]) {
    await t.test(name, async () => {
      let elapsedMs = 0;
      const projectedCatalogs: boolean[] = [];
      const stored = { atMs: BOOT, merged: new Set([RESUME]) };
      const read = async (currentPlan?: Plan) => {
        assert.ok(currentPlan);
        const composedRead = currentPlan.byId.has(dependencyId);
        projectedCatalogs.push(composedRead);
        return (id: string) => id === RESUME || (composedRead && id === dependencyId);
      };
      const refillReader = createRefillReader<Plan | undefined>({
        read, published: () => stored, clock: fixedClock(BOOT + 1_600), log: () => {},
      });
      refillReader.observeRead(BOOT - 60_000);
      refillReader.observeRead(BOOT);
      let release!: () => void;
      const sibling = new Promise<void>(resolve => { release = resolve; });
      try {
        const result = await dispatch({
          ops: () => elapsedMs >= 750 ? composed : PENDING,
          history: learned ? HISTORY : [],
          resume: [RESUME, OTHER_RESUME], laneCount: 2, max: 3,
          onStart: async id => {
            if (id === RESUME && readyAtCapture) elapsedMs = 750;
            if (id === OTHER_RESUME) await sibling;
            if (id !== OTHER_RESUME && id !== RESUME) release();
          },
          deps: {
            now: () => new Date(BOOT + elapsedMs),
            refreshMergedAsync: async currentPlan => {
              if (elapsedMs === 0) {
                assert.ok(currentPlan);
                projectedCatalogs.push(currentPlan.byId.has(dependencyId));
                return () => false;
              }
              return read(currentPlan);
            },
            refreshMergedForRefill: async currentPlan => {
              await nextTurn();
              elapsedMs = 1_600;
              return refillReader.refill(currentPlan);
            },
          },
        });
        assert.deepEqual(result.starts.map(row => row.id), [RESUME, OTHER_RESUME, learned ? OPS : PUBLIC]);
        assert.deepEqual(projectedCatalogs.slice(0, 2), learned ? [false, true] : [false]);
      } finally {
        release();
      }
    });
  }
});

test("a revoked composed refill re-offers public work without waiting for the next tick", { timeout: 5_000 }, async (t) => {
  for (const stage of ["projection", "pool handoff"] as const) {
    await t.test(stage, async () => {
      const alternate = "W1-T9010";
      let observation: OpsTaskDispatchRead = PENDING;
      let projectedOps = false;
      let publicMerged = false;
      const projections: Array<{ ops: boolean; purpose?: string }> = [];
      let tick = 0;
      const startsAt: { id: string; tick: number }[] = [];
      let release!: () => void;
      const sibling = new Promise<void>(resolve => { release = resolve; });
      try {
        const result = await dispatch({
          ops: () => observation,
          resume: [RESUME, OTHER_RESUME], laneCount: 2, max: 3,
          publicAlternative: alternate,
          onStart: async id => {
            startsAt.push({ id, tick });
            if (id === RESUME) {
              observation = COMPOSED;
              publicMerged = true;
            }
            if (id === OTHER_RESUME) await sibling;
            if (id !== RESUME && id !== OTHER_RESUME) release();
          },
          onLog: (step, fields) => {
            if (step === "daemon.tick") tick++;
            if (stage === "pool handoff" && projectedOps && step === "dispatch.selection_timing" && fields.site === "lane-refill") {
              observation = OFF;
            }
            if (step === HELD && fields.outcome === "selection_changed") release();
          },
          deps: {
            restorePublicDispatchProjection: () => () => false,
            refreshMergedAsync: async (currentPlan, purpose) => {
              const ops = currentPlan?.byId.has(OPS) ?? false;
              const mergedAtRead = publicMerged;
              projections.push({ ops, purpose });
              if (ops) {
                projectedOps = true;
                if (stage === "projection") observation = OFF;
              }
              return id => mergedAtRead && (id === RESUME || id === PUBLIC);
            },
            refreshMergedForRefill: async () => id => id === RESUME || id === PUBLIC,
          },
        });
        assert.ok(projectedOps);
        assert.deepEqual(result.starts.map(row => row.id), [RESUME, OTHER_RESUME, alternate]);
        assert.equal(startsAt.find(start => start.id === alternate)?.tick, 1);
        assert.deepEqual(projections, [
          { ops: false, purpose: undefined },
          { ops: true, purpose: "catalog-reselection" },
          { ops: false, purpose: "catalog-reselection" },
        ]);
      } finally {
        release();
      }
    });
  }
});

test("an already-merged ops task cannot start using public-only eligibility", async () => {
  let elapsedMs = 0;
  const result = await dispatch({
    ops: () => elapsedMs >= 750 ? COMPOSED : PENDING,
    deps: {
      now: () => new Date(BOOT + elapsedMs),
      refreshMergedAsync: async currentPlan => {
        elapsedMs = 1_600;
        assert.ok(currentPlan);
        const opsWasPresent = currentPlan.byId.has(OPS);
        return id => opsWasPresent && id === OPS;
      },
    },
  });
  assert.deepEqual(result.starts.map(row => row.id), [PUBLIC]);
});

test("ops published during the branch read is selected before public work", async () => {
  let elapsedMs = 0;
  const result = await dispatch({
    ops: () => elapsedMs >= 750 ? COMPOSED : PENDING,
    deps: {
      now: () => new Date(BOOT + elapsedMs),
      readPushedRunBranches: async () => {
        await nextTurn();
        elapsedMs = 1_600;
        return "";
      },
    },
  });
  assert.deepEqual(result.starts.map(row => row.id), [OPS]);
});

test("without review precedence the catalog hold does not defer a later fix", async () => {
  const width = { step: "review.capacity", reason: PRECEDENCE_WIDTH_REASON };
  const fixWait = {
    step: "sweep.disposed", pr_number: 12, blocker: "own-red", blocker_since: new Date(BOOT + 100).toISOString(),
  };
  const tryClaim = () => ({ admitted: true as const });
  try {
    for (const [name, ops] of [["off", () => OFF], ["pending", () => PENDING]] as const) {
      recordBuildDemandSince(undefined);
      yieldingFixClaim("light", tryClaim, [], BOOT, undefined, []);
      await dispatch({ ops, idleTicks: 1 });
      const claim = yieldingFixClaim("light", tryClaim, [width, fixWait], BOOT + 500, undefined, []);
      assert.equal(claim({ prNumber: 12 }).admitted, true, name);
    }
  } finally {
    recordBuildDemandSince(undefined);
    yieldingFixClaim("light", tryClaim, [], BOOT, undefined, []);
  }
});

test("an ops flag or source failure during the branch read releases the old pending wait", async () => {
  for (const settled of [OFF, { outcome: "unavailable", reason: "unreadable" } as const]) {
    let elapsedMs = 0;
    const result = await dispatch({
      ops: () => elapsedMs === 0 ? PENDING : settled,
      idleTicks: 1,
      deps: {
        now: () => new Date(BOOT + elapsedMs),
        readPushedRunBranches: async () => {
          await nextTurn();
          elapsedMs = 750;
          return "";
        },
      },
    });
    assert.deepEqual(result.starts.map(row => row.id), [PUBLIC], settled.outcome === "off" ? "ops off" : settled.reason);
    assert.deepEqual(result.waits, []);
  }
});

test("dependency starvation still notifies when a pending catalog withholds no runnable build", async () => {
  for (const ops of [() => OFF, () => PENDING]) {
    const result = await dispatch({ ops, publicBlocked: true, idleTicks: 2 });
    assert.deepEqual(result.starts, []);
    assert.equal(result.starvationCalls, 1);
  }
});

test("a refill held by review still defers a newer fix while the catalog is pending", { timeout: 5_000 }, async () => {
  const width = { step: "review.capacity", reason: PRECEDENCE_WIDTH_REASON };
  const available = () => ({ admitted: true as const });
  const headSha = "d".repeat(40);
  try {
    for (const [name, ops, pauseDuringRefill] of [
      ["off", () => OFF, false],
      ["pending", () => PENDING, false],
      ["off with late PAUSE", () => OFF, true],
      ["pending with late PAUSE", () => PENDING, true],
    ] as const) {
      recordBuildDemandSince(undefined);
      yieldingFixClaim("light", available, [], BOOT, undefined, []);
      let release!: () => void;
      const sibling = new Promise<void>(resolve => { release = resolve; });
      const fixAdmissions: boolean[] = [];
      let paused = false;
      try {
        const result = await dispatch({
          ops, resume: [RESUME, OTHER_RESUME], laneCount: 2, max: 3, idleTicks: 1,
          deps: {
            refreshMergedForRefill: async () => {
              paused = pauseDuringRefill;
              return id => id === RESUME;
            },
            checkPause: () => paused ? "fixture pause" : undefined,
          },
          onStart: async id => {
            if (id === RESUME) yieldingFixClaim("light", available, [
              width,
              { step: "sweep.disposed", pr_number: 1, blocker: "awaiting-review", head_sha: headSha,
                blocker_since: new Date(BOOT - 120_000).toISOString() },
            ], BOOT, undefined, [{ prNumber: 1, headSha, checksState: "green" }]);
            if (id === OTHER_RESUME) await sibling;
            if (id === PUBLIC) release();
          },
          onLog: (step, fields) => {
            if (step !== "dispatch.lane_refill_held" || fields.finished_task !== RESUME ||
                !String(fields.reason).startsWith("review precedence hold:")) return;
            paused = false;
            const claim = yieldingFixClaim("light", available, [
              width,
              { step: "sweep.disposed", pr_number: 2, blocker: "own-red",
                blocker_since: new Date(BOOT + 1).toISOString() },
            ], BOOT + 500, undefined, []);
            fixAdmissions.push(claim({ prNumber: 2 }).admitted);
            release();
          },
        });
        assert.deepEqual(result.starts.slice(0, 2).map(row => row.id), [RESUME, OTHER_RESUME]);
        assert.deepEqual(fixAdmissions, [pauseDuringRefill], name);
      } finally {
        release();
      }
    }
  } finally {
    recordBuildDemandSince(undefined);
    yieldingFixClaim("light", available, [], BOOT, undefined, []);
  }
});

test("a late memory hold still defers a newer fix while the catalog is pending", async () => {
  const policy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 3 };
  const pressure = checkQueueGovernor(0, policy, { pressure: { availableMib: 0, floorMib: policy.memoryFloorMib } });
  const width = { step: "review.capacity", reason: PRECEDENCE_WIDTH_REASON };
  const available = () => ({ admitted: true as const });
  try {
    for (const [name, ops] of [["off", () => OFF], ["pending", () => PENDING]] as const) {
      recordBuildDemandSince(undefined);
      yieldingFixClaim("light", available, [], BOOT, undefined, []);
      let freshnessReads = 0;
      const fixAdmissions: boolean[] = [];
      const result = await dispatch({
        ops, idleTicks: 1,
        deps: {
          checkQueueGovernor: () => freshnessReads >= 2 ? pressure : undefined,
          checkFreshness: async () => {
            await nextTurn();
            freshnessReads++;
            return { stale: false };
          },
        },
        onSleep: elapsed => {
          const claim = yieldingFixClaim("light", available, [
            width,
            { step: "sweep.disposed", pr_number: 2, blocker: "own-red",
              blocker_since: new Date(BOOT + 1).toISOString() },
          ], BOOT + elapsed, undefined, []);
          fixAdmissions.push(claim({ prNumber: 2 }).admitted);
        },
      });
      assert.deepEqual(result.starts, []);
      assert.deepEqual(fixAdmissions, [false], name);
    }
  } finally {
    recordBuildDemandSince(undefined);
    yieldingFixClaim("light", available, [], BOOT, undefined, []);
  }
});

test("an ops-only wait clears demand left by relieved memory pressure", async () => {
  const policy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 3 };
  const pressure = checkQueueGovernor(0, policy, { pressure: { availableMib: 0, floorMib: policy.memoryFloorMib } });
  const width = { step: "review.capacity", reason: PRECEDENCE_WIDTH_REASON };
  const available = () => ({ admitted: true as const });
  const red = { step: "sweep.disposed", pr_number: 2, blocker: "own-red", blocker_since: new Date(BOOT + 1).toISOString() };
  const fixAdmissions: boolean[] = [];
  let freshnessReads = 0;
  let memoryCleared = false;
  try {
    recordBuildDemandSince(undefined);
    yieldingFixClaim("full", available, [], BOOT, undefined, []);
    const result = await dispatch({
      idleTicks: 2,
      deps: {
        checkQueueGovernor: () => freshnessReads >= 2 && !memoryCleared ? pressure : undefined,
        checkFreshness: async () => {
          await nextTurn();
          freshnessReads++;
          return { stale: false };
        },
      },
      onSleep: elapsed => {
        const claim = yieldingFixClaim("full", available, [width, red], BOOT + elapsed, undefined, []);
        fixAdmissions.push(claim({ prNumber: 2 }).admitted);
        memoryCleared = true;
      },
    });
    assert.deepEqual(result.starts, []);
    assert.deepEqual(fixAdmissions, [false, true]);
  } finally {
    recordBuildDemandSince(undefined);
    yieldingFixClaim("full", available, [], BOOT, undefined, []);
  }
});
