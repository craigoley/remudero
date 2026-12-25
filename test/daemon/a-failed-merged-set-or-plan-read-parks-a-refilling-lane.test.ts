// W1-T13422: one failed merged-set or plan read ended a freed lane for the rest of its dispatch phase, though the read
// is taken afresh at every refill. These drive the real runDaemon lane pool. Only the worker spawn, the reads that
// fail, the poll sleep and the clock are faked.

import assert from "node:assert/strict";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import type { LaneGovernorPorts, LaneMemoryReading } from "#src/lib/lane-governor.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Fields = Record<string, unknown>;
type Merged = (id: string) => boolean;
type DaemonPlan = Parameters<typeof runDaemon>[0];

const ok = (id: string): RunResult =>
  ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" }) as unknown as RunResult;

/** Independent tasks with separate `files:`, so any of them may share a phase; equal priority runs them in id order. */
function planOf(ids: string[]): DaemonPlan {
  const tasks: DaemonPlan["tasks"] = ids.map((id) => ({
    id, title: id, repo: "remudero", type: "implement", verify: "auto", risk: "low", priority: 1, status: "queued",
    attempts: 0, origin: "architect", depends_on: [], files: [`src/${id}.ts`], acceptance: [],
  }));
  return { tasks, byId: new Map(tasks.map((task) => [task.id, task])) };
}

const BOOT = Date.UTC(2026, 0, 1);

function openRun() {
  let resolve!: (r: RunResult) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<RunResult>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await drainMicrotasks(); };

/** A read the test breaks and mends by name. `error` is asked at each failure, so its text can change. */
const flaky = () => {
  const state = { down: false, asks: 0, error: () => "gh exited 1" };
  return { state, ask: (): void => { state.asks++; if (state.down) throw new Error(state.error()); } };
};

/** Every run stays open until the test ends it by name, and only `poll` lets a dispatch tick pass. */
function harness(
  t: TestContext, ids: string[], opts: { laneCount: number; max: number }, deps: (isMerged: Merged) => Fields,
) {
  const rows: Array<{ step: string; extra: Fields }> = [];
  const started: string[] = [];
  const merged = new Set<string>();
  const gates = new Map<string, ReturnType<typeof openRun>>();
  const gate = (id: string) => {
    if (!gates.has(id)) gates.set(id, openRun());
    return gates.get(id)!;
  };
  const sleepers: Array<() => void> = [];
  const hooks: { onRow?: (step: string) => void; stop?: string; pause?: string } = {};
  const clock = { ms: BOOT };
  let cleaningUp = false;
  let ended = false;
  const isMerged: Merged = (id) => merged.has(id);
  const run = runDaemon(planOf(ids), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(clock.ms),
    refreshMerged: () => isMerged,
    log: (step: string, extra: Fields = {}) => { rows.push({ step, extra }); hooks.onRow?.(step); },
    runOne: (id: string) => { started.push(id); return cleaningUp ? Promise.resolve(ok(id)) : gate(id).promise; },
    sleep: () => new Promise<void>((resolve) => sleepers.push(resolve)),
    // A freshness reader gives the phase its dispatch tick, one of the two things that wake a parked lane.
    checkFreshness: () => ({ stale: false }),
    checkStop: () => hooks.stop,
    checkPause: () => hooks.pause,
    ...deps(isMerged),
  } as unknown as DaemonDeps, { pollIntervalMs: 1000, ...opts });
  const poll = async (): Promise<void> => {
    clock.ms += 1000;
    for (const wake of sleepers.splice(0)) wake();
    await settle();
  };
  void run.then(() => { ended = true; }, () => { ended = true; });
  // The dispatch ticker is one per process, so every test ends its daemon, pass or fail.
  t.after(async () => {
    cleaningUp = true;
    hooks.stop = "test cleanup";
    hooks.pause = undefined;
    for (const [id, open] of gates) open.resolve(ok(id));
    for (let i = 0; i < 40 && !ended; i++) await poll();
  });
  const of = (step: string): Fields[] => rows.filter((r) => r.step === step).map((r) => r.extra);
  return {
    started, hooks, poll, of,
    parked: (): Fields[] => of("dispatch.lane_parked").map(({ phase_age_ms: _age, ...row }) => row),
    held: (): Fields[] => of("dispatch.lane_refill_held"),
    firstWave: async (count: number): Promise<void> => {
      for (let i = 0; i < 200 && started.length < count; i++) await drainMicrotasks();
      assert.equal(started.length, count, `the first wave started ${count} lanes`);
      await settle();
    },
    finish: async (id: string): Promise<void> => { merged.add(id); gate(id).resolve(ok(id)); await settle(); },
    reject: async (id: string, error: string): Promise<void> => { gate(id).reject(new Error(error)); await settle(); },
    ends: async () => {
      let summary: Awaited<typeof run> | undefined;
      void run.then((s) => { summary = s; });
      for (let i = 0; i < 40 && summary === undefined; i++) await poll();
      assert.ok(summary, "the daemon run ended");
      return summary;
    },
  };
}
type Harness = ReturnType<typeof harness>;
type Read = ReturnType<typeof flaky>;

