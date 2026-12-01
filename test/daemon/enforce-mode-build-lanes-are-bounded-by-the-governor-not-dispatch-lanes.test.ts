// W1-T15381: IN ENFORCE MODE THE BUILD LANE POOL FOLLOWS THE LANE GOVERNOR, NOT THE FIXED sweep.dispatchLanes. W1-T9097
// design step 4 retires sweep.dispatchLanes once enforce has run; enforce shipped 2026-11-09, yet laneTarget still took
// maxLanes = dispatchLanes as its "fixed" bound, so the governor could only ever lower the lane count below 3. Enforce now
// sizes the pool by the CPU count and lets the governor's own bounds (memory, WIP, CPU) set the width; shadow keeps
// dispatchLanes exactly as before. These drive the real runDaemon and the real laneTarget; only the worker spawn, the
// memory reading and the clock are faked.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { test } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { laneTarget, type LaneGovernorPorts, type LaneMemoryReading, type LaneTargetPrevious } from "#src/lib/lane-governor.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";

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
    fits: o.fits, pressed: o.pressure ?? false, highEvents: 10, reserveBuilds: o.reserveBuilds ?? false,
    stop: undefined as string | undefined,
  };
  const sleepers: Array<() => void> = [];
  const firstStarted = deferred<void>();
  let governorReads = 0;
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
      return { ...reading(state.fits, running.size, state.pressed), highEvents: state.highEvents };
    },
    cpuCount: () => o.cpus ?? 8,
  };
  const run = runDaemon(
    loadPlan(planFile),
    {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => (id: string) => merged.has(id),
      refreshMergedAsync: async () => (id: string) => merged.has(id),
      log,
      runOne,
      sleep: (ms: number) => new Promise<void>((resolve) => sleepers.push(() => { clock.ms += ms; resolve(); })),
      now: () => new Date(clock.ms),
      checkFreshness: () => ({ stale: false }),
      checkStop: () => state.stop,
      readQueueAdmission: () => o.wipLimit === undefined ? undefined : { wipLimit: o.wipLimit, observedOpenCount: 0 },
      checkHeavyNewBuild: () => state.reserveBuilds
        ? { deferred: true, requestId: "fixture", readyAtMs: clock.ms, expiresAtMs: clock.ms + POLL_MS, detail: "fixture reservation" }
        : undefined,
      laneGovernor,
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

test("W1-T15381 criterion 1: enforce starts as many lanes as the governor fits past dispatchLanes", async () => {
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

test("W1-T15381 criterion 2: a pressure shed bites at once after the target outgrew the running lanes", async () => {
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
  const h = await harness({ mode: "enforce", fits: 5, reserveBuilds: true, noStart: true });
  try {
    const readings = () => targetRows(h.steps).map((r) => [r.target, r.binding, r.in_flight, r.pressed]);
    assert.deepEqual(readings(), [[5, "host", 0, false]]);
    assert.deepEqual(h.started, []);
    h.state.reserveBuilds = false;
    h.state.highEvents++;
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

test("W1-T15381 criterion 3: shadow mode keeps the dispatchLanes width", async () => {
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
