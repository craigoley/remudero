import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runDrain, type DrainDeps } from "#src/lib/drain.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { checkQueueGovernor, DEFAULT_SWEEP_POLICY, expeditePastWipHistoryReader, logQueueGovernorDeferral } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { PRECEDENCE_WIDTH_REASON, recordBuildDemandSince, yieldingFixClaim } from "#src/lib/review-precedence.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const policy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 3 };
const growing = checkQueueGovernor(3, policy);
const prUrl = "https://github.com/o/r/pull/10";
const step = "dispatch.expedite_past_wip";

function fixture(t: TestContext, tasks: readonly { id: string; priority: number; expedite?: string; depends_on?: string[] }[] = [
  { id: "ORDINARY", priority: 1 },
  { id: "NOT_READY", priority: 2, expedite: "waiting for ordinary work", depends_on: ["ORDINARY"] },
  { id: "LATER", priority: 20, expedite: "operator request" },
  { id: "FIRST", priority: 10, expedite: "fleet repair" },
]) {
  const dir = makeTempDir("expedite-wip");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "tasks.yaml");
  writeFileSync(file, JSON.stringify(tasks.map((task) => ({
    title: task.id, repo: "remudero", type: "implement", files: [`src/${task.id}.ts`], status: "queued", ...task,
  }))));
  const plan = loadPlan(file);
  const rows: Record<string, unknown>[] = [];
  const started: string[] = [];
  const deps: DrainDeps = {
    refreshMerged: () => () => false,
    checkQueueGovernor: () => growing,
    openPrCount: () => 3,
    readLedgerLines: () => rows.map((row) => JSON.stringify(row)),
    readExpeditePastWipHistory: async () => rows.map((row) => JSON.stringify(row)),
    log: (name, fields) => rows.push({ step: name, ...fields }),
    runOne: async (id) => { started.push(id); return result(id); },
  };
  return { plan, rows, started, deps };
}

function result(id: string, openPr?: string): RunResult {
  return { taskId: id, runId: `${id}-run`, prUrl: openPr, merged: !openPr, costUsd: 0,
    verdict: openPr ? "awaiting_merge" : "merged" };
}

test("W1-T15171 criterion 1: one ready expedited build passes a growing WIP hold and names the deferral", async (t) => {
  for (const laneCount of [1, 3]) {
    const { plan, rows, started, deps } = fixture(t);
    const run = await runDrain(plan, deps, { laneCount, wipLimit: 3, max: 1 });
    assert.deepEqual(run.attempted, ["FIRST"]);
    assert.deepEqual(started, ["FIRST"]);
    const deferrals: Record<string, unknown>[] = [];
    logQueueGovernorDeferral(growing, (_path, row) => deferrals.push(row), "", "drain");
    const { run_id, task_id, step: _step, ...governor } = deferrals[0]!;
    assert.deepEqual(rows.filter((row) => row.step === step), [{ step, task_id: "FIRST", governor }]);
  }
});

test("W1-T15171 criterion 2: a fresh drain holds while the admitted run has no PR or an open PR", async (t) => {
  const { plan, rows, started, deps } = fixture(t);
  const options = { laneCount: 3, wipLimit: 3, max: 1 };
  let settle!: (outcome: RunResult) => void;
  const running = new Promise<RunResult>((resolve) => { settle = resolve; });
  let announce!: () => void;
  const launched = new Promise<void>((resolve) => { announce = resolve; });
  const first = runDrain(plan, { ...deps, runOne: (taskId) => {
    started.push(taskId);
    rows.push({ step: "run.start", run_id: "FIRST-run", task_id: taskId });
    announce();
    return running;
  } }, options);
  await Promise.race([launched, first]);
  assert.deepEqual(started, ["FIRST"]);
  rows.push({ step: "verdict", task_id: "FIRST", run_id: "FIRST-older-run", verdict: "no_pr" });
  assert.equal((await runDrain(plan, deps, options)).stopReason, "queue_governor_deferred");
  rows.push({ step: "pr.opened", run_id: "FIRST-run", task_id: "FIRST", pr_url: prUrl });
  settle(result("FIRST", prUrl));
  await first;
  rows.push({ step: "pr.terminal", state: "closed", pr_url: "https://github.com/o/r/pull/11" });
  assert.deepEqual((await runDrain(plan, deps, options)).attempted, []);
  assert.equal(rows.filter((row) => row.step === step).length, 1);
  rows.push({ step: "pr.terminal", state: "closed", pr_url: prUrl });
  assert.deepEqual((await runDrain(plan, deps, { ...options, curated: ["LATER"] })).attempted, ["LATER"]);
});

test("W1-T15171 criterion 3: pressure holds expedites and ordinary dispatch keeps its existing WIP behavior", async (t) => {
  const { plan, rows, started, deps } = fixture(t);
  const pressured = checkQueueGovernor(3, policy, {
    pressure: { availableMib: policy.memoryFloorMib, floorMib: policy.memoryFloorMib },
    adaptiveBound: policy.wipLimit,
  });
  assert.equal(pressured.tier, "growing");
  assert.equal(pressured.pressureHeld, true);
  for (const laneCount of [1, 3]) {
    const held = await runDrain(plan, { ...deps, checkQueueGovernor: () => pressured }, { laneCount, max: 1 });
    assert.equal(held.stopReason, "queue_governor_deferred");
    const ordinaryOnly = await runDrain(plan, deps, { laneCount, max: 1, curated: ["ORDINARY"] });
    assert.equal(ordinaryOnly.stopReason, "queue_governor_deferred");
  }
  assert.deepEqual(started, []);
  assert.ok(!rows.some((row) => row.step === step));
  const admitted = await runDrain(plan, { ...deps, checkQueueGovernor: () => undefined }, { max: 1 });
  assert.deepEqual(admitted.attempted, ["ORDINARY"]);
});