const phases = (h: Harness): string[][] =>
  (h.of("dispatch.settled_set") as Array<{ tasks: Array<{ id: string }> }>).map((p) => p.tasks.map((task) => task.id));

/** Every way a refill reads its merged set, each failing as that port fails. */
const MERGED_SET_READS: Array<[string, (read: Read, isMerged: Merged) => Fields]> = [
  ["the refill's own async port rejects", (read, isMerged) => ({
    refreshMergedAsync: async () => isMerged, refreshMergedForRefill: async () => { read.ask(); return isMerged; } })],
  ["the async port rejects", (read, isMerged) => ({ refreshMergedAsync: async () => { read.ask(); return isMerged; } })],
  ["the async port throws before it promises", (read, isMerged) => ({
    refreshMergedAsync: () => { read.ask(); return Promise.resolve(isMerged); } })],
  ["the synchronous read throws", (read, isMerged) => ({ refreshMerged: () => { read.ask(); return isMerged; } })],
];

/** B's lane frees while A runs and the read is down: it parks once, is asked again only on a tick, and then takes C. */
async function parksThenRefillsOnATick(h: Harness, read: Read, name: string): Promise<void> {
  await h.firstWave(2);
  read.state.down = true;
  await h.finish("B");
  const row = { lane: 1, finished_task: "B", reason: "refill read failed: gh exited 1", read: name, waiting_on: ["A"] };
  assert.deepEqual(h.parked(), [row], "the park row names the read, its error and the sibling the lane waits beside");
  assert.deepEqual(h.held(), [], "the lane is not ended for the rest of the phase");

  const asked = read.state.asks;
  await settle();
  assert.equal(read.state.asks, asked, "with no lane event and no tick the parked lane asks nothing");
  for (let tick = 1; tick <= 3; tick++) {
    await h.poll();
    assert.equal(read.state.asks, asked + tick, "one tick is one more ask");
  }
  assert.deepEqual(h.started, ["A", "B"]);
  assert.deepEqual(h.parked(), [row], "one park row per lane and reason, not one per tick");

  read.state.down = false;
  await h.poll();
  assert.deepEqual(h.started, ["A", "B", "C"], "the first tick whose read succeeds refills the lane while A still runs");
  assert.deepEqual(h.of("dispatch.lane_refilled"), [{ lane: 1, finished_task: "B", next_task: "C" }]);
  await h.finish("C");
  await h.finish("A");
  assert.equal((await h.ends()).stopReason, "max_reached");
  assert.deepEqual(phases(h), [["A", "B", "C"]], "all three ran in one phase");
  assert.deepEqual(h.held().map((r) => r.reason), ["max reached"], "no hold row ever named the read");
}

for (const [how, port] of MERGED_SET_READS) {
  test(`W1-T13422 criterion 1: a failed merged-set read parks the lane and the next good tick refills it (${how})`, async (t) => {
    const read = flaky();
    await parksThenRefillsOnATick(harness(t, ["A", "B", "C"], { laneCount: 2, max: 3 }, (merged) => port(read, merged)), read, "merged set");
  });
}

