// W1-T15381: IN ENFORCE MODE THE BUILD LANE POOL FOLLOWS THE LANE GOVERNOR, NOT THE FIXED sweep.dispatchLanes. W1-T9097
// design step 4 retires sweep.dispatchLanes once enforce has run; enforce shipped 2026-11-09, yet laneTarget still took
// maxLanes = dispatchLanes as its "fixed" bound, so the governor could only ever lower the lane count below 3. Enforce now
// starts the pool at CPU capacity and follows the governor's own bounds (memory, WIP, CPU). Shadow keeps
// dispatchLanes exactly as before. These drive runDaemon, laneTarget and the review memory gate.

import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import {
  laneTarget, openSharedHostMemoryPass, publishSharedHostMemory, readCgroupCpuUsageUsec, setSharedHostMemoryReader,
  type LaneGovernorPorts, type LaneMemoryReading, type LaneTargetPrevious,
} from "#src/lib/lane-governor.js";
import { loadPlan } from "#src/lib/plan.js";
import { installPolicyPath, loadLaneGovernorMode, loadPolicy } from "#src/lib/policy.js";
import { reviewYieldsReReviews } from "#src/lib/review-capacity.js";
import type { RunResult } from "#src/lib/run-result.js";
import { TEST_SLOT_DIR_ENV } from "#src/lib/test-slot.js";

type Line = { step: string; extra?: Record<string, unknown> };

const POLL_MS = 1000;
const PER_LANE_MIB = 1400;
const HOST_RESERVE_MIB = 2048;
const DISPATCH_LANES = 3;

/** A reading whose host arm (inFlight + floor((base - reserve) / perLane)) is exactly `fits`; `pressed` sheds. */
function reading(fits: number, running: number, pressed = false): LaneMemoryReading {
  return {
    containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false, containerBasis: "unbounded",
    hostBaseAvailableMib: HOST_RESERVE_MIB + PER_LANE_MIB * (fits - running) + PER_LANE_MIB / 2,
    hostReserveMib: HOST_RESERVE_MIB, perLaneMib: PER_LANE_MIB, containerPressed: pressed, highEvents: 10,
  };
}

const result = (id: string): RunResult =>
  ({ taskId: id, merged: true, verdict: "merged", costUsd: 0, prUrl: `https://x/${id}` }) as unknown as RunResult;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await drainMicrotasks(); };

