import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  adoptChildWork, childWorkCount, DEFAULT_SWEEP_POLICY, inFlightFullReviewCount, planLaneHeadDiffReading,
  resetChildWork, resetPlanLaneHeadDiffs, resolveUnreadPlanLanes, reviewsInPlanLane, type OpenPrView,
} from "#src/lib/sweep.js";

function adoptReview(t: TestContext, planLane: boolean) {
  resetChildWork();
  resetPlanLaneHeadDiffs();
  const now = Date.now();
  const head: OpenPrView = {
    prNumber: 902335,
    prUrl: "https://github.com/craigoley/remudero/pull/902335",
    headSha: "a".repeat(40),
    planFilingSource: "unreadable",
    isPlanFiling: false,
    reviewState: "none",
    checksState: "green",
    unmetCriteria: [],
    priorStrikes: 0,
    lastActivityAt: new Date(now - 60_000).toISOString(),
    autoMergeArmed: false,
  };
  let finish!: () => void;
  const settled = new Promise<void>((resolve) => { finish = resolve; });
  const done = adoptChildWork({
    runId: "adopted-review-902335",
    taskId: "PR-902335",
    work: { kind: "review", prNumber: head.prNumber, headSha: head.headSha, inputs: { planLane, planOnlyFiling: false } },
    settled,
  }, () => {});
  t.after(async () => {
    finish();
    await done;
    resetChildWork();
    resetPlanLaneHeadDiffs();
  });
  return { head, now };
}

test("W1-T19468 criterion 1: an adopted plan-lane child restores its head's plan-lane reading after a restart", (t) => {
  const { head } = adoptReview(t, true);

  assert.equal(reviewsInPlanLane(head), true);
  assert.equal(planLaneHeadDiffReading(head), "plan");
});

test("W1-T19468 criterion 2: an adopted plan-lane child is still counted in the plan lane and not charged a full review", (t) => {
  adoptReview(t, true);

  assert.equal(childWorkCount("review", "plan"), 1);
  assert.equal(inFlightFullReviewCount(), 0);
});

test("W1-T19468 criterion 3: a restored plan-lane reading names only the head it was adopted for", async (t) => {
  const { head, now } = adoptReview(t, true);
  const nextHead = { ...head, headSha: "b".repeat(40) };
  assert.equal(planLaneHeadDiffReading(head), "plan");
  assert.equal(planLaneHeadDiffReading(nextHead), "unobserved");
  assert.equal(reviewsInPlanLane(nextHead), false);

  const reads: string[] = [];
  const deps = {
    readPrHeadDiff: async ({ headSha }: OpenPrView) => {
      reads.push(headSha);
      return [
        "diff --git a/plan/tasks.d/scope.yaml b/plan/tasks.d/scope.yaml",
        "--- a/plan/tasks.d/scope.yaml", "+++ b/plan/tasks.d/scope.yaml", "@@ -1 +1 @@", "-old", "+new",
      ].join("\n");
    },
  };
  await resolveUnreadPlanLanes([head], deps, DEFAULT_SWEEP_POLICY, now);
  await resolveUnreadPlanLanes([nextHead], deps, DEFAULT_SWEEP_POLICY, now);
  assert.deepEqual(reads, [nextHead.headSha]);
  assert.equal(reviewsInPlanLane(nextHead), true);
});

test("W1-T19468 criterion 4: an adopted code-lane child restores no plan-lane reading", (t) => {
  const { head } = adoptReview(t, false);

  assert.equal(planLaneHeadDiffReading(head), "unobserved");
  assert.equal(reviewsInPlanLane(head), false);
});