test("an expedited start rechecks queue pressure after selecting a task", async (t) => {
  const { plan, rows, deps } = fixture(t);
  const pressured = checkQueueGovernor(3, policy, { pressure: { availableMib: 0, floorMib: policy.memoryFloorMib } });
  for (const laneCount of [1, 3]) {
    let reads = 0;
    const held = await runDrain(plan, {
      ...deps, checkQueueGovernor: () => reads++ === 0 ? growing : pressured,
    }, { laneCount, max: 1 });
    assert.equal(reads, 2);
    assert.equal(held.stopReason, "queue_governor_deferred");
    assert.deepEqual(held.attempted, []);
  }
  assert.ok(!rows.some((row) => row.step === step));
});

test("W1-T15171 criterion 3: both drains defer an unreadable final expedited queue reading", async (t) => {
  for (const laneCount of [1, 3]) {
    await t.test(`lanes ${laneCount}`, async (subtest) => {
      const ledger = expediteHistory(subtest);
      const { plan, started, deps } = productionDrain(subtest, ledger.ledgerPath, ledger.log);
      let reads = 0;
      const held = await runDrain(plan, { ...deps, checkQueueGovernor: () => {
        if (++reads === 1) return growing;
        throw new Error("queue board count is unreadable");
      } }, { laneCount, max: 1 });
      assert.equal(reads, 2);
      assert.equal(held.stopReason, "queue_governor_deferred");
      assert.match(held.stopDetail ?? "", /queue governor reading unreadable.*failing closed/);
      assert.deepEqual(started, []);
      assert.deepEqual(ledger.admissions(), []);
    });
  }
});

test("an unreadable expedited admission history holds the queue", async (t) => {
  const { plan, rows, deps } = fixture(t);
  const held = await runDrain(plan, {
    ...deps, readExpeditePastWipHistory: async () => { throw new Error("ledger read failed"); },
  }, { max: 1 });
  assert.deepEqual(held.attempted, []);
  assert.equal(held.stopReason, "queue_governor_deferred");
  assert.ok(rows.some((row) => row.step === "drain.queue_governor.unreadable" && row.error === "Error: ledger read failed"));
});

// ── W1-T15171 review at 68a97a865c: no production caller supplied the history, so the path never ran. These drive
// the reader drainCommand and daemonCommand construct, over a real ledger file, never an injected history. ──────────

/** The shared ledger fixture, the production reader's input, written as drainCommand's `log` writes it. */
function expediteHistory(t: TestContext) {
  const ledgerPath = writeLedger([], { scope: t }).path;
  const log = (name: string, fields: Record<string, unknown> = {}) =>
    appendLedger(ledgerPath, { run_id: "DRAIN-test", task_id: "DRAIN", step: name, ...fields });
  const admissions = () => readLedgerLines(ledgerPath).filter((row) => row.step === step);
  return { ledgerPath, log, admissions };
}

/** A drain whose expedite history is a FRESH production reader, as a restarted process builds it. */
function productionDrain(t: TestContext, ledgerPath: string, log: (name: string, fields?: Record<string, unknown>) => void) {
  const { plan, started, deps } = fixture(t);
  const drainDeps: DrainDeps = { ...deps, log, readExpeditePastWipHistory: expeditePastWipHistoryReader(ledgerPath) };
  return { plan, started, deps: drainDeps };
}

test("W1-T15171 criterion 1: the production ledger reader admits one expedited build past a WIP-only hold", async (t) => {
  for (const laneCount of [1, 3]) {
    const ledger = expediteHistory(t);
    const { plan, started, deps } = productionDrain(t, ledger.ledgerPath, ledger.log);
    const run = await runDrain(plan, deps, { laneCount, wipLimit: 3, max: 1 });
    assert.equal(run.stopReason === "queue_governor_deferred", false, `lanes ${laneCount}: the hold was passed`);
    assert.deepEqual(started, ["FIRST"]);
    const rows = ledger.admissions();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.task_id, "FIRST");
    assert.equal((rows[0]!.governor as Record<string, unknown>).wip_limit, 3);
  }
});

test("W1-T15171 criterion 2: a fresh production reader over the same ledger sees the admitted build in flight", async (t) => {
  const ledger = expediteHistory(t);
  const first = productionDrain(t, ledger.ledgerPath, ledger.log);
  await runDrain(first.plan, { ...first.deps, runOne: async (id) => result(id, prUrl) }, { laneCount: 3, max: 1 });
  assert.equal(ledger.admissions().length, 1);
  // A restart: every read is a new process's, over the same file.
  const restarted = productionDrain(t, ledger.ledgerPath, ledger.log);
  const held = await runDrain(restarted.plan, restarted.deps, { laneCount: 3, max: 1 });
  assert.equal(held.stopReason, "queue_governor_deferred");
  assert.deepEqual(restarted.started, []);
  // Rotation archives the admission; the reader still finds it there.
  assert.equal(rotateLedger(ledger.ledgerPath, { ceilingBytes: 1, smoothingWindowMs: 0 }).rotated, true);
  assert.equal(readLedgerLines(ledger.ledgerPath).some((row) => row.step === step), false, "the admission left the live file");
  const rotated = productionDrain(t, ledger.ledgerPath, ledger.log);
  assert.equal((await runDrain(rotated.plan, rotated.deps, { laneCount: 1, max: 1 })).stopReason, "queue_governor_deferred");
  ledger.log("pr.terminal", { state: "closed", pr_url: prUrl });
  const cleared = productionDrain(t, ledger.ledgerPath, ledger.log);
  assert.deepEqual((await runDrain(cleared.plan, cleared.deps, { laneCount: 1, max: 1 })).attempted, ["FIRST"]);
});

