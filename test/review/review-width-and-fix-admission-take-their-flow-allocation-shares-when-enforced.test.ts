import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { createFlowAllocationReader } from "#src/lib/flow-allocation.js";
import { defaultGeneration, openMemoryReservation } from "#src/lib/host-memory-ledger.js";
import { FLOW_SNAPSHOT_SUBDIR, type FlowSnapshot } from "#src/lib/flow-snapshot.js";
import { initialReviewCapacityState, selectAdaptiveReviewWidth, selectRuntimeReviewWidth } from "#src/lib/review-capacity.js";
import { writeProviderRoutingStatus } from "#src/lib/provider-routing-status.js";
import { createDetachedWorkHost, spawnRunChild } from "#src/lib/run-child.js";
import * as sweepModule from "#src/lib/sweep.js";
import { buildSweepEffects, createSweepFixAdmissionController, DEFAULT_SWEEP_POLICY, fleetWithheldStageMs,
  resetReviewProviderBound, reviewProviderBound, runSweep, runSweepLightPass, withFullSweepRepairAdmission,
  type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const policy = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 3 };
const iso = (at: number) => new Date(at).toISOString();

function pr(prNumber: number): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, lastActivityAt: iso(NOW),
    headSha: `head-${prNumber}`, headRefName: `run-W1-T${prNumber}-1800000000000`,
    reviewState: "none", checksState: "green", priorStrikes: 0, unmetCriteria: [], autoMergeArmed: false,
  };
}

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "sweep-flow-shares");
  const policyPath = join(dir, "policy.yaml");
  const snapshotDir = join(dir, FLOW_SNAPSHOT_SUBDIR);
  mkdirSync(snapshotDir);
  function publish(at: number, only?: "peer" | "core", peerReviews = 0, core = { build: 2, review: 18, fix: 1 }) {
    for (const [instance, build, review, fix] of [["core", core.build, core.review, core.fix], ["peer", 6, peerReviews, 0]] as const) {
      if (only !== undefined && instance !== only) continue;
      const snapshot: FlowSnapshot = {
        schema: 1, instance, instanceHostUnique: true, publishedAt: iso(at), historySince: iso(at - 24 * 60 * MINUTE),
        stages: {
          fleet: { checks_running: 0, awaiting_review: review, failing: fix, ready: 0 },
          operator: { checks_running: 0, awaiting_review: 0, failing: 0, ready: 0 },
        },
        open: { fleet: review + fix, operator: 0, total: review + fix },
        runnableTasks: build, runnableObservedAt: iso(at),
        completions: { windowHours: 24, review: 24, build: 24, fix: 24 },
        merges: { windowHours: 48, count: 96, perHour: 2, p50LeadTimeMs: 12 * 60 * MINUTE, leadTimeSamples: 20 },
      };
      writeFileSync(join(snapshotDir, `${instance}.json`), JSON.stringify(snapshot));
    }
  }
  function mode(value: "shadow" | "enforce") {
    writeFileSync(policyPath, `sweep: { flowAllocation: { mode: { value: ${value}, origin: proposal } } }\n`);
  }
  const pressure = () => ({ availableMib: 100_000, floorMib: 0 });
  let pass = 0;
  let dispositions: Array<Record<string, unknown>> = [];
  async function sweep(at: number, name = "core", surface: "light" | "full" = "light", suppliedBoard?: OpenPrView[],
    opts: { dryRun?: boolean; timeAfterPlan?: number; headroomMib?: number; postReview?: SweepDeps["postReview"];
      selectAdaptiveReviewWidth?: SweepDeps["selectAdaptiveReviewWidth"]; readClock?: () => number;
      readLiveHeadSha?: SweepDeps["readLiveHeadSha"]; rereadPrAtAct?: SweepDeps["rereadPrAtAct"];
      onFixCapacity?: () => void; dispatchFix?: SweepDeps["dispatchFix"]; hostedFix?: boolean } = {}) {
    const root = join(dir, String(++pass));
    const rows: Array<Record<string, unknown>> = [];
    const started: number[] = [];
    const board = suppliedBoard ?? Array.from({ length: 6 }, (_, i) => pr(pass * 100 + i));
    const passDispositions: Array<Record<string, unknown>> = [];
    dispositions = passDispositions;
    let clock = at;
    const deps: SweepDeps = {
      ledgerPath: join(root, "state", "ledger.ndjson"), runId: "FLOW-SWEEP", now: opts.readClock ?? (() => clock),
      readLiveHeadSha: opts.readLiveHeadSha, rereadPrAtAct: opts.rereadPrAtAct,
      dryRun: opts.dryRun, flowAllocationPolicyPath: policyPath,
      ...(opts.hostedFix ? { detachFixWait: true, fixAdmissionLockDir: join(root, "fix-admission") } : {}),
      flowSnapshot: { location: () => ({ dir, scope: "local" }), instance: () => ({ name, hostUnique: true }), write: () => {} },
      reviewDemand: { location: () => ({ dir, scope: "local" }), instance: () => ({ name, hostUnique: true }) },
      readLedger: () => [],
      appendLine: (_path, row) => {
        if (row.step === "sweep.disposed") passDispositions.push({ ...row, ts: iso(at) });
      },
      log: (step, fields) => {
        rows.push({ step, ...fields });
        if (step === "sweep.fix_capacity") {
          clock = opts.timeAfterPlan ?? clock;
          opts.onFixCapacity?.();
        }
      },
      arm: () => {}, close: () => {}, escalate: () => {}, dispatchFix: opts.dispatchFix ?? (() => {}),
      postReview: opts.postReview ?? (head => { started.push(head.prNumber); }),
      readActiveWorkerCount: () => 1,
      readFixPressure: () => ({ ...pressure(), availableMib: opts.headroomMib ?? pressure().availableMib }),
      selectAdaptiveReviewWidth: opts.selectAdaptiveReviewWidth ?? (input => selectRuntimeReviewWidth({
        ...input, activeWorkers: input.activeWorkers ?? 1, root, policy: policy.reviewCapacity,
        baseWidth: policy.reviewLanes, minWidth: policy.reviewLaneMin, maxWidth: policy.reviewLaneMax, log: () => {},
        observeReviewPhases: (_provider, _width, ordinaryWidth) => {
          input.observeOrdinaryWidth?.(ordinaryWidth);
          return { cpuPhaseInFlight: 0, judgePhaseInFlight: 0, providerBound: 0 };
        },
        cpuWeightShare: 1, readHostObservation: () => ({
          cpuPsiSomeAvg10Pct: 95, cpuPsiFullAvg10Pct: 95, memoryPsiSomeAvg10Pct: 0, memAvailableMib: 100_000,
        }),
      })),
    };
    if (surface === "full") await runSweep(board, withFullSweepRepairAdmission(deps), policy);
    else await runSweepLightPass(board, deps, policy);
    const capacity = rows.find(row => row.step === "sweep.fix_capacity" && row.surface === surface);
    assert.ok(capacity);
    return { review: Number(capacity.review_reservations), fix: Number(capacity.fix_admissions_available), started: started.length };
  }
  function reserveBuilds(count: number) {
    writeFileSync(join(dir, ".ledger-id"), "flow-fixture\n");
    for (let i = 0; i < count; i++) {
      const id = `running-build-${i}`;
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 1, id, instance: "core", workerClass: "implement" }));
    }
  }
  return { dir, policyPath, publish, mode, sweep, pressure, reserveBuilds, dispositions: () => dispositions };
}

