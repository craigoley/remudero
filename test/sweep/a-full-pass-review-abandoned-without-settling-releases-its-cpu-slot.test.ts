import assert from "node:assert/strict";
import { test } from "node:test";
import {
  currentReviewSignal, DEFAULT_SWEEP_POLICY, reviewAdmissionBound, runSweep, runSweepLightPass,
  withFullSweepRepairAdmission, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

const now = Date.parse("2026-12-13T12:00:00Z");
const policy = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };

function pr(prNumber: number): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headSha: prNumber.toString(16).padStart(40, "0"), isPlanFiling: false,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(now - 60_000).toISOString(), createdAt: new Date(now - 120_000).toISOString(),
  };
}

function harness() {
  let resolveHeld!: () => void;
  const held = new Promise<void>((resolve) => { resolveHeld = resolve; });
  const started: number[] = [];
  const detached: Promise<void>[] = [];
  let signal: AbortSignal | undefined;
  const first = pr(9421);
  const next = pr(9422);
  const deps: SweepDeps = {
    ledgerPath: "/unused", runId: "SWEEP-FULL-ABANDON",
    now: () => now, readLedger: () => [], appendLine: () => {}, readActiveWorkerCount: () => 0,
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    detachReviewWait: (work) => { detached.push(work); },
    postReview: async (view, _mode, _attempt, onPhase) => {
      started.push(view.prNumber);
      if (view.prNumber === first.prNumber) signal = currentReviewSignal();
      onPhase?.("proofs");
      await held;
    },
  };
  return {
    started,
    first, next,
    full: (view: OpenPrView) => runSweep([view], withFullSweepRepairAdmission(deps), policy),
    reclaim: () => runSweepLightPass([next], {
      ...deps,
      readLiveStateAtAct: (view) => ({
        ok: true, state: view.prNumber === first.prNumber ? "CLOSED" : "OPEN", headSha: view.headSha,
      }),
    }, policy),
    aborted: () => signal?.aborted,
    finish: async () => {
      resolveHeld();
      await Promise.all(detached);
    },
  };
}

test("W1-T19719 criterion 1: an abandoned unsettled full-pass review releases its CPU slot exactly once", async () => {
  const h = harness();
  try {
    await h.full(h.first);
    await h.reclaim();
    assert.equal(h.aborted(), true);
    assert.deepEqual(h.started, [h.first.prNumber], "abort alone leaves the slot held");

    await h.reclaim();
    assert.deepEqual(h.started, [h.first.prNumber, h.next.prNumber], "the next pass admits a review before the abandoned one settles");
    assert.deepEqual(reviewAdmissionBound(1), { bound: 0, inFlight: 1 });
  } finally {
    await h.finish();
  }
  assert.deepEqual(reviewAdmissionBound(1), { bound: 1, inFlight: 0 }, "late settlement returns no extra slot");
});

test("W1-T19719 criterion 2: a non-abandoned full-pass review keeps its CPU slot until settlement", async () => {
  const h = harness();
  try {
    await h.full(h.first);
    await h.full(h.next);
    assert.deepEqual(h.started, [h.first.prNumber]);
    assert.deepEqual(reviewAdmissionBound(1), { bound: 0, inFlight: 1 });
  } finally {
    await h.finish();
  }
  assert.deepEqual(reviewAdmissionBound(1), { bound: 1, inFlight: 0 });
  await h.full(h.next);
  await h.finish();
  assert.deepEqual(h.started, [h.first.prNumber, h.next.prNumber]);
});