test("W1-T13422 criterion 1: a lane event asks a parked lane again without a tick", async (t) => {
  const read = flaky();
  const h = harness(t, ["A", "B", "C", "D", "E"], { laneCount: 3, max: 5 }, (isMerged) => ({
    refreshMergedAsync: async () => { read.ask(); return isMerged; } }));
  await h.firstWave(3);
  read.state.down = true;
  await h.finish("B");
  assert.deepEqual(h.parked().map((r) => [r.lane, r.read, r.waiting_on]), [[1, "merged set", ["A", "C"]]]);
  read.state.down = false;
  await h.finish("C");
  assert.deepEqual(h.of("dispatch.lane_refilled").map((r) => r.finished_task).sort(), ["B", "C"], "both free lanes refilled");
  assert.deepEqual(h.started, ["A", "B", "C", "D", "E"]);
  for (const id of ["D", "E", "A"]) await h.finish(id);
  assert.equal((await h.ends()).stopReason, "max_reached");
});

test("W1-T13422 criterion 2: a failed capture of the ops dispatch plan parks the lane and the next good tick refills it", async (t) => {
  const read = flaky();
  const h = harness(t, ["A", "B", "C"], { laneCount: 2, max: 3 }, () => ({
    // The reader's own throw is already an "unavailable" answer; judging a broken answer is what throws.
    readOpsTaskDispatch: () => ({ get outcome() { read.ask(); return "off"; } }),
  }));
  await parksThenRefillsOnATick(h, read, "plan");
});

test("W1-T13422 criterion 2: a second capture that fails during the selection parks the lane too", async (t) => {
  // Five earlier waits of 300 ms for a pending ops catalog teach the daemon to capture the plan again before it chooses.
  const history = [1, 2, 3, 4, 5].flatMap((i) => [[i * 1000, "dispatch.ops_catalog_held"], [i * 1000 - 300, "dispatch.ops_catalog_hold_cleared"]]
    .map(([ago, step]) => JSON.stringify({ step, ts: new Date(BOOT - Number(ago)).toISOString(), run_id: `boot-${i}`, outcome: "source_pending" })));
  const ops = { down: false, captures: 0 };
  const h = harness(t, ["A", "B", "C"], { laneCount: 2, max: 3 }, () => ({
    readLedgerLines: () => history,
    reloadPlan: async () => null,
    readOpsTaskDispatch: () => {
      if (!ops.down) return { outcome: "off" };
      if (++ops.captures % 2 === 1) return { outcome: "unavailable", reason: "source_pending" };
      return { get outcome() { throw new Error("broken catalog"); } };
    },
  }));
  await h.firstWave(2);
  ops.down = true;
  await h.finish("B");
  assert.equal(ops.captures, 2, "the refill's first capture answered and its second failed");
  assert.deepEqual(h.parked(), [
    { lane: 1, finished_task: "B", reason: "refill read failed: broken catalog", read: "plan", waiting_on: ["A"] }]);
  assert.deepEqual(h.held(), []);
  ops.down = false;
  await h.poll();
  assert.deepEqual(h.started, ["A", "B", "C"]);
});

test("W1-T13422 criterion 2: a rejected plan reload parks the lane and the next good tick refills it", async (t) => {
  const reload = { down: false };
  const h = harness(t, ["A", "B", "C"], { laneCount: 2, max: 3 }, () => ({
    reloadPlan: async () => { if (reload.down) throw new Error("bad object"); return null; },
  }));
  await h.firstWave(2);
  // The reload handles its own read error, so what rejects it is the row it writes then.
  h.hooks.onRow = (step) => { if (step === "daemon.plan_reload_failed" && reload.down) throw new Error("ledger is full"); };
  reload.down = true;
  await h.finish("B");
  assert.deepEqual(h.parked(), [
    { lane: 1, finished_task: "B", reason: "refill read failed: ledger is full", read: "plan", waiting_on: ["A"] }]);
  assert.deepEqual(h.held(), []);
  reload.down = false;
  await h.poll();
  assert.deepEqual(h.started, ["A", "B", "C"]);
  await h.finish("C");
  await h.finish("A");
  assert.equal((await h.ends()).stopReason, "max_reached");
  assert.deepEqual(phases(h), [["A", "B", "C"]]);
});

