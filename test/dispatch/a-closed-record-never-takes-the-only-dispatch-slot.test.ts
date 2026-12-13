/**
 * W1-T16812: a closed task record (status done or merged, no merged credit) never takes the only dispatch slot.
 *
 * W1-T16030 keeps such a record in the eligible order and withholds it after lane packing. Two moves could still put it
 * at the head of that order: the machine share (the oldest dated machine-authored task) and the one-lane expedite yield
 * (the first ordinary task). At a lane budget of 1 the closed head took the only slot, was withheld, and the pass
 * started nothing, every pass. These suites drive the selector directly and through the daemon's own tick, with the
 * ledger rows and cost-of-delay context the daemon reads in production.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runDaemon } from "#src/lib/daemon.js";
import type { DispatchScoreInputs, DispatchValueContext } from "#src/lib/dispatch-value.js";
import {
  EXPEDITE_YIELDED_STEP, MACHINE_SHARE_STEP, machineShareStarts, runnableCandidates,
  type MachineShareMove, type NextRunnableOpts,
} from "#src/lib/drain.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { assertLintClean, taskRulingPin } from "#src/lib/task-linter.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 12, 21, 2);
const EXPEDITE = "operator asked for the next lane";

function task(id: string, overrides: Partial<Task> = {}): Task {
  const value: Task = {
    id, title: id, repo: "remudero", type: "implement", verify: "auto", risk: "low",
    status: "queued", attempts: 0, origin: "architect", depends_on: [],
    files: [`src/${id}.ts`], priority: 1,
    acceptance: [{ claim: "the selector returns runnable tasks", proof: "grep: runnableCandidates in src/lib/drain.ts" }],
    ...overrides,
  };
  // A machine filing reaches verify:auto only through a pinned proceed ruling (Law 5), as the released records did.
  if (value.author_class === "machine") {
    value.risk_ruling = {
      verdict: "low", action: "proceed", confidence: 0.9, reasons: ["one slow test, its own file"],
      judged_at: "2026-10-07T12:00:00.000Z", pin: taskRulingPin(value),
    };
  }
  assertLintClean(value);
  return value;
}

// The production shape of the record that stalled one lane: retired as done by a gardener with no merged credit,
// machine-authored, priority 2.5, filed 66 days before the pass. A fake id: never the real retired record's.
const closedMachine = task("W1-T98101", {
  status: "done", author_class: "machine", origin: "ci-learning:9362:test-slow", priority: 2.5,
});
const ordinary = task("W1-T98102", { priority: 3 });
const openMachine = task("W1-T98103", { author_class: "machine", origin: "ci-learning:9400:test-slow", priority: 3 });
const expedited = task("W1-T98104", { expedite: EXPEDITE });
const previous = task("W1-T98105", { expedite: EXPEDITE });
// A closed record the stride order puts first (the investigation's `closedHead`).
const closedHead = task("W1-T98106", { status: "done", priority: 0.5 });

const plan = (tasks: readonly Task[]): Plan => ({ tasks: [...tasks], byId: new Map(tasks.map((t) => [t.id, t])) });
const notMerged = () => false;
const ids = (tasks: readonly Task[]) => tasks.map((t) => t.id);

function dispatchContext(ages: ReadonlyMap<string, number>): DispatchValueContext {
  return {
    scoreByClass: new Map(), openDependentFanoutByTaskId: new Map(),
    costOfDelayInputsByTaskId: new Map([...ages].map(([id, filing_age_ms]): [string, DispatchScoreInputs] => [
      id, { filing_age_ms, priority_head_start: 1, median_wait_ms: HOUR, urgency: 1, dependent_value: 0, starts: 0 },
    ])),
  };
}

/** `n` run.start rows as the worker writes them, every one of a task no machine authored, inside the share window. */
function operatorRunStarts(n: number): Record<string, unknown>[] {
  return Array.from({ length: n }, (_, i) => ({
    ts: new Date(NOW - (i + 1) * 20 * 60_000).toISOString(), step: "run.start",
    task_id: `W1-T${97000 + i}`, run_id: `run-W1-T${97000 + i}-${i}`,
  }));
}

interface DaemonPass { started: string[]; rows: Record<string, unknown>[] }

/** One daemon at one lane over `ledger`: it reads the rows, writes its own, and stops after a few idle polls. */
async function driveDaemon(tasks: readonly Task[], ledger: Record<string, unknown>[], ages: ReadonlyMap<string, number>,
  nowMs = NOW): Promise<DaemonPass> {
  const started: string[] = [];
  let polls = 0;
  const merged = new Set<string>();
  const record = (step: string, fields: Record<string, unknown>) => ledger.push({ ts: fixedClock(nowMs).iso(), step, ...fields });
  await runDaemon(plan(tasks), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs),
    refreshMerged: () => (id) => merged.has(id),
    readLedgerLines: () => ledger.map((row) => JSON.stringify(row)),
    buildDispatchValueContext: () => dispatchContext(ages),
    log: (step, fields) => { record(step, fields ?? {}); },
    sleep: async () => {},
    checkStop: () => (++polls > 4 ? "test stop" : undefined),
    runOne: async (id) => {
      started.push(id);
      await Promise.resolve();
      record("run.start", { task_id: id, run_id: `run-${id}`, ts: fixedClock(nowMs + 37).iso() });
      merged.add(id);
      return { taskId: id, runId: `run-${id}`, merged: true, verdict: "merged", costUsd: 0 };
    },
  }, { laneCount: 1, max: 1 });
  return { started, rows: ledger };
}