test("W1-T15171 criterion 2: an admitted build whose drain died before settling is followed by its own run rows", async (t) => {
  const ledger = expediteHistory(t);
  const first = productionDrain(t, ledger.ledgerPath, ledger.log);
  let launched!: () => void;
  const started = new Promise<void>((resolve) => { launched = resolve; });
  // The process dies mid-build: no settlement row is ever written.
  void runDrain(first.plan, { ...first.deps, runOne: () => { launched(); return new Promise<RunResult>(() => {}); } }, { max: 1 });
  await started;
  const run = { run_id: "FIRST-run", task_id: "FIRST" };
  appendLedger(ledger.ledgerPath, { ...run, step: "run.start" });
  appendLedger(ledger.ledgerPath, { ...run, step: "pr.opened", pr_url: prUrl });
  const restarted = productionDrain(t, ledger.ledgerPath, ledger.log);
  assert.equal((await runDrain(restarted.plan, restarted.deps, { max: 1 })).stopReason, "queue_governor_deferred");
  appendLedger(ledger.ledgerPath, { run_id: "REVIEW", task_id: "FIRST", step: "verdict.merged", pr_url: prUrl });
  const merged = productionDrain(t, ledger.ledgerPath, ledger.log);
  assert.deepEqual((await runDrain(merged.plan, merged.deps, { max: 1 })).attempted, ["FIRST"]);
});

/** The core daemon loop over the production reader: it stops once a task starts, or after `ticks` held ticks. */
async function coreDaemon(t: TestContext, ledgerPath: string, log: (name: string, fields?: Record<string, unknown>) => void,
  governor = growing, ticks = 3, onStart: (id: string) => RunResult = (id) => result(id), extra: Partial<DaemonDeps> = {}) {
  const { plan } = fixture(t);
  const dispatched: string[] = [];
  let sleeps = 0;
  const deps: DaemonDeps = {
    // W1-T12163: the loop reads no memory, heap, clock or boot-checkout figure from the host running the test.
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkQueueGovernor: () => governor,
    openPrCount: () => 3,
    readExpeditePastWipHistory: expeditePastWipHistoryReader(ledgerPath),
    log,
    // As the production run reports its id once created, so a settlement can name the run that ended.
    runOne: async (id, opts) => { dispatched.push(id); opts?.onRunCreated?.(`${id}-run`); return onStart(id); },
    checkStop: () => (dispatched.length > 0 || sleeps >= ticks ? "test done" : undefined),
    sleep: async () => { sleeps++; },
    ...extra,
  };
  const summary = await runDaemon(plan, deps, { laneCount: 3, wipLimit: 3 });
  return { summary, dispatched, sleeps };
}

test("W1-T15171 criterion 1: the core daemon loop admits one expedited task past a WIP-only hold", async (t) => {
  const ledger = expediteHistory(t);
  const { dispatched } = await coreDaemon(t, ledger.ledgerPath, ledger.log);
  assert.deepEqual(dispatched, ["FIRST"]);
  const rows = ledger.admissions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.task_id, "FIRST");
  assert.equal((rows[0]!.governor as Record<string, unknown>).tier, "growing");
});

async function runCoreRefill(t: TestContext, scenario: "one-lane" | "two-lanes" | "pressure-after-selection") {
  const ledger = expediteHistory(t);
  const twoLanes = scenario === "two-lanes";
  const { plan } = fixture(t, [
    { id: "FINISHED", priority: 1 },
    { id: "SIBLING", priority: 2 },
    { id: "EXPEDITED", priority: 3, expedite: "operator request", depends_on: ["FINISHED"] },
    ...(twoLanes ? [
      { id: "ALSO_FINISHED", priority: 4 },
      { id: "LATER", priority: 5, expedite: "operator request", depends_on: ["FINISHED"] },
    ] : []),
  ]);
  let finishSibling!: () => void;
  const sibling = new Promise<RunResult>((resolve) => { finishSibling = () => resolve(result("SIBLING")); });
  let finishExpedited!: () => void;
  const expedited = new Promise<RunResult>((resolve) => { finishExpedited = () => resolve(result("EXPEDITED", prUrl)); });
  const starts: string[] = [];
  const merged = new Set<string>();
  let siblingReleased = false;
  let pressureRaised = false;
  const startsDuringSibling: string[] = [];
  const pressured = checkQueueGovernor(3, policy, { pressure: { availableMib: 0, floorMib: policy.memoryFloorMib } });
  const releaseWorkers = () => {
    siblingReleased = true;
    finishSibling();
    finishExpedited();
  };
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => merged.has(id),
    checkQueueGovernor: () => pressureRaised ? pressured : merged.has("FINISHED") ? growing : undefined,
    openPrCount: () => merged.has("FINISHED") ? growing.observedOpenCount : 0,
    readExpeditePastWipHistory: expeditePastWipHistoryReader(ledger.ledgerPath),
    log: (name, fields) => {
      ledger.log(name, fields);
      if (scenario === "pressure-after-selection" && name === "dispatch.selection_timing" &&
          fields?.site === "lane-refill" && Number(fields.candidates_examined) > 0) pressureRaised = true;
      if (merged.has("FINISHED") && (name === "dispatch.lane_parked" || name === "dispatch.lane_refill_held")) releaseWorkers();
    },
    runOne: async (id, opts) => {
      starts.push(id);
      opts?.onRunCreated?.(`${id}-run`);
      if (id === "SIBLING") return sibling;
      if (id === "FINISHED" || id === "ALSO_FINISHED") merged.add(id);
      if (id === "EXPEDITED" || id === "LATER") {
        if (starts.includes("SIBLING") && !siblingReleased) startsDuringSibling.push(id);
        if (id === "EXPEDITED" && twoLanes) return expedited;
        releaseWorkers();
      }
      return result(id);
    },
    checkStop: () => siblingReleased ? "test done" : undefined,
    sleep: async () => {},
  };
  await runDaemon(plan, deps, { laneCount: twoLanes ? 3 : 2, wipLimit: growing.wipLimit });
  const admitted = ledger.admissions().map((row) => [row.task_id, (row.governor as Record<string, unknown>).tier]);
  return { starts, startsDuringSibling, admitted, pressureRaised, ledgerPath: ledger.ledgerPath };
}