test("W1-T13422: a reload that handles its own read error still refills from the last good plan", async (t) => {
  const reload = { down: false };
  const h = harness(t, ["A", "B", "C"], { laneCount: 2, max: 3 }, () => ({
    reloadPlan: async () => { if (reload.down) throw new Error("bad object"); return null; },
  }));
  await h.firstWave(2);
  reload.down = true;
  await h.finish("B");
  assert.deepEqual(h.started, ["A", "B", "C"], "no lane waits for a plan it already has");
  assert.deepEqual(h.parked(), []);
});

const FAILING_READS: Array<[string, string, (read: Read, isMerged: Merged) => Fields]> = [
  ["merged set", "async", MERGED_SET_READS[1]![1]],
  ["merged set", "synchronous", MERGED_SET_READS[3]![1]],
  ["plan", "ops capture", (read) => ({ readOpsTaskDispatch: () => ({ get outcome() { read.ask(); return "off"; } }) })],
];

for (const [name, how, port] of FAILING_READS) {
  test(`W1-T13422 criterion 3: with no lane left running a failed ${name} read (${how}) ends the lane as before, and the phase ends`, async (t) => {
    const read = flaky();
    const h = harness(t, ["A", "B", "C"], { laneCount: 2, max: 3 }, (merged) => port(read, merged));
    // The read mends once the phase has settled, so the next phase can read for itself.
    h.hooks.onRow = (step) => { if (step === "dispatch.settled_set") read.state.down = false; };
    await h.firstWave(2);
    read.state.down = true;
    await h.finish("B");
    assert.equal(h.parked().length, 1);
    assert.deepEqual(h.held(), []);
    // A is the last lane running. Its end wakes B's lane, and nothing is left to wake either lane later.
    await h.finish("A");
    const reason = "refill read failed: gh exited 1";
    assert.deepEqual(h.held().sort((a, b) => Number(a.lane) - Number(b.lane)),
      [{ lane: 0, finished_task: "A", reason }, { lane: 1, finished_task: "B", reason }]);
    assert.equal(h.parked().length, 1, "no lane parks with nothing in flight");
    assert.deepEqual(phases(h), [["A", "B"]], "the phase ended without a tick");
    for (let i = 0; i < 40 && !h.started.includes("C"); i++) await h.poll();
    await h.finish("C");
    assert.equal((await h.ends()).stopReason, "max_reached");
    assert.deepEqual(phases(h), [["A", "B"], ["C"]], "C ran in the next phase");
  });
}

test("W1-T13422 criterion 3: the last sibling can end while the parked lane's read is still being asked", async (t) => {
  const isDown = { value: false };
  const pending: Array<(e: Error) => void> = [];
  const h = harness(t, ["A", "B", "C"], { laneCount: 2, max: 3 }, (isMerged) => ({
    refreshMergedAsync: () => isDown.value ? new Promise<Merged>((_, reject) => pending.push(reject)) : Promise.resolve(isMerged) }));
  const failAll = async () => { for (const reject of pending.splice(0)) reject(new Error("gh exited 1")); await settle(); };
  h.hooks.onRow = (step) => { if (step === "dispatch.settled_set") isDown.value = false; };
  await h.firstWave(2);
  isDown.value = true;
  await h.finish("B");
  await failAll();
  assert.equal(h.parked().length, 1);
  await h.poll();
  await h.poll();
  assert.equal(pending.length, 1, "a lane that is still asking is not asked again by later ticks");
  await h.finish("A");
  assert.deepEqual(phases(h), [], "both lanes are still reading");
  await failAll();
  assert.deepEqual(h.held().map((r) => r.lane).sort(), [0, 1]);
  assert.deepEqual(phases(h), [["A", "B"]]);
});