// W1-T15012 criterion 1 in test/review/review-width-and-fix-admission-take-their-flow-allocation-shares-when-enforced.test.ts
test("W1-T15012 criterion 1: an enforced allocation gives reviews five lanes during CPU pressure and fixes their own lane", async t => {
  const { dir, mode, publish, sweep, pressure, reserveBuilds } = fixture(t);
  mode("enforce");
  reserveBuilds(1);
  publish(NOW);
  assert.equal((await sweep(NOW)).review, 2, "one snapshot cannot establish freshness");
  publish(NOW + MINUTE);
  for (const surface of ["light", "full"] as const) {
    const reading = await sweep(NOW + MINUTE, "core", surface);
    assert.equal(reading.review, 5, surface);
    assert.ok(reading.started >= 5, surface);
    assert.equal(reading.fix, 1, surface);
  }
  const plan = sweepModule.readSweepFlowPlan({ now: NOW + MINUTE, snapshots: [], readOnly: true,
    hostWorkerBudget: policy.reviewCapacity.hostWorkerBudget, wipLimit: policy.wipLimit, location: { dir, scope: "local" } });
  assert.deepEqual(plan?.instances.find(row => row.instance === "core")?.shares, { build: 1, review: 5, fix: 1 });

  const fixInputs = {
    hostWorkerBudget: policy.reviewCapacity.hostWorkerBudget, queueDepth: 2,
    activeWorkers: 1, reviewReservations: 5, readPressure: pressure, fixShare: 1, flowScope: "fixture",
  };
  const light = createSweepFixAdmissionController({ surface: "light", ...fixInputs });
  const full = createSweepFixAdmissionController({ surface: "full", ...fixInputs });
  const first = light.claim(pr(1));
  assert.ok(first.admitted);
  assert.equal(light.claim(pr(2)).admitted, false);
  first.handOff?.();
  assert.equal(full.claim(pr(2)).admitted, false, "a hosted handoff still holds the instance's fix slot");
  first.release?.();
  const second = full.claim(pr(2));
  assert.ok(second.admitted);
  second.release?.();

  const liveChildren: Array<{ id: string; workerClass: "fix"; chargeReleased: boolean }> = [];
  const crossPass = {
    hostWorkerBudget: policy.reviewCapacity.hostWorkerBudget, queueDepth: 2,
    activeWorkers: 1, reviewReservations: 0, readPressure: pressure, fixShare: 2, flowScope: "cross-controller",
    readResidents: () => ({ fix: [], review: [], live: liveChildren }),
  };
  const handingOff = createSweepFixAdmissionController({ surface: "light", ...crossPass });
  const handed = handingOff.claim(pr(3));
  assert.ok(handed.admitted);
  handed.handOff?.();
  liveChildren.push({ id: "hosted-child", workerClass: "fix", chargeReleased: false });

  const laterPass = createSweepFixAdmissionController({ surface: "full", ...crossPass });
  const nextShare = laterPass.claim(pr(4));
  assert.ok(nextShare.admitted, "a live child across controllers consumes the handoff's slot only once");
  assert.equal(laterPass.claim(pr(5)).admitted, false, "the live child and later claim fill the two-lane share");
  nextShare.release?.();
  handed.release?.();

  const inProcessChildren: Array<{ id: string; workerClass: "fix"; chargeReleased: boolean }> = [];
  const inProcessInputs = { ...crossPass, flowScope: "in-process-controller", fixShare: 2,
    readResidents: () => ({ fix: [], review: [], live: inProcessChildren }) };
  const inProcess = createSweepFixAdmissionController({ surface: "light", ...inProcessInputs });
  const running = inProcess.claim(pr(6));
  assert.ok(running.admitted);
  inProcessChildren.push({ id: "in-process-child", workerClass: "fix", chargeReleased: false });
  const acrossPass = createSweepFixAdmissionController({ surface: "full", ...inProcessInputs });
  const secondFix = acrossPass.claim(pr(7));
  assert.ok(secondFix.admitted, "an in-process child and its reservation consume one share slot across controllers");
  assert.equal(acrossPass.claim(pr(8)).admitted, false, "the in-process child and second claim fill the share");
  secondFix.release?.();
  running.release?.();

  const multipleChildren: Array<{ id: string; workerClass: "fix"; chargeReleased: boolean }> = [];
  const multipleInputs = { ...crossPass, flowScope: "multiple-handoffs", fixShare: 3,
    readResidents: () => ({ fix: [], review: [], live: multipleChildren }) };
  const handingOffMany = createSweepFixAdmissionController({ surface: "light", ...multipleInputs });
  const firstHandoff = handingOffMany.claim(pr(9));
  const otherHandoff = createSweepFixAdmissionController({ surface: "full", ...multipleInputs });
  const secondHandoff = otherHandoff.claim(pr(10));
  assert.ok(firstHandoff.admitted && secondHandoff.admitted);
  firstHandoff.handOff?.();
  secondHandoff.handOff?.();
  multipleChildren.push(
    { id: "hosted-child-one", workerClass: "fix", chargeReleased: false },
    { id: "hosted-child-two", workerClass: "fix", chargeReleased: false },
  );
  const laterMany = createSweepFixAdmissionController({ surface: "full", ...multipleInputs });
  const thirdFix = otherHandoff.claim(pr(11));
  assert.ok(thirdFix.admitted, "two live hosted children pair with two handoffs across controllers");
  assert.equal(laterMany.claim(pr(12)).admitted, false, "two children and the third claim fill the share");
  multipleChildren.splice(0, 1);
  firstHandoff.release?.();
  const afterSettlement = createSweepFixAdmissionController({ surface: "light", ...multipleInputs, fixShare: 2 });
  assert.equal(afterSettlement.claim(pr(13)).admitted, false,
    "after one child settles, the remaining live child and held claim still consume exactly two slots");
  thirdFix.release?.();
  secondHandoff.release?.();
});

test("W1-T15012 criterion 2: the host budget holds across instances, including zero shares, with legacy fallback", async t => {
  const { mode, publish, sweep, reserveBuilds } = fixture(t);
  mode("enforce");
  publish(NOW);
  const legacy = await sweep(NOW);
  assert.equal(legacy.review, 2);
  publish(NOW + MINUTE);
  const core = await sweep(NOW + MINUTE);
  const peer = await sweep(NOW + MINUTE, "peer");
  assert.deepEqual([peer.review, peer.fix, peer.started], [0, 0, 0], "peer's budget goes to its build");
  assert.equal(core.review + core.fix + 1, 7, "core's reviews, fixes and single build fit its total");
  assert.equal(7 + 1, policy.reviewCapacity.hostWorkerBudget);
  reserveBuilds(2);
  const draining = await sweep(NOW + MINUTE);
  assert.deepEqual([draining.review, draining.fix], [4, 0], "existing workers can outlive a smaller build share");
  assert.deepEqual(await sweep(NOW + MINUTE, "missing"), { review: 0, fix: 0, started: 0 },
    "a current host plan has no slots for an unallocated instance");
  mode("shadow");
  assert.deepEqual(await sweep(NOW + MINUTE), legacy, "shadow uses the same admissions as a missing allocation");
  mode("enforce");
  assert.deepEqual(await sweep(NOW + 3 * MINUTE + 1), legacy, "an expired allocation uses the legacy admissions");
});