test("W1-T15171 criterion 1: a core-daemon refill admits an expedite while its sibling still builds", { timeout: 15_000 }, async (t) => {
  const refill = await runCoreRefill(t, "one-lane");
  assert.deepEqual(refill.startsDuringSibling, ["EXPEDITED"], `starts: ${refill.starts.join(", ")}`);
  assert.deepEqual(refill.admitted, [["EXPEDITED", "growing"]]);
});

test("W1-T15171 criterion 2: concurrent core-daemon refills admit only one expedited build", { timeout: 15_000 }, async (t) => {
  const refill = await runCoreRefill(t, "two-lanes");
  assert.ok(refill.starts.includes("ALSO_FINISHED"), "two lanes freed while a third remained active");
  assert.deepEqual(refill.startsDuringSibling, ["EXPEDITED"]);
  assert.deepEqual(refill.admitted, [["EXPEDITED", "growing"]]);
  assert.equal(refill.starts.includes("LATER"), false);
});

test("W1-T15171 criterion 3: a pressure hold arriving after refill selection still refuses the expedite", { timeout: 15_000 }, async (t) => {
  const refill = await runCoreRefill(t, "pressure-after-selection");
  assert.equal(refill.pressureRaised, true, "the expedited refill reached selection before pressure rose");
  assert.equal(refill.starts.includes("EXPEDITED"), false);
  assert.deepEqual(refill.admitted, []);
  // The refused lane parks on the governor reading that refused it, as a governed refill does, never retired.
  const rows = readLedgerLines(refill.ledgerPath);
  assert.ok(rows.some((row) => row.step === "dispatch.lane_parked" && row.reason === "governor: queue"));
  assert.equal(rows.some((row) => row.step === "dispatch.lane_refill_held" && row.reason === "governor: queue"), false);
});

// ── W1-T15171 review on the refill path: an expedite refill that selected nothing (or whose start the recheck refused)
// retired its lane, so a later-ready expedite, or ordinary work once the hold cleared, never started while a sibling
// built. Each scenario frees lane 0 under a WIP-only hold while SIBLING builds; the lane must park on "governor: queue"
// and a later dispatch tick must start the scenario's task in it while SIBLING is still building. ────────────────────

type ParkedScenario = "dependency-merges" | "hold-clears" | "read-fails" | "pressure-passes";

async function runParkedRefill(t: TestContext, scenario: ParkedScenario) {
  const ledger = expediteHistory(t);
  const { plan } = fixture(t, [
    { id: "FINISHED", priority: 1 },
    { id: "SIBLING", priority: 2 },
    { id: "URGENT", priority: 3, expedite: "fleet repair",
      depends_on: [scenario === "dependency-merges" ? "UPSTREAM" : "FINISHED"] },
    { id: "AFTER", priority: 4 },
    // Never ready here, so it is no first-wave pick; dependency-merges merges it (another daemon's build) mid-pass.
    { id: "UPSTREAM", priority: 50, depends_on: ["SIBLING"] },
  ]);
  // hold-clears / read-fails: the plan's only expedite has already merged, so an expedite refill selects nothing.
  const clears = scenario === "hold-clears" || scenario === "read-fails";
  const merged = new Set<string>(clears ? ["URGENT"] : []);
  let finishSibling!: () => void;
  const sibling = new Promise<RunResult>((resolve) => { finishSibling = () => resolve(result("SIBLING")); });
  let siblingReleased = false;
  const releaseWorkers = () => { siblingReleased = true; finishSibling(); };
  let holdCleared = false;
  let pressureRaised = false;
  let pressureSeen = false;
  let wakePoll!: () => void;
  const poll = () => new Promise<void>((resolve) => { wakePoll = resolve; });
  let nextPoll = poll();
  const starts: string[] = [];
  const startsDuringSibling: string[] = [];
  const retired: Record<string, unknown>[] = [];
  t.after(() => { releaseWorkers(); wakePoll(); });
  const pressured = checkQueueGovernor(3, policy, { pressure: { availableMib: 0, floorMib: policy.memoryFloorMib } });
  const holding = () => merged.has("FINISHED") && !holdCleared;
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => {
      // read-fails: every merged-set read during the hold fails, so the expedite refill's own read fails.
      if (scenario === "read-fails" && holding()) throw new Error("projection unreadable");
      return (id) => merged.has(id);
    },
    checkQueueGovernor: () => pressureRaised ? pressured : holding() ? growing : undefined,
    openPrCount: () => holding() ? growing.observedOpenCount : 0,
    readExpeditePastWipHistory: expeditePastWipHistoryReader(ledger.ledgerPath),
    // A reader makes the in-flight dispatch tick run, and that tick re-decides a parked lane.
    checkFreshness: () => ({ stale: false }),
    log: (name, fields) => {
      ledger.log(name, fields);
      if (scenario === "pressure-passes" && !pressureSeen && name === "dispatch.selection_timing" &&
          fields?.site === "lane-refill" && Number(fields.candidates_examined) > 0) pressureRaised = pressureSeen = true;
      if (name === "dispatch.lane_parked" && fields?.reason === "governor: queue") {
        if (scenario === "dependency-merges") merged.add("UPSTREAM");
        if (clears) holdCleared = true;
        if (scenario === "pressure-passes" && pressureSeen) pressureRaised = false;
        wakePoll();
      }
      // Observe retirement before the sibling is released. Cleanup may legitimately hold a lane on stop.
      if (name === "dispatch.lane_refill_held" && fields?.finished_task === "FINISHED" && !siblingReleased) {
        retired.push(fields);
        releaseWorkers();
      }
    },
    runOne: async (id, opts) => {
      starts.push(id);
      opts?.onRunCreated?.(`${id}-run`);
      if (id === "SIBLING") return sibling;
      if (id === "FINISHED") merged.add(id);
      else {
        if (!siblingReleased) startsDuringSibling.push(id);
        releaseWorkers();
      }
      return result(id);
    },
    checkStop: () => siblingReleased ? "test done" : undefined,
    sleep: async () => {
      await nextPoll;
      nextPoll = poll();
    },
  };
  await runDaemon(plan, deps, { laneCount: 2, wipLimit: growing.wipLimit });
  const rows = readLedgerLines(ledger.ledgerPath);
  const admitted = rows.filter((row) => row.step === step)
    .map((row) => [row.task_id, (row.governor as Record<string, unknown>).tier]);
  const parked = rows.filter((row) => row.step === "dispatch.lane_parked").map((row) => row.reason);
  return { starts, startsDuringSibling, admitted, parked, retired, pressureSeen };
}

