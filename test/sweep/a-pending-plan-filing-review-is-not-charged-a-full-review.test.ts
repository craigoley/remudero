import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { adoptChildWork, inFlightFullReviewCount, registerChildWork, resetPlanLaneHeadDiffs,
  resolveUnreadPlanLanes, reviewsInPlanLane, settleChildWork } from "#src/lib/sweep.js";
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

test("an emitter filing receipt qualifies only when the current head diff is plan-only", async (t) => {
  resetPlanLaneHeadDiffs();
  t.after(resetPlanLaneHeadDiffs);
  const filing = { ...view(902334, true), planFilingSource: "emitter-ledger" as const };
  const next = { ...filing, headSha: "b".repeat(40) };
  const shard = "plan/tasks.d/W1-T900332-plan-lane.yaml";
  const planDiff = [
    "diff --git a/" + shard + " b/" + shard,
    "new file mode 100644", "--- /dev/null", "+++ b/" + shard, "@@ -0,0 +1 @@",
    "+- id: W1-T900332",
  ].join("\n");
  const mixedDiff = [planDiff, "diff --git a/src/example.ts b/src/example.ts", "--- a/src/example.ts",
    "+++ b/src/example.ts", "@@ -1 +1 @@", "-old", "+new"].join("\n");
  const deps: Pick<SweepDeps, "readPrHeadDiff"> = {
    readPrHeadDiff: async ({ headSha }) => headSha === HEAD ? planDiff : mixedDiff,
  };
  assert.equal(reviewsInPlanLane(filing), false);
  await resolveUnreadPlanLanes([filing], deps, DEFAULT_SWEEP_POLICY, NOW);
  assert.equal(reviewsInPlanLane(filing), true);
  assert.equal(reviewsInPlanLane(next), false);
  await resolveUnreadPlanLanes([next], deps, DEFAULT_SWEEP_POLICY, NOW);
  assert.equal(reviewsInPlanLane(next), false);
  const count = inFlightFullReviewCount();
  const pass = passFixture(t);
  try {
    await pass.start(next);
    assert.equal(inFlightFullReviewCount(), count + 1);
  } finally {
    await pass.settle();
  }
});

test("restart restores the separately persisted lane for each detached review", async () => {
  const count = inFlightFullReviewCount();
  let finish!: () => void;
  const settled = new Promise<void>(resolve => { finish = resolve; });
  const child = (prNumber: number, planLane: boolean) => adoptChildWork({
    runId: "persisted-filing-lane-" + prNumber, taskId: "PR-" + prNumber,
    work: { kind: "review", prNumber, headSha: HEAD, reviewKey: String(prNumber),
      inputs: { planLane, planOnlyFiling: !planLane } },
    settled,
  }, () => {});
  const plan = child(902335, true);
  let code: Promise<void> | undefined;
  try {
    assert.equal(inFlightFullReviewCount(), count, "explicit plan lane must win over the older filing flag");
    code = child(902336, false);
    assert.equal(inFlightFullReviewCount(), count + 1, "explicit code lane must win over the older filing flag");
  } finally {
    finish();
    await Promise.all([plan, code]);
  }
});