test("W1-T15012 criterion 2: overlapping sweeps cannot take the same last review slot", { timeout: 15_000 }, async t => {
  const { dir, policyPath, mode, publish, sweep } = fixture(t);
  mode("enforce");
  const core = { build: 0, review: 30, fix: 0 };
  publish(NOW, "core", 0, core);
  await sweep(NOW, "core", "light", [pr(100)]);
  const now = NOW + MINUTE;
  publish(now, "core", 0, core);
  writeFileSync(join(dir, ".ledger-id"), "flow-fixture\n");
  for (let i = 0; i < 7; i++) {
    const id = `already-running-${i}`;
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 1, id, instance: "core", workerClass: "review" }));
  }

  const args = JSON.stringify({ dir, policyPath, now, view: pr(2), policy });
  const source = `
    import { join } from "node:path";
    import { runSweep, runSweepLightPass, withFullSweepRepairAdmission } from "#src/lib/sweep.js";
    const { dir, policyPath, now, view, policy } = JSON.parse(process.argv[1]);
    const attempts = [];
    for (const surface of ["light", "full"]) {
      const deps = {
        ledgerPath: join(dir, surface, "state", "ledger.ndjson"), runId: "FLOW-SWEEP-PEER", now: () => now,
        flowAllocationPolicyPath: policyPath,
        flowSnapshot: { location: () => ({ dir, scope: "local" }), instance: () => ({ name: "core", hostUnique: true }), write: () => {} },
        readLedger: () => [], appendLine: () => {}, arm: () => {}, close: () => {}, escalate: () => {}, dispatchFix: () => {},
        postReview: () => { attempts.push(surface); }, readActiveWorkerCount: () => 1,
        readFixPressure: () => ({ availableMib: 100_000, floorMib: 0 }),
      };
      if (surface === "light") await runSweepLightPass([view], deps, policy);
      else await runSweep([view], withFullSweepRepairAdmission(deps), policy);
    }
    process.stdout.write(JSON.stringify(attempts));
  `;
  const oneShot = () => JSON.parse(execFileSync(process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", source, args], { encoding: "utf8" }));
  let markStarted!: () => void;
  let markSettled!: () => void;
  let releaseReview!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const settled = new Promise<void>(resolve => { markSettled = resolve; });
  const held = new Promise<void>(resolve => { releaseReview = resolve; });
  const parent = sweep(now, "core", "light", [pr(1)], {
    postReview: async (_head, _reviewMode, _attempt, phase) => {
      markStarted();
      await held;
      phase?.("posted");
      markSettled();
    },
  });
  try {
    await Promise.race([started, parent.then(() => {
      throw new Error("the daemon pass did not start its one eligible review");
    })]);
    assert.deepEqual(oneShot(), [], "both one-shot surfaces must count the daemon review before it registers");
  } finally {
    releaseReview();
    await parent;
  }
  await settled;
  assert.deepEqual(oneShot(), ["light", "full"], "a posted review frees the slot for another process");
});

test("a settled entry removed during occupancy scanning cannot hide live reviews", async t => {
  const { dir, mode, publish, sweep, dispositions } = fixture(t);
  mode("enforce");
  const core = { build: 0, review: 30, fix: 0 };
  publish(NOW, "core", 0, core);
  await sweep(NOW, "core", "full", [pr(100)]);
  const at = NOW + MINUTE;
  publish(at, "core", 0, core);
  await sweep(at, "core", "full", [pr(101)]);
  writeFileSync(join(dir, ".ledger-id"), "occupancy-fixture\n");
  for (let index = 0; index < 8; index++) {
    const id = `live-review-${index}`;
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 1, id, instance: "core", workerClass: "review" }));
  }
  const settled = join(dir, "settled.json");
  writeFileSync(settled, JSON.stringify({ schema: 1, id: "settled", instance: "core", workerClass: "fix", occupancyReleasedAt: iso(at) }));
  let removed = false;
  const read = fs.readFileSync;
  const hooked = t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
    if (args[0] === settled && !removed) {
      unlinkSync(settled);
      removed = true;
    }
    return Reflect.apply(read, fs, args);
  }) as typeof read);
  syncBuiltinESMExports();
  try {
    const result = createFlowAllocationReader({ dir })(at);
    assert.equal(removed, true);
    assert.equal(result.occupancy_read_error, undefined);
    assert.equal(result.occupiedByInstance?.get("core")?.review, 8);
  } finally {
    hooked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await sweep(at, "core", "full", [pr(102)])).started, 0);
  const malformed = join(dir, "bad.json");
  unlinkSync(join(dir, "live-review-0.json"));
  const corrupt = () => writeFileSync(malformed, "null");
  const late = await sweep(at, "core", "light", [pr(103)], { onFixCapacity: corrupt });
  assert.equal(late.started, 0, "a bad read between selection and launch must hold the review");
  assert.ok(dispositions().some(row => row.pr_number === 103 &&
    String(row.stand_down_reason).includes("flow allocation occupancy unreadable")));
  const unreadable = createFlowAllocationReader({ dir })(at);
  assert.match(String(unreadable.occupancy_read_error), /unrecognized reservation entry bad.json/);
  assert.equal((await sweep(at, "core", "full", [pr(104)])).started, 0, "an unreadable registry cannot open another slot");
});

test("a replaced daemon's flow claims cannot hold its new review and fix lanes", async t => {
  const { dir, mode, publish, sweep, reserveBuilds } = fixture(t);
  const location = { dir, scope: "local" as const };
  const previous = { instance: { name: "core", hostUnique: true },
    generation: { containerId: "052e899060bc", initStart: "previous-init" } };
  mode("enforce");
  reserveBuilds(1);
  publish(NOW);
  assert.equal((await sweep(NOW)).review, 2);
  for (const lane of ["review", "review", "review", "review", "review", "fix", "build"] as const) {
    const claim = sweepModule.publishPendingSweepFlowWorker(location, "core", lane, { owner: previous });
    assert.ok(claim);
    t.after(claim.release);
  }
  assert.deepEqual(sweepModule.countPendingSweepFlowWorkers(sweepModule.readPendingSweepFlowClaims(location)).get("core"),
    { build: 1, review: 5, fix: 1 }, "a reader without the instance's generation cannot reclaim its files");
  const at = NOW + MINUTE;
  publish(at);
  const reviews = Array.from({ length: 5 }, (_, index) => pr(50 + index));
  const repair: OpenPrView = { ...pr(99), taskId: "W1-T99", reviewState: "failure",
    unmetCriteria: [{ claim: "A criterion", proof: "unit test: x", met: false, reason: "failed", proof_exec: "not_executable" }] };
  for (const surface of ["light", "full"] as const) {
    let fixes = 0;
    const reading = await sweep(at, "core", surface, [...reviews, repair], {
      hostedFix: true, dispatchFix: () => { fixes++; },
    });
    await sweepModule.drainDetachedSweepActions();
    assert.deepEqual(reading, { review: 5, fix: 1, started: 5 }, surface);
    assert.equal(fixes, 1, surface);
  }
  assert.deepEqual(sweepModule.readPendingSweepFlowClaims(location), []);
});

test("flow claim cleanup retains live peers and reaps an ended boot of the same container", async t => {
  const { dir } = fixture(t);
  const location = { dir, scope: "local" as const };
  const owner = { instance: { name: "core", hostUnique: true },
    generation: { containerId: defaultGeneration().containerId, initStart: "current-init" } };
  const previous = { ...owner, generation: { ...owner.generation, initStart: `old:${owner.generation.initStart}` } };
  const peer = { instance: { name: "peer", hostUnique: true }, generation: { containerId: "deadc0de0001", initStart: "peer-init" } };
  const ambiguous = { instance: { name: "core", hostUnique: false }, generation: { containerId: "deadc0de0002", initStart: "unknown" } };
  const unknownBoot = { ...owner, generation: { ...owner.generation, initStart: "unknown" } };
  for (const info of [owner, previous, peer, ambiguous, unknownBoot]) {
    const claim = sweepModule.publishPendingSweepFlowWorker(location, info.instance.name, "review", { owner: info });
    assert.ok(claim);
    t.after(claim.release);
    assert.equal(await claim.start(() => undefined), undefined);
  }
  const live = sweepModule.readPendingSweepFlowClaims(location, owner);
  assert.equal(live.length, 4);
  assert.equal(live.filter(claim => claim.instance === "core").length, 3);
  assert.ok(live.some(claim => claim.instance === "peer" && claim.committed === true));
});

