// W1-T18571: on 2026-12-24 at 02:11Z one start gave up on a busy checkout lock, and four lanes started nothing for 55
// minutes. These drive the real runDaemon lane pool: only the worker spawn, the poll sleep and the clock are faked.
import assert from "node:assert/strict";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Fields = Record<string, unknown>;

const LOCK_BUSY = "managed checkout refresh refused: another dispatch holds the lock";
const HOLD = "a start was refused for now";
const T0 = Date.parse("2026-12-24T02:11:09Z");
const lockBusy = (): Error => Object.assign(new Error(LOCK_BUSY), { reasonClass: "blocked_toolchain" });
const ok = (id: string): RunResult => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" }) as unknown as RunResult;
const planOf = (ids: string[]) => loadPlanFromYaml(ids.map((id) =>
  `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""), "fixture");
const settle = async (): Promise<void> => { for (let i = 0; i < 30; i++) await drainMicrotasks(); };

function deferred() {
  let resolve!: (result: RunResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<RunResult>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Every run stays open until the test ends it by name. The clock moves only when the test moves it. */
function harness(t: TestContext, ids: string[], opts: { laneCount: number; max: number; maxSpawnInfraBackoffMs?: number }) {
  const rows: Array<{ step: string; extra: Fields }> = [];
  const started: string[] = [];
  const merged = new Set<string>();
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const gate = (id: string) => gates.get(id) ?? gates.set(id, deferred()).get(id)!;
  const clock = { ms: T0 };
  const sleepers: Array<() => void> = [];
  let stop: string | undefined;
  let ended = false;
  const run = runDaemon(planOf(ids), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id: string) => merged.has(id),
    log: (step: string, extra: Fields = {}) => { rows.push({ step, extra }); },
    runOne: (id: string) => { started.push(id); return stop ? Promise.resolve(ok(id)) : gate(id).promise; },
    sleep: () => new Promise<void>((resolve) => sleepers.push(resolve)),
    now: () => new Date(clock.ms),
    checkFreshness: () => ({ stale: false }), // gives the phase its dispatch tick, which asks a parked lane again
    checkStop: () => stop,
  } as unknown as DaemonDeps, { pollIntervalMs: 1000, ...opts });
  const poll = async (): Promise<void> => { for (const wake of sleepers.splice(0)) wake(); await settle(); };
  void run.then(() => { ended = true; }, () => { ended = true; });
  t.after(async () => {
    stop = "test cleanup";
    for (const [id, open] of gates) open.resolve(ok(id));
    for (let i = 0; i < 40 && !ended; i++) await poll();
  });
  return {
    started, clock, poll,
    of: (step: string): Fields[] => rows.filter((r) => r.step === step).map((r) => r.extra),
    firstWave: async (count: number): Promise<void> => {
      for (let i = 0; i < 200 && started.length < count; i++) await drainMicrotasks();
      assert.equal(started.length, count, `the first wave started ${count} lanes`);
    },
    finish: async (id: string): Promise<void> => { merged.add(id); gate(id).resolve(ok(id)); await settle(); },
    fail: async (id: string, error: Error): Promise<void> => { gate(id).reject(error); await settle(); },
    ends: async () => {
      let summary: Awaited<typeof run> | undefined;
      void run.then((s) => { summary = s; });
      for (let i = 0; i < 40 && summary === undefined; i++) await poll();
      assert.ok(summary, "the daemon run ended");
      return summary;
    },
  };
}

test("a start refused for now pauses the lanes for one poll, and then they refill beside the running build", async (t) => {
  const failures = [lockBusy(), Object.assign(new Error("Command failed: gh api repos/o/r/pulls"), { stderr: "HTTP 502: Bad Gateway" })];
  for (const failure of failures) {
    const h = harness(t, ["A", "B", "C", "D", "E"], { laneCount: 3, max: 5 });
    await h.firstWave(3);
    await h.fail("B", failure);
    await h.finish("C");
    assert.deepEqual(h.started, ["A", "B", "C"], "nothing starts during the pause, on either free lane");
    assert.deepEqual(h.of("dispatch.lane_parked").map((r) => [r.finished_task, r.reason, r.resumes_at_ms]),
      [["B", HOLD, T0 + 1000], ["C", HOLD, T0 + 1000]]);
    h.clock.ms = T0 + 999;
    await h.poll();
    assert.deepEqual(h.started, ["A", "B", "C"]);
    h.clock.ms = T0 + 1000;
    await h.poll();
    assert.deepEqual([...h.started].sort(), ["A", "B", "C", "D", "E"], "both lanes took new work while A still ran, and B was not offered again");
    assert.deepEqual(h.of("dispatch.lane_refill_held"), [], "no lane was closed");
    for (const id of ["D", "E", "A"]) await h.finish(id);
    assert.notEqual((await h.ends()).stopReason, "error");
  }
});

test("each further refused start doubles the pause up to its bound, and a finished build sets it back", async (t) => {
  const h = harness(t, ["A", "B", "C", "D", "E", "F", "G", "H"], { laneCount: 2, max: 8, maxSpawnInfraBackoffMs: 3000 });
  await h.firstWave(2);
  const pauses: number[] = [];
  for (const id of ["B", "C", "D"]) {
    await h.fail(id, lockBusy());
    const until = h.of("dispatch.lane_rejected").at(-1)!.resumes_at_ms as number;
    pauses.push(until - h.clock.ms);
    h.clock.ms = until;
    await h.poll();
  }
  assert.deepEqual(pauses, [1000, 2000, 3000]);
  await h.finish("E");
  await h.fail("F", lockBusy());
  assert.equal(h.of("dispatch.lane_rejected").at(-1)!.resumes_at_ms, h.clock.ms + 1000);
});

test("an unknown error still closes the lanes, and every build error is named when the build fails", async (t) => {
  const h = harness(t, ["A", "B", "C", "D"], { laneCount: 3, max: 4 });
  await h.firstWave(3);
  await h.fail("B", lockBusy());
  await h.fail("C", new TypeError("x is not a function"));
  assert.deepEqual(h.of("dispatch.lane_rejected"), [
    { lane: 1, task: "B", error: LOCK_BUSY, resumes_at_ms: T0 + 1000 },
    { lane: 2, task: "C", error: "x is not a function" },
  ], "written while A still runs");
  h.clock.ms = T0 + 60_000;
  await h.poll();
  assert.deepEqual(h.started, ["A", "B", "C"]);
  assert.deepEqual(h.of("dispatch.lane_refill_held").map((r) => r.reason), ["a lane rejected", "a lane rejected"]);
  await h.finish("A");
  assert.equal((await h.ends()).stopReason, "error");
});
