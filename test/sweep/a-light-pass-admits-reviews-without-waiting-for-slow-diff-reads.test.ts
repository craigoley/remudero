/**
 * W1-T17763 — review selection awaited every unread head diff with no limit, so one hung read held every review of a
 * light pass. The wait is bounded, a likely plan filing alone stays held for its own diff, and each wait has a name.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { planLaneHeadDiffReading, resetPlanLaneHeadDiffs, runSweepLightPass,
  type LightPassWaitStep } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { DEFAULT_SWEEP_POLICY, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

// expiring-fixture: exempt -- every sweep uses the same explicitly pinned clock.
const NOW = Date.parse("2026-12-21T23:00:00Z");
const HEAD = "3c171414c53252b0c67e91ee8d4d8ab6b0b45e1f";
const PLAN_DIFF = [
  "diff --git a/plan/tasks.d/scope.yaml b/plan/tasks.d/scope.yaml",
  "--- a/plan/tasks.d/scope.yaml", "+++ b/plan/tasks.d/scope.yaml", "@@ -1 +1 @@", "-old", "+new",
].join("\n");

/** A green head GitHub could not classify, so its lane needs the head diff. */
function view(prNumber: number, likelyFiling: boolean): OpenPrView {
  return {
    prNumber, prUrl: "https://github.com/craigoley/remudero/pull/" + prNumber,
    headRefName: likelyFiling ? "run-unfiled-1797890000000" : "run-W1-T900763-1797890000000",
    ...(likelyFiling ? {} : { taskId: "W1-T900763" }),
    isPlanFiling: likelyFiling, planFilingSource: "unreadable",
    reviewState: "none", reviewInputDigest: "v1:body", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    // expiring-fixture: exempt -- evaluated against the fixed NOW.
    lastActivityAt: "2026-12-21T22:58:00Z", headSha: HEAD, autoMergeArmed: false,
  };
}

function fixture(t: TestContext, readPrHeadDiff: SweepDeps["readPrHeadDiff"]) {
  resetPlanLaneHeadDiffs();
  const ledger = writeLedger([], { scope: t });
  const waiting: Promise<void>[] = [];
  const starts: number[] = [];
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: (pr) => { starts.push(pr.prNumber); return pending; },
    ledgerPath: ledger.path, runId: "DAEMON-W1-T17763", now: () => NOW,
    detachReviewWait: (work) => { waiting.push(work); }, readPrHeadDiff,
  };
  t.after(async () => { finish(); await Promise.allSettled(waiting); resetPlanLaneHeadDiffs(); });
  return { deps, starts, policy: { ...DEFAULT_SWEEP_POLICY, reviewLanes: 4 } };
}

/** Whether `pass` ends before `limitMs` of real time; the pass itself is never abandoned by the caller. */
async function endsWithin(pass: Promise<unknown>, limitMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), limitMs); });
  try {
    return await Promise.race([pass.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

test("W1-T17763 criterion 1: reviews start within five seconds while a head's diff read hangs", { timeout: 30_000 }, async (t) => {
  let release!: (diff: string) => void;
  const hung = new Promise<string>((resolve) => { release = resolve; });
  const pass = fixture(t, ({ prNumber }) => prNumber === 917631 ? hung : Promise.resolve("diff --git a/src/a.ts b/src/a.ts"));
  const run = runSweepLightPass([view(917631, false), view(917632, false)], pass.deps, pass.policy);
  const ended = await endsWithin(run, 9_000);
  const startedWhileHung = [...pass.starts].sort();
  release("diff --git a/src/a.ts b/src/a.ts");
  await run;
  assert.equal(ended, true, "the pass outlived the diff wait");
  assert.deepEqual(startedWhileHung, [917631, 917632]);
});

test("W1-T17763 criterion 2: a likely plan filing alone waits for its own diff, and joins the plan lane once it answers", { timeout: 30_000 }, async (t) => {
  let release!: (diff: string) => void;
  const hung = new Promise<string>((resolve) => { release = resolve; });
  const reads: number[] = [];
  const pass = fixture(t, ({ prNumber }) => { reads.push(prNumber); return prNumber === 917633 ? hung : Promise.resolve("diff --git a/src/a.ts b/src/a.ts"); });
  const prs = [view(917633, true), view(917634, false)];
  const run = runSweepLightPass(prs, pass.deps, pass.policy);
  const ended = await endsWithin(run, 9_000);
  const startedWhileHung = [...pass.starts];
  const readingWhileHung = planLaneHeadDiffReading(prs[0]!);
  release(PLAN_DIFF);
  await run;
  assert.equal(ended, true, "the pass outlived the diff wait");
  assert.deepEqual(startedWhileHung, [917634], "the filing is not reviewed as code while its diff is unread");
  assert.equal(readingWhileHung, "unobserved");
  assert.equal(planLaneHeadDiffReading(prs[0]!), "plan", "the late read recorded its answer");
  await runSweepLightPass([prs[0]!], pass.deps, pass.policy);
  assert.deepEqual(pass.starts, [917634, 917633]);
  assert.deepEqual(reads.filter((pr) => pr === 917633), [917633], "the next pass uses the late answer");
});

test("W1-T17763 criterion 3: a light pass names each wait of its review selection", { timeout: 30_000 }, async (t) => {
  const steps: LightPassWaitStep[] = [];
  let duringRead: LightPassWaitStep | undefined;
  const pass = fixture(t, async () => { duringRead = steps.at(-1); return "diff --git a/src/a.ts b/src/a.ts"; });
  pass.deps.lightPassProgress = ({ step }) => { steps.push(step); };
  await runSweepLightPass([view(917635, false)], pass.deps, pass.policy);
  assert.equal(duringRead, "plan_diff_read");
  const selection = steps.filter((step) => ["claim_heartbeats", "plan_diff_read", "review_reclaim", "selection"].includes(step));
  assert.deepEqual(selection.slice(0, 6),
    ["claim_heartbeats", "selection", "plan_diff_read", "selection", "review_reclaim", "selection"]);
});