test("first flow publication trims queued claims before live and committed reviews", async t => {
  const { dir, publish } = fixture(t);
  const location = { dir, scope: "local" as const };
  const budget = policy.reviewCapacity.hostWorkerBudget;
  const read = createFlowAllocationReader({ dir });
  const pin = (now: number) => sweepModule.readSweepFlowPlan({
    now, snapshots: read(now).snapshots, hostWorkerBudget: budget, wipLimit: policy.wipLimit,
    location, readOccupancy: () => read(now),
  });
  const opened = [["core", 3], ["peer", 4]].flatMap(([name, count]) =>
    Array.from({ length: Number(count) }, () => openMemoryReservation({ workerClass: "review" }, {
      location: () => location, instance: () => ({ name: String(name), hostUnique: true }),
    })));
  for (const hold of opened) t.after(hold.releaseOccupancy);
  const committed = sweepModule.publishPendingSweepFlowWorker(location, "peer", "review");
  const waiting = sweepModule.publishPendingSweepFlowWorker(location, "late", "review");
  assert.ok(committed && waiting);
  t.after(committed.release);
  t.after(waiting.release);
  assert.equal(await committed.start(() => undefined), undefined);
  assert.equal(await committed.start(() => assert.fail("an existing commitment needs no second decision")), undefined);

  publish(NOW);
  assert.equal(pin(NOW), undefined);
  const at = NOW + MINUTE;
  publish(at);
  const allocation = pin(at);
  assert.ok(allocation);
  const reviews = (alloc: NonNullable<ReturnType<typeof pin>>) => alloc.instances.map(row => [row.instance, row.shares.review]);
  assert.deepEqual(reviews(allocation), [["core", 3], ["peer", 5], ["late", 0]]);
  assert.equal(sweepModule.readPendingSweepFlowClaims(location).find(claim => claim.instance === "peer")?.committed, true);
  assert.equal(await waiting.start(() => "no review room"), "no review room");
  const failedRead = await waiting.start(() => { throw new Error("fixture occupancy unreadable"); });
  assert.match(String(failedRead), /fixture occupancy unreadable/);
  assert.equal(sweepModule.readPendingSweepFlowClaims(location).find(claim => claim.instance === "late")?.committed, undefined);

  const extra = openMemoryReservation({ workerClass: "review" }, {
    location: () => location, instance: () => ({ name: "peer", hostUnique: true }),
  });
  t.after(extra.releaseOccupancy);
  const renewalAt = at + 3 * MINUTE;
  publish(at + 2 * MINUTE);
  assert.equal(pin(renewalAt), undefined, "never publish a fresh plan that would under-allocate existing workers");
  extra.releaseOccupancy();
  const broken = join(dir, "broken.json");
  writeFileSync(broken, "!");
  assert.equal(pin(renewalAt), undefined, "publication waits for a readable occupancy census");
  unlinkSync(broken);
  const recovered = pin(renewalAt);
  assert.ok(recovered);
  assert.deepEqual(reviews(recovered), [["core", 3], ["peer", 5], ["late", 0]]);

  waiting.release();
  assert.match(String(await waiting.start(() => undefined)), /slot disappeared/);
  const blocked = sweepModule.publishPendingSweepFlowWorker(location, "late", "review");
  assert.ok(blocked);
  t.after(blocked.release);
  const retry = sweepModule.withSweepFlowAdmissionLock(() => blocked.start(() => undefined), location);
  assert.equal(sweepModule.readPendingSweepFlowClaims(location).find(claim => claim.instance === "late")?.committed, undefined);
  assert.equal(await retry, undefined, "a launch retries a busy host lock without losing its queued claim");
  assert.equal(sweepModule.readPendingSweepFlowClaims(location).find(claim => claim.instance === "late")?.committed, true);
});

test("a pending flow slot and its registered worker count once through handoff", t => {
  const { dir, publish } = fixture(t);
  publish(NOW, "core");
  const location = { dir, scope: "local" as const };
  const read = createFlowAllocationReader({ dir });
  const count = () => {
    const claims = sweepModule.readPendingSweepFlowClaims(location);
    const live = read(NOW);
    return {
      pending: sweepModule.countPendingSweepFlowWorkers(claims, live.registeredFlowClaims).get("core"),
      running: live.snapshots[0]?.inFlight,
    };
  };

  for (const [lane, workerClass] of [["build", "implement"], ["fix", "fix"], ["review", "review"]] as const) {
    const claim = sweepModule.publishPendingSweepFlowWorker(location, "core", lane);
    assert.ok(claim);
    t.after(claim.release);
    assert.equal(count().pending?.[lane], 1);
    const reservation = claim.run(() => openMemoryReservation({ workerClass }, {
      location: () => location, instance: () => ({ name: "core", hostUnique: true }),
    }));
    assert.equal(reservation.published, true);
    try {
      const registered = count();
      assert.equal(registered.pending, undefined);
      assert.equal(registered.running?.[lane], 1);
    } finally {
      reservation.releaseOccupancy();
    }
    assert.equal(count().pending?.[lane], 1, "a retry retains the lane when its prior reservation releases");
    claim.release();
    assert.equal(count().pending, undefined);
  }
});

