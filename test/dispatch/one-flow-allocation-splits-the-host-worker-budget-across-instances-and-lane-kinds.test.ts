import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runDaemon } from "#src/lib/daemon.js";
import { laneDispatchBudget, runnableCandidates } from "#src/lib/drain.js";
import type { ObservedFlowSnapshot } from "#src/lib/flow-allocation.js";
import type { FlowLane, FlowSnapshot } from "#src/lib/flow-snapshot.js";
import type { MemoryReservationEntry } from "#src/lib/host-memory-ledger.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

function observation(instance: string, build: number, review: number, fix = 0): ObservedFlowSnapshot {
  return {
    snapshot: {
      schema: 1, instance, instanceHostUnique: true, publishedAt: iso(NOW), historySince: iso(NOW - 48 * HOUR),
      stages: {
        fleet: { checks_running: 0, awaiting_review: review, failing: 0, ready: 0 },
        operator: { checks_running: 0, awaiting_review: 0, failing: fix, ready: 0 },
      },
      open: { fleet: review, operator: fix, total: review + fix },
      runnableTasks: build, runnableObservedAt: iso(NOW),
      completions: { windowHours: 24, build: 24, review: 24, fix: 24 },
      merges: { windowHours: 48, count: 96, perHour: 2, p50LeadTimeMs: 12 * HOUR, leadTimeSamples: 20 },
    },
    passIntervalMs: MIN,
    inFlight: { build: 1, review: 2, fix: 3 },
  };
}

const shareTotal = (shares: Record<FlowLane, number>) => Object.values(shares).reduce((sum, share) => sum + share, 0);

test("W1-T15010 criterion 1: apportions eight host lanes across fresh instance backlogs by measured drain time", async () => {
  const { computeFlowAllocation } = await import("#src/lib/flow-allocation.js");
  const core = observation("core", 2, 18, 1);
  const peer = observation("peer", 6, 0);
  const stale = observation("stale", 100, 100);
  stale.snapshot.publishedAt = iso(NOW - 2 * MIN - 1);
  peer.snapshot.publishedAt = iso(NOW - 2 * MIN);
  const input = { snapshots: [stale, peer, core], now: NOW, hostWorkerBudget: 8, wipLimit: 10 };
  const { instances, ignored_instances, unallocated } = computeFlowAllocation(input);
  assert.deepEqual(ignored_instances, ["stale"]);
  assert.deepEqual(instances.map(row => row.instance), ["core", "peer"]);
  assert.deepEqual(instances.map(row => row.shares), [{ build: 1, review: 5, fix: 1 }, { build: 1, review: 0, fix: 0 }]);
  assert.equal(instances.reduce((sum, row) => sum + shareTotal(row.shares), 0), 8);
  assert.equal(unallocated, 0);

  core.snapshot.completions.review = 96;
  peer.averageOccupiedLanes = { build: 2, review: 0, fix: 0 };
  const fasterReviews = computeFlowAllocation(input).instances.map(row => row.shares);
  assert.deepEqual(fasterReviews, [{ build: 1, review: 2, fix: 1 }, { build: 4, review: 0, fix: 0 }]);
  const justEnough = computeFlowAllocation({ ...input, hostWorkerBudget: 4 }).instances.map(row => row.shares);
  assert.deepEqual(justEnough, [{ build: 1, review: 1, fix: 1 }, { build: 1, review: 0, fix: 0 }]);
  const scarce = computeFlowAllocation({ ...input, hostWorkerBudget: 2 }).instances.map(row => row.shares);
  assert.deepEqual(scarce, [{ build: 0, review: 1, fix: 0 }, { build: 1, review: 0, fix: 0 }]);
});

