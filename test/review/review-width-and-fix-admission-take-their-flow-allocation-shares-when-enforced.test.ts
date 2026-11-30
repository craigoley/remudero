import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { FLOW_SNAPSHOT_SUBDIR, type FlowSnapshot } from "#src/lib/flow-snapshot.js";
import { initialReviewCapacityState, selectAdaptiveReviewWidth, selectRuntimeReviewWidth } from "#src/lib/review-capacity.js";
import { createSweepFixAdmissionController, DEFAULT_SWEEP_POLICY, runSweep, runSweepLightPass, withFullSweepRepairAdmission,
  observeReviewProviderReading, resetReviewProviderBound, reviewProviderBound, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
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
  let historyRows: Array<Record<string, unknown>> = [];
  function publish(at: number) {
    for (const [instance, build, review, fix] of [["core", 2, 18, 1], ["peer", 6, 0, 0]] as const) {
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
  async function sweep(at: number, name = "core", surface: "light" | "full" = "light") {
    const root = join(dir, String(++pass));
    const rows: Array<Record<string, unknown>> = [];
    const started: number[] = [];
    const board = Array.from({ length: 6 }, (_, i) => pr(pass * 100 + i));
    const deps: SweepDeps = {
      ledgerPath: join(root, "state", "ledger.ndjson"), runId: "FLOW-SWEEP", now: () => at,
      flowAllocationPolicyPath: policyPath,
      flowSnapshot: { location: () => ({ dir, scope: "local" }), instance: () => ({ name, hostUnique: true }), write: () => {} },
      reviewDemand: { location: () => ({ dir, scope: "local" }), instance: () => ({ name, hostUnique: true }) },
      readLedger: () => historyRows, appendLine: () => {}, log: (step, fields) => { rows.push({ step, ...fields }); },
      arm: () => {}, close: () => {}, escalate: () => {}, dispatchFix: () => {},
      postReview: head => { started.push(head.prNumber); },
      readActiveWorkerCount: () => 1, readFixPressure: pressure,
      selectAdaptiveReviewWidth: input => selectRuntimeReviewWidth({
        ...input, activeWorkers: input.activeWorkers ?? 1, root, policy: policy.reviewCapacity,
        baseWidth: policy.reviewLanes, minWidth: policy.reviewLaneMin, maxWidth: policy.reviewLaneMax, log: () => {},
        cpuWeightShare: 1, readHostObservation: () => ({
          cpuPsiSomeAvg10Pct: 95, cpuPsiFullAvg10Pct: 95, memoryPsiSomeAvg10Pct: 0, memAvailableMib: 100_000,
        }),
      }),
    };
    if (surface === "full") await runSweep(board, withFullSweepRepairAdmission(deps), policy);
    else await runSweepLightPass(board, deps, policy);
    const capacity = rows.find(row => row.step === "sweep.fix_capacity" && row.surface === surface);
    assert.ok(capacity);
    return { review: Number(capacity.review_reservations), fix: Number(capacity.fix_admissions_available), started: started.length };
  }
  function reserveSecondBuild() {
    writeFileSync(join(dir, ".ledger-id"), "flow-fixture\n");
    for (const id of ["first-build", "second-build"]) {
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 1, id, instance: "core", workerClass: "implement" }));
    }
  }
  function seedPublishedCadence(first: number, second: number) {
    historyRows = ["core", "peer"].flatMap(instance => [first, second].map(at => ({
      step: "flow.snapshot", instance, publishedAt: iso(at),
    })));
  }
  return { publish, mode, sweep, pressure, reserveSecondBuild, seedPublishedCadence };
}

// W1-T15012 criterion 1 in test/review/review-width-and-fix-admission-take-their-flow-allocation-shares-when-enforced.test.ts
test("W1-T15012 criterion 1: an enforced allocation gives reviews five lanes during CPU pressure and fixes their own lane", async t => {
  const { mode, publish, sweep, pressure } = fixture(t);
  mode("enforce");
  publish(NOW);
  assert.equal((await sweep(NOW)).review, 2, "one snapshot cannot establish freshness");
  publish(NOW + MINUTE);
  for (const surface of ["light", "full"] as const) {
    const reading = await sweep(NOW + MINUTE, "core", surface);
    assert.equal(reading.review, 5, surface);
    assert.ok(reading.started >= 5, surface);
    assert.equal(reading.fix, 1, surface);
  }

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
  const secondHandoff = handingOffMany.claim(pr(10));
  assert.ok(firstHandoff.admitted && secondHandoff.admitted);
  firstHandoff.handOff?.();
  secondHandoff.handOff?.();
  multipleChildren.push(
    { id: "hosted-child-one", workerClass: "fix", chargeReleased: false },
    { id: "hosted-child-two", workerClass: "fix", chargeReleased: false },
  );
  const laterMany = createSweepFixAdmissionController({ surface: "full", ...multipleInputs });
  const thirdFix = laterMany.claim(pr(11));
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

test("W1-T15012 criterion 1: a one-shot sweep uses a fresh persisted allocation without warming an in-process reader", async t => {
  const { mode, publish, sweep, seedPublishedCadence } = fixture(t);
  mode("enforce");
  seedPublishedCadence(NOW - 2 * MINUTE, NOW - MINUTE);
  publish(NOW);
  const reading = await sweep(NOW);
  assert.equal(reading.review, 5, "durable cadence makes the latest fresh snapshot usable on the first sweep");
  assert.ok(reading.started >= 5);
  assert.equal(reading.fix, 1);
});

// W1-T15012 criterion 2 in test/review/review-width-and-fix-admission-take-their-flow-allocation-shares-when-enforced.test.ts
test("W1-T15012 criterion 2: the host budget holds across instances, including zero shares, with legacy fallback", async t => {
  const { mode, publish, sweep, reserveSecondBuild } = fixture(t);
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
  reserveSecondBuild();
  const draining = await sweep(NOW + MINUTE);
  assert.deepEqual([draining.review, draining.fix], [4, 0], "existing workers can outlive a smaller build share");
  assert.deepEqual(await sweep(NOW + MINUTE, "missing"), legacy);
  mode("shadow");
  assert.deepEqual(await sweep(NOW + MINUTE), legacy, "shadow uses the same admissions as a missing allocation");
  mode("enforce");
  assert.deepEqual(await sweep(NOW + 3 * MINUTE + 1), legacy, "an expired allocation uses the legacy admissions");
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

  resetReviewProviderBound();
  observeReviewProviderReading({ fresh: true, readable: false, refused: true },
    Math.min(provider.decision.effectiveWidth, policy.reviewLanes));
  assert.equal(reviewProviderBound(provider.decision.effectiveWidth), 1,
    "a refusal learned under a larger flow share retains main's bound after the share expires");
  resetReviewProviderBound();
});