test("separate sweep processes cannot take the same last fix slot", t => {
  const { dir } = ownedFixtureDir(t, "durable-flow-fix-slot");
  const lockDir = join(dir, "fix-admission");
  const flow = { limit: 1, location: { dir, scope: "local" as const } };
  const inputs = { hostWorkerBudget: 8, activeWorkers: 0, queueDepth: 2, reviewReservations: 0, fixShare: 1 };
  const controller = createSweepFixAdmissionController({ ...inputs, surface: "light" });
  const owner = sweepModule.claimFixAdmissionForPr(lockDir, pr(1), controller.claim, undefined, undefined, flow);
  assert.ok(owner.admitted);
  t.after(() => owner.release?.());

  function oneShot() {
    const args = JSON.stringify({ lockDir, flow, inputs, pr: pr(2) });
    const source = `
      import { claimFixAdmissionForPr, createSweepFixAdmissionController } from "#src/lib/sweep.js";
      const { lockDir, flow, inputs, pr } = JSON.parse(process.argv[1]);
      const controller = createSweepFixAdmissionController({ ...inputs, surface: "full" });
      const grant = claimFixAdmissionForPr(lockDir, pr, controller.claim, undefined, undefined, flow);
      if (grant.admitted) grant.release();
      process.stdout.write(JSON.stringify(grant.admitted ? { admitted: true } : grant));
    `;
    return JSON.parse(execFileSync(process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", source, args], { encoding: "utf8" }));
  }

  owner.handOffCharge?.();
  assert.deepEqual(oneShot(), { admitted: false, reason: "flow allocation fix share 1 exhausted — repair remains queued" });
  owner.release?.();
  assert.deepEqual(oneShot(), { admitted: true });
});

test("one-shot sweeps share a host allocation across staggered publications", async t => {
  const { dir, policyPath, mode, publish, sweep } = fixture(t);
  mode("enforce");
  publish(NOW);
  await sweep(NOW);
  publish(NOW + MINUTE);
  assert.equal((await sweep(NOW + MINUTE)).review, 5);

  function oneShot(name: "core" | "peer" | "late", at: number, expectNoReview = false) {
    const board = Array.from({ length: 8 }, (_, i) => pr(i + 1));
    const source = `
      import { join } from "node:path";
      import { runSweep, withFullSweepRepairAdmission } from "#src/lib/sweep.js";
      const { dir, policyPath, board, name, at, expectNoReview } = JSON.parse(process.argv[1]);
      let reviews = 0;
      const ledgerPath = join(dir, name, "state", "ledger.ndjson");
      await runSweep(board, withFullSweepRepairAdmission({
        ledgerPath,
        runId: "one-shot-flow",
        now: () => at,
        flowAllocationPolicyPath: policyPath,
        flowSnapshot: { location: () => ({ dir, scope: "local" }), instance: () => ({ name, hostUnique: true }) },
        readLedger: () => [],
        appendLine: () => {},
        log: (step, row) => {
          if (step === "sweep.fix_capacity" && row.surface === "full")
            process.stdout.write(JSON.stringify([row.review_reservations, row.fix_admissions_available]) + "\\n");
        },
        arm: () => {},
        close: () => {},
        escalate: () => {},
        dispatchFix: () => {},
        postReview: () => { reviews++; },
        readActiveWorkerCount: () => 1,
        readFixPressure: () => ({ availableMib: 100_000, floorMib: 0 }),
        selectAdaptiveReviewWidth: ({ flowReviewShare }) => flowReviewShare ?? 2,
      }));
      if (expectNoReview && reviews !== 0) throw new Error("one-shot sweep admitted " + reviews + " reviews to a full host share");
    `;
    const args = JSON.stringify({ dir, policyPath, board, name, at, expectNoReview });
    const output = execFileSync(process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", source, args], { encoding: "utf8" });
    return JSON.parse(output.trim().split("\n")[0]) as [number, number];
  }

  assert.deepEqual(oneShot("core", NOW + MINUTE), [5, 1]);
  writeFileSync(join(dir, ".ledger-id"), "flow-fixture\n");
  const hostedPaths = Array.from({ length: 8 }, (_, i) => {
    const id = `daemon-review-${i}`;
    const path = join(dir, `${id}.json`);
    writeFileSync(path, JSON.stringify({ schema: 1, id, instance: "core", workerClass: "review" }));
    return path;
  });
  oneShot("core", NOW + MINUTE, true);
  for (const path of hostedPaths) unlinkSync(path);
  publish(NOW + MINUTE + 10_000, "peer", 140);
  assert.deepEqual(oneShot("peer", NOW + MINUTE + 10_000), [0, 0]);
  assert.deepEqual(oneShot("core", NOW + MINUTE + 10_000), [5, 1]);
  const peerSnapshot = JSON.parse(readFileSync(join(dir, FLOW_SNAPSHOT_SUBDIR, "peer.json"), "utf8")) as FlowSnapshot;
  writeFileSync(join(dir, FLOW_SNAPSHOT_SUBDIR, "late.json"), JSON.stringify({ ...peerSnapshot, instance: "late" }));
  assert.deepEqual(oneShot("late", NOW + MINUTE + 10_000), [0, 0]);

  publish(NOW + 2 * MINUTE, "core");
  publish(NOW + 2 * MINUTE + 10_000, "peer", 140);
  const afterExpiry = NOW + 3 * MINUTE + 1;
  const core = oneShot("core", afterExpiry);
  const peer = oneShot("peer", afterExpiry);
  assert.ok(peer[0] > 0, "the next host plan sees the peer's review backlog");
  assert.ok(core[0] + core[1] + peer[0] + peer[1] <= policy.reviewCapacity.hostWorkerBudget);
});

test("a pass restores ordinary review and repair admission when its host plan expires", async t => {
  const { mode, publish, sweep, dispositions } = fixture(t);
  const at = NOW + MINUTE;
  const afterExpiry = NOW + 3 * MINUTE + 1;
  const red: OpenPrView = {
    ...pr(21302), taskId: "W1-T21302", checksState: "red", reviewState: "pending",
    redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "assertion failed at this head" }],
  };
  const board = [pr(21301), red];
  const acted = () => [...new Set(dispositions().filter(row => row.acted === true).map(row => row.pr_number))].sort();
  mode("enforce");
  publish(NOW);
  await sweep(NOW);
  publish(at);
  for (const surface of ["full", "light"] as const) {
    mode("shadow");
    const legacy = await sweep(at, "core", surface, board, { timeAfterPlan: afterExpiry });
    const legacyActions = acted();
    assert.equal(legacy.started, 1, surface);
    assert.deepEqual(legacyActions, [21301, 21302], surface);

    mode("enforce");
    const expired = await sweep(at, "core", surface, board, { timeAfterPlan: afterExpiry });
    assert.equal(expired.started, legacy.started, surface);
    assert.deepEqual(acted(), legacyActions, surface);
  }
});

test("both sweep surfaces recompute its planned reviews at ordinary width before admitting a fix after expiry", async t => {
  const { mode, publish, sweep, dispositions } = fixture(t);
  const at = NOW + MINUTE;
  mode("enforce");
  publish(NOW);
  await sweep(NOW, "core", "full", [pr(100)]);
  publish(at);
  const red: OpenPrView = {
    ...pr(21407), lastActivityAt: iso(at), taskId: "W1-T21407", checksState: "red", reviewState: "pending",
    redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "assertion failed at this head" }],
  };
  const board = [...Array.from({ length: 6 }, (_, i) => pr(21401 + i)), red];
  const opts = { timeAfterPlan: NOW + 3 * MINUTE + 1, headroomMib: 4608 };
  const repairActed = () => dispositions().some(row => row.pr_number === red.prNumber && row.acted === true);
  for (const surface of ["full", "light"] as const) {
    for (const [flow, initial] of [["enforce", 5], ["shadow", 2]] as const) {
      mode(flow);
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      let started = 0;
      try {
        const reading = await sweep(at, "core", surface, board, {
          ...opts, ...(surface === "light" ? { postReview: () => { started++; return pending; } } : {}),
        });
        assert.equal(reading.review, initial, `${surface} in ${flow}`);
        assert.ok(repairActed(), `${surface} leaves room for the repair at ordinary review width in ${flow}`);
        if (surface === "light") assert.equal(started, 2, `light review width in ${flow}`);
      } finally {
        finish();
      }
      await new Promise<void>(resolve => { setImmediate(resolve); });
    }
  }
});

test("both sweep surfaces charge older reviews when a zero-slot plan expires before a repair claim", async t => {
  const { mode, publish, sweep, dispositions } = fixture(t);
  const at = NOW + MINUTE;
  mode("enforce");
  publish(NOW);
  await sweep(NOW, "core", "full", [pr(100)]);
  publish(at);
  const red: OpenPrView = {
    ...pr(21507), lastActivityAt: iso(at), taskId: "W1-T21507", checksState: "red", reviewState: "pending",
    redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "assertion failed at this head" }],
  };
  const board = [...Array.from({ length: 6 }, (_, i) => pr(21501 + i)), red];
  const opts = { timeAfterPlan: NOW + 3 * MINUTE + 1, headroomMib: 3000 };
  const held = () => dispositions().find(row => row.pr_number === red.prNumber)?.stand_down_reason;
  for (const surface of ["full", "light"] as const) {
    for (const [flow, initial] of [["enforce", 0], ["shadow", 2]] as const) {
      mode(flow);
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      try {
        const reading = await sweep(at, "missing", surface, board, {
          ...opts, ...(surface === "light" ? { postReview: () => pending } : {}),
        });
        assert.equal(reading.review, initial, `${surface} in ${flow}`);
        assert.equal(dispositions().some(row => row.pr_number === red.prNumber && row.acted === true), false, surface);
        assert.match(String(held()), /charged 2048 MiB for 2 reviews/, surface);
      } finally {
        finish();
      }
      await new Promise<void>(resolve => { setImmediate(resolve); });
    }
  }
});

test("a light refill rechecks live review capacity after the host plan expires", async t => {
  const { mode, publish, sweep } = fixture(t);
  mode("enforce");
  publish(NOW);
  await sweep(NOW, "core", "full", [pr(100)]);
  const at = NOW + MINUTE;
  publish(at);
  let memAvailableMib = 100_000;
  let samplesUnderReserve = 0;
  let closing = false;
  const started: number[] = [];
  const releases = new Map<number, () => void>();
  const board = Array.from({ length: 7 }, (_, i) => pr(21601 + i));
  const turn = () => new Promise<void>(resolve => { setImmediate(resolve); });
  try {
    await sweep(at, "core", "light", board, {
      timeAfterPlan: NOW + 3 * MINUTE + 1,
      selectAdaptiveReviewWidth: ({ flowReviewShare, observeOrdinaryWidth }) => {
        const ordinary = memAvailableMib < policy.reviewCapacity.workerMemoryReserveMib ? 2 : 4;
        observeOrdinaryWidth?.(ordinary);
        if (flowReviewShare === undefined && ordinary === 2) samplesUnderReserve++;
        return flowReviewShare ?? ordinary;
      },
      postReview: async head => {
        if (closing) return;
        started.push(head.prNumber);
        await new Promise<void>(resolve => releases.set(head.prNumber, resolve));
      },
    });
    assert.equal(started.length, 4);
    memAvailableMib = policy.reviewCapacity.workerMemoryReserveMib - 1;
    for (const number of started.slice(0, 2)) {
      releases.get(number)?.();
      releases.delete(number);
    }
    for (let i = 0; i < 6; i++) await turn();
    assert.ok(samplesUnderReserve > 0, "the refill reads the lower memory capacity");
    assert.equal(started.length, 4, "two reviews still hold both slots");
  } finally {
    closing = true;
    for (const release of releases.values()) release();
    await turn();
  }
});

