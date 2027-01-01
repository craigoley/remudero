// W1-T20495: a dispatch phase past its bound held each freed lane empty until the last build ended. On 2026-12-31, from
// 23:17Z to 23:51Z, up to seven of eleven lanes sat idle that way with eleven tasks waiting. Builds run in their own
// processes, so the phase can end and the next one can take them over. These drive the real runDaemon. Only the worker
// spawn, the readings and the clock are faked.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainMicrotasks, setTimeout as delay } from "node:timers/promises";
import { after, afterEach, test } from "node:test";

import { runDaemon, runLanePool, type DaemonDeps, type LanePoolControl } from "#src/lib/daemon.js";
import type { LaneGovernorPorts, LaneMemoryReading } from "#src/lib/lane-governor.js";
import { loadPlan } from "#src/lib/plan.js";
import { RunChildLostError } from "#src/lib/run-child.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Line = { step: string; extra?: Record<string, unknown> };
const MINUTE = 60_000;
/** The mean length of the finished builds, which is the phase's bound. */
const MEAN = 16;
const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });
/** A failed assertion still ends its fleet, whose timers would otherwise keep the process alive. */
const fleets: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const end of fleets.splice(0)) await end(); });

const ok = (id: string): RunResult =>
  ({ taskId: id, runId: `${id}-1`, merged: true, verdict: "merged", costUsd: 1, prUrl: `https://x/${id}` }) as unknown as RunResult;
const settle = async (): Promise<void> => { for (let i = 0; i < 60; i++) await drainMicrotasks(); };

