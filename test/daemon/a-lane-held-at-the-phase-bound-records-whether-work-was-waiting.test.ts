import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settleTurn } from "node:timers/promises";
import { DISPATCH_PHASE_REFILL_BOUND_MS, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { assertLintClean } from "#src/lib/task-linter.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MINUTE = 60_000;
const START = Date.parse("2026-11-18T13:00:00Z");
const id = (n: number) => `W1-T${9000 + n}`;
const result = (taskId: string): RunResult => ({ taskId, runId: taskId, verdict: "merged", merged: true, costUsd: 0 });
const settle = async () => { for (let i = 0; i < 40; i++) await settleTurn(); };

function task(n: number, overrides: Partial<Task> = {}): Task {
  const value: Task = {
    id: id(n), title: `task ${n}`, repo: "remudero", type: "implement", verify: "auto", risk: "high",
    band_meaning: "span", status: "queued", attempts: 0, origin: "architect", priority: 1,
    files: [`src/task-${n}.ts`], depends_on: [],
    acceptance: [{ claim: "phase-bound waiting work is counted", proof: "unit test: W1-T11885 criterion 2" }],
    ...overrides,
  };
  assertLintClean(value);
  return value;
}
const plan = (tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map(t => [t.id, t])) });

async function harness(measured = true) {
  const initial = [1, 2, 3, 4].map(n => task(n));
  const state = { plan: plan(initial), fits: 2, stop: false, pause: false, failure: "", branches: "" };
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const started: string[] = [];
  const gates = new Map<string, (value: RunResult) => void>();
  const merged = new Set<string>();
  const readMerged: DaemonDeps["refreshMerged"] = () => {
    const snapshot = new Set(merged);
    return (t: string) => snapshot.has(t);
  };
  const sleepers: Array<(advance?: number) => void> = [];
  const reads = { plan: 0, pool: 0, branches: 0 };
  let lastPlan: Plan | undefined;
  let pendingPoolRead: Promise<void> | undefined;
  let now = START;
  const run = runDaemon(state.plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(now),
    log: (step, extra = {}) => rows.push({ step, extra }),
    refreshMerged: readMerged,
    refreshMergedAsync: async () => readMerged(),
    refreshMergedForRefill: async () => {
      reads.pool++;
      await pendingPoolRead;
      if (state.failure === "pool") throw new Error("pool unavailable");
      return readMerged();
    },
    reloadPlan: () => {
      reads.plan++;
      if (state.failure === "plan") throw new Error("plan unavailable");
      if (lastPlan === state.plan) return null;
      lastPlan = state.plan;
      return state.plan;
    },
    readPushedRunBranches: () => {
      reads.branches++;
      if (state.failure === "branches") throw new Error("branches unavailable");
      if (state.failure === "branches_async") return Promise.reject(new Error("branches_async unavailable"));
      return Promise.resolve(state.branches);
    },
    readClosedRunBranchPrs: async () => {
      if (state.failure === "closed") throw new Error("closed unavailable");
      return "[]";
    },
    openPrCount: () => {
      if (state.failure === "board") throw new Error("board unavailable");
      return 0;
    },
    isOpenPr: t => t === id(10) ? 10 : undefined,
    checkStop: () => state.stop ? "test complete" : undefined,
    checkPause: () => state.pause ? "test pause" : undefined,
    laneGovernor: {
      mode: () => "enforce", cpuCount: () => 3,
      read: () => ({
        containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false, containerBasis: "unbounded",
        hostBaseAvailableMib: 2048 + 1400 * (state.fits - gates.size) + 700,
        hostReserveMib: 2048, perLaneMib: 1400, containerPressed: false, highEvents: 10,
      }),
    },
    readLedgerLines: () => measured ? [
      JSON.stringify({ step: "run.start", run_id: "history", task_id: id(20), ts: new Date(START - 20 * MINUTE).toISOString() }),
      JSON.stringify({ step: "verdict", run_id: "history", ts: new Date(START - 10 * MINUTE).toISOString() }),
    ] : [],
    runOne: t => {
      started.push(t);
      return new Promise<RunResult>(resolve => gates.set(t, resolve));
    },
    sleep: ms => new Promise<void>(resolve => sleepers.push((advance = ms) => { now += advance; resolve(); })),
  }, { laneCount: 3, pollIntervalMs: 1000 });
  const poll = async (advance = 1000) => {
    for (const wake of sleepers.splice(0)) wake(advance);
    await settle();
  };
  const release = async (n: number) => {
    const resolve = gates.get(id(n));
    assert.ok(resolve, `${id(n)} is running`);
    gates.delete(id(n));
    merged.add(id(n));
    resolve(result(id(n)));
    await settle();
  };
  await settle();
  assert.deepEqual(started, [id(1), id(2)]);
  return {
    state, initial, rows, reads, started, merged, poll, release,
    delayPool: () => {
      let resume!: () => void;
      pendingPoolRead = new Promise<void>(resolve => { resume = resolve; });
      return () => { pendingPoolRead = undefined; resume(); };
    },
    boundRows: () => rows.filter(r => (r.step === "dispatch.lane_refill_held" || r.step === "dispatch.lane_parked") &&
      r.extra.reason === "phase bound"),
    pastBound: async () => {
      await poll(6 * MINUTE);
      await release(1);
      await poll(3 * MINUTE);
      await release(2);
      await poll(2 * MINUTE);
      assert.deepEqual(started, [1, 2, 3, 4].map(id));
    },
    end: async () => {
      Object.assign(state, { stop: true, failure: "", pause: false });
      for (const [t, resolve] of gates) { merged.add(t); resolve(result(t)); }
      gates.clear();
      for (let i = 0; i < 40; i++) await poll(0);
      await run;
    },
  };
}