test("a refill waits if its GitHub head read crosses plan expiry", async t => {
  const { mode, publish, sweep } = fixture(t);
  mode("enforce");
  publish(NOW);
  await sweep(NOW, "core", "full", [pr(100)]);
  let clock = NOW + MINUTE;
  publish(clock);
  const started: number[] = [];
  const releases = new Map<number, () => void>();
  let finishHeadRead!: () => void;
  const headRead = new Promise<void>(resolve => { finishHeadRead = resolve; });
  let readWaiting = false;
  let closing = false;
  let fallbackSamples = 0;
  const turn = () => new Promise<void>(resolve => { setImmediate(resolve); });
  const board = Array.from({ length: 7 }, (_, i) => pr(21701 + i));
  try {
    await sweep(clock, "core", "light", board, {
      readClock: () => clock,
      readLiveHeadSha: async head => {
        readWaiting = true;
        await headRead;
        return head.headSha;
      },
      selectAdaptiveReviewWidth: ({ flowReviewShare }) => {
        if (flowReviewShare === undefined) fallbackSamples++;
        return flowReviewShare ?? 2;
      },
      postReview: async head => {
        if (closing) return;
        started.push(head.prNumber);
        await new Promise<void>(resolve => releases.set(head.prNumber, resolve));
      },
    });
    assert.equal(started.length, 5);
    for (const number of started.slice(0, 3)) {
      releases.get(number)?.();
      releases.delete(number);
    }
    for (let i = 0; i < 10 && !readWaiting; i++) await turn();
    assert.equal(readWaiting, true);
    clock = NOW + 3 * MINUTE + 1;
    finishHeadRead();
    for (let i = 0; i < 10; i++) await turn();
    assert.ok(fallbackSamples > 0);
    assert.equal(started.length, 5, "the two current reviews occupy the ordinary width");
  } finally {
    closing = true;
    finishHeadRead();
    for (const release of releases.values()) release();
    await turn();
  }
});

test("a full sweep holds a review when its GitHub owner recheck crosses plan expiry", async t => {
  const { mode, publish, sweep, dispositions } = fixture(t);
  mode("enforce");
  publish(NOW);
  await sweep(NOW, "core", "full", [pr(100)]);
  let clock = NOW + MINUTE;
  publish(clock);
  const waitingAt = iso(clock - 20 * MINUTE).replace(/\.\d{3}Z$/, "Z");
  const headOwner = "review-owner";
  const ordinary = [21801, 21802].map(pr);
  const recheck: OpenPrView = {
    ...pr(21803), reviewState: "pending", reviewPendingSince: waitingAt, reviewVerdictPostedAt: waitingAt,
    reviewPendingOwnerDead: true, reviewPendingOwnerGone: "owner-pid-dead",
    reviewPendingOwnerRunId: headOwner, reviewPendingStatusRunId: headOwner, reviewPendingStatusId: 8001,
  };
  const started: number[] = [];
  let finishRead!: () => void;
  let finishReviews!: () => void;
  const read = new Promise<void>(resolve => { finishRead = resolve; });
  const reviews = new Promise<void>(resolve => { finishReviews = resolve; });
  let waiting = false;
  const turn = () => new Promise<void>(resolve => { setImmediate(resolve); });
  const pass = sweep(clock, "core", "full", [...ordinary, recheck], {
    readClock: () => clock,
    rereadPrAtAct: async view => {
      waiting = true;
      await read;
      return view;
    },
    selectAdaptiveReviewWidth: ({ flowReviewShare, observeOrdinaryWidth }) => {
      observeOrdinaryWidth?.(2);
      return flowReviewShare ?? 2;
    },
    postReview: async head => {
      started.push(head.prNumber);
      await reviews;
    },
  });
  try {
    for (let i = 0; i < 20 && (!waiting || started.length < 2); i++) await turn();
    assert.equal(waiting, true, "the owner lookup is in flight");
    assert.deepEqual(started, [21801, 21802]);
    clock = NOW + 3 * MINUTE + 1;
    finishRead();
    for (let i = 0; i < 20 && !dispositions().some(row => row.pr_number === 21803); i++) await turn();
    assert.deepEqual(started, [21801, 21802]);
    assert.match(String(dispositions().find(row => row.pr_number === 21803)?.stand_down_reason),
      /semantic post-review admission bound 0, in-flight 2/);
  } finally {
    finishRead();
    finishReviews();
    await pass;
  }
});

const hostedLaunchCases = {
  "zero-slot plan": /review share 0 exhausted/,
  "zero-slot fix plan": /fix share 0 exhausted/,
  "unreadable occupancy": /occupancy unreadable/,
  "unpublished reservation": /reservation unpublished/,
  "failed flow read": /admission failed closed/,
  "plan with room": undefined,
  "no fresh plan": undefined,
  "expired full plan": /semantic post-review admission bound 0/,
  "expired light plan": /semantic post-review admission bound 0/,
  "expired plan with ordinary room": undefined,
  "busy lock before a full review plan": undefined,
  "busy lock before a light review plan": undefined,
  "busy lock before a full fix plan": undefined,
  "busy lock before a light fix plan": undefined,
  "unopenable lock before a full review plan": undefined,
  "unopenable lock before a light fix plan": undefined,
  "readonly store before a light review plan": undefined,
  "readonly store before a full fix plan": undefined,
  "readonly store recovers with a fresh review plan": /review slot unavailable/,
} as const;

