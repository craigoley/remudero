import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import {
  buildSweepEffects, DEFAULT_SWEEP_POLICY, inFlightFullReviewCount, planLaneHeadDiffReading,
  registerChildWork, resetPlanLaneHeadDiffs, resolveUnreadPlanLanes, reviewsInPlanLane, runSweepLightPass,
  selectReviewAdmissions, settleChildWork, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HEAD = "a".repeat(40);
const NEXT_HEAD = "b".repeat(40);
const PLAN_DIFF = "diff --git a/plan/tasks.d/filing.yaml b/plan/tasks.d/filing.yaml\n" +
  "--- a/plan/tasks.d/filing.yaml\n+++ b/plan/tasks.d/filing.yaml\n@@ -1 +1 @@\n-old\n+new\n";
const CODE_DIFF = PLAN_DIFF.replaceAll("plan/tasks.d/filing.yaml", "src/lib/example.ts");
const POLICY = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };

function view(prNumber: number, now: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/acme/scratch/pull/${prNumber}`,
    headRefName: "run-unfiled-1798245279022", headSha: HEAD,
    isPlanFiling: true, planFilingSource: "github-files",
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date(now - 60_000).toISOString(), autoMergeArmed: false,
    ...over,
  };
}

function fixture(t: TestContext, readPrHeadDiff?: SweepDeps["readPrHeadDiff"]) {
  resetPlanLaneHeadDiffs();
  const now = Date.now();
  const ledger = writeLedger([], { scope: t });
  const starts: number[] = [];
  const waiting: Promise<void>[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: pr => { starts.push(pr.prNumber); return pending; },
    ledgerPath: ledger.path, runId: "SWEEP-exact-head-plan-lane", now: () => now,
    detachReviewWait: work => { waiting.push(work); }, readPrHeadDiff,
  };
  t.after(async () => { finish(); await Promise.allSettled(waiting); resetPlanLaneHeadDiffs(); });
  return { now, ledger, deps, starts };
}

test("an unreadable exact-head diff keeps a plan filing in the code-review lane", async t => {
  const reason = "GitHub refused the exact-head diff";
  const f = fixture(t, async () => { throw new Error(reason); });
  const filings = (["github-files", "emitter-ledger", "unreadable", undefined] as const)
    .map((planFilingSource, index) => view(915880 + index, f.now, { planFilingSource }));
  await resolveUnreadPlanLanes(filings, f.deps, POLICY, f.now);
  for (const filing of filings) {
    assert.equal(planLaneHeadDiffReading(filing), "unread");
    assert.equal(reviewsInPlanLane(filing), false);
    const selected = selectReviewAdmissions([filing], POLICY, f.now, undefined, 1, 4);
    assert.deepEqual(selected.planFilings, []);
    assert.deepEqual(selected.spawning, [filing]);
  }
  const charge = inFlightFullReviewCount();
  await runSweepLightPass([filings[0]!], f.deps, POLICY);
  assert.deepEqual(f.starts, [filings[0]!.prNumber]);
  assert.equal(inFlightFullReviewCount(), charge + 1);
  const rows = readFileSync(f.ledger.path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(rows.some(row => row.step === "sweep.plan_lane_diff_unread" && row.head_sha === HEAD &&
    row.lane === "review" && row.reason === reason));
});

test("only a verified plan-only diff for the exact head enters the plan lane", async t => {
  const reads: string[] = [];
  const f = fixture(t);
  const filing = view(915890, f.now);
  const next = { ...filing, headSha: NEXT_HEAD };
  assert.equal(reviewsInPlanLane(filing), false, "a filing flag alone supplies no diff evidence");
  await resolveUnreadPlanLanes([filing], f.deps, POLICY, f.now);
  assert.equal(reviewsInPlanLane(filing), false, "a missing reader supplies no diff evidence");
  f.deps.readPrHeadDiff = async pr => { reads.push(`${pr.prNumber}:${pr.headSha}`); return pr.headSha === HEAD ? PLAN_DIFF : CODE_DIFF; };
  await resolveUnreadPlanLanes([filing], f.deps, POLICY, f.now);
  await resolveUnreadPlanLanes([filing], f.deps, POLICY, f.now);
  assert.deepEqual(reads, [`${filing.prNumber}:${HEAD}`]);
  assert.equal(planLaneHeadDiffReading(filing), "plan");
  assert.equal(reviewsInPlanLane(filing), true);
  assert.deepEqual(selectReviewAdmissions([filing], POLICY, f.now, undefined, 0, 3).planFilings, [filing]);
  assert.equal(reviewsInPlanLane({ ...filing, prNumber: filing.prNumber + 1 }), false, "another PR cannot borrow the result");
  assert.equal(reviewsInPlanLane(next), false, "a changed head cannot borrow the result");
  const charge = inFlightFullReviewCount();
  await runSweepLightPass([filing], f.deps, POLICY);
  assert.deepEqual(f.starts, [filing.prNumber]);
  assert.equal(inFlightFullReviewCount(), charge, "a verified plan diff uses the reduced-memory lane");
  await resolveUnreadPlanLanes([next], f.deps, POLICY, f.now);
  assert.deepEqual(reads, [`${filing.prNumber}:${HEAD}`, `${filing.prNumber}:${NEXT_HEAD}`]);
  assert.equal(planLaneHeadDiffReading(next), "code");
  assert.equal(reviewsInPlanLane(next), false);
});

test("a verified code diff keeps its ordinary code-review admission", async t => {
  const f = fixture(t, async () => CODE_DIFF);
  const prs = [view(915900, f.now, { isPlanFiling: false, planFilingSource: "unreadable" }), view(915901, f.now)];
  await resolveUnreadPlanLanes(prs, f.deps, POLICY, f.now);
  for (const pr of prs) {
    assert.equal(planLaneHeadDiffReading(pr), "code");
    assert.equal(reviewsInPlanLane(pr), false);
  }
  const selected = selectReviewAdmissions(prs, POLICY, f.now, undefined, 1, 4);
  assert.equal(selected.spawning.length, 1);
  assert.deepEqual(selected.planFilings, []);
  assert.deepEqual(selectReviewAdmissions(prs, POLICY, f.now, undefined, 0, 4), { spawning: [], planFilings: [] });
  const charge = inFlightFullReviewCount();
  await runSweepLightPass(prs, f.deps, POLICY);
  assert.equal(f.starts.length, 1, "the existing ordinary review bound still applies");
  assert.equal(inFlightFullReviewCount(), charge + 1);
});

test("a late plan diff cannot replace a newer head's code diff", async t => {
  let release!: (diff: string) => void;
  const late = new Promise<string>(resolve => { release = resolve; });
  const f = fixture(t, async pr => pr.headSha === HEAD ? late : CODE_DIFF);
  const filing = view(915910, f.now);
  const next = { ...filing, headSha: NEXT_HEAD };
  const reading = resolveUnreadPlanLanes([filing], f.deps, POLICY, f.now);
  try {
    await resolveUnreadPlanLanes([next], f.deps, POLICY, f.now);
  } finally {
    release(PLAN_DIFF);
    await reading;
  }
  assert.equal(planLaneHeadDiffReading(next), "code");
  assert.equal(reviewsInPlanLane(next), false);
  assert.equal(reviewsInPlanLane(filing), false);
});

test("an unread diff does not restart an already running plan review of the same head", async t => {
  const f = fixture(t, async () => { throw new Error("GitHub unavailable after restart"); });
  const filing = view(915915, f.now);
  const runId = "exact-head-plan-lane-adopted";
  registerChildWork({ runId, kind: "review", prNumber: filing.prNumber, headSha: filing.headSha,
    taskId: `PR-${filing.prNumber}`, reviewKey: "previous-input", planLane: true });
  t.after(() => settleChildWork(runId));
  await runSweepLightPass([filing], f.deps, POLICY);
  assert.equal(planLaneHeadDiffReading(filing), "unread");
  assert.equal(reviewsInPlanLane(filing), false);
  assert.deepEqual(f.starts, []);
});

test("the production diff reader requests the immutable head through the real transport", async t => {
  const f = fixture(t);
  const shim = ghShim([
    { when: `compare/main...${HEAD}`, stdout: PLAN_DIFF },
    { when: `compare/main...${NEXT_HEAD}`, stdout: CODE_DIFF },
    { when: "", exit: 1, stderr: "unavailable head" },
  ], { kind: "exact-head-plan-lane" });
  const savedPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; rmSync(shim.dir, { recursive: true, force: true }); });
  const effects = buildSweepEffects({ owner: "acme", repo: "scratch", config: { root: f.ledger.dir } as never,
    ledgerPath: f.ledger.path, runId: "exact-head-reader", plan: { tasks: [], byId: new Map() } as never, log: () => {} });
  const filing = view(915920, f.now);
  await resolveUnreadPlanLanes([filing], effects, POLICY, f.now);
  assert.equal(reviewsInPlanLane(filing), true);
  const next = { ...filing, headSha: NEXT_HEAD };
  await resolveUnreadPlanLanes([next], effects, POLICY, f.now);
  assert.equal(planLaneHeadDiffReading(next), "code");
  const unavailable = { ...next, headSha: "c".repeat(40) };
  await resolveUnreadPlanLanes([unavailable], effects, POLICY, f.now);
  assert.equal(planLaneHeadDiffReading(unavailable), "unread");
  assert.equal(reviewsInPlanLane(unavailable), false);
  assert.deepEqual(shim.calls(), [HEAD, NEXT_HEAD, unavailable.headSha]
    .map(sha => `api repos/acme/scratch/compare/main...${sha} -H Accept: application/vnd.github.diff`));
});