test("W1-T15171 criterion 1: an expedite refill that selects nothing parks, then admits the expedite once ready", { timeout: 15_000 }, async (t) => {
  const refill = await runParkedRefill(t, "dependency-merges");
  assert.ok(refill.parked.includes("governor: queue"), JSON.stringify(refill.parked));
  assert.deepEqual(refill.retired, [], "the freed lane is never retired while SIBLING builds");
  assert.deepEqual(refill.startsDuringSibling, ["URGENT"], `starts: ${refill.starts.join(", ")}`);
  assert.deepEqual(refill.admitted, [["URGENT", "growing"]]);
});

test("W1-T15171 criterion 3: an expedite refill that selects nothing parks, so ordinary work refills once the hold clears", { timeout: 15_000 }, async (t) => {
  const refill = await runParkedRefill(t, "hold-clears");
  assert.ok(refill.parked.includes("governor: queue"), JSON.stringify(refill.parked));
  assert.deepEqual(refill.retired, []);
  assert.deepEqual(refill.startsDuringSibling, ["AFTER"], `starts: ${refill.starts.join(", ")}`);
  assert.deepEqual(refill.admitted, [], "ordinary work is admitted with no expedite row");
});

test("W1-T15171 criterion 3: an expedite refill whose read fails parks, so ordinary work refills once the hold clears", { timeout: 15_000 }, async (t) => {
  const refill = await runParkedRefill(t, "read-fails");
  assert.ok(refill.parked.includes("governor: queue"), JSON.stringify(refill.parked));
  assert.deepEqual(refill.retired, [], "a failed expedite read never retires the lane while SIBLING builds");
  assert.deepEqual(refill.startsDuringSibling, ["AFTER"], `starts: ${refill.starts.join(", ")}`);
  assert.deepEqual(refill.admitted, []);
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("W1-T15171 criterion 3: an empty expedited refill preserves ordinary build demand under review precedence", { timeout: 15_000 }, async (t) => {
  for (const historyWired of [false, true]) {
    const ledger = expediteHistory(t);
    const workers = ["FIRST", "SECOND", "SIBLING"];
    const { plan } = fixture(t, [
      ...workers.map((id, index) => ({ id, priority: index + 1 })),
      { id: "ORDINARY", priority: 4 },
      { id: "MERGED", priority: 5, expedite: "operator request" },
    ]);
    const merged = new Set(["MERGED"]);
    const released = new Map(workers.map((id) => [id, deferred<RunResult>()]));
    const initial = deferred<void>();
    const firstHeld = deferred<unknown>();
    const secondHeld = deferred<unknown>();
    const starts: string[] = [];
    const epoch = Date.UTC(2026, 0, 1);
    let now = epoch;
    let wipHeld = false;
    let stopped = false;
    let historyReads = 0;
    const readHistory = expeditePastWipHistoryReader(ledger.ledgerPath);
    const recordWait = (prNumber: number, since: number) => {
      const headSha = `head-${prNumber}`;
      yieldingFixClaim("light", () => ({ admitted: true }), [
        { step: "review.capacity", reason: PRECEDENCE_WIDTH_REASON },
        { step: "sweep.disposed", pr_number: prNumber, head_sha: headSha, blocker: "awaiting-review", blocker_since: new Date(since).toISOString() },
      ], now, undefined, [{ prNumber, headSha, checksState: "green" }]);
    };
    const finish = (id: string) => { merged.add(id); released.get(id)!.resolve(result(id)); };
    const daemon = runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => (id) => merged.has(id),
      checkQueueGovernor: () => wipHeld ? growing : undefined,
      openPrCount: () => wipHeld ? 3 : 0,
      ...(historyWired ? { readExpeditePastWipHistory: () => { historyReads++; return readHistory(); } } : {}),
      now: () => new Date(now),
      log: (step, fields) => {
        ledger.log(step, fields);
        if (step !== "dispatch.lane_refill_held") return;
        if (fields?.finished_task === "FIRST") firstHeld.resolve(fields.reason);
        if (fields?.finished_task === "SECOND") secondHeld.resolve(fields.reason);
      },
      runOne: async (id) => {
        starts.push(id);
        if (starts.length === workers.length) initial.resolve(undefined);
        return released.get(id)?.promise ?? result(id);
      },
      checkStop: () => stopped ? "test done" : undefined,
      sleep: async () => { await flush(); if (merged.has("SIBLING")) stopped = true; },
    }, { laneCount: 3, wipLimit: 10, pollIntervalMs: 1000, max: 4 });
    try {
      await initial.promise;
      now = epoch + 10_000;
      recordWait(12, epoch);
      finish("FIRST");
      assert.match(String(await firstHeld.promise), /^review precedence hold:/);
      // The first refill offered ORDINARY and stamped its wait. The next lane frees while WIP and that review still hold.
      now = epoch + 12_000;
      recordWait(12, epoch);
      wipHeld = true;
      finish("SECOND");
      assert.match(String(await secondHeld.promise), /^review precedence hold:/);
      assert.equal(historyReads > 0, historyWired);
      // The stamp the first refill wrote (epoch + 10 s) survived the second: a fix round that began waiting after it yields to it.
      // (W1-T15456: a waiting review now holds the build however long it waited, so the stamp is read on the fix side.)
      now = epoch + 16_000;
      wipHeld = false;
      const fixRound = yieldingFixClaim("light", () => ({ admitted: true as const }), [
        { step: "review.capacity", reason: PRECEDENCE_WIDTH_REASON },
        { step: "sweep.disposed", pr_number: 14, head_sha: "head-14", blocker: "own-red", blocker_since: new Date(epoch + 13_000).toISOString() },
      ], now, undefined, [])({ prNumber: 14 });
      assert.equal(fixRound.admitted, false, `history wired: ${historyWired}`);
      assert.match((fixRound as { reason: string }).reason, new RegExp(`since ${new Date(epoch + 10_000).toISOString().replace(/\./g, "\\.")}`));
      // With no review waiting, ORDINARY takes the next freed lane.
      yieldingFixClaim("light", () => ({ admitted: true }), [], now, undefined, []);
      finish("SIBLING");
      await daemon;
      assert.deepEqual(starts, [...workers, "ORDINARY"], `history wired: ${historyWired}`);
    } finally {
      stopped = true;
      for (const id of workers) finish(id);
      await daemon;
      recordBuildDemandSince(undefined);
      yieldingFixClaim("light", () => ({ admitted: true }), [], now, undefined, []);
    }
  }
});