for (const [scenario, standDown] of Object.entries(hostedLaunchCases)) {
  const lane = scenario.includes("fix") ? "fix" : "review";
  const noSlot = scenario.startsWith("zero-slot");
  const busy = scenario.startsWith("busy");
  const readonlyStore = scenario.startsWith("readonly");
  const storeRecovers = scenario.includes("recovers");
  const unopenable = readonlyStore || scenario.startsWith("unopenable");
  const expiresWhileWaiting = scenario.startsWith("expired");
  const ordinaryUsers = expiresWhileWaiting && standDown !== undefined ? 2 : 0;
  test(`a hosted ${lane} waiting for memory rechecks flow at launch with ${scenario}`, { timeout: 15_000 }, async t => {
    const { dir, mode, publish, sweep, dispositions } = fixture(t);
    mode("enforce");
    const stateRoot = join(dir, "state");
    const sha = "a".repeat(40);
    const sourceHash = "b".repeat(64);
    const engineDir = join(stateRoot, "engines", sourceHash);
    const entry = join(engineDir, "entry.mjs");
    mkdirSync(engineDir, { recursive: true });
    writeFileSync(join(engineDir, "engine.json"), JSON.stringify({ sha, sourceHash, builtAt: 1 }));
    writeFileSync(entry, `console.log('detached-work-v1:${lane === "fix" ? "fix-dispatch" : "review"}');`);
    const rows: Array<Record<string, unknown>> = [];
    let noteLateDecision!: () => void;
    const lateDecision = new Promise<void>(resolve => { noteLateDecision = resolve; });
    const log = (step: string, fields?: Record<string, unknown>) => {
      rows.push({ step, ...fields });
      if (step === "run_child.spawn_withheld") noteLateDecision();
    };
    let spawned = 0;
    let fallback = 0;
    let releases = 0;
    let waits = 0;
    let failClock = false;
    let oldReviews = 0;
    let finishOldReviews!: () => void;
    const oldReviewsCanFinish = new Promise<void>(resolve => { finishOldReviews = resolve; });
    let reachedMemory!: () => void;
    const waiting = new Promise<void>(resolve => { reachedMemory = resolve; });
    let giveMemory!: () => void;
    const admitted = new Promise<void>(resolve => { giveMemory = resolve; });
    const previousHost = sweepModule.installedDetachedWorkHost();
    t.after(() => sweepModule.installDetachedWorkHost(previousHost));
    const host = createDetachedWorkHost({
      root: dir, stateRoot, repoDir: dir, repo: "r", log, readMode: () => "on",
      readLedger: () => [{ step: "daemon.freshness_drain.completed", duration_ms: 9_000,
        in_flight_reviews: 1, waited_on: [{ what: lane === "fix" ? "detached" : "review",
          kind: lane === "fix" ? "fix-dispatch" : "review", settled_after_ms: 6_000 }] }],
      spawn: input => spawnRunChild(input, {
        mainSha: async () => sha, engine: { isCurrent: () => true, git: async () => "" },
        launch: () => ({ argv: [entry], kind: "bundle", reason: "fixture-entry", cwd: engineDir, engineRoot: engineDir }),
        workerAdmissionHold: () => undefined,
        reserve: async () => {
          waits++;
          reachedMemory();
          await admitted;
          const hold = openMemoryReservation({ workerClass: lane }, {
            location: () => ({ dir, scope: "local" }), instance: () => ({ name: "core", hostUnique: true }),
          });
          failClock = scenario === "failed flow read";
          return { ...hold, published: scenario !== "unpublished reservation" && hold.published,
            workerClass: lane, estimateMib: 1, estimateSource: { kind: "default-unmeasured" },
            releaseOccupancy() { releases++; hold.releaseOccupancy(); } };
        },
        spawn: () => { spawned++; noteLateDecision(); throw new Error("fixture does not create a child process"); },
      }),
    });
    sweepModule.installDetachedWorkHost({ ...host,
      spawnReview: input => input.pr.prNumber <= ordinaryUsers ? Promise.resolve(undefined) : host.spawnReview(input),
    });
    const postReview = buildSweepEffects({
      owner: "o", repo: "r", config: { root: dir } as never, ledgerPath: join(stateRoot, "ledger.ndjson"),
      runId: "flow-late-hosted-review", plan: { tasks: [], byId: new Map() }, policy, log,
      contributorAdmissionImpl: async () => {},
      reviewRunner: async prNumber => {
        if (prNumber <= ordinaryUsers) {
          oldReviews++;
          await oldReviewsCanFinish;
        } else fallback++;
        return 0;
      },
      stallNotice: () => {},
    }).postReview;
    assert.ok(postReview);

    const at = NOW + MINUTE;
    let clock = at;
    const location = { dir, scope: "local" as const };
    const readSnapshots = createFlowAllocationReader({ dir });
    const hostWorkerBudget = policy.reviewCapacity.hostWorkerBudget;
    const publishPlan = (now: number) => {
      publish(now);
      return sweepModule.readSweepFlowPlan({ now, snapshots: readSnapshots(now).snapshots,
        hostWorkerBudget, wipLimit: policy.wipLimit, location, readOccupancy: () => readSnapshots(now) });
    };
    if (expiresWhileWaiting) {
      assert.equal(publishPlan(NOW), undefined);
      assert.ok((publishPlan(at)?.instances.find(row => row.instance === "core")?.shares.review ?? 0) > ordinaryUsers);
    }
    const candidate: OpenPrView = lane === "review" ? pr(ordinaryUsers + 1) : { ...pr(1), taskId: "W1-T1", reviewState: "failure",
      unmetCriteria: [{ claim: "A criterion", proof: "unit test: x", met: false, reason: "failed", proof_exec: "not_executable" }] };
    const board = [...Array.from({ length: ordinaryUsers }, (_, index) => pr(index + 1)), candidate];
    const surface = scenario.includes("light") ? "light" : "full";
    const lock = join(dir, ".admission-lock.sqlite");
    if (unopenable) writeFileSync(lock, "fixture corrupt database");
    const originalMkdir = fs.mkdirSync;
    const restoreMkdir = () => {
      fs.mkdirSync = originalMkdir;
      syncBuiltinESMExports();
    };
    if (readonlyStore) {
      const markerDirectory = join(dir, lane === "review" ? ".sweep-flow-reviews" : ".sweep-flow-fixes");
      fs.mkdirSync = ((path: Parameters<typeof mkdirSync>[0], ...args: unknown[]) => {
        if (path === markerDirectory) throw Object.assign(new Error("fixture read-only marker directory"), { code: "EROFS" });
        return Reflect.apply(originalMkdir, fs, [path, ...args]);
      }) as typeof mkdirSync;
      syncBuiltinESMExports();
      t.after(restoreMkdir);
    }
    let holder: DatabaseSync | undefined;
    if (busy) {
      holder = new DatabaseSync(lock);
      holder.exec("BEGIN IMMEDIATE");
    }
    const pending = sweep(at, "core", surface, board, { postReview, hostedFix: lane === "fix",
      dispatchFix: () => { fallback++; }, readClock: () => {
      if (failClock) {
        failClock = false;
        throw new Error("fixture could not read the clock");
      }
      return clock;
    } });
    try {
      if (surface === "light") await waiting;
      else await Promise.race([waiting, pending.then(() => assert.fail(`the ${lane} did not reach memory admission: ${JSON.stringify({ rows, disposed: dispositions() })}`))]);
      const claims = sweepModule.readPendingSweepFlowClaims(location);
      assert.deepEqual(claims.filter(claim => !claim.committed).map(claim => claim.lane), readonlyStore ? [] : [lane],
        "a writable store records the waiting worker before any reservation exists");
      assert.equal(oldReviews, ordinaryUsers);
      if (expiresWhileWaiting) clock = at + 2 * MINUTE + 1;
      else if (storeRecovers || (!busy && !unopenable && scenario !== "no fresh plan")) {
        if (storeRecovers) {
          restoreMkdir();
          unlinkSync(lock);
        }
        if (noSlot) {
          writeFileSync(join(dir, ".ledger-id"), "flow-fixture\n");
          for (let i = 0; i < hostWorkerBudget; i++) {
            const id = `peer-build-${i}`;
            writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 1, id, instance: "peer", workerClass: "implement" }));
          }
        }
        assert.equal(publishPlan(NOW), undefined);
        const share = publishPlan(at)?.instances.find(row => row.instance === "core")?.shares[lane];
        if (noSlot) assert.equal(share, 0);
        else assert.ok(share !== undefined && share > 0);
        if (scenario === "unreadable occupancy") writeFileSync(join(dir, "broken.json"), "!");
      }
      holder?.close();
      holder = undefined;
      giveMemory();
      await lateDecision;
    } finally {
      holder?.close();
      giveMemory();
      finishOldReviews();
      await pending;
      if (surface === "light") assert.equal(await sweepModule.drainInFlightReviews({ boundMs: 1_000, closeRefills: false }), 0);
      await sweepModule.drainDetachedSweepActions();
    }
    assert.equal(waits, 1);
    assert.equal(spawned, standDown === undefined ? 1 : 0);
    assert.equal(fallback, standDown === undefined ? 1 : 0, "a flow-held child cannot fall back in-process");
    assert.equal(releases, 1);
    assert.deepEqual(sweepModule.readPendingSweepFlowClaims({ dir, scope: "local" }), []);
    if (standDown !== undefined) {
      assert.deepEqual(readdirSync(join(stateRoot, "runs")), []);
      assert.ok(rows.some(row => row.step === "run_child.spawn_withheld" && standDown.test(String(row.hold))));
      assert.ok(dispositions().some(row => standDown.test(String(row.stand_down_reason))) ||
        rows.some(row => standDown.test(String(row.reason))));
    }
  });
}

test("an in-process fix rechecks a plan published during hosted placement", async t => {
  const { dir, mode, publish, sweep, dispositions } = fixture(t);
  mode("enforce");
  const location = { dir, scope: "local" as const };
  const at = NOW + MINUTE;
  const hostWorkerBudget = policy.reviewCapacity.hostWorkerBudget;
  let attempts = 0;
  const previousHost = sweepModule.installedDetachedWorkHost();
  t.after(() => sweepModule.installDetachedWorkHost(previousHost));
  sweepModule.installDetachedWorkHost({
    hosts: new Set(["fix-dispatch"]),
    mode: () => {
      assert.deepEqual(sweepModule.readPendingSweepFlowClaims(location).map(claim => claim.lane), ["fix"]);
      const occupancy = new Map([["peer", { build: hostWorkerBudget, review: 0, fix: 0 }]]);
      const readSnapshots = createFlowAllocationReader({ dir });
      const pin = (now: number) => {
        publish(now);
        const observation = readSnapshots(now);
        return sweepModule.readSweepFlowPlan({ now, snapshots: observation.snapshots, hostWorkerBudget,
          wipLimit: policy.wipLimit, location, readOccupancy: () => ({ ...observation, occupiedByInstance: occupancy }) });
      };
      assert.equal(pin(NOW), undefined);
      assert.equal(pin(at)?.instances.find(row => row.instance === "core")?.shares.fix, 0);
      return "off";
    },
    spawnReview: async () => undefined,
    spawnFix: async () => assert.fail("the host is off"),
  });
  const candidate: OpenPrView = { ...pr(1), taskId: "W1-T1", reviewState: "failure",
    unmetCriteria: [{ claim: "A criterion", proof: "unit test: x", met: false, reason: "failed", proof_exec: "not_executable" }] };
  await sweep(at, "core", "full", [candidate], { hostedFix: true, dispatchFix: () => { attempts++; } });

  assert.equal(attempts, 0);
  assert.ok(dispositions().some(row => /fix share 0 exhausted/.test(String(row.stand_down_reason))));
  assert.deepEqual(sweepModule.readPendingSweepFlowClaims(location), []);
});