test("W1-T15010 criterion 2: holds only builds above the instance's measured or thin-history target", async () => {
  const { computeFlowAllocation } = await import("#src/lib/flow-allocation.js");
  const core = observation("core", 10, 6, 1);
  const peer = observation("peer", 10, 6, 1);
  core.snapshot.merges.p50LeadTimeMs = 3 * HOUR;
  const input = { snapshots: [core, peer], now: NOW, hostWorkerBudget: 8, wipLimit: 6 };
  const [held, clear] = computeFlowAllocation(input).instances;
  assert.deepEqual([held!.in_flight_target, held!.build_held, held!.shares.build], [6, true, 0]);
  assert.ok(held!.shares.review > 0 && held!.shares.fix > 0);
  assert.ok(clear!.shares.build > 0, "the other instance has a higher target for the same open count");

  for (const thin of [{ perHour: null }, { p50LeadTimeMs: null }, { leadTimeSamples: 0 }]) {
    core.snapshot.merges = { ...peer.snapshot.merges, ...thin };
    const fallback = computeFlowAllocation(input).instances[0]!;
    assert.deepEqual([fallback.in_flight_target, fallback.build_held, fallback.shares.build], [6, true, 0]);
  }
  core.snapshot.open.total = 6;
  assert.equal(computeFlowAllocation(input).instances[0]!.build_held, false, "equal to the target does not exceed it");
  core.snapshot.open.total = 5;
  assert.ok(computeFlowAllocation(input).instances[0]!.shares.build > 0);
  assert.equal(computeFlowAllocation({ ...input, snapshots: [] }).unallocated, 8);
});

test("an enforced plan reserves live workers even when their publisher is missing", async () => {
  const { computeFlowAllocation, preserveOccupiedFlowSlots } = await import("#src/lib/flow-allocation.js");
  const core = observation("core", 2, 18, 1);
  const peer = observation("peer", 6, 0);
  const desired = () => computeFlowAllocation({ snapshots: [core, peer], now: NOW, hostWorkerBudget: 8, wipLimit: 24 }).instances;
  const allocations = desired();
  const occupied = new Map([
    ["core", { build: 1, review: 4, fix: 1 }],
    ["draining", { build: 0, review: 1, fix: 0 }],
  ]);
  assert.equal(preserveOccupiedFlowSlots(allocations, occupied, 8, 24), true);
  assert.deepEqual(allocations.map(row => [row.instance, shareTotal(row.shares)]), [["core", 6], ["peer", 1], ["draining", 1]]);
  assert.equal(allocations.find(row => row.instance === "draining")?.build_held, true);

  const renewed = desired();
  occupied.set("draining", { build: 0, review: 2, fix: 0 });
  const queued = new Map([["queued", { build: 0, review: 1, fix: 0 }]]);
  assert.equal(preserveOccupiedFlowSlots(renewed, occupied, 8, 24, queued), true);
  assert.deepEqual(renewed.find(row => row.instance === "core")?.shares, occupied.get("core"));
  assert.deepEqual(renewed.find(row => row.instance === "draining")?.shares, occupied.get("draining"));
  assert.equal(shareTotal(renewed.find(row => row.instance === "queued")!.shares), 0);
  assert.equal(renewed.reduce((sum, row) => sum + shareTotal(row.shares), 0), 8);

  occupied.set("draining", { build: 0, review: 3, fix: 0 });
  const overBudget = desired();
  assert.equal(preserveOccupiedFlowSlots(overBudget, occupied, 8, 24), false);
  assert.deepEqual(overBudget, desired(), "an over-budget host cannot publish shares below the live floor");
});

function snapshotWriter(root: string) {
  const dir = join(root, "flow-snapshot");
  mkdirSync(dir);
  return (snapshot: FlowSnapshot) => writeFileSync(join(dir, `${snapshot.instance}.json`), JSON.stringify(snapshot));
}

function reservation(dir: string, workerClass: MemoryReservationEntry["workerClass"], instance: string, pid: number, released = false) {
  const id = `${instance}-${pid}-${workerClass}`;
  const entry: MemoryReservationEntry = {
    schema: 1, id, instance, instanceHostUnique: true, generation: { containerId: instance, initStart: "1" },
    owner: { pid, start: "1" }, workerClass, estimateMib: 1, estimateSource: { kind: "default-unmeasured" },
    openedAt: iso(NOW - MIN), verifiedAt: iso(NOW), roots: [], tree: [],
    ...(released ? { occupancyReleasedAt: iso(NOW) } : {}),
  };
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(entry));
}

