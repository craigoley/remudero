import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import * as drain from "#src/lib/drain.js";
import { runDaemon } from "#src/lib/daemon.js";
import { computeFlowAllocation, type ObservedFlowSnapshot } from "#src/lib/flow-allocation.js";
import { openMemoryReservation } from "#src/lib/host-memory-ledger.js";
import { spawnRunChild } from "#src/lib/run-child.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { claimFixAdmissionForPr, countPendingSweepFlowWorkers, DEFAULT_SWEEP_POLICY, readPendingSweepFlowClaims, readSweepFlowPlan } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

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
const fixturePlan = (ids: readonly string[]) => loadPlanFromYaml(ids.map(id =>
  `- {id: ${id}, title: ${id}, repo: r, type: implement, files: [src/${id}.ts], depends_on: [], status: queued}`,
).join("\n"), "build refill fixture");
const plan = fixturePlan(["A", "B", "C"]);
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

test("W1-T15011 criterion 1: the daemon rechecks the live build share when concurrent refills start", async t => {
  const policy = join(ownedFixtureDir(t, "daemon-build-share").dir, "policy.yaml");
  const initial = ["A", "B", "C"];
  const all = fixturePlan([...initial, "D", "E", "F", "G"]);
  // Make build, review and fix all demand a lane, with review dominating the remaining host budget.
  const one = { ...observed, snapshot: { ...observed.snapshot, completions: {
    ...observed.snapshot.completions, build: 100,
  } } };
  const zero = { ...observed, snapshot: { ...observed.snapshot, open: { fleet: 23, operator: 2, total: 25 } } };
  for (const scenario of [
    { mode: "enforce", reading: one, expected: 1 },
    { mode: "enforce", reading: zero, expected: 0 },
    { mode: "shadow", reading: one, expected: 3 },
    { mode: "enforce", reading: one, expected: 3, shared: true },
    { mode: "enforce", reading: one, expected: 0, shared: true, newPeer: true },
    { mode: "enforce", reading: one, expected: 0, shared: true, rollover: "review" },
    { mode: "enforce", reading: one, expected: 0, shared: true, rollover: "fix" },
    { mode: "enforce", reading: one, expected: 0, shared: true, rollover: "registered" },
  ] as const) {
    const rollover = "rollover" in scenario;
    const pendingFix = rollover && scenario.rollover === "fix";
    const registered = rollover && scenario.rollover === "registered";
    let flowNow = rollover ? now + 1 : now;
    let releasePending: (() => void) | undefined;
    writeFileSync(policy, `sweep: { flowAllocation: { mode: { value: ${scenario.mode}, origin: proposal } } }\n`);
    const running = new Map<string, (result: RunResult) => void>();
    const started: string[] = [];
    const holds: Array<Record<string, unknown> | undefined> = [];
    const tickHolds: Array<Record<string, unknown> | undefined> = [];
    const merged = new Set<string>();
    let stopped = false;
    let snapshots: ObservedFlowSnapshot[] = [];
    const location = "shared" in scenario ? { dir: ownedFixtureDir(t, "build-shared-flow").dir, scope: "local" as const }
      : undefined;
    let rolloverSnapshots: ObservedFlowSnapshot[] | undefined;
    if (rollover && location !== undefined) {
      const hostWorkerBudget = DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget;
      const incumbent: ObservedFlowSnapshot = {
        ...zero, snapshot: { ...zero.snapshot, instance: "incumbent", stages: {
          ...zero.snapshot.stages, fleet: { ...zero.snapshot.stages.fleet, failing: pendingFix ? 6 : 0 },
        } },
        inFlight: { review: pendingFix ? 6 : registered ? 8 : 7, build: 0, fix: pendingFix ? 1 : 0 },
      };
      const idlePeer: ObservedFlowSnapshot = {
        ...one, snapshot: { ...one.snapshot, runnableTasks: 0, stages: {
          fleet: { checks_running: 0, awaiting_review: 0, failing: 0, ready: 0 },
          operator: { checks_running: 0, awaiting_review: 0, failing: 0, ready: 0 },
        } },
      };
      const publish = (at: number) => [incumbent, idlePeer].map(row => ({
        ...row, snapshot: { ...row.snapshot, publishedAt: new Date(at).toISOString() },
      }));
      const first = now - 3 * minute;
      const next = first + minute;
      readSweepFlowPlan({ location, now: first, snapshots: publish(first), hostWorkerBudget, wipLimit: base.wipLimit });
      const old = readSweepFlowPlan({ location, now: next, snapshots: publish(next), hostWorkerBudget, wipLimit: base.wipLimit });
      assert.equal(old?.expiresAt, now);
      const oldShares = old?.instances.find(row => row.instance === "incumbent")?.shares;
      assert.ok(oldShares);
      assert.equal(oldShares.review + oldShares.fix, 8);
      if (pendingFix) {
        assert.equal(oldShares.fix, 2);
        const grant = claimFixAdmissionForPr(join(location.dir, "fix-admission"), {
          prNumber: 1, prUrl: "https://github.com/o/r/pull/1", headSha: "head-1", lastActivityAt: new Date(next).toISOString(),
          reviewState: "failure", checksState: "red", priorStrikes: 0, unmetCriteria: [], autoMergeArmed: false,
        }, () => ({ admitted: true }), undefined, undefined, { limit: oldShares.fix, location, instance: "incumbent" });
        assert.ok(grant.admitted);
        releasePending = grant.release;
        assert.deepEqual(countPendingSweepFlowWorkers(readPendingSweepFlowClaims(location)).get("incumbent"), { build: 0, review: 0, fix: 1 });
      } else if (!registered) {
        const id = randomUUID();
        const dir = join(location.dir, ".sweep-flow-reviews");
        mkdirSync(dir);
        const pendingClaim = join(dir, `${id}.lock`);
        writeFileSync(pendingClaim, JSON.stringify({
          instance: "incumbent", run_id: id, pid: process.pid, host: hostname(), startedAt: new Date().toISOString(),
        }));
        releasePending = () => unlinkSync(pendingClaim);
      }
      rolloverSnapshots = [incumbent, { ...idlePeer, snapshot: { ...idlePeer.snapshot, runnableTasks: 1 } }];
    }
    const run = runDaemon(all, {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(flowNow),
      refreshMerged: () => id => merged.has(id),
      refreshMergedAsync: async () => id => merged.has(id),
      readFlowAllocation: () => ({ snapshots, unreadable_snapshots: 0 }),
      flowAllocationInstance: "core",
      flowAllocationLocation: location,
      flowAllocationPolicyPath: policy,
      openPrCount: () => base.openPrCount,
      checkStop: () => stopped ? "finished fixture" : undefined,
      log: (step, fields) => {
        if (step === "dispatch.lane_refill_held") holds.push(fields);
        if (step === "daemon.admission_held" && fields?.reason === "flow allocation") tickHolds.push(fields);
      },
      runOne: id => {
        started.push(id);
        return new Promise<RunResult>(resolve => { running.set(id, resolve); });
      },
      sleep: async () => { await setImmediate(); },
    }, base);
    const finish = (id: string) => {
      const resolve = running.get(id);
      if (!resolve) return;
      running.delete(id);
      merged.add(id);
      resolve({ taskId: id, runId: id, verdict: "merged", merged: true, costUsd: 0 });
    };
    try {
      await setImmediate();
      assert.deepEqual(started, initial);
      if (rolloverSnapshots !== undefined) {
        snapshots = rolloverSnapshots;
      } else if (location !== undefined) {
        const hostWorkerBudget = DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget;
        const first = now - minute;
        const newPeer = "newPeer" in scenario;
        const incumbent = newPeer ? { ...zero, snapshot: {
          ...zero.snapshot, instance: "incumbent",
          stages: { ...zero.snapshot.stages, fleet: { ...zero.snapshot.stages.fleet, failing: 0 } },
        } } : one;
        readSweepFlowPlan({ location, now: first, hostWorkerBudget, wipLimit: base.wipLimit,
          snapshots: [{ ...incumbent, snapshot: { ...incumbent.snapshot, publishedAt: new Date(first).toISOString() } }] });
        const pinned = readSweepFlowPlan({ location, now, snapshots: [incumbent], hostWorkerBudget, wipLimit: base.wipLimit });
        const runningCore = pinned?.instances.find(row => row.instance === "core");
        assert.equal(runningCore?.shares.build, initial.length, "the first plan preserves builds admitted before it exists");
        const changed = { ...one, snapshot: { ...one.snapshot, runnableTasks: 20_000 } };
        if (newPeer) {
          assert.equal(pinned?.instances[0]?.shares.review, hostWorkerBudget - initial.length);
          snapshots = [{ ...incumbent, inFlight: { review: hostWorkerBudget, build: 0, fix: 0 } }, changed];
        } else {
          // A later publication would reassign most slots to builds if the daemon recomputed the shares.
          snapshots = [changed];
          const independent = computeFlowAllocation({ snapshots, now, hostWorkerBudget, wipLimit: base.wipLimit });
          assert.ok(independent.instances[0]!.shares.build > scenario.expected);
        }
      } else snapshots = [scenario.reading];
      initial.forEach(finish);
      await setImmediate();
      assert.equal(started.length - initial.length, scenario.expected);
      if (scenario.mode === "enforce" && scenario.expected < base.laneCount) {
        assert.ok(holds.some(row => row?.reason === "flow allocation" &&
          row.build_share === scenario.expected && row.builds_in_flight === scenario.expected && row.review_backlog === (rollover ? 0 : 20)),
          JSON.stringify({ scenario, holds }));
      }
      if (scenario.expected === 0) {
        // Moving to a new dispatch tick must not immediately bypass the refill hold.
        const plannedOpen = "newPeer" in scenario ? 0 : scenario.reading.snapshot.open.total;
        assert.ok(tickHolds.some(row => row?.build_share === 0 && row.open_pull_requests === plannedOpen &&
          row.in_flight_target === 24), JSON.stringify({ scenario, tickHolds }));
      }
      if (rollover && location !== undefined) {
        const current = readSweepFlowPlan({ location, now: now + 1, snapshots: [], readOnly: true,
          hostWorkerBudget: DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget, wipLimit: base.wipLimit });
        const newShares = current?.instances.find(row => row.instance === "incumbent")?.shares;
        assert.ok(newShares);
        assert.equal(newShares.review + newShares.fix, 8, "rollover preserves all occupied incumbent slots");
        assert.equal(current?.instances.find(row => row.instance === "core")?.shares.build, 0);
        releasePending?.();
        releasePending = undefined;
        assert.equal(countPendingSweepFlowWorkers(readPendingSweepFlowClaims(location)).has("incumbent"), false);
        assert.ok(current);
        const nextPublication = current.expiresAt;
        snapshots = snapshots.map(row => ({
          ...row, snapshot: { ...row.snapshot, publishedAt: new Date(nextPublication).toISOString() },
          inFlight: registered && row.snapshot.instance === "incumbent" ? { build: 0, review: 7, fix: 0 } : row.inFlight,
        }));
        flowNow = nextPublication + 1;
        const renewed = readSweepFlowPlan({ location, now: flowNow, snapshots,
          hostWorkerBudget: DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget, wipLimit: base.wipLimit });
        assert.equal(renewed?.instances.find(row => row.instance === "core")?.shares.build, 1,
          "the next plan offers the slot after the incumbent worker releases");
        for (let i = 0; i < 100 && started.length === initial.length; i++) await setImmediate();
        assert.equal(started.length - initial.length, 1, "the peer takes the released slot");
      }
    } finally {
      releasePending?.();
      stopped = true;
      for (const id of running.keys()) finish(id);
      await run;
    }
  }
});

