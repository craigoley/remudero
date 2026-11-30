import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { inFlightFullReviewCount, registerChildWork, settleChildWork } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import {
  DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

// expiring-fixture: exempt -- every sweep uses the same explicitly pinned clock.
const NOW = Date.parse("2026-11-29T15:00:00Z");
const HEAD = "3c171414c53252b0c67e91ee8d4d8ab6b0b45e1f";

function view(prNumber: number, planFiling: boolean): OpenPrView {
  return {
    prNumber, prUrl: "https://github.com/craigoley/remudero/pull/" + prNumber,
    headRefName: planFiling ? "run-unfiled-1795950000000" : "run-W1-T900332-1795950000000",
    ...(planFiling ? {} : { taskId: "W1-T900332" }),
    isPlanFiling: planFiling, planFilingSource: planFiling ? "github-files" : "not-plan-only",
    reviewState: "none", reviewInputDigest: "v1:initial-body",
    checksState: "green", unmetCriteria: [], priorStrikes: 0,
    // expiring-fixture: exempt -- evaluated against the fixed NOW.
    lastActivityAt: "2026-11-29T14:58:00Z", headSha: HEAD, autoMergeArmed: false,
  };
}

function passFixture(t: TestContext) {
  const ledger = writeLedger([], { scope: t });
  const waiting: Promise<void>[] = [];
  const starts: OpenPrView[] = [];
  const begins = new Map<number, () => void>();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const deps: SweepDeps = {
    arm: () => {},
    close: () => {},
    dispatchFix: () => {},
    escalate: () => {},
    postReview: (pr) => {
      starts.push(pr);
      begins.get(pr.prNumber)?.();
      return pending;
    },
    ledgerPath: ledger.path,
    runId: "SWEEP-FILING",
    now: () => NOW,
    detachReviewWait: (work) => { waiting.push(work); },
  };
  const policy = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 4 };
  const start = async (pr: OpenPrView): Promise<void> => {
    const entered = new Promise<void>(resolve => { begins.set(pr.prNumber, resolve); });
    await runSweep([pr], deps, policy);
    await entered;
  };
  const settle = async (): Promise<void> => { finish(); await Promise.allSettled(waiting); };
  return { starts, deps, policy, start, settle };
}

test("a pending filing for the same head is neither restarted nor charged a full review", { timeout: 10_000 }, async (t) => {
  const baseCharge = inFlightFullReviewCount();
  const pass = passFixture(t);
  const filing = view(902331, true);
  let charge = 0;
  try {
    await pass.start(filing);
    charge = inFlightFullReviewCount() - baseCharge;
    await runSweep([{ ...filing, reviewState: "pending", reviewPendingSince: "2026-11-29T12:10:00Z",
      reviewInputDigest: "v1:changed-body" }], pass.deps, pass.policy);
  } finally {
    await pass.settle();
  }
  assert.deepEqual({ fullReviewCharges: charge, starts: pass.starts.length }, { fullReviewCharges: 0, starts: 1 });
});

test("W1-T15331 invariant code-reviews-unchanged: a code review is still charged", { timeout: 10_000 }, async (t) => {
  const baseCharge = inFlightFullReviewCount();
  const pass = passFixture(t);
  try {
    await pass.start(view(902332, false));
    assert.equal(inFlightFullReviewCount(), baseCharge + 1);
  } finally {
    await pass.settle();
  }
});


test("an adopted plan filing remains outside full review charge and keeps its head", async (t) => {
  const baseCharge = inFlightFullReviewCount();
  const pass = passFixture(t);
  const filing = view(902333, true);
  const runId = "adopted-plan-filing";
  registerChildWork({
    runId, kind: "review", taskId: "PR-902333", prNumber: filing.prNumber, headSha: HEAD,
    reviewKey: "older-body", planLane: true,
  });
  let charge = 0;
  try {
    charge = inFlightFullReviewCount() - baseCharge;
    await runSweep([filing], pass.deps, pass.policy);
  } finally {
    await pass.settle();
    settleChildWork(runId);
  }
  assert.deepEqual({ fullReviewCharges: charge, starts: pass.starts.length }, { fullReviewCharges: 0, starts: 0 });
});
