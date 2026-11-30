import assert from "node:assert/strict";
import { test } from "node:test";

import * as drain from "#src/lib/drain.js";
import { computeFlowAllocation, type ObservedFlowSnapshot } from "#src/lib/flow-allocation.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";

const hour = 3_600_000;
const minute = 60_000;
const now = 1_800_000_000_000;
const observed: ObservedFlowSnapshot = {
  snapshot: {
    schema: 1, instance: "core", instanceHostUnique: true,
    publishedAt: new Date(now).toISOString(), historySince: new Date(now - hour).toISOString(),
    stages: {
      fleet: { checks_running: 0, awaiting_review: 18, failing: 1, ready: 0 },
      operator: { checks_running: 0, awaiting_review: 2, failing: 0, ready: 0 },
    },
    open: { fleet: 19, operator: 2, total: 21 },
    runnableTasks: 3, runnableObservedAt: new Date(now).toISOString(),
    completions: { windowHours: 1, build: 1, review: 1, fix: 1 },
    merges: { windowHours: 1, count: 2, perHour: 2, p50LeadTimeMs: 12 * hour, leadTimeSamples: 2 },
  },
  passIntervalMs: minute,
  inFlight: { build: 0, review: 0, fix: 0 },
};
const plan = loadPlanFromYaml(["A", "B", "C"].map(id =>
  `- {id: ${id}, title: ${id}, repo: r, type: implement, files: [src/${id}.ts], depends_on: [], status: queued}`,
).join("\n"), "build refill fixture");
const base = { laneCount: 3, wipLimit: 24, openPrCount: 21 };

function flowReading(options: Partial<Parameters<typeof computeFlowAllocation>[0]> = {}) {
  const allocation = computeFlowAllocation({ snapshots: [observed], now, hostWorkerBudget: 3, wipLimit: 24,
    mode: "enforce", ...options });
  const { fleet, operator } = observed.snapshot.stages;
  return { mode: allocation.mode, instance: allocation.instances.find(row => row.instance === "core"),
    buildsInFlight: 0, reviewBacklog: fleet.awaiting_review + operator.awaiting_review };
}

test("W1-T15011 criterion 1: the refill budget admits one build or reports why the allocation holds builds", () => {
  const admitted = (input: drain.LaneBudgetInput) =>
    drain.runnableCandidates(plan, () => false, drain.laneDispatchBudget(input)).map(task => task.id);
  const one = flowReading();
  const zero = flowReading({ hostWorkerBudget: 1 });
  assert.equal(one.instance?.shares.build, 1);
  assert.equal(zero.instance?.shares.build, 0);
  assert.deepEqual(admitted(base), ["A", "B", "C"]);
  assert.deepEqual(admitted({ ...base, flowAllocation: one }), ["A"]);
  assert.deepEqual(admitted({ ...base, flowAllocation: zero }), []);
  assert.deepEqual(drain.laneDispatchDecision({ ...base, flowAllocation: zero }), {
    budget: 0,
    flowHold: {
      reason: "flow allocation",
      instance: "core",
      build_share: 0,
      builds_in_flight: 0,
      open_pull_requests: 21,
      in_flight_target: 24,
      review_backlog: 20,
    },
  });
  assert.equal(drain.laneDispatchBudget({ ...base, flowAllocation: { ...one, buildsInFlight: 1 } }), 0);
  assert.equal(drain.laneDispatchBudget({ ...base, flowAllocation: { ...one, buildsInFlight: 2 } }), 0);
});

test("W1-T15011 criterion 2: shadow and stale allocations preserve the legacy budget and enforce only lowers it", () => {
  const shadow = flowReading({ mode: "shadow", hostWorkerBudget: 1 });
  const stale = flowReading({ now: now + 2 * minute + 1 });
  const wide = flowReading({ snapshots: [{ ...observed, snapshot: { ...observed.snapshot,
    stages: { fleet: { ...observed.snapshot.stages.fleet, awaiting_review: 0, failing: 0 },
      operator: { ...observed.snapshot.stages.operator, awaiting_review: 0 } } } }], hostWorkerBudget: 6 });
  const zero = flowReading({ hostWorkerBudget: 1 });
  assert.equal(shadow.instance?.shares.build, 0);
  assert.equal(stale.instance, undefined);
  assert.equal(wide.instance?.shares.build, 6);
  const adaptive = { wipLimit: 5, observedOpenCount: 5, stuckOwnedCount: 2, baseWipLimit: 3 };
  const cases = [
    [{ laneCount: 3 }, 3],
    [{ ...base, openPrCount: 23 }, 1],
    [{ ...base, openPrCount: 24 }, 0],
    [{ ...base, queueAdmission: { ...adaptive, tier: "draining" as const } }, 1],
    [{ ...base, queueAdmission: adaptive }, 2],
  ] satisfies ReadonlyArray<readonly [drain.LaneBudgetInput, number]>;
  for (const [input, count] of cases) {
    assert.equal(drain.laneDispatchBudget(input), count);
    assert.equal(drain.laneDispatchBudget({ ...input, flowAllocation: shadow }), count);
    assert.equal(drain.laneDispatchBudget({ ...input, flowAllocation: stale }), count);
    assert.equal(drain.laneDispatchBudget({ ...input, flowAllocation: wide }), count);
    assert.equal(drain.laneDispatchBudget({ ...input, flowAllocation: zero }), 0);
  }
  assert.equal(drain.laneDispatchBudget({ ...base, flowAllocation: { ...wide, buildsInFlight: 4 } }), 2);
  assert.deepEqual(drain.laneDispatchDecision({ ...base, laneCount: 0, flowAllocation: zero }), { budget: 0 });
});