/** Three lanes and ten tasks. Builds named in `inProcess` run inside the daemon. Every other one is a child process. */
async function fleet(extra: Partial<DaemonDeps> = {}, inProcess: string[] = [], first = ["A", "B", "C"]) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-phase-carried-"));
  scratch.push(dir);
  const path = join(dir, "tasks.yaml");
  writeFileSync(path, "ABCDEFGHIJ".split("").map((id) => `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n` +
    `  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const start = Date.parse("2026-12-31T23:17:00Z");
  const steps: Line[] = [];
  const started: string[] = [];
  const acknowledged: string[] = [];
  const ends = new Map<string, { resolve: (r: RunResult) => void; reject: (e: Error) => void }>();
  const merged = new Set<string>();
  const clock = { ms: start };
  const sleepers: Array<() => void> = [];
  let stop = false;
  const row = (step: string, ms: number) => JSON.stringify({ step, run_id: "past", ts: new Date(ms).toISOString(), verdict: "merged" });
  const run = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    readLedgerLines: () => [row("run.start", start - MEAN * MINUTE), row("verdict", start)],
    refreshMerged: () => (id: string) => merged.has(id),
    log: (step: string, fields?: Record<string, unknown>) => steps.push({ step, extra: fields }),
    runOne: (id, options) => {
      started.push(id);
      const settled = new Promise<RunResult>((resolve, reject) => ends.set(id, { resolve, reject }));
      if (!inProcess.includes(id)) {
        options!.onChild!({ started: true, runId: `${id}-1`, dir: join(dir, id), pid: process.pid, settled, detach: () => {},
          acknowledge: () => { acknowledged.push(id); }, abort: async () => { throw new Error("no build is ever aborted"); } });
      }
      return settled;
    },
    sleep: (ms: number) => new Promise<void>((resolve) => sleepers.push(() => { clock.ms += ms; resolve(); })),
    now: () => new Date(clock.ms),
    checkFreshness: () => ({ stale: false }),
    checkStop: () => (stop ? "operator stop" : undefined),
    ...extra,
  } as DaemonDeps, { laneCount: 3, pollIntervalMs: 1000, freshnessMinLifetimeMs: 0 });
  const at = (minute: number): void => { clock.ms = start + minute * MINUTE; };
  await settle();
  assert.deepEqual(started, first, "control: the first phase fills every lane it may");
  const end = async () => {
    stop = true;
    for (let i = 0; i < 20; i++) {
      for (const [id, build] of ends) { merged.add(id); build.resolve(ok(id)); }
      for (const wake of sleepers.splice(0)) wake();
      await settle();
    }
    return run;
  };
  fleets.push(end);
  return {
    run, steps, started, acknowledged, at,
    count: (step: string) => steps.filter((line) => line.step === step).length,
    finish: async (id: string, minute: number): Promise<void> => { at(minute); merged.add(id); ends.get(id)!.resolve(ok(id)); await settle(); },
    fail: async (id: string, minute: number, error: Error): Promise<void> => { at(minute); ends.get(id)!.reject(error); await settle(); },
    /** One tick of every timer. */
    tick: async (): Promise<void> => { for (const wake of sleepers.splice(0)) wake(); await settle(); },
    end,
  };
}
/** A and B refill once each; then D ends past the bound while E and C, both younger than the bound, run on. */
async function pastTheBound(f: Awaited<ReturnType<typeof fleet>>): Promise<void> {
  await f.finish("A", 4);
  await f.finish("B", 5);
  await f.finish("C", 6);
  assert.deepEqual(f.started.slice(3), ["D", "E", "F"], "control: lanes refill inside the bound");
  await f.finish("D", MEAN + 1);
  assert.equal(f.started.length, 6, "control: the phase is past its bound, and no running build has outlived it");
}

test("W1-T20495 criterion 1: a lane freed past the bound takes the next task while the other builds run on", async () => {
  let plans = 0;
  const f = await fleet({ pendingKicks: () => { plans++; return []; } });
  await pastTheBound(f);
  const before = plans;
  await f.tick();
  await f.tick();
  assert.deepEqual(f.started.slice(6), ["G"], "the freed lane starts one new task, and no running build is started twice");
  assert.deepEqual(f.steps.find((line) => line.step === "dispatch.phase_carried")?.extra?.carried, ["E", "F"]);
  assert.ok(plans > before, "the top of the next round ran in between");
  await f.end();
});

test("W1-T20495 criterion 2: a build handed to the next round has its result recorded once, whether it ends well or not", async () => {
  const f = await fleet();
  await pastTheBound(f);
  await f.tick();
  await f.tick();
  assert.deepEqual(f.steps.filter((line) => line.step === "dispatch.phase_carried").map((line) => line.extra?.carried), [["E", "F"]],
    "control: both builds were handed over before they ended");
  await f.finish("E", MEAN + 3);
  await f.fail("F", MEAN + 4, new RunChildLostError("the build was killed", "oom_kill"));
  const summary = await f.end();
  const settled = f.steps.filter((line) => line.step === "dispatch.settled_set")
    .flatMap((line) => (line.extra?.tasks as Array<{ id: string; status?: string }>));
  const ended = (id: string, status: string) => settled.filter((task) => task.id === id && task.status === status).length;
  assert.equal(ended("E", "fulfilled"), 1);
  assert.equal(ended("F", "rejected"), 1);
  assert.equal(f.acknowledged.filter((id) => id === "E").length, 1, "E is recorded once");
  assert.equal(f.steps.filter((line) => line.step === "daemon.lane_lost" && line.extra?.task === "F").length, 1, "F's loss is recorded once");
  assert.equal(summary.attempted.filter((id) => id === "E").length, 1, "E is not counted as two attempts");
  assert.equal(summary.costUsd, summary.attempted.length - 1, "each finished build is charged once, and the lost one not at all");
});

test("W1-T20495 criterion 3: a build running inside the daemon keeps its round open until it ends", async () => {
  const f = await fleet({}, ["E"]);
  await pastTheBound(f);
  for (let i = 0; i < 4; i++) await f.tick();
  assert.equal(f.started.length, 6);
  assert.equal(f.count("dispatch.phase_carried"), 0);
  await f.finish("F", MEAN + 2);
  await f.finish("E", MEAN + 3);
  await f.tick();
  assert.ok(f.started.length > 6, "the next round starts once the last build ends");
  await f.end();
});

test("W1-T20495 criterion 4: a round whose lanes are all at work goes on past its bound", async () => {
  const f = await fleet();
  await f.finish("A", 4);
  await f.finish("B", 5);
  await f.finish("C", 6);
  f.at(MEAN + 1);
  for (let i = 0; i < 4; i++) await f.tick();
  assert.equal(f.count("dispatch.phase_carried"), 0, "no lane waits, so there is nothing to hand over for");
  await f.end();
});

test("W1-T20495 criterion 5: a pause or a governor hold keeps the round open and starts nothing", async () => {
  const held = { value: false };
  const cases: Array<[string, Partial<DaemonDeps>]> = [
    ["pause", { checkPause: () => (held.value ? "operator pause" : undefined) }],
    ["governor", { checkQueueGovernor: () => (held.value
      ? { reason: "board full", openCount: 9, limit: 1, stuckOwnedCount: 0, tier: "over_limit" } : undefined) } as unknown as Partial<DaemonDeps>],
  ];
  for (const [name, deps] of cases) {
    held.value = false;
    const f = await fleet(deps);
    await pastTheBound(f);
    held.value = true;
    for (let i = 0; i < 4; i++) await f.tick();
    assert.equal(f.started.length, 6, name);
    assert.equal(f.count("dispatch.phase_carried"), 0, name);
    held.value = false;
    await f.tick();
    await f.tick();
    assert.equal(f.count("dispatch.phase_carried"), 1, `${name}: control, the same round is handed over once the hold lifts`);
    await f.end();
  }
});

test("W1-T20495 criterion 6: repository upkeep counts the handed-over builds while the next round is held", async () => {
  const counted: number[] = [];
  let f: Awaited<ReturnType<typeof fleet>> | undefined;
  f = await fleet({
    repositoryMaintenance: async (input: { activeLanes: number }) => { counted.push(input.activeLanes); },
    // An operator pauses in the moment between the two rounds, so no round owns the two builds for a while.
    checkPause: () => ((f?.count("dispatch.phase_carried") ?? 0) > 0 ? "operator pause" : undefined),
  } as unknown as Partial<DaemonDeps>);
  await pastTheBound(f);
  await f.tick();
  assert.equal(f.count("dispatch.phase_carried"), 1);
  counted.length = 0;
  // Upkeep runs on its own real timer, once a second here.
  for (let i = 0; i < 200 && counted.length === 0; i++) await delay(25);
  assert.equal(f.started.length, 6, "control: the next round has not started");
  assert.deepEqual(counted.slice(0, 1), [2], "upkeep sees the two builds that still use the repository");
});

test("W1-T20495 criterion 7: a lane that memory frees past the bound takes work without waiting for the running builds", async () => {
  const reading: LaneMemoryReading = {
    containerBaseMib: 2000, containerOnsetMib: 5000, containerArmCounts: true, containerBasis: "memory.high",
    hostBaseAvailableMib: 20_000, hostReserveMib: 2048, perLaneMib: 1400, containerPressed: false, highEvents: 10,
  };
  const done = new Set<string>();
  const f = await fleet({ refreshMerged: () => (id: string) => done.has(id), refreshMergedAsync: async () => (id: string) => done.has(id),
    laneGovernor: { mode: () => "enforce", read: () => reading, cpuCount: () => 3 } as LaneGovernorPorts }, [], ["A", "B"]);
  for (const [id, minute] of [["A", 6], ["B", 9]] as const) {
    done.add(id);
    await f.finish(id, minute);
  }
  assert.deepEqual(f.started, ["A", "B", "C", "D"], "control: memory has room for two builds");
  reading.containerOnsetMib = 9000;
  f.at(MEAN + 1);
  for (let i = 0; i < 4; i++) await f.tick();
  assert.ok(f.steps.some((line) => line.step === "dispatch.lane_refill_held" && line.extra?.reason === "phase bound" && line.extra.finished_task === null),
    "control: the freed room met the bound first");
  assert.deepEqual(f.started.slice(4), ["E"], "the third lane starts while C and D run on");
  await f.end();
});

test("W1-T20495 criterion 8: the pool counts a lane that is still choosing its next task", async () => {
  let answer!: (task: { id: string } | undefined) => void;
  const ends = new Map<string, () => void>();
  const control: LanePoolControl<string> = {};
  const pool = runLanePool([{ id: "A" }, { id: "B" }], (id) => new Promise<string>((resolve) => ends.set(id, () => resolve(id))),
    () => new Promise<{ id: string } | undefined>((resolve) => { answer = resolve; }), { inFlight: 0 }, () => true, undefined, control);
  assert.equal(control.undecided!(), 0);
  ends.get("A")!();
  await settle();
  assert.equal(control.undecided!(), 1);
  answer(undefined);
  await settle();
  assert.equal(control.undecided!(), 0);
  ends.get("B")!();
  await pool;
});