test("W1-T15171 criterion 1: an expedite the start recheck refused parks its lane and is admitted once pressure passes", { timeout: 15_000 }, async (t) => {
  const refill = await runParkedRefill(t, "pressure-passes");
  assert.equal(refill.pressureSeen, true, "the expedite reached selection before pressure rose");
  assert.ok(refill.parked.includes("governor: queue"), JSON.stringify(refill.parked));
  assert.deepEqual(refill.retired, []);
  assert.deepEqual(refill.startsDuringSibling, ["URGENT"], `starts: ${refill.starts.join(", ")}`);
  assert.deepEqual(refill.admitted, [["URGENT", "growing"]]);
});

test("W1-T15171 criterion 2: a restarted core daemon holds while the admitted build's PR is open", async (t) => {
  const ledger = expediteHistory(t);
  // The child writes its own run rows; the daemon writes only the admission.
  await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => {
    appendLedger(ledger.ledgerPath, { run_id: `${id}-run`, task_id: id, step: "run.start" });
    appendLedger(ledger.ledgerPath, { run_id: `${id}-run`, task_id: id, step: "pr.opened", pr_url: prUrl });
    return result(id, prUrl);
  });
  assert.equal(ledger.admissions().length, 1);
  const restarted = await coreDaemon(t, ledger.ledgerPath, ledger.log);
  assert.deepEqual(restarted.dispatched, [], "a second expedite waits for the first PR");
  assert.equal(restarted.sleeps, 3);
  ledger.log("pr.terminal", { state: "merged", pr_url: prUrl });
  assert.deepEqual((await coreDaemon(t, ledger.ledgerPath, ledger.log)).dispatched, ["FIRST"]);
  assert.equal(ledger.admissions().length, 2);
});

test("W1-T15171 criterion 3: the core daemon loop admits no expedited task under a pressure hold", async (t) => {
  const ledger = expediteHistory(t);
  const pressured = checkQueueGovernor(3, policy, {
    pressure: { availableMib: policy.memoryFloorMib, floorMib: policy.memoryFloorMib },
    adaptiveBound: policy.wipLimit,
  });
  assert.equal(pressured.pressureHeld, true);
  const held = await coreDaemon(t, ledger.ledgerPath, ledger.log, pressured);
  assert.deepEqual(held.dispatched, []);
  assert.equal(ledger.admissions().length, 0);
});

test("W1-T15171 criterion 3: a core daemon defers on an unreadable final expedite reading and dispatches after it recovers", async (t) => {
  const ledger = expediteHistory(t);
  let reads = 0;
  const run = await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id), {
    openPrCount: () => 0,
    pendingKicks: () => [{ taskId: "ORDINARY", origin: "console" }],
    checkQueueGovernor: () => {
      if (++reads === 1) return growing;
      if (reads === 2) throw "queue board count is unreadable";
      return undefined;
    },
  });
  assert.deepEqual(run.dispatched, ["ORDINARY"]);
  assert.equal(run.sleeps, 1);
  assert.deepEqual(ledger.admissions(), []);
  const held = readLedgerLines(ledger.ledgerPath).filter((row) => row.step === "daemon.governor_check_failed");
  assert.deepEqual(held.map(({ source, error }) => [source, error]), [["queue", "queue board count is unreadable"]]);
});