test("console builds wait for a flow slot without consuming the request", async t => {
  for (const surface of ["core", "managed target", "late occupancy", "busy lock", "unreadable lock"] as const) {
    const managed = surface === "managed target";
    const taskId = "W1-T15011";
    const plan = managed ? loadPlanFromYaml("[]", "managed kick fixture") : fixturePlan([taskId]);
    const { dir } = ownedFixtureDir(t, "kick-flow-slot");
    const location = { dir, scope: "local" as const };
    const policyPath = join(dir, "policy.yaml");
    writeFileSync(policyPath, "sweep: { flowAllocation: { mode: { value: enforce, origin: proposal } } }\n");
    let flowNow = now;
    let pending = true;
    let stopped = false;
    let held = false;
    let injected = false;
    let refusedAtStart = false;
    let busyLock: DatabaseSync | undefined;
    t.after(() => busyLock?.close());
    const started: string[] = [];
    const kick = { taskId, origin: "console-flow-slot", repo: "r" };
    let snapshot: ObservedFlowSnapshot = {
      ...observed,
      snapshot: {
        ...observed.snapshot, open: { fleet: 25, operator: 0, total: 25 },
        stages: { ...observed.snapshot.stages, fleet: { ...observed.snapshot.stages.fleet, failing: 0 } },
      },
      inFlight: { build: 0, review: 8, fix: 0 },
    };
    const hostWorkerBudget = DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget;
    const first = now - minute;
    readSweepFlowPlan({ location, now: first, hostWorkerBudget, wipLimit: base.wipLimit,
      snapshots: [{ ...snapshot, snapshot: { ...snapshot.snapshot, publishedAt: new Date(first).toISOString() } }] });
    const pinned = readSweepFlowPlan({ location, now, hostWorkerBudget, wipLimit: base.wipLimit, snapshots: [snapshot] });
    assert.deepEqual(pinned?.instances[0]?.shares, { build: 0, review: 8, fix: 0 });
    assert.ok(pinned);

    const start = (id: string) => {
      assert.ok(held, `${surface} must wait for a slot`);
      started.push(id);
      stopped = true;
    };
    let waits = 0;
    await runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(flowNow),
      readFlowAllocation: () => ({ snapshots: [snapshot], unreadable_snapshots: 0 }),
      flowAllocationInstance: "core", flowAllocationLocation: location, flowAllocationPolicyPath: policyPath,
      openPrCount: () => base.openPrCount,
      checkHeavyNewBuild: () => {
        if (injected || flowNow === now) return undefined;
        if (surface === "late occupancy" || surface === "busy lock" || surface === "unreadable lock") injected = true;
        if (surface === "late occupancy") snapshot = { ...snapshot, inFlight: { build: 8, review: 0, fix: 0 } };
        if (surface === "busy lock") {
          busyLock = new DatabaseSync(join(dir, ".admission-lock.sqlite"));
          busyLock.exec("BEGIN IMMEDIATE");
        }
        if (surface === "unreadable lock") writeFileSync(join(dir, ".admission-lock.sqlite"), "fixture corrupt database");
        return undefined;
      },
      refreshMerged: () => () => false,
      checkStop: () => stopped || waits > 10 ? "fixture finished" : undefined,
      sleep: async () => {
        waits++;
        if (held) {
          flowNow = pinned.expiresAt + 1;
          snapshot = {
            ...observed,
            snapshot: { ...observed.snapshot, publishedAt: new Date(pinned.expiresAt).toISOString(), runnableTasks: 100 },
          };
        }
      },
      log: (step, fields) => {
        if ((step === "console.kick_held" || step === "target_job.capacity_deferred") && fields?.reason === "flow allocation") {
          assert.equal(pending, true);
          assert.deepEqual(started, []);
          held = true;
        }
        if (step === "daemon.admission_held" && fields?.task === taskId && injected) {
          assert.equal(pending, true);
          const why = surface === "busy lock" ? /admission-lock-held/
            : surface === "unreadable lock" ? /admission-lock-unavailable/ : /flow allocation/;
          assert.match(String(fields.reason), why);
          refusedAtStart = true;
          busyLock?.close();
          busyLock = undefined;
          if (surface === "unreadable lock") unlinkSync(join(dir, ".admission-lock.sqlite"));
          snapshot = { ...snapshot, inFlight: { build: 0, review: 0, fix: 0 } };
        }
      },
      runOne: async id => {
        assert.equal(managed, false);
        start(id);
        return { taskId: id, runId: id, verdict: "merged", merged: true, costUsd: 0 };
      },
      ...(!managed ? {
        pendingKicks: () => pending ? [kick] : [],
        clearKick: () => { pending = false; },
      } : {
        pendingTargetJobs: () => pending ? [kick] : [],
        runTargetJob: async (_kick, _deps, onDispatch) => {
          onDispatch?.();
          start(taskId);
          pending = false;
          return { state: "ended" as const };
        },
      }),
    }, { ...base, max: 1 });
    assert.equal(held, true);
    if (injected) assert.equal(refusedAtStart, true, surface);
    assert.deepEqual(started, [taskId]);
    assert.equal(pending, false, "only the accepted start consumes the request");
  }
});