test("W1-T16812 criterion 1: the machine share never moves a closed record, so one lane starts the ordinary task", async () => {
  const tasks = [closedMachine, ordinary];
  const ages = new Map([[closedMachine.id, 66 * DAY], [ordinary.id, 2 * DAY]]);
  const rows = operatorRunStarts(54);
  const starts = machineShareStarts(rows, plan(tasks).byId, NOW);
  assert.equal(starts.length, 54, "the reader counted every start in the window");
  assert.equal(starts.filter((s) => s.authorClass === "machine").length, 0, "machine starts 0 of 54");

  const select = (selectTasks: readonly Task[], selectAges: ReadonlyMap<string, number>) => {
    const moved: Array<[string, MachineShareMove]> = [];
    const picked = runnableCandidates(plan(selectTasks), notMerged, 1, {
      clock: fixedClock(NOW), dispatchValueContext: dispatchContext(selectAges),
      machineShare: { queueJudgeStaleMs: HOUR, starts, nowMs: () => NOW, onMoved: (t, move) => moved.push([t.id, move]) },
    });
    return { picked: ids(picked), moved };
  };
  const alone = select(tasks, ages);
  assert.deepEqual(alone.picked, [ordinary.id], "the only slot goes to the startable ordinary task");
  assert.deepEqual(alone.moved.map(([id]) => id), [], "the share has no startable machine task to move");

  // The share still serves an open machine task, the oldest dated one, and the closed record never takes its place.
  const withOpen = select([...tasks, openMachine], new Map([...ages, [openMachine.id, 5 * DAY]]));
  assert.deepEqual(withOpen.picked, [openMachine.id]);
  assert.deepEqual(withOpen.moved, [[openMachine.id, { share: 0.25, machine_starts: 0, starts: 54, queue_judge_fresh: true, queue_judge_stale_ms: HOUR }]]);

  // Through the daemon: it reads the 54 run.start rows from the ledger and writes its own dispatch.machine_share rows.
  const pass = await driveDaemon(tasks, rows.map((row) => ({ ...row })), ages);
  assert.deepEqual(pass.started, [ordinary.id], "the daemon's one lane starts the ordinary task");
  const shareRows = pass.rows.filter((row) => row.step === MACHINE_SHARE_STEP);
  assert.equal(shareRows.some((row) => row.task_id === closedMachine.id), false, "no machine-share row names the closed record");
});

test("W1-T16812 criterion 2: the one-lane expedite yield names a startable ordinary task, never a closed record", async () => {
  const select = (tasks: readonly Task[], ready: ReadonlyMap<string, number>, extra: NextRunnableOpts = {}) => {
    const yields: Record<string, unknown>[] = [];
    const picked = runnableCandidates(plan(tasks), notMerged, 1, {
      clock: fixedClock(NOW), previousStartExpedited: true, expediteLanes: 1, readySinceById: ready,
      onExpediteYielded: (row) => yields.push({ ...row }), ...extra,
    });
    return { picked: ids(picked), yields };
  };
  const ready = new Map([[closedHead.id, NOW - 66 * DAY], [expedited.id, NOW - DAY], [ordinary.id, NOW - 2 * DAY]]);
  assert.deepEqual(select([closedHead, expedited, ordinary], ready), {
    picked: [ordinary.id],
    yields: [{ expedited: expedited.id, ordinary: ordinary.id, expedited_wait_ms: DAY, ordinary_wait_ms: 2 * DAY, lanes: 1 }],
  });
  assert.deepEqual(select([closedHead, expedited], ready), { picked: [expedited.id], yields: [] },
    "with no startable ordinary task there is no yield and the expedited task starts");
  // A closed record carrying an expedite is not the expedited side of a yield either.
  const closedExpedited = task("W1-T98107", { status: "done", expedite: EXPEDITE, priority: 0.5 });
  const closedSide = select([closedExpedited, ordinary], new Map([[closedExpedited.id, NOW - DAY], [ordinary.id, NOW - 2 * DAY]]));
  assert.deepEqual(closedSide, { picked: [ordinary.id], yields: [] });

  // Through the daemon: the first pass starts an expedited task (its rows make the next start's turn ordinary), and the
  // next pass reads readySince from the same cost-of-delay context the daemon builds.
  const ages = new Map([[previous.id, 3 * DAY], [closedHead.id, 66 * DAY], [expedited.id, DAY], [ordinary.id, 2 * DAY]]);
  const ledger: Record<string, unknown>[] = [];
  const first = await driveDaemon([previous], ledger, ages, NOW - HOUR);
  assert.deepEqual(first.started, [previous.id]);
  const second = await driveDaemon([closedHead, expedited, ordinary], ledger, ages);
  assert.deepEqual(second.started, [ordinary.id]);
  assert.deepEqual(ledger.filter((row) => row.step === EXPEDITE_YIELDED_STEP).map(({ ts, step, ...row }) => row), [
    { expedited: expedited.id, ordinary: ordinary.id, expedited_wait_ms: DAY, ordinary_wait_ms: 2 * DAY, lanes: 1 },
  ]);
  const yieldLedger: Record<string, unknown>[] = [];
  await driveDaemon([previous], yieldLedger, ages, NOW - HOUR);
  const noOrdinary = await driveDaemon([closedHead, expedited], yieldLedger, ages);
  assert.deepEqual(noOrdinary.started, [expedited.id], "with no startable ordinary task the expedited task is picked");
  assert.deepEqual(yieldLedger.filter((row) => row.step === EXPEDITE_YIELDED_STEP), [], "and no yield row is written");
});