// The filename is the contract's literal unit-test proof selector.
test("test/daemon/a-lane-held-at-the-phase-bound-records-whether-work-was-waiting.test.ts: the fresh refill pool counts only fitting runnable tasks on holds and parks", async () => {
  const h = await harness();
  try {
    await h.pastBound();
    h.state.plan = plan([...h.initial,
      task(5, { files: h.initial[3]!.files }), // overlaps the running fourth task
      task(6), task(7, { files: task(6).files }), // only one of these fits
      task(8, { depends_on: [id(5)] }), task(9), task(10), task(11),
    ]);
    h.merged.add(id(9));
    // A pushed run branch, read after the tick's selection, also excludes work.
    h.state.branches = `abcdef\trefs/heads/run-${id(11)}-1234567890123\n`;
    h.state.fits = 3;
    const before = h.reads.pool;
    await h.poll();
    const held = h.boundRows();
    assert.equal(held.length, 1);
    assert.equal(held[0]!.step, "dispatch.lane_refill_held");
    assert.equal(held[0]!.extra.runnable_waiting, 1);
    assert.equal(h.reads.pool, before + 1);
    // Change the pool again before the park: it must not reuse the hold's count.
    h.state.plan = plan([...h.state.plan.tasks, task(12)]);
    await h.release(3);
    const parked = h.boundRows().filter(r => r.step === "dispatch.lane_parked");
    assert.equal(parked.length, 1);
    assert.equal(parked[0]!.extra.runnable_waiting, 2);
    assert.deepEqual(parked[0]!.extra.waiting_on, [id(4)]);
    assert.equal(parked[0]!.extra.finished_task, id(3));
    assert.equal(h.reads.pool, before + 2);
    assert.deepEqual(h.started, [1, 2, 3, 4].map(id));
  } finally { await h.end(); }
});

test("W1-T11885 criterion 2: zero waiting work and failed reads keep the phase-bound hold and park unchanged", async () => {
  for (const failure of ["", "pool", "plan", "branches", "branches_async", "closed", "board"]) {
    const h = await harness();
    try {
      await h.pastBound();
      h.state.failure = failure;
      if (failure === "closed") {
        h.state.plan = plan([...h.initial, task(5)]);
        h.state.branches = `abcdef\trefs/heads/run-${id(5)}-1234567890123\n`;
      }
      h.state.fits = 3;
      await h.poll();
      await h.release(3);
      const rows = h.boundRows();
      assert.deepEqual(rows.map(r => r.step), ["dispatch.lane_refill_held", "dispatch.lane_parked"]);
      for (const row of rows) {
        assert.equal(row.extra.reason, "phase bound");
        if (failure) {
          assert.equal(row.extra.runnable_waiting_unread, `${failure} unavailable`);
          assert.equal(Object.hasOwn(row.extra, "runnable_waiting"), false);
        } else {
          assert.equal(row.extra.runnable_waiting, 0);
          assert.equal(Object.hasOwn(row.extra, "runnable_waiting_unread"), false);
        }
      }
      assert.deepEqual(h.started, [1, 2, 3, 4].map(id));
    } finally { await h.end(); }
  }
});

test("W1-T11885 criterion 2: without a measured bound a finished lane remains held with its count", async () => {
  const h = await harness(false);
  try {
    h.state.plan = plan([...h.initial, task(5), task(6), task(7)]);
    await h.poll(DISPATCH_PHASE_REFILL_BOUND_MS + 1);
    await h.release(1);
    const rows = h.boundRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.step, "dispatch.lane_refill_held");
    assert.equal(rows[0]!.extra.runnable_waiting, 3);
    assert.equal(rows[0]!.extra.finished_task, id(1));
    assert.deepEqual(h.started, [id(1), id(2)]);
  } finally { await h.end(); }
});

