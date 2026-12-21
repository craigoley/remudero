/**
 * W1-T17763 — a light pass admits reviews without waiting for slow diff reads, and names each wait.
 *
 * OBSERVED 2026-12-21: light passes sat in review selection for 535, 633 and 885 s while green pull requests waited, two of
 * them at once at 23:14:31Z. Selection awaited every unread head diff with no limit, overlapping passes share one read, and
 * all of its waits carried one name, so no row could say which one held.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { planLaneHeadDiffReading, resetPlanLaneHeadDiffs, runSweepLightPass } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { DEFAULT_SWEEP_POLICY, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

// expiring-fixture: exempt -- every pass uses this same pinned clock.
const NOW = Date.parse("2026-12-21T23:14:00Z");
const PLAN_DIFF = "diff --git a/plan/tasks.d/W1-T1.yaml b/plan/tasks.d/W1-T1.yaml\n--- a/plan/tasks.d/W1-T1.yaml\n+++ b/plan/tasks.d/W1-T1.yaml\n@@ -1 +1 @@\n-a\n+b\n";
const POLICY = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 4 };

function view(prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`, taskId: `W1-T9${prNumber}`,
    headRefName: `run-W1-T9${prNumber}-1797890000000`, headSha: `head-${prNumber}`, isPlanFiling: false, planFilingSource: "not-plan-only",
    reviewState: "none", reviewInputDigest: "v1:body", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    // expiring-fixture: exempt -- evaluated against the pinned NOW.
    lastActivityAt: "2026-12-21T23:10:00Z", autoMergeArmed: false, ...over,
  };
}
const classified = (n: number) => view(n);
const unreadCode = (n: number) => view(n, { planFilingSource: "unreadable" });
const likelyFiling = (n: number) => view(n, { planFilingSource: "emitter-ledger", isPlanFiling: true, taskId: undefined, headRefName: "run-unfiled-1797890000000" });

/** Light passes whose head diffs answer only when the test says so, with the pass's time limit on a mocked timer. */
function fixture(t: TestContext) {
  resetPlanLaneHeadDiffs();
  t.after(resetPlanLaneHeadDiffs);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answers = new Map<number, (diff: string) => void>();
  const started: number[] = [];
  const steps: string[] = [];
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: (pr) => { started.push(pr.prNumber); },
    readPrHeadDiff: (pr) => new Promise((resolve) => { answers.set(pr.prNumber, resolve); }),
    ledgerPath: writeLedger([], { scope: t }).path, runId: "T17763", now: () => NOW,
    lightPassProgress: (event) => { if (event.prNumber === undefined) steps.push(event.step); },
  };
  const turn = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  /** One pass, with the clock moved 5 s once it waits on the diffs. */
  const pass = async (prs: OpenPrView[]): Promise<void> => {
    let settled = false;
    const run = runSweepLightPass(prs, deps, POLICY).then(() => { settled = true; });
    for (let i = 0; i < 20 && !settled; i++) await turn();
    t.mock.timers.tick(5_000);
    for (let i = 0; i < 200 && !settled; i++) await turn();
    assert.ok(settled, `the pass still waits after 5 s, at ${steps.at(-1)}`);
    await run;
  };
  const reasons = (prNumber: number) => readLedgerLines(deps.ledgerPath)
    .filter((row) => row.step === "sweep.disposed" && row.pr_number === prNumber).map((row) => String(row.stand_down_reason ?? row.reason));
  return { answers, started, steps, pass, reasons };
}

test("W1-T17763 criterion 1: reviews start within five seconds while a head's diff read hangs", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.pass([classified(17001), unreadCode(17002)]);
  assert.deepEqual([...f.answers.keys()], [17002], "only the unclassified head's diff is read");
  assert.deepEqual(f.started.sort(), [17001, 17002], "the classified head and the ordinary one are both reviewed");
});

test("W1-T17763 criterion 2: a likely plan filing alone waits for its own diff, and joins the plan lane once it answers", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.pass([classified(17003), likelyFiling(17004)]);
  assert.deepEqual(f.started, [17003], "the filing is not reviewed as code on a guess");
  assert.match(f.reasons(17004).join("\n"), /waiting for the current head's file classification/);
  f.answers.get(17004)!(PLAN_DIFF);
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(planLaneHeadDiffReading(likelyFiling(17004)), "plan", "the read went on without the pass");
  await f.pass([likelyFiling(17004)]);
  assert.deepEqual(f.started, [17003, 17004]);
  assert.deepEqual([...f.answers.keys()], [17004], "the diff is read once");
});

test("W1-T17763 criterion 3: a light pass names each wait of its review selection", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.pass([classified(17005)]);
  const first = f.steps.indexOf("claim_heartbeats");
  assert.deepEqual(f.steps.slice(first, first + 5), ["claim_heartbeats", "selection", "plan_diff_read", "review_reclaim", "selection"]);
});