test("builds waiting for a child honor the first published flow plan", async t => {
  for (const surface of ["hosted", "hosted with room", "hosted without a plan", "hosted under a busy lock", "hosted with an unreadable lock"] as const) {
    const { dir } = ownedFixtureDir(t, "build-flow-launch");
    const location = { dir, scope: "local" as const };
    const policyPath = join(dir, "policy.yaml");
    writeFileSync(policyPath, "sweep: { flowAllocation: { mode: { value: enforce, origin: proposal } } }\n");
    const stateRoot = join(dir, "state");
    const sha = "a".repeat(40);
    const sourceHash = "b".repeat(64);
    const engine = join(stateRoot, "engines", sourceHash);
    mkdirSync(engine, { recursive: true });
    writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha, sourceHash, builtAt: 1 }));
    const holds: string[] = [];
    let starts = 0;
    let released = 0;
    let snaps: ObservedFlowSnapshot[] = [];
    const hostWorkerBudget = DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget;
    const withheld = surface === "hosted";
    let holder: DatabaseSync | undefined;
    const lock = join(dir, ".admission-lock.sqlite");
    if (surface === "hosted with an unreadable lock") writeFileSync(lock, "fixture corrupt database");
    if (surface === "hosted under a busy lock") {
      holder = new DatabaseSync(lock);
      holder.exec("BEGIN IMMEDIATE");
      t.after(() => holder?.close());
    }
    const occupiedByInstance = new Map(withheld ? [["peer", { build: 0, fix: 0, review: hostWorkerBudget }]] : []);
    const reading = () => ({ snapshots: snaps, occupiedByInstance, unreadable_snapshots: 0 });
    const publish = () => {
      const snapshot: ObservedFlowSnapshot = { ...observed,
        snapshot: { ...observed.snapshot, runnableTasks: 100 } };
      const seed = now - minute;
      readSweepFlowPlan({ location, now: seed, hostWorkerBudget, wipLimit: base.wipLimit,
        snapshots: [{ ...snapshot, snapshot: { ...snapshot.snapshot, publishedAt: new Date(seed).toISOString() } }] });
      snaps = [snapshot];
      const plan = readSweepFlowPlan({ location, now, hostWorkerBudget, wipLimit: base.wipLimit, snapshots: snaps,
        readOccupancy: reading });
      const builds = plan?.instances.find(row => row.instance === "core")?.shares.build;
      if (withheld) assert.equal(builds, 0);
      else assert.ok(builds !== undefined && builds > 0);
    };

    await runDaemon(fixturePlan(["A"]), {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(now),
      refreshMerged: () => () => false,
      readFlowAllocation: reading,
      flowAllocationInstance: "core", flowAllocationLocation: location, flowAllocationPolicyPath: policyPath,
      openPrCount: () => base.openPrCount,
      sleep: async () => { await setImmediate(); },
      runOne: async id => {
        assert.deepEqual(readPendingSweepFlowClaims(location).map(claim => claim.lane), ["build"]);
        const run = await spawnRunChild({
          taskId: id, stateRoot, root: dir, repoDir: dir,
          options: { selectedRegistryIntent: undefined }, plan: async () => ({ plan: { tasks: [] } }),
          log: (step, fields) => {
            if (step === "run_child.spawn_withheld") holds.push(String(fields?.hold));
          },
        }, {
          mainSha: async () => sha, engine: { isCurrent: () => true, git: async () => "" },
          launch: () => ({ argv: [], kind: "bundle", reason: "fixture-entry", cwd: engine, engineRoot: engine }),
          workerAdmissionHold: () => undefined,
          reserve: async () => {
            await setImmediate();
            holder?.close();
            holder = undefined;
            if (surface === "hosted" || surface === "hosted with room") publish();
            const memory = openMemoryReservation({ workerClass: "implement" }, {
              location: () => location, instance: () => ({ name: "core", hostUnique: true }),
            });
            return { ...memory, workerClass: "implement", estimateMib: 1, estimateSource: { kind: "default-unmeasured" },
              releaseOccupancy() { released++; memory.releaseOccupancy(); } };
          },
          spawn: () => { starts++; throw new Error("fixture does not create a child process"); },
        });
        assert.equal(run.started, false);
        assert.equal(!run.started && run.abandoned === true, withheld);
        return { taskId: id, runId: id, verdict: "no_pr", merged: false, costUsd: 0 };
      },
    }, { ...base, max: 1 });

    assert.equal(starts, withheld ? 0 : 1);
    assert.equal(released, 1);
    if (surface === "hosted") assert.deepEqual(holds, ["flow allocation build share exhausted — build remains queued"]);
    assert.deepEqual(readPendingSweepFlowClaims(location), []);
  }
});