test("W1-T11885 criterion 3: one read per phase-bound row, none on later ticks or holds for another reason", async () => {
  const h = await harness();
  try {
    assert.equal(h.reads.pool, 0);
    await h.pastBound();
    assert.equal(h.reads.pool, 2, "ordinary refills each read their pool once");
    assert.equal(h.boundRows().length, 0);
    h.state.fits = 3;
    const before = { ...h.reads };
    await h.poll();
    await h.release(3);
    assert.deepEqual(h.boundRows().map(r => r.extra.runnable_waiting), [0, 0]);
    assert.equal(h.reads.plan, before.plan + 2);
    assert.equal(h.reads.pool, before.pool + 2);
    const measured = { ...h.reads };
    for (let i = 0; i < 4; i++) await h.poll();
    assert.deepEqual(h.reads, measured);
    assert.equal(h.boundRows().length, 2);
  } finally { await h.end(); }

  const paused = await harness();
  try {
    paused.state.pause = true;
    const before = { ...paused.reads };
    await paused.release(1);
    assert.deepEqual(paused.reads, before);
    const row = paused.rows.find(r => r.step === "dispatch.lane_refill_held" && r.extra.finished_task === id(1));
    assert.match(String(row?.extra.reason), /pause/);
    assert.equal(Object.hasOwn(row!.extra, "runnable_waiting"), false);
    assert.equal(Object.hasOwn(row!.extra, "runnable_waiting_unread"), false);
  } finally { await paused.end(); }
});

test("W1-T20723 criterion 1: a sibling wake during measurement suppresses the late park row", async () => {
  const h = await harness();
  let resume = () => {};
  try {
    await h.pastBound();
    h.state.plan = plan([...h.initial, task(5)]);
    resume = h.delayPool();
    const before = h.reads.pool;
    await h.release(3);
    assert.equal(h.reads.pool, before + 1, "the phase-bound measurement is pending");
    assert.equal(h.boundRows().length, 0);
    await h.release(4);
    assert.ok(h.reads.pool > before + 1, "the sibling finish redecides the woken lane");
    resume();
    await settle();
    const parked = h.boundRows().filter(r => r.step === "dispatch.lane_parked");
    assert.equal(parked.length, 0);
    assert.deepEqual(h.started, [1, 2, 3, 4, 5].map(id));
  } finally { resume(); await h.end(); }
});

test("W1-T20723 criterion 2: a still-active phase-bound park writes its row", async () => {
  const h = await harness();
  let resume = () => {};
  try {
    await h.pastBound();
    h.state.plan = plan([...h.initial, task(5)]);
    resume = h.delayPool();
    const before = h.reads.pool;
    await h.release(3);
    assert.equal(h.reads.pool, before + 1, "the phase-bound measurement is pending");
    assert.equal(h.boundRows().length, 0);
    resume();
    await settle();
    const parked = h.boundRows().filter(r => r.step === "dispatch.lane_parked");
    assert.equal(parked.length, 1);
    assert.equal(parked[0]!.extra.finished_task, id(3));
    assert.deepEqual(parked[0]!.extra.waiting_on, [id(4)]);
    assert.equal(parked[0]!.extra.runnable_waiting, 1);
    assert.deepEqual(h.started, [1, 2, 3, 4].map(id));
    await h.poll();
    assert.equal(h.boundRows().filter(r => r.step === "dispatch.lane_parked").length, 1,
      "the park is logged once while its sibling runs");
    assert.deepEqual(h.started, [1, 2, 3, 4].map(id));
    await h.release(4);
    assert.deepEqual(h.started, [1, 2, 3, 4, 5].map(id));
  } finally { resume(); await h.end(); }
});

test("W1-T11885 criterion 2: measuring a plan revision preserves its tasks for a later ordinary refill", async () => {
  const h = await harness();
  try {
    await h.pastBound();
    h.state.plan = plan([...h.initial, task(5)]);
    h.state.fits = 3;
    await h.poll();
    assert.deepEqual(h.boundRows().map(r => r.extra.runnable_waiting), [1]);
    assert.deepEqual(h.started, [1, 2, 3, 4].map(id));
    // A sibling now exceeds the measured run length, lifting the phase bound. The reloader returns null for the
    // revision the measurement already read, just as the production revision-caching reloader does.
    await h.poll(10 * MINUTE);
    assert.deepEqual(h.started, [1, 2, 3, 4, 5].map(id));
  } finally { await h.end(); }
});
