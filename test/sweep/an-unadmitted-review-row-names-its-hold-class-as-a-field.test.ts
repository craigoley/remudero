import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { clearBuildHeldForHostMemory, noteBuildHeldForHostMemory, publishSharedHostMemory } from "#src/lib/lane-governor.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, runSweep, runSweepLightPass,
  withFullSweepRepairAdmission, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-11-25T16:24:00Z");
const iso = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();

function pr(prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha: `head-${prNumber}`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: iso(30 - prNumber), createdAt: iso(30 - prNumber), isPlanFiling: false, ...over,
  };
}

function fixture(t: TestContext, seed: Record<string, unknown>[] = []) {
  const { path } = writeLedger(seed, { scope: t });
  const reviewed: number[] = [];
  const repaired: number[] = [];
  const deps: SweepDeps = {
    ledgerPath: path, runId: "SWEEP-W1-T19655", now: () => NOW,
    arm: () => {}, close: () => {}, escalate: () => {},
    postReview: (candidate) => { reviewed.push(candidate.prNumber); },
    dispatchFix: (candidate) => { repaired.push(candidate.prNumber); },
  };
  function disposed(prNumber: number) {
    const row = readLedgerLines(path).findLast((line) =>
      line.step === "sweep.disposed" && line.run_id === deps.runId && line.pr_number === prNumber);
    assert.ok(row, `#${prNumber} has a disposition row`);
    return row;
  }
  return { deps, disposed, reviewed, repaired };
}

async function capacityPass(t: TestContext) {
  const f = fixture(t);
  const pending = { checksState: "pending", checksPendingSince: iso(6) } as const;
  await runSweepLightPass([pr(1, pending), pr(2, pending)], f.deps, { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1 });
  assert.deepEqual(f.reviewed, [1]);
  return f;
}

test("W1-T19655 criterion 1: a review stopped for capacity writes hold_class capacity", async (t) => {
  const { disposed } = await capacityPass(t);
  assert.equal(disposed(2).acted, false);
  assert.equal(disposed(2).hold_class, "capacity");
});

test("W1-T19655 criterion 2: a review held for a build writes hold_class build-memory", async (t) => {
  publishSharedHostMemory({
    containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false, containerBasis: "test",
    hostBaseAvailableMib: -110, hostReserveMib: 2048, perLaneMib: 2313, perLaneTypicalMib: 843, containerPressed: false,
  }, NOW);
  noteBuildHeldForHostMemory(NOW, NOW - 60 * 60_000);
  t.after(() => {
    clearBuildHeldForHostMemory();
    publishSharedHostMemory({ unread: "test reset" }, NOW);
  });
  for (const run of [runSweep, runSweepLightPass]) {
    const f = fixture(t);
    await run([pr(1, { reviewedHeadSha: "head-1" })], f.deps, DEFAULT_SWEEP_POLICY);
    assert.deepEqual(f.reviewed, []);
    const row = f.disposed(1);
    assert.equal(row.acted, false);
    assert.equal(row.stand_down_reason,
      "re-review held for a build: the pass's shared host-memory snapshot has no room for a build and this review — re-derived next pass");
    assert.equal(row.hold_class, "build-memory");
  }
});

test("W1-T19655 criterion 3: an overtaken review writes hold_class overtaken", async (t) => {
  const repair = pr(1, {
    reviewState: "failure", createdAt: iso(300),
    unmetCriteria: [{ claim: "repair it", proof: "unit test: repair", met: false, reason: "not done", proof_exec: "executed_fail" }],
  });
  const f = fixture(t, [repair, pr(2)].map((candidate) => ({
    run_id: "earlier", task_id: candidate.taskId, step: "sweep.disposed", pr_number: candidate.prNumber,
    head_sha: candidate.headSha, acted: false, ts: iso(1),
    disposition: candidate === repair ? "blocked-fixable" : "post-review",
    blocker: candidate === repair ? "review-failed" : "awaiting-review",
    blocker_since: candidate === repair ? iso(114) : iso(3),
  })));
  await runSweep([repair, pr(2)], withFullSweepRepairAdmission({
    ...f.deps, readActiveWorkerCount: () => 0,
    readFixPressure: () => ({ availableMib: 3172, floorMib: 1024 }),
  }), DEFAULT_SWEEP_POLICY);
  await drainDetachedSweepActions();
  assert.deepEqual(f.repaired, [1]);
  assert.deepEqual(f.reviewed, []);
  assert.equal(f.disposed(2).acted, false);
  assert.equal(f.disposed(2).stand_down_reason,
    "overtaken by a repair queued before it — this review keeps its place in the queue, re-derived next pass");
  assert.equal(f.disposed(2).hold_class, "overtaken");
});

test("W1-T19655 criterion 4: an admitted review writes no hold_class field", async (t) => {
  const { disposed } = await capacityPass(t);
  assert.equal(disposed(1).acted, true);
  assert.equal(Object.hasOwn(disposed(1), "hold_class"), false);
  assert.equal(disposed(2).hold_class, "capacity");
});

test("W1-T19655 criterion 5: an unadmitted review keeps its stand_down_reason text", async (t) => {
  const { disposed } = await capacityPass(t);
  const row = disposed(2);
  assert.equal(row.stand_down_reason, "not admitted this pass: semantic post-review admission bound 1; admitted #1 ahead");
  assert.equal(row.reason, "checks pending 6m, review never posted — running one exact-input review alongside CI through the bounded post-review lane");
  assert.equal(row.hold_class, "capacity");
});

async function overlappingPasses(t: TestContext) {
  const f = fixture(t);
  const candidate = pr(1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const reviewStarted = new Promise<void>((resolve) => { started = resolve; });
  const first = runSweepLightPass([candidate], {
    ...f.deps,
    postReview: async () => {
      f.reviewed.push(candidate.prNumber);
      started();
      await gate;
    },
  }, DEFAULT_SWEEP_POLICY);
  let inFlight;
  let admitted;
  try {
    await reviewStarted;
    admitted = f.disposed(candidate.prNumber);
    await runSweepLightPass([candidate], f.deps, DEFAULT_SWEEP_POLICY);
    inFlight = f.disposed(candidate.prNumber);
    assert.deepEqual(f.reviewed, [candidate.prNumber], "the overlapping pass starts no second review");
  } finally {
    release();
    await first;
  }
  return { inFlight, admitted };
}

test("W1-T20027 criterion 1: an overlapping light pass names hold_class other on its in-flight row", async (t) => {
  const { inFlight } = await overlappingPasses(t);
  assert.equal(inFlight.acted, false);
  assert.equal(inFlight.stand_down_reason,
    "review already in flight for this head (admitted by an overlapping light pass)");
  assert.equal(inFlight.hold_class, "other");
});

test("W1-T20027 criterion 2: the admitted row of an overlapping pair carries no hold_class field", async (t) => {
  const { admitted } = await overlappingPasses(t);
  assert.equal(admitted.acted, true);
  assert.equal(Object.hasOwn(admitted, "hold_class"), false);
});