test("W1-T15171 criterion 3: an expedite tick starts no ordinary work: a kick waits, and no expedited candidate defers as the hold", async (t) => {
  const ledger = expediteHistory(t);
  const cleared: string[] = [];
  const kicked = await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id), {
    pendingKicks: () => [{ taskId: "ORDINARY", origin: "console" }],
    clearKick: (taskId) => { cleared.push(taskId); },
  });
  assert.deepEqual(kicked.dispatched, ["FIRST"], "the ordinary kick is not started past the hold");
  assert.deepEqual(cleared, [], "the kick stays pending for the hold to clear");
  // Every ready expedite merged: the expedite tick selects nothing and defers on the WIP hold it passed.
  const empty = expediteHistory(t);
  const merged = new Set(["FIRST", "LATER"]);
  const held = await coreDaemon(t, empty.ledgerPath, empty.log, growing, 2, (id) => result(id), {
    refreshMerged: () => (id) => merged.has(id),
  });
  assert.deepEqual(held.dispatched, []);
  assert.equal(held.sleeps, 2);
  assert.equal(empty.admissions().length, 0);
  const deferrals = readLedgerLines(empty.ledgerPath).filter((row) => row.step === "daemon.queue_governor");
  assert.ok(deferrals.length >= 2 && deferrals.every((row) => row.tier === "growing"), JSON.stringify(deferrals));
});

test("W1-T15171 criterion 3: an ordinary kick survives the expedite-only hold until its dependency merges", async (t) => {
  for (const historyWired of [false, true]) {
    const ledger = expediteHistory(t);
    const { plan } = fixture(t, [
      { id: "ORDINARY", priority: 1 },
      { id: "PREREQUISITE", priority: 2 },
      { id: "KICKED", priority: 3, depends_on: ["PREREQUISITE"] },
      { id: "MERGED", priority: 4, expedite: "operator request" },
    ]);
    let holdCleared = false;
    let kickPending = true;
    const clears: Array<{ id: string; holdCleared: boolean }> = [];
    const started: string[] = [];
    await runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => (id) => id === "MERGED" || (holdCleared && id === "PREREQUISITE"),
      checkQueueGovernor: () => holdCleared ? undefined : growing,
      readExpeditePastWipHistory: historyWired ? expeditePastWipHistoryReader(ledger.ledgerPath) : undefined,
      pendingKicks: () => kickPending ? [{ taskId: "KICKED", origin: "console" }] : [],
      clearKick: (id) => { clears.push({ id, holdCleared }); kickPending = false; },
      log: ledger.log,
      runOne: async (id) => { started.push(id); return result(id); },
      checkStop: () => started.length > 0 ? "test done" : undefined,
      sleep: async () => { holdCleared = true; },
    }, { laneCount: 1, wipLimit: 10, max: 1 });
    const rows = readLedgerLines(ledger.ledgerPath);
    assert.equal(rows.filter((row) => row.step === "daemon.queue_governor").length, 1);
    assert.deepEqual(started, ["KICKED"], `history wired: ${historyWired}`);
    assert.deepEqual(clears, [{ id: "KICKED", holdCleared: true }]);
    assert.equal(rows.some((row) => row.step === "console.kick_refused"), false);
  }
});

test("W1-T15171 criterion 3: an expedite-only tick cannot page for held ordinary work", async (t) => {
  for (const kind of ["expedite-only", "ordinary"] as const) {
    const ledger = expediteHistory(t);
    const { plan } = fixture(t, [
      { id: "ORDINARY", priority: 1 },
      { id: "MERGED", priority: 2, expedite: "operator request" },
    ]);
    let sleeps = 0;
    let pages = 0;
    const epoch = Date.UTC(2026, 0, 1);
    await runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => (id) => id === "MERGED",
      checkQueueGovernor: () => kind === "expedite-only" ? growing : undefined,
      openPrCount: () => 3,
      readExpeditePastWipHistory: expeditePastWipHistoryReader(ledger.ledgerPath),
      // Keep the ordinary candidate stalled during the unheld control ticks so the detector can page.
      isIndependentFailureBlocked: () => kind === "ordinary",
      now: () => new Date(epoch + sleeps * 3_600_000),
      log: ledger.log,
      runOne: async (id) => assert.fail(`unexpected start: ${id}`),
      onNoTaskStarted: () => { pages++; },
      checkStop: () => sleeps >= 4 ? "test done" : undefined,
      sleep: async () => { sleeps++; },
    }, { laneCount: 3, wipLimit: 10, pollIntervalMs: 1000 });
    assert.equal(sleeps, 4, kind);
    const rows = readLedgerLines(ledger.ledgerPath);
    assert.equal(rows.filter((row) => row.step === "daemon.queue_governor").length, kind === "expedite-only" ? 4 : 0, kind);
    assert.equal(rows.filter((row) => row.step === "dispatch.selection_timing").length, 4, kind);
    assert.equal(pages, kind === "expedite-only" ? 0 : 1, kind);
  }
});

test("W1-T15171 criterion 3: an empty expedite-only tick preserves ordinary build demand through review precedence", async (t) => {
  t.after(() => recordBuildDemandSince(undefined));
  const ledger = expediteHistory(t);
  const { plan } = fixture(t, [
    { id: "ORDINARY", priority: 1 },
    { id: "MERGED", priority: 2, expedite: "operator request" },
  ]);
  const pressure = checkQueueGovernor(3, policy, {
    pressure: { availableMib: policy.memoryFloorMib, floorMib: policy.memoryFloorMib },
    adaptiveBound: policy.wipLimit,
  });
  const epoch = Date.UTC(2026, 0, 1);
  const fixWaitingSince = new Date(epoch + 60_000).toISOString();
  const fixAdmissions: boolean[] = [];
  const started: string[] = [];
  let sleeps = 0;
  let initialGovernorReads = 0;
  await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => id === "MERGED",
    checkQueueGovernor: () => {
      if (sleeps === 0) return ++initialGovernorReads === 1 ? undefined : pressure;
      return sleeps === 1 || sleeps === 2 ? growing : undefined;
    },
    openPrCount: () => 3,
    readExpeditePastWipHistory: expeditePastWipHistoryReader(ledger.ledgerPath),
    isIndependentFailureBlocked: () => sleeps === 3,
    now: () => new Date(epoch + sleeps * 300_000),
    log: ledger.log,
    runOne: async (id) => { started.push(id); return result(id); },
    checkStop: () => sleeps >= 4 ? "test done" : undefined,
    sleep: async () => {
      sleeps++;
      const claim = yieldingFixClaim("light", () => ({ admitted: true }), [
        { step: "review.capacity", reason: PRECEDENCE_WIDTH_REASON },
        { step: "sweep.disposed", pr_number: 12, blocker: "own-red", blocker_since: fixWaitingSince },
      ], epoch + sleeps * 300_000, undefined, []);
      fixAdmissions.push(claim({ prNumber: 12 }).admitted);
    },
  }, { laneCount: 1, wipLimit: 10, pollIntervalMs: 1000 });
  assert.deepEqual(started, []);
  const rows = readLedgerLines(ledger.ledgerPath);
  assert.deepEqual(rows.filter((row) => row.step === "daemon.queue_governor").map((row) => row.held_by), ["memory", "wip", "wip"]);
  assert.equal(rows.filter((row) => row.step === "dispatch.selection_timing").length, 4);
  assert.deepEqual(fixAdmissions, [false, false, false, true],
    "memory stamps demand, review-held expedite selections preserve it, and a later ordinary empty selection clears it");
});