test("W1-T13422 criterion 3: an error text that changes on every read still writes one park row", async (t) => {
  const read = flaky();
  read.state.error = () => `read ${read.state.asks} timed out in worker-${"abcdefgh"[read.state.asks % 8]}`;
  const h = harness(t, ["A", "B", "C"], { laneCount: 2, max: 3 }, (isMerged) => ({
    refreshMergedAsync: async () => { read.ask(); return isMerged; } }));
  await h.firstWave(2);
  read.state.down = true;
  await h.finish("B");
  const asked = read.state.asks;
  for (let i = 0; i < 5; i++) await h.poll();
  assert.equal(read.state.asks, asked + 5, "each tick read again");
  assert.equal(h.parked().length, 1, "the row names the first error; the read it names is what makes it one reason");
  assert.match(String(h.parked()[0]!.reason), /^refill read failed: read \d+ timed out in worker-[a-h]$/);
});

test("W1-T13422 criterion 3: a stop, a pause, a closed refill and a governor reading decide a parked lane as before", async (t) => {
  const cases: Array<[string, (h: Harness, governed: { value: boolean }) => void | Promise<void>, "held" | "parked", string]> = [
    ["stop", (h) => { h.hooks.stop = "operator stop"; }, "held", "stop: operator stop"],
    ["pause", (h) => { h.hooks.pause = "operator pause"; }, "held", "pause: operator pause"],
    ["closed refill", (h) => h.reject("C", "lane C died"), "held", "a lane rejected"],
    ["governor", (_h, governed) => { governed.value = true; }, "parked", "governor: queue"],
  ];
  for (const [name, change, kind, reason] of cases) {
    await t.test(name, async (st) => {
      const read = flaky();
      const governed = { value: false };
      const h = harness(st, ["A", "B", "C", "D"], { laneCount: 3, max: 4 }, (isMerged) => ({
        refreshMergedAsync: async () => { read.ask(); return isMerged; },
        checkQueueGovernor: () => governed.value ? { deferred: true, observedOpenCount: 9, wipLimit: 9 } : undefined }));
      await h.firstWave(3);
      read.state.down = true;
      await h.finish("B");
      assert.equal(h.parked().length, 1);
      const asked = read.state.asks;
      await change(h, governed);
      await h.poll();
      assert.equal(read.state.asks, asked, "a hold decided before the reads asks nothing");
      const ofB = (kind === "held" ? h.held() : h.parked().slice(1)).filter((r) => r.finished_task === "B");
      assert.deepEqual(ofB.map((r) => [r.reason, "read" in r]), [[reason, false]]);
      assert.deepEqual(h.started, ["A", "B", "C"]);
    });
  }
});

test("W1-T13422 criterion 3: a never-started lane writes one hold row for a read that keeps failing, and starts once it succeeds", async (t) => {
  const read = flaky();
  read.state.error = () => `read ${read.state.asks} failed`;
  const target = { fits: 1 };
  // A reading whose host arm fits `fits` lanes while one runs (lane-governor.ts).
  const memory = (): LaneMemoryReading => ({ containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false,
    containerBasis: "unbounded", hostBaseAvailableMib: 2048 + 1400 * (target.fits - 1) + 700, hostReserveMib: 2048,
    perLaneMib: 1400, containerPressed: false, highEvents: 10 });
  const laneGovernor: LaneGovernorPorts = { mode: () => "enforce", read: memory, cpuCount: () => 8 };
  const h = harness(t, ["A", "B"], { laneCount: 2, max: 2 }, (isMerged) => ({
    laneGovernor, refreshMergedAsync: async () => { read.ask(); return isMerged; } }));
  await h.firstWave(1);
  read.state.down = true;
  target.fits = 2;
  for (let i = 0; i < 4; i++) await h.poll();
  const holds = h.held().filter((r) => r.read !== undefined);
  assert.equal(holds.length, 1, "one row, not one per tick");
  const { reason, ...rest } = holds[0]!;
  assert.match(String(reason), /^refill read failed: read \d+ failed$/);
  assert.deepEqual(rest, { lane: 1, finished_task: null, read: "merged set", grow: true });
  assert.deepEqual(h.parked(), [], "a lane that never ran is never parked");
  read.state.down = false;
  await h.poll();
  assert.deepEqual(h.started, ["A", "B"]);
});