async function harness(o: {
  mode: "shadow" | "enforce" | Error;
  fits: number;
  cpus?: number;
  tasks?: number;
  dispatchLanes?: number;
  wipLimit?: number;
  kick?: boolean;
  noStart?: boolean;
  pressure?: boolean;
  reserveBuilds?: boolean;
  learnCpu?: boolean;
  defaultGovernor?: boolean;
  pausedWithDefaultGovernor?: boolean;
}) {
  const ids = Array.from({ length: o.tasks ?? 8 }, (_, i) => String.fromCharCode(65 + i));
  const dir = mkdtempSync(join(tmpdir(), "rmd-enforce-pool-"));
  const planFile = join(dir, "tasks.yaml");
  writeFileSync(planFile, ids.map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const steps: Line[] = [];
  const started: string[] = [];
  const running = new Set<string>();
  const gates = new Map<string, ReturnType<typeof deferred<RunResult>>>();
  const merged = new Set<string>();
  const clock = { ms: Date.parse("2026-11-30T09:00:00Z") };
  const state = {
    fits: o.fits, pressed: o.pressure ?? false, reserveBuilds: o.reserveBuilds ?? false,
    stop: undefined as string | undefined,
  };
  const sleepers: Array<() => void> = [];
  const firstStarted = deferred<void>();
  let governorReads = 0;
  let cpuUsageUsec = 0;
  const log = (step: string, extra?: Record<string, unknown>) => { steps.push({ step, extra }); };
  const runOne = (id: string): Promise<RunResult> => {
    started.push(id);
    running.add(id);
    firstStarted.resolve();
    const gate = deferred<RunResult>();
    gates.set(id, gate);
    return gate.promise.then((r) => { merged.add(id); return r; });
  };
  const release = (id: string): void => {
    if (!running.delete(id)) return;
    gates.get(id)!.resolve(result(id));
  };
  const laneGovernor: LaneGovernorPorts = {
    mode: () => {
      if (o.mode instanceof Error) throw o.mode;
      return o.mode;
    },
    read: () => {
      governorReads++;
      return reading(state.fits, running.size, state.pressed);
    },
    cpuCount: () => o.cpus ?? 8,
    ...(o.learnCpu ? { cpuUsageUsec: () => readCgroupCpuUsageUsec(undefined, () => `usage_usec ${cpuUsageUsec}\n`) } : {}),
  };
  const stateDir = join(dir, "state");
  const run = runDaemon(
    loadPlan(planFile),
    {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => (id: string) => merged.has(id),
      refreshMergedAsync: async () => (id: string) => merged.has(id),
      log,
      runOne,
      sleep: (ms: number) => new Promise<void>((resolve) => sleepers.push(() => {
        cpuUsageUsec += ms * 1000 * (0.5 + 0.5 * running.size);
        clock.ms += ms;
        resolve();
      })),
      now: () => new Date(clock.ms),
      checkFreshness: () => ({ stale: false }),
      checkStop: () => state.stop,
      readQueueAdmission: () => o.wipLimit === undefined ? undefined : { wipLimit: o.wipLimit, observedOpenCount: 0 },
      checkHeavyNewBuild: () => state.reserveBuilds
        ? { deferred: true, requestId: "fixture", readyAtMs: clock.ms, expiresAtMs: clock.ms + POLL_MS, detail: "fixture reservation" }
        : undefined,
      ...(o.pausedWithDefaultGovernor ? { checkPause: () => "fixture pause" } : {}),
      ...(o.defaultGovernor || o.pausedWithDefaultGovernor ? {
        fleetLane: { stateDir, ledgerPath: join(stateDir, "ledger.ndjson"), mergedLastDay: () => 0, approve: () => {} },
      } : { laneGovernor }),
      ...(o.kick ? { pendingKicks: () => [{ taskId: "A", origin: "console" }], clearKick: () => {} } : {}),
    } as unknown as DaemonDeps,
    { laneCount: o.dispatchLanes ?? DISPATCH_LANES, pollIntervalMs: POLL_MS },
  );
  const poll = async (): Promise<void> => {
    for (const wake of sleepers.splice(0)) wake();
    await settle();
  };
  if (o.noStart) await settle();
  else { await firstStarted.promise; await settle(); }
  const end = async () => {
    state.stop = "test over";
    for (const id of [...running]) release(id);
    for (let i = 0; i < 40 && sleepers.length > 0; i++) { await poll(); for (const id of [...running]) release(id); }
    const summary = await run;
    rmSync(dir, { recursive: true, force: true });
    return summary;
  };
  return { steps, started, running, state, poll, release, end, governorReads: () => governorReads };
}

const targetRows = (steps: Line[]) => steps.filter((l) => l.step === "dispatch.lane_target").map((l) => l.extra!);

function fleetReading(t: TestContext, dispatchLanes: number, cpuCount: number) {
  const policyPath = installPolicyPath();
  const policy = fs.readFileSync(policyPath, "utf8")
    .replace(/(  dispatchLanes:\n    value: )\d+/, (_, row) => `${row}${dispatchLanes}`)
    .replace(/(  laneGovernor:\n    mode:\n      value: )"[^"]+"/, '$1"enforce"');
  let high = 10;
  const readFile = fs.readFileSync as (...args: unknown[]) => unknown;
  t.mock.method(fs, "readFileSync", ((...args: unknown[]) => {
    switch (args[0]) {
      case policyPath: return policy;
      case "/sys/fs/cgroup/memory.high":
      case "/sys/fs/cgroup/memory.max": return "max\n";
      case "/sys/fs/cgroup/memory.events": return `low 0\nhigh ${high}\nmax 0\noom 0\noom_kill 0\n`;
      case "/sys/fs/cgroup/cpu.stat": return "usage_usec 0\n";
      case "/sys/fs/cgroup/memory.stat": return "anon 0\nfile 0\ninactive_file 0\npswpin 0\n";
      case "/sys/fs/cgroup/memory.current":
      case "/sys/fs/cgroup/memory.swap.current": return "0\n";
      case "/sys/fs/cgroup/memory.pressure":
      case "/proc/pressure/memory": return "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n";
      case "/proc/meminfo": return "MemTotal: 134217728 kB\nMemAvailable: 134217728 kB\n";
      default: return readFile(...args);
    }
  }) as typeof fs.readFileSync);
  t.mock.method(os, "availableParallelism", () => cpuCount);
  syncBuiltinESMExports();
  t.after(() => {
    setSharedHostMemoryReader(undefined);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return {
    dispatchLanes: loadPolicy(policyPath).values.sweep.dispatchLanes,
    raiseHigh: () => { high++; },
  };
}

test("W1-T15381 criterion 1: enforce starts as many lanes as the governor fits past dispatchLanes", async (t) => {
  const fleet = fleetReading(t, 1, 8);
  assert.equal(fleet.dispatchLanes, 1);
  const live = await harness({ mode: "enforce", fits: 5, dispatchLanes: fleet.dispatchLanes, wipLimit: 5,
    defaultGovernor: true, noStart: true });
  try {
    const rows = targetRows(live.steps);
    assert.deepEqual({ started: live.started, rows: rows.map((r) => [r.mode, r.target, r.binding, "fixed" in r]) },
      { started: ["A", "B", "C", "D", "E"], rows: [["enforce", 5, "wip", false]] });
    assert.equal(live.steps.find((row) => row.step === "lane.idle_changed")?.extra?.capacity, 8);
  } finally {
    await live.end();
  }

  for (const { binding, ...inputs } of [
    { dispatchLanes: 1, fits: 5, cpus: 8, wipLimit: 7, binding: "host" },
    { dispatchLanes: 2, fits: 6, cpus: 5, wipLimit: 7, binding: "cpu" },
    { dispatchLanes: 3, fits: 5, cpus: 8, wipLimit: 7, binding: "host" },
    { dispatchLanes: 4, fits: 6, cpus: 8, wipLimit: 5, binding: "wip" },
  ]) {
    const h = await harness({ mode: "enforce", ...inputs });
    try {
      const label = `dispatchLanes=${inputs.dispatchLanes}`;
      const rows = targetRows(h.steps);
      assert.deepEqual({ started: h.started, rows: rows.map((r) => [r.mode, r.target, r.binding]) },
        { started: ["A", "B", "C", "D", "E"], rows: [["enforce", 5, binding]] }, label);
      assert.equal("fixed" in rows[0]!, false, label);
    } finally {
      await h.end();
    }
  }

  // After measuring idle and build-only intervals, four CPUs can fit seven half-CPU builds.
  const h = await harness({ mode: "enforce", cpus: 4, dispatchLanes: 1, fits: 1, learnCpu: true, reserveBuilds: true, noStart: true });
  try {
    assert.deepEqual(h.started, []);
    h.state.reserveBuilds = false;
    await h.poll();
    assert.deepEqual(h.started, ["A"]);
    await h.poll();
    h.release("A");
    h.state.fits = 8;
    for (let i = 0; i < 9; i++) await h.poll();
    const last = targetRows(h.steps).at(-1)!;
    assert.deepEqual({
      target: last.target, binding: last.binding, fixed: "fixed" in last, running: [...h.running],
    }, { target: 7, binding: "cpu", fixed: false, running: ["B", "C", "D", "E", "F", "G", "H"] });
  } finally {
    await h.end();
  }
});

test("W1-T15381 criterion 1: enforce starts as many lanes as the governor fits past dispatchLanes, growing on later readings", async () => {
  // A pass started at a target of one grows a lane a quiet reading, through never-started lanes past dispatchLanes.
  const h = await harness({ mode: "enforce", fits: 1 });
  try {
    assert.deepEqual(h.started, ["A"]);
    h.state.fits = 6;
    for (let i = 0; i < 6; i++) await h.poll();
    assert.deepEqual(h.started, ["A", "B", "C", "D", "E", "F"], "the pool grows to the host arm's six, past dispatchLanes");
    assert.equal(h.running.size, 6, "all six run at once");
    assert.equal(targetRows(h.steps).some((r) => r.binding === "fixed"), false, "no reading names the binding fixed");
  } finally {
    await h.end();
  }
});

test("W1-T15381 criterion 2: a pressure shed bites at once after the target outgrew the running lanes", async (t) => {
  // Two builds run while quiet readings climb the target, with no fixed pool bound under it, to the CPU count's eight.
  const roomy: LaneMemoryReading = { ...reading(50, 2), containerPressed: false };
  let previous: LaneTargetPrevious | undefined;
  for (let tick = 0; tick < 10; tick++) previous = laneTarget({ previous, inFlight: 2, cpuCount: 8, memory: roomy }).next;
  assert.equal(previous!.target, 8, "the quiet climb outgrew the two running lanes");

  // The first pressed reading admits no new lane over the two in flight, however high the previous target climbed.
  const shed = laneTarget({ previous, inFlight: 2, cpuCount: 8, memory: { ...roomy, containerPressed: true } });
  assert.deepEqual([shed.target, shed.binding], [1, "pressure"], "the shed is taken from the lanes in flight, not the prior target");
  assert.ok(shed.target < 2, "no admission while pressed");

  // With no prior reading, the lanes in flight are the shed's base, as before.
  const cold = laneTarget({ inFlight: 3, cpuCount: 8, memory: { ...roomy, containerPressed: true } });
  assert.deepEqual([cold.target, cold.binding], [2, "pressure"]);
  // A prior target already under the lanes in flight sheds from that target.
  const low = laneTarget({ previous: { target: 2, highEvents: 10 }, inFlight: 4, cpuCount: 8, memory: { ...roomy, containerPressed: true } });
  assert.deepEqual([low.target, low.binding], [1, "pressure"]);

  // A heavy-build reservation lets the quiet reading set a target of five while leaving the pool empty.
  const fleet = fleetReading(t, DISPATCH_LANES, 8);
  const h = await harness({ mode: "enforce", fits: 5, dispatchLanes: fleet.dispatchLanes, wipLimit: 5,
    reserveBuilds: true, noStart: true, defaultGovernor: true });
  try {
    const readings = () => targetRows(h.steps).map((r) => [r.target, r.binding, r.in_flight, r.pressed]);
    assert.deepEqual(readings(), [[5, "wip", 0, false]]);
    assert.deepEqual(h.started, []);
    h.state.reserveBuilds = false;
    fleet.raiseHigh();
    await h.poll();
    assert.deepEqual({ started: h.started, reading: readings().at(-1) },
      { started: [], reading: [0, "pressure", 0, true] }, "the first cgroup high increment closes admission");

    await h.poll();
    assert.deepEqual(readings().at(-1), [1, "growth", 0, false]);
    assert.deepEqual(h.started, ["A"], "the next quiet reading reopens one lane");
  } finally {
    await h.end();
  }

  for (const inFlight of [0, 1]) {
    for (const memory of [{ ...roomy, containerPressed: true }, { ...roomy, highEvents: 11 }]) {
      const blocked = laneTarget({ previous, inFlight, cpuCount: 8, memory });
      assert.deepEqual([blocked.target, blocked.binding, blocked.pressed], [0, "pressure", true]);
      const unread = laneTarget({ previous: blocked.next, inFlight, cpuCount: 8, memory: { unread: "EACCES" } });
      assert.deepEqual([unread.target, unread.binding], [0, "unread"], "an unread reading holds the previous target");
    }
  }
});

test("W1-T15381 criterion 2: an enforced console kick waits when pressure closes admission", async () => {
  const h = await harness({ mode: "enforce", fits: 5, kick: true, noStart: true, pressure: true });
  try {
    assert.deepEqual(h.started, [], "a queued console Run marker does not bypass a zero enforce target");
    assert.deepEqual(targetRows(h.steps).map((r) => [r.target, r.binding, r.in_flight]), [[0, "pressure", 0]]);
  } finally {
    await h.end();
  }
});

test("W1-T15381 criterion 3: shadow mode keeps the dispatchLanes width", async (t) => {
  // The same reading that fits five under enforce: shadow dispatches dispatchLanes' three and ledgers it as fixed.
  const h = await harness({ mode: "shadow", fits: 5, tasks: 6 });
  try {
    assert.deepEqual(h.started, ["A", "B", "C"], "three builds start: sweep.dispatchLanes bounds shadow");
    const first = targetRows(h.steps)[0]!;
    assert.deepEqual([first.mode, first.target, first.binding, first.fixed], ["shadow", 3, "fixed", DISPATCH_LANES]);
    for (let i = 0; i < 3; i++) await h.poll();
    assert.deepEqual(h.started, ["A", "B", "C"], "shadow never grows a lane past dispatchLanes");

    // A pressed reading lowers the target under the lanes running, yet none stops and A's freed lane still refills.
    h.state.pressed = true;
    h.release("A");
    await h.poll();
    const pressed = targetRows(h.steps).filter((r) => r.pressed === true);
    assert.ok(pressed.length >= 1 && pressed.every((r) => (r.target as number) < 3), "the shadow target fell under three");
    assert.deepEqual(h.started, ["A", "B", "C", "D"], "A's freed lane refills with D: shadow changes nothing");
    assert.deepEqual([...h.running], ["B", "C", "D"], "every running lane runs on under the lower target");
    assert.equal(h.steps.some((l) => l.step === "dispatch.lane_target_held"), false);
  } finally {
    await h.end();
  }

  // Boot the real fleet governor under PAUSE, before any build can publish a snapshot.
  const policyPath = installPolicyPath();
  const shadowPolicy = fs.readFileSync(policyPath, "utf8")
    .replace(/(  laneGovernor:\n    mode:\n      value: )"enforce"/, '$1"shadow"');
  const readFile = fs.readFileSync as (...args: unknown[]) => unknown;
  t.mock.method(fs, "readFileSync", ((...args: unknown[]) => {
    if (args[0] === policyPath) return shadowPolicy;
    if (args[0] === "/proc/meminfo") return "MemTotal:        32768000 kB\nMemAvailable:     1024000 kB\n";
    return readFile(...args);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  const nowMs = Date.parse("2026-11-30T09:00:00Z");
  const slotDir = mkdtempSync(join(tmpdir(), "rmd-shadow-review-slots-"));
  const originalSlotDir = process.env[TEST_SLOT_DIR_ENV];
  process.env[TEST_SLOT_DIR_ENV] = slotDir;
  try {
    assert.equal(loadLaneGovernorMode(), "shadow");
    for (const width of [1, 2]) {
      setSharedHostMemoryReader(undefined);
      publishSharedHostMemory({ unread: "fixture reset" }, nowMs);
      const paused = await harness({ mode: "shadow", fits: 5, dispatchLanes: width, noStart: true, pausedWithDefaultGovernor: true });
      try {
        assert.deepEqual(paused.started, []);
        assert.deepEqual(targetRows(paused.steps), [], "a paused build lane has published no reading");
        const pass = openSharedHostMemoryPass(nowMs);
        assert.equal(reviewYieldsReReviews(nowMs, PER_LANE_MIB, pass), width > 1, `shadow review admission at width ${width}`);
      } finally {
        await paused.end();
      }
    }
  } finally {
    setSharedHostMemoryReader(undefined);
    publishSharedHostMemory({ unread: "fixture cleanup" }, nowMs);
    if (originalSlotDir === undefined) delete process.env[TEST_SLOT_DIR_ENV];
    else process.env[TEST_SLOT_DIR_ENV] = originalSlotDir;
    rmSync(slotDir, { recursive: true, force: true });
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("W1-T15381 criterion 3: one-lane shadow keeps the legacy path without governor samples", async () => {
  for (const mode of ["shadow", new Error("mode unreadable")] as const) {
    const h = await harness({ mode, fits: 5, tasks: 3, dispatchLanes: 1 });
    try {
      assert.deepEqual(h.started, ["A"], "one-lane shadow stays bounded by dispatchLanes");
      assert.equal(h.governorReads(), 0, "one-lane shadow skips governor sampling");
      assert.equal(targetRows(h.steps).length, 0, "one-lane shadow keeps the legacy no-target-row behavior");
    } finally {
      await h.end();
    }
  }
});