test("a peer's running workers above its plan reduce the room left on the host", async t => {
  const { dir, mode, publish, sweep } = fixture(t);
  mode("enforce");
  publish(NOW);
  await sweep(NOW);
  const at = NOW + MINUTE;
  publish(at);
  assert.equal((await sweep(at)).review, 5);
  writeFileSync(join(dir, ".ledger-id"), "flow-fixture\n");
  for (const id of ["first-peer-build", "second-peer-build"]) {
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 1, id, instance: "peer", workerClass: "implement" }));
  }
  const after = await sweep(at);
  assert.deepEqual([after.review, after.fix], [4, 0]);
});

test("a dry sweep never creates a host plan and unreadable plan state keeps legacy admission", async t => {
  const { dir, mode, publish, sweep } = fixture(t);
  const statePath = join(dir, ".sweep-flow-allocation");
  mode("enforce");
  const legacy = await sweep(NOW);
  publish(NOW);
  await sweep(NOW, "core", "full", undefined, { dryRun: true });
  assert.equal(existsSync(statePath), false);
  writeFileSync(statePath, "null");
  assert.deepEqual(await sweep(NOW), legacy);
});

test("a provider refusal observed under enforce leaves the legacy review bound on expiry", t => {
  const { dir: root } = ownedFixtureDir(t, "flow-provider-fallback");
  resetReviewProviderBound();
  t.after(resetReviewProviderBound);
  writeProviderRoutingStatus(root, { state: "blocked", enabledProviders: ["codex"], reservePercent: 5,
    observedAtMs: NOW, cacheValidMs: MINUTE, capacities: [] });
  const select = buildSweepEffects({
    owner: "o", repo: "r", config: { root } as never, ledgerPath: join(root, "state", "ledger.ndjson"),
    runId: "flow-provider-fallback", plan: { tasks: [], byId: new Map() }, policy, log: () => {},
  }).selectAdaptiveReviewWidth;
  assert.ok(select);
  assert.equal(select({ queueDepth: 8, nowMs: NOW, ledgerLines: [], activeWorkers: 1, flowReviewShare: 5 }), 4);
  const legacyWidth = select({ queueDepth: 8, nowMs: NOW + 3 * MINUTE, ledgerLines: [], activeWorkers: 1 });
  assert.equal(reviewProviderBound(legacyWidth), 1);
});

test("enforced flow holds pause the stuck backstop for reviews and repairs", async t => {
  const { mode, publish, sweep, dispositions } = fixture(t);
  mode("enforce");
  publish(NOW);
  await sweep(NOW, "peer");
  const at = NOW + MINUTE;
  publish(at);
  const red: OpenPrView = {
    ...pr(21302), taskId: "W1-T21302", checksState: "red", reviewState: "pending",
    redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "assertion failed at this head" }],
  };
  const board = [pr(21301), red, { ...pr(21303), isPlanFiling: true }];
  for (const surface of ["full", "light"] as const) {
    await sweep(at, "peer", surface, board);
    const holds = board.map(pr => {
      const rows = dispositions().filter(row => row.pr_number === pr.prNumber);
      assert.ok(rows.length > 0, `${surface} PR #${pr.prNumber}`);
      return fleetWithheldStageMs(rows, at + MINUTE);
    });
    assert.deepEqual(holds, [MINUTE, MINUTE, MINUTE], surface);
  }
});

test("enforced review width still sheds for memory reserve and a fresh provider refusal", () => {
  const bounds = { baseWidth: 3, minWidth: 1, maxWidth: 8 };
  const cap = policy.reviewCapacity;
  const state = initialReviewCapacityState(5);
  const observation = {
    nowMs: NOW, activeWorkers: 1, queueDepth: 10, cpuWeightShare: 1, cpuPsiFullAvg10Pct: 95,
    memAvailableMib: cap.workerMemoryReserveMib - 1, memoryPsiSomeAvg10Pct: 0, provider: { fresh: false, readable: false },
    settlements: { successes: 0, failures: 0, timeouts: 0 },
  };
  const memory = selectAdaptiveReviewWidth(state, cap, observation, bounds, 5);
  assert.equal(memory.decision.effectiveWidth, 4);
  assert.equal(memory.decision.reason, "memory-reserve");
  const provider = selectAdaptiveReviewWidth(state, cap, {
    ...observation, memAvailableMib: cap.workerMemoryReserveMib,
    provider: { fresh: true, readable: true, refused: true },
  }, bounds, 5);
  assert.equal(provider.decision.effectiveWidth, 4);
  assert.equal(provider.decision.reason, "provider-refused");
});

for (const surface of ["light", "full"] as const) {
  test(`W1-T15012 criterion 1: ${surface} counts each live review once across sweeps`, { timeout: 15_000 }, async t => {
    const { dir, mode, publish, sweep, reserveBuilds } = fixture(t);
    mode("enforce");
    reserveBuilds(1);
    publish(NOW);
    await sweep(NOW, "core", surface, [pr(100)]);
    const at = NOW + MINUTE;
    publish(at);

    const reserveReview = () => {
      const hold = openMemoryReservation({ workerClass: "review" }, {
        location: () => ({ dir, scope: "local" }), instance: () => ({ name: "core", hostUnique: true }),
      });
      assert.ok(hold.id && hold.published);
      return hold;
    };
    let finish!: () => void;
    const barrier = new Promise<void>(resolve => { finish = resolve; });
    const live: number[] = [];
    const postReview: NonNullable<SweepDeps["postReview"]> = async (head, _mode, _attempt, onPhase) => {
      const hold = reserveReview();
      live.push(head.prNumber);
      onPhase?.("judge");
      try {
        await barrier;
        onPhase?.("posted");
      } finally {
        hold.releaseOccupancy();
      }
    };
    const allowStarts = async (count: number) => {
      for (let i = 0; i < 100 && live.length < count; i++) await new Promise<void>(resolve => { setImmediate(resolve); });
      await new Promise<void>(resolve => { setImmediate(resolve); });
    };
    const firstPass = sweep(at, "core", surface, [pr(1), pr(2)], { postReview });
    let nextPass: ReturnType<typeof sweep> | undefined;
    try {
      await allowStarts(2);
      assert.deepEqual(live.slice().sort((a, b) => a - b), [1, 2]);

      // A separate resident uses a slot even though it has no claim in either pass.
      const resident = reserveReview();
      const runId = "resident-review";
      if (surface === "full") {
        sweepModule.registerChildWork({ runId, taskId: "PR-101", kind: "review", reservationId: resident.id });
      }
      try {
        nextPass = sweep(at, "core", surface, Array.from({ length: 8 }, (_, i) => pr(3 + i)), { postReview });
        await allowStarts(4);
        assert.equal(live.length, 4, "two local reviews, one separate resident and two new reviews fill the five-slot share");
      } finally {
        if (surface === "full") sweepModule.settleChildWork(runId);
        resident.releaseOccupancy();
      }
    } finally {
      finish();
      await Promise.all([firstPass, nextPass]);
      if (surface === "light") assert.equal(await sweepModule.drainInFlightReviews({ boundMs: 1_000, closeRefills: false }), 0);
    }
  });
}