test("the host reader measures each instance's own cadence and reads lane occupancy from live reservations", async t => {
  const { createFlowAllocationReader, computeFlowAllocation } = await import("#src/lib/flow-allocation.js");
  const { dir } = ownedFixtureDir(t, "flow-allocation-host");
  const readMissing = createFlowAllocationReader({ dir });
  assert.equal(readMissing(NOW).snapshot_read_error, "ENOENT");
  const write = snapshotWriter(dir);
  writeFileSync(join(dir, "flow-snapshot", "malformed.json"), "{");
  writeFileSync(join(dir, "flow-snapshot", "wrong-name.json"), JSON.stringify(observation("peer", 1, 2).snapshot));
  const core = observation("core", 1, 1).snapshot;
  const peer = { ...observation("peer", 1, 2).snapshot, publishedAt: iso(NOW - MIN) };
  write(core);
  write(peer);
  const identity = join(dir, ".ledger-id");
  writeFileSync(identity, "flow-test-ledger\n");
  reservation(dir, "implement", "core", 1);
  reservation(dir, "review", "core", 1);
  reservation(dir, "review", "core", 2);
  reservation(dir, "fix", "peer", 3);
  reservation(dir, "fix", "peer", 4, true);
  reservation(dir, "test", "peer", 3);
  const read = createFlowAllocationReader({ dir });
  assert.ok(read(NOW).snapshots.every(row => row.passIntervalMs === undefined));
  write({ ...core, publishedAt: iso(NOW + MIN) });
  write({ ...peer, publishedAt: iso(NOW + MIN) });
  const fresh = read(NOW + MIN);
  assert.equal(fresh.unreadable_snapshots, 2);
  assert.deepEqual(fresh.snapshots.map(row => [row.snapshot.instance, row.passIntervalMs, row.inFlight]), [
    ["core", MIN, { build: 1, review: 2, fix: 0 }], ["peer", 2 * MIN, { build: 0, review: 0, fix: 1 }],
  ]);
  const repeated = read(NOW + 2 * MIN);
  assert.deepEqual(repeated.snapshots.map(row => row.averageOccupiedLanes), [
    { build: 1, review: 2, fix: 0 }, { build: 0, review: 0, fix: 1 },
  ]);
  const now = NOW + 4 * MIN;
  const faded = computeFlowAllocation({ ...read(now), now, hostWorkerBudget: 8, wipLimit: 10 });
  assert.deepEqual(faded.ignored_instances, ["core"]);
  assert.deepEqual(faded.instances.map(row => row.instance), ["peer"]);
  rmSync(identity);
  assert.ok(read(now).snapshots.every(row => row.inFlight === null));
});

test("reads the optional bounded policy mode and defaults to shadow", async t => {
  const { readFlowAllocationMode } = await import("#src/lib/flow-allocation.js");
  const path = join(ownedFixtureDir(t, "flow-allocation-policy").dir, "policy.yaml");
  writeFileSync(path, "sweep: {}\n");
  assert.deepEqual(readFlowAllocationMode(path), { mode: "shadow" });
  writeFileSync(path, "sweep: { flowAllocation: { mode: { value: enforce, origin: proposal } } }\n");
  assert.deepEqual(readFlowAllocationMode(path), { mode: "enforce" });
  writeFileSync(path, "sweep: { flowAllocation: { mode: { value: other, origin: proposal } } }\n");
  const invalid = readFlowAllocationMode(path);
  assert.equal(invalid.mode, "shadow");
  assert.match(invalid.policy_error ?? "", /sweep\.flowAllocation\.mode/);
});

const plan = loadPlanFromYaml("- {id: A, title: a, repo: r, type: implement, files: [src/a.ts], depends_on: [], status: queued}\n",
  "flow allocation fixture");

