import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runDrain, type DrainDeps } from "#src/lib/drain.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { checkQueueGovernor, DEFAULT_SWEEP_POLICY, expeditePastWipHistoryReader, logQueueGovernorDeferral,
  queueGovernorDeferralFields, type QueueGovernorResult } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const policy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 3 };
const growing = checkQueueGovernor(3, policy);
const prUrl = "https://github.com/o/r/pull/10";
const step = "dispatch.expedite_past_wip";

function fixture(t: TestContext) {
  const dir = makeTempDir("expedite-wip");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "tasks.yaml");
  writeFileSync(file, JSON.stringify([
    { id: "ORDINARY", priority: 1 },
    { id: "NOT_READY", priority: 2, expedite: "waiting for ordinary work", depends_on: ["ORDINARY"] },
    { id: "LATER", priority: 20, expedite: "operator request" },
    { id: "FIRST", priority: 10, expedite: "fleet repair" },
  ].map((task) => ({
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

// ── W1-T15171 review at src/lib/daemon.ts:10105: the lane refill read the ordinary governor check, so a lane freed under
// a growing WIP hold while a sibling built parked on "governor: queue" until the whole pool drained. Three lanes start
// A, B and C with the queue open; the hold then grows, and A's merge makes FIRST and SECOND (both expedited) ready. ────

/** A three-lane core daemon whose queue governor reads `hold` once every first-wave lane has started. `simultaneous`:
 *  A and B both merge at once, so two freed lanes decide together while C still builds. */
async function refillUnderHold(t: TestContext, hold: QueueGovernorResult, simultaneous = false) {
  const dir = makeTempDir("expedite-refill");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "tasks.yaml");
  writeFileSync(file, JSON.stringify([
    { id: "A", priority: 1 }, { id: "B", priority: 2 }, { id: "C", priority: 3 },
    { id: "FIRST", priority: 10, expedite: "fleet repair", depends_on: ["A"] },
    { id: "SECOND", priority: 20, expedite: "operator request", depends_on: ["A"] },
  ].map((task) => ({ title: task.id, repo: "remudero", type: "implement", files: [`src/${task.id}.ts`], status: "queued", ...task }))));
  const ledger = expediteHistory(t);
  const merged = new Set<string>();
  const settled = new Set<string>();
  const dispatched: string[] = [];
  const laneHolds: Record<string, unknown>[] = [];
  const gates = new Map<string, () => void>();
  const waits = new Map(["B", "C", "FIRST", "SECOND"].map((id) => [id, new Promise<void>((open) => gates.set(id, open))]));
  const release = (id: string) => gates.get(id)!();
  let holding = false;
  let stopped = false;
  let siblingsBusyAtFirst: boolean | undefined;
  let sleeps = 0;
  // Ends the test: every gated lane is released and the loop stops. One freed lane's hold ends it; with two freed
  // together, it ends once FIRST started and the other lane was held, SECOND started, or both lanes were held.
  const settle = () => {
    const heldLanes = new Set(laneHolds.map((row) => row.finished_task));
    const done = !simultaneous ? heldLanes.size > 0 : dispatched.includes("SECOND") ||
      (dispatched.includes("FIRST") && heldLanes.size > 0) || heldLanes.size === 2;
    if (!done || stopped) return;
    stopped = true;
    for (const id of gates.keys()) release(id);
  };
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => merged.has(id),
    checkQueueGovernor: () => (holding ? hold : undefined),
    openPrCount: () => (holding ? 3 : 0),
    readExpeditePastWipHistory: expeditePastWipHistoryReader(ledger.ledgerPath),
    log: (name, fields = {}) => {
      ledger.log(name, fields);
      if (!stopped && (name === "dispatch.lane_parked" || name === "dispatch.lane_refill_held") &&
        (fields.finished_task === "A" || fields.finished_task === "B")) {
        laneHolds.push({ step: name, ...fields });
        settle();
      }
    },
    runOne: async (id, opts) => {
      dispatched.push(id);
      opts?.onRunCreated?.(`${id}-run`);
      if (["A", "B", "C"].every((sibling) => dispatched.includes(sibling))) holding = true;
      if (id === "A" || (simultaneous && id === "B")) { merged.add(id); return result(id); }
      settle();
      if (id === "FIRST" && !simultaneous) {
        siblingsBusyAtFirst = !settled.has("B") && !settled.has("C");
        // B's lane frees while the admitted FIRST still builds: the in-flight guard must hold it.
        release("B");
      }
      await waits.get(id);
      settled.add(id);
      return result(id);
    },
    checkStop: () => (stopped || sleeps >= 3 ? "test done" : undefined),
    sleep: async () => { sleeps++; },
  };
  await runDaemon(loadPlan(file), deps, { laneCount: 3, wipLimit: 3 });
  return { ledger, dispatched, laneHolds, siblingsBusyAtFirst };
}

test("W1-T15171 criterion 1: a lane freed under a growing WIP hold admits one expedite while its siblings still build", async (t) => {
  assert.equal(growing.tier, "growing");
  assert.equal(growing.pressureHeld, false);
  const { ledger, dispatched, laneHolds, siblingsBusyAtFirst } = await refillUnderHold(t, growing);
  assert.deepEqual(dispatched.slice(0, 4), ["A", "B", "C", "FIRST"], JSON.stringify(dispatched));
  assert.equal(siblingsBusyAtFirst, true, "FIRST was admitted by the refill, not after the pool drained");
  const rows = readLedgerLines(ledger.ledgerPath);
  assert.ok(rows.some((row) => row.step === "dispatch.lane_refilled" && row.finished_task === "A" && row.next_task === "FIRST"),
    "A's own lane took FIRST");
  const admissions = ledger.admissions();
  assert.equal(admissions.length, 1);
  assert.equal(admissions[0]!.task_id, "FIRST");
  assert.deepEqual(admissions[0]!.governor, JSON.parse(JSON.stringify(queueGovernorDeferralFields(growing))));
  // The in-flight guard: B's lane freed while FIRST built, so SECOND waits and B's lane is held by the WIP governor.
  assert.equal(dispatched.includes("SECOND"), false);
  assert.deepEqual([laneHolds[0]?.finished_task, laneHolds[0]?.reason], ["B", "governor: queue"], JSON.stringify(laneHolds));
});

test("W1-T15171 criterion 3: a lane freed under a pressure-held queue admits no expedite", async (t) => {
  const pressured = checkQueueGovernor(3, policy, {
    pressure: { availableMib: policy.memoryFloorMib, floorMib: policy.memoryFloorMib },
    adaptiveBound: policy.wipLimit,
  });
  assert.equal(pressured.pressureHeld, true);
  const { ledger, dispatched, laneHolds } = await refillUnderHold(t, pressured);
  assert.deepEqual(dispatched, ["A", "B", "C"]);
  assert.equal(ledger.admissions().length, 0);
  assert.equal(laneHolds[0]?.finished_task, "A", JSON.stringify(laneHolds));
  assert.match(String(laneHolds[0]!.reason), /^governor: /);
});