// ── W1-T15171 review at 13:09Z on d92219dbd3: the core daemon wrote only the admission, so a run refused before
// run.start, or lost after it, was never settled and held every later expedite. Each case below ends the admitted
// FIRST run, then a daemon with FIRST held elsewhere (nothing running, LATER ready) must admit LATER. ──────────────

const firstHeld: Partial<DaemonDeps> = { isIndependentFailureBlocked: (id) => id === "FIRST" };

test("W1-T15171 criterion 1: a core-daemon expedite refused before run.start releases the hold for the next one", async (t) => {
  const ledger = expediteHistory(t);
  const refused = await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3,
    (id) => ({ taskId: id, runId: `${id}-run`, merged: false, costUsd: 0, verdict: "blocked_illformed" }));
  assert.deepEqual(refused.dispatched, ["FIRST"]);
  const next = await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id), firstHeld);
  assert.deepEqual(next.dispatched, ["LATER"]);
  assert.deepEqual(ledger.admissions().map((row) => row.task_id), ["FIRST", "LATER"]);
});

test("W1-T15171 criterion 2: a core-daemon expedite lost after run.start releases the hold for the next one", async (t) => {
  const ledger = expediteHistory(t);
  const lost = await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => {
    appendLedger(ledger.ledgerPath, { run_id: `${id}-run`, task_id: id, step: "run.start" });
    throw new Error(`run child ${id}-run lost: the child exited without a status`);
  });
  assert.deepEqual(lost.dispatched, ["FIRST"]);
  const settled = readLedgerLines(ledger.ledgerPath).filter((row) => row.step === "dispatch.expedite_past_wip_settled");
  assert.deepEqual(settled.map((row) => [row.task_id, row.build_run_id, row.pr_url]), [["FIRST", "FIRST-run", undefined]]);
  assert.deepEqual((await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id), firstHeld)).dispatched, ["LATER"]);
});

test("W1-T15171 criterion 2: a core-daemon expedite that ends with its PR open stays in flight until the PR is terminal", async (t) => {
  const ledger = expediteHistory(t);
  await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id, prUrl));
  const held = await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id), firstHeld);
  assert.deepEqual(held.dispatched, [], "the settled run's open PR still counts as in flight");
  ledger.log("pr.terminal", { state: "closed", pr_url: prUrl });
  assert.deepEqual((await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id), firstHeld)).dispatched, ["LATER"]);
});

test("W1-T15171 criterion 2: a lost run whose daemon died too is settled by the same task's rerun and merge", async (t) => {
  const ledger = expediteHistory(t);
  ledger.log(step, { task_id: "FIRST", governor: {} });
  appendLedger(ledger.ledgerPath, { run_id: "FIRST-run-1", task_id: "FIRST", step: "run.start" });
  const held = await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 2, (id) => result(id), firstHeld);
  assert.deepEqual(held.dispatched, [], "the lost run still counts until something ends it");
  appendLedger(ledger.ledgerPath, { run_id: "FIRST-run-2", task_id: "FIRST", step: "run.start" });
  appendLedger(ledger.ledgerPath, { run_id: "FIRST-run-2", task_id: "FIRST", step: "verdict", verdict: "merged" });
  assert.deepEqual((await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id), firstHeld)).dispatched, ["LATER"]);
});

test("W1-T15171 criterion 2: a restarted daemon settles the admitted build it adopts once that child ends", async (t) => {
  const ledger = expediteHistory(t);
  ledger.log(step, { task_id: "FIRST", governor: {} });
  appendLedger(ledger.ledgerPath, { run_id: "FIRST-run", task_id: "FIRST", step: "run.start" });
  // The child the previous daemon spawned is lost while this daemon watches it.
  const settled = Promise.reject<RunResult>(new Error("run child FIRST-run lost"));
  settled.catch((reason: unknown) => void reason);
  const child = { started: true, runId: "FIRST-run", dir: "/nowhere", pid: 1, taskId: "FIRST", settled,
    abort: async () => ({}) };
  const adopted = await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id), {
    adoptRunChildren: () => [child] as never,
  });
  const rows = readLedgerLines(ledger.ledgerPath).filter((row) => row.step === "dispatch.expedite_past_wip_settled");
  assert.deepEqual(rows.map((row) => [row.task_id, row.build_run_id]), [["FIRST", "FIRST-run"]]);
  const later = adopted.dispatched.includes("LATER") ? adopted.dispatched
    : (await coreDaemon(t, ledger.ledgerPath, ledger.log, growing, 3, (id) => result(id), firstHeld)).dispatched;
  assert.ok(later.includes("LATER"), JSON.stringify(later));
});