async function runTick(t: TestContext, readFlowAllocation?: NonNullable<Parameters<typeof runDaemon>[1]["readFlowAllocation"]>,
  refuseAllocationRow = false) {
  const { dir } = ownedFixtureDir(t, "flow-allocation-tick");
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows: Array<Record<string, unknown>> = [];
  const reviewed: number[] = [];
  const fixed: number[] = [];
  const started: string[] = [];
  const board = (["green", "green", "red"] as const).map((checksState, index): OpenPrView => ({
    prNumber: index + 1, prUrl: `https://github.com/o/r/pull/${index + 1}`, taskId: `W1-T${index + 1}`,
    headSha: `head${index}`, headRefName: `run-W1-T${index + 1}-1795000000000`, lastActivityAt: iso(NOW),
    reviewState: "none", checksState, unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  }));
  const location = () => ({ dir, scope: "local" as const });
  const instance = () => ({ name: "core", hostUnique: false });
  let sweep: Promise<unknown> | undefined;
  const summary = await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(NOW),
    openPrCount: () => board.length,
    ...(readFlowAllocation ? { readFlowAllocation } : {}),
    sweep: async () => {
      sweep ??= runSweepLightPass(board, {
        ledgerPath, runId: "FLOW-TEST", now: () => NOW, readLedger: () => [],
        appendLine: (_path, row) => { rows.push({ ...row }); },
        arm: () => {}, close: () => {}, escalate: () => {},
        postReview: pr => { reviewed.push(pr.prNumber); }, dispatchFix: pr => { fixed.push(pr.prNumber); },
        reviewDemand: { location, instance, clock: fixedClock(NOW) },
        flowSnapshot: { location, instance, clock: fixedClock(NOW) },
      } as SweepDeps, DEFAULT_SWEEP_POLICY);
      await sweep;
    },
    refreshMerged: () => id => started.includes(id),
    runOne: async (id) => {
      started.push(id);
      return { taskId: id, runId: "BUILD-TEST", merged: true, costUsd: 0, verdict: "merged" };
    },
    log: (step, fields) => {
      if (refuseAllocationRow && step === "flow.allocation") throw new Error("allocation sink refused the row");
      rows.push({ ...fields, step });
    },
    sleep: async () => { await new Promise<void>(resolve => setImmediate(resolve)); },
  }, { max: 1, laneCount: 2, wipLimit: 4 });
  await sweep;
  const admissions = rows.filter(row => row.step === "sweep.fix_capacity" || row.step === "sweep.review_admitted")
    .map(row => [row.step, row.fixes_admitted, row.fixes_refused, row.review_reservations, row.effective_width]);
  return { rows, decisions: { started, reviewed, fixed, merged: summary.merged, admissions } };
}

test("W1-T15010 criterion 4: shadow records each tick without changing dispatch, review width or fix admission", async t => {
  const core = observation("core", 10, 0, 0);
  core.snapshot.open.total = 25;
  const peer = observation("peer", 10, 0, 0);
  const control = await runTick(t);
  const shadow = await runTick(t, () => ({ snapshots: [core, peer], unreadable_snapshots: 0 }));
  assert.deepEqual(shadow.decisions, control.decisions);
  const priorWidth = laneDispatchBudget({ laneCount: 2, wipLimit: 4, openPrCount: 3 });
  assert.deepEqual(shadow.decisions.started, runnableCandidates(plan, () => false, priorWidth).map(task => task.id));
  assert.deepEqual(shadow.decisions.started, ["A"]);
  assert.deepEqual(shadow.decisions.reviewed, [1, 2]);
  assert.deepEqual(shadow.decisions.fixed, [3]);
  const allocation = shadow.rows.filter(row => row.step === "flow.allocation");
  assert.ok(allocation.length > 0);
  assert.equal(allocation.length, shadow.rows.filter(row => row.step === "daemon.tick").length);
  for (const row of allocation) {
    assert.equal(row.mode, "shadow");
    assert.deepEqual(row.instances, [
      { instance: "core", shares: { build: 0, review: 0, fix: 0 }, in_flight: core.inFlight,
        open_pull_requests: 25, in_flight_target: 24, build_held: true },
      { instance: "peer", shares: { build: DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget, review: 0, fix: 0 },
        in_flight: peer.inFlight, open_pull_requests: 0, in_flight_target: 24, build_held: false },
    ]);
  }
  assert.ok(control.rows.every(row => row.step !== "flow.allocation"));

  const unreadable = await runTick(t, () => { throw new Error("reservation input unavailable"); });
  assert.deepEqual(unreadable.decisions, control.decisions);
  assert.ok(unreadable.rows.some(row => row.step === "flow.allocation" && row.snapshot_read_error === "reservation input unavailable"));
  const unwritten = await runTick(t, () => ({ snapshots: [core, peer], unreadable_snapshots: 0 }), true);
  assert.deepEqual(unwritten.decisions, control.decisions);
});
