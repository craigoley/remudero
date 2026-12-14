import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFileSync } from "node:fs";
import {
  inFlightFullReviewCount, resetPlanLaneHeadDiffs, resetReviewProviderBound, reviewAdmissionBound, reviewsInPlanLane,
  runSweepLightPass, withFullSweepRepairAdmission, type PlanLaneCapacityReading,
} from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

// expiring-fixture: exempt -- every pass uses the same explicitly pinned clock.
const NOW = Date.parse("2026-12-14T16:00:00Z");
const HEAD = "5d2f0c6a9e1b47c38f0a6d2e9b14c7a3f8e05d61";
const PLAN_HEAD = "8a41e7c0d95b2f36a1c4e8d07b93f25a6c1e4d90";
const CODE_WIDTH = 4;

// The capacity reading a host gives: the shape of a live sweep.plan_lane_bound row's inputs (headroom 10964 MiB over a
// learned 1867 MiB review unit from 415 samples, memory PSI 20.98%), which derive bound 3 at tier pressure-shrunk.
const HOST_READING: PlanLaneCapacityReading = {
  headroom: { availableMib: 13_012, floorMib: 2_048 },
  unit: { estimateMib: 1_867, samples: 415, basis: "concurrent-rss" },
  memoryPsiSomePct: 20.98,
  cpuPsiFullPct: 0.4,
};

function view(prNumber: number, headSha: string, planFilingSource: OpenPrView["planFilingSource"]): OpenPrView {
  return {
    prNumber, prUrl: "https://github.com/craigoley/remudero/pull/" + prNumber,
    headRefName: "run-unfiled-" + (1797260000000 + prNumber),
    isPlanFiling: true, planFilingSource,
    reviewState: "none", reviewInputDigest: "v1:initial-body",
    checksState: "green", unmetCriteria: [], priorStrikes: 0,
    // expiring-fixture: exempt -- evaluated against the fixed NOW.
    lastActivityAt: "2026-12-14T15:58:00Z", headSha, autoMergeArmed: false,
  };
}

interface Outcome {
  row: Record<string, unknown>;
  planAdmissions: number[];
  codeLaneReading: { bound: number; inFlight: number };
}

/** A full pass starts a filing whose file list was unreadable in the code lane, as a full review. If `reclassify`, its own
 *  review then reads its diff as plan-only and reports the head's plan-only phase, as runReview does. The next (light)
 *  pass sees it and one plan filing waiting, and writes the plan-lane bound row. */
async function passes(t: TestContext, prNumber: number, reclassify: boolean): Promise<Outcome> {
  resetPlanLaneHeadDiffs();
  resetReviewProviderBound();
  t.after(() => { resetPlanLaneHeadDiffs(); resetReviewProviderBound(); });
  const ledger = writeLedger([], { scope: t });
  const waiting: Promise<void>[] = [];
  const starts: number[] = [];
  const begins = new Map<number, () => void>();
  const phases = new Map<number, (phase: string) => void>();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const deps: SweepDeps = {
    arm: () => {},
    close: () => {},
    dispatchFix: () => {},
    escalate: () => {},
    postReview: (pr, _mode, _attempt, onPhase) => {
      if (onPhase !== undefined) phases.set(pr.prNumber, onPhase);
      starts.push(pr.prNumber);
      begins.get(pr.prNumber)?.();
      return pending;
    },
    readPlanLaneCapacity: () => HOST_READING,
    ledgerPath: ledger.path,
    runId: "DAEMON-1797259496158-7",
    now: () => NOW,
    detachReviewWait: (work) => { waiting.push(work); },
  };
  const policy = { ...DEFAULT_SWEEP_POLICY, reviewLanes: CODE_WIDTH };
  const unread = view(prNumber, HEAD, "unreadable");
  const filing = view(prNumber + 1, PLAN_HEAD, "github-files");
  const full = inFlightFullReviewCount();
  try {
    const entered = new Promise<void>(resolve => { begins.set(unread.prNumber, resolve); });
    await runSweep([unread], withFullSweepRepairAdmission(deps), policy);
    await entered;
    assert.equal(inFlightFullReviewCount(), full + 1, "the full pass starts it in the code lane as a full review");
    const report = phases.get(unread.prNumber);
    assert.ok(report, "the review reports its phases");
    report("setup");
    if (reclassify) {
      report("plan-only:" + HEAD + ":proofs");
      assert.equal(reviewsInPlanLane(unread), true, "its own diff read reclassifies it plan-only");
    } else {
      report("proofs");
    }
    const before = starts.length;
    await runSweepLightPass([unread, filing], deps, policy);
    const rows = readFileSync(ledger.path, "utf8").trim().split("\n").filter(line => line.length > 0)
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(row => row.step === "sweep.plan_lane_bound");
    assert.equal(rows.length, 1, "the light pass writes one plan-lane bound row");
    return { row: rows[0]!, planAdmissions: starts.slice(before), codeLaneReading: reviewAdmissionBound(CODE_WIDTH) };
  } finally {
    finish();
    await Promise.allSettled(waiting);
  }
}

/** The fields origin/main already writes and the decisions it already makes from them. */
function decision(outcome: Outcome) {
  const { row } = outcome;
  return {
    row: { surface: row.surface, eligible: row.eligible, bound: row.bound, in_flight: row.in_flight, available: row.available,
      tier: row.tier, basis: row.basis, pressure_pct: row.pressure_pct, headroom_mib: row.headroom_mib, unit_mib: row.unit_mib,
      unit_samples: row.unit_samples, unit_source: row.unit_source },
    planAdmissions: outcome.planAdmissions,
    codeLaneReading: outcome.codeLaneReading,
  };
}

test("W1-T16882 criterion 1: the next pass's plan-lane bound row names the in-process review reclassified plan-only", async (t) => {
  const outcome = await passes(t, 916_001, true);
  assert.equal(outcome.row.reclassified_in_process, 1);
  assert.equal(outcome.row.in_flight, 1, "the reclassified review is counted in the row's in-flight plan reviews");
});

test("W1-T16882 criterion 2: the plan-lane decision is unchanged, and a row with no reclassified review records zero", async (t) => {
  const reclassified = await passes(t, 916_011, true);
  assert.deepEqual(decision(reclassified), {
    row: { surface: "light", eligible: 2, bound: 3, in_flight: 1, available: 2, tier: "pressure-shrunk", basis: "headroom",
      pressure_pct: 20.98, headroom_mib: 10_964, unit_mib: 1_867, unit_samples: 415, unit_source: "learned" },
    planAdmissions: [916_012],
    codeLaneReading: { bound: 3, inFlight: 1 },
  });
  const plain = await passes(t, 916_021, false);
  assert.deepEqual(decision(plain), {
    row: { surface: "light", eligible: 1, bound: 3, in_flight: 0, available: 3, tier: "pressure-shrunk", basis: "headroom",
      pressure_pct: 20.98, headroom_mib: 10_964, unit_mib: 1_867, unit_samples: 415, unit_source: "learned" },
    planAdmissions: [916_022],
    codeLaneReading: { bound: 3, inFlight: 1 },
  });
  assert.deepEqual([reclassified.row.reclassified_in_process, plain.row.reclassified_in_process], [1, 0]);
});