test("W1-T16812 criterion 3: a one-slot pass whose order puts a closed record first starts one startable task", async () => {
  const pick = (tasks: readonly Task[], inFlight: readonly Task[] = []) =>
    ids(runnableCandidates(plan(tasks), notMerged, 1, { inFlight }));
  assert.deepEqual(pick([closedHead, ordinary]), [ordinary.id]);
  // The closed record shares the ordinary task's file: it can never start, so it holds nothing.
  assert.deepEqual(pick([{ ...closedHead, files: ordinary.files }, ordinary]), [ordinary.id]);
  // Not a task that overlaps in-flight work: the startable one past it.
  const running = task("W1-T98108");
  const overlapsRunning = task("W1-T98109", { files: running.files, priority: 1 });
  const disjoint = task("W1-T98110", { priority: 2 });
  assert.deepEqual(pick([closedHead, overlapsRunning, disjoint], [running]), [disjoint.id]);
  // With nothing startable past the closed record the pass stays empty, exactly as W1-T16030 left it.
  assert.deepEqual(pick([closedHead, overlapsRunning], [running]), []);
  assert.deepEqual(pick([closedHead]), []);

  // Through the daemon's tick at one lane, with no machine share, expedite or stride move involved.
  const pass = await driveDaemon([closedHead, ordinary], [], new Map([[closedHead.id, 66 * DAY], [ordinary.id, 2 * DAY]]));
  assert.deepEqual(pass.started, [ordinary.id]);
});

test("W1-T16812 criterion 4: invariant closed-parity-when-nonempty", () => {
  // A closed record keeps its place in ordering and packing while withholding still leaves a pick: W1-T16030's
  // answer, frozen from origin/main. Here the closed record's file keeps W1-T98112 out of the two-slot pack.
  const sharedFile = task("W1-T98111", { status: "done", files: ["src/shared.ts"], priority: 0.5 });
  const onShared = task("W1-T98112", { files: ["src/shared.ts"], priority: 1 });
  const elsewhere = task("W1-T98113", { priority: 2 });
  assert.deepEqual(ids(runnableCandidates(plan([sharedFile, onShared, elsewhere]), notMerged, 2)), [elsewhere.id]);
  assert.deepEqual(ids(runnableCandidates(plan([sharedFile, onShared, elsewhere]), notMerged, 3)), [elsewhere.id]);

  // A plan with no closed record selects exactly as on origin/main, across budgets, in-flight work, the share and the
  // expedite lane.
  const a = task("W1-T98121", { priority: 1 });
  const b = task("W1-T98122", { priority: 1, files: a.files });
  const c = task("W1-T98123", { priority: 2 });
  const m = task("W1-T98124", { author_class: "machine", origin: "ci-learning:9401:test-slow", priority: 3 });
  const e = task("W1-T98125", { expedite: EXPEDITE, priority: 2 });
  const open = [a, b, c, m, e];
  const share = { queueJudgeStaleMs: HOUR, starts: machineShareStarts(operatorRunStarts(8), plan(open).byId, NOW), nowMs: () => NOW };
  const ctx = dispatchContext(new Map([[m.id, 9 * DAY], [a.id, DAY], [b.id, DAY], [c.id, DAY], [e.id, HOUR]]));
  const ready = new Map([[a.id, NOW - DAY], [e.id, NOW - HOUR]]);
  const cases: Array<[string, number, NextRunnableOpts, string[]]> = [
    ["one lane", 1, {}, [e.id]],
    ["two lanes", 2, {}, [e.id, a.id]],
    ["four lanes", 4, {}, [e.id, a.id, c.id, m.id]],
    ["in flight", 2, { inFlight: [a] }, [e.id, c.id]],
    ["machine share", 2, { machineShare: share, dispatchValueContext: ctx }, [e.id, m.id]],
    ["expedite yield", 1, { previousStartExpedited: true, expediteLanes: 1, readySinceById: ready, clock: fixedClock(NOW) }, [a.id]],
  ];
  for (const [label, limit, opts, expected] of cases) {
    assert.deepEqual(ids(runnableCandidates(plan(open), notMerged, limit, opts)), expected, label);
  }
});
