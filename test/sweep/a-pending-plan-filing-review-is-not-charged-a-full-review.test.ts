import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFileSync } from "node:fs";
import { createPlanFilingFileCache, hydratePlanFilingFiles } from "#src/lib/open-prs-rest.js";
import { adoptChildWork, childWorkCount, inFlightFullReviewCount, planLaneHeadDiffReading, registerChildWork,
  resetPlanLaneHeadDiffs, resolveUnreadPlanLanes, reviewsInPlanLane, settleChildWork } from "#src/lib/sweep.js";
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
  return { starts, phases, deps, policy, start, settle };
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

const PLAN_ONLY_HEAD = [
  "diff --git a/plan/tasks.d/scope.yaml b/plan/tasks.d/scope.yaml",
  "--- a/plan/tasks.d/scope.yaml", "+++ b/plan/tasks.d/scope.yaml", "@@ -1 +1 @@", "-old", "+new",
].join("\n");

test("a mode-only code change keeps an emitter filing in the full review lane", async (t) => {
  resetPlanLaneHeadDiffs();
  t.after(resetPlanLaneHeadDiffs);
  const filing = { ...view(902337, true), planFilingSource: "emitter-ledger" as const };
  const diff = PLAN_ONLY_HEAD + "\ndiff --git a/src/lib/plan-scope.ts b/src/lib/plan-scope.ts\nold mode 100644\nnew mode 100755";
  await resolveUnreadPlanLanes([filing], { readPrHeadDiff: async () => diff }, DEFAULT_SWEEP_POLICY, NOW);
  assert.equal(reviewsInPlanLane(filing), false);
});

test("a transient read failure can be replaced by the exact filing classification", async (t) => {
  resetPlanLaneHeadDiffs();
  t.after(resetPlanLaneHeadDiffs);
  const filing = { ...view(902338, true), planFilingSource: "unreadable" as const };
  await resolveUnreadPlanLanes([filing], { readPrHeadDiff: async () => { throw new Error("fixture diff timeout"); } }, DEFAULT_SWEEP_POLICY, NOW);
  assert.equal(reviewsInPlanLane(filing), false);
  await resolveUnreadPlanLanes([filing], { readPrHeadDiff: async () => PLAN_ONLY_HEAD }, DEFAULT_SWEEP_POLICY, NOW);
  assert.equal(reviewsInPlanLane(filing), true);
});

test("a detached review’s exact plan classification replaces its provisional full-review charge", (t) => {
  resetPlanLaneHeadDiffs();
  const runId = "provisional-review-902339";
  const full = inFlightFullReviewCount();
  const plan = childWorkCount("review", "plan");
  const filing = { ...view(902339, true), planFilingSource: "unreadable" as const };
  let phase = "review:worktree";
  registerChildWork({
    runId, kind: "review", taskId: "PR-902339", prNumber: filing.prNumber, headSha: HEAD,
    reviewKey: "provisional-pr", planLane: false, readPhase: () => phase,
  });
  t.after(() => { settleChildWork(runId); resetPlanLaneHeadDiffs(); });
  assert.equal(inFlightFullReviewCount(), full + 1);
  phase = "review:plan-only:" + "e".repeat(40) + ":proofs";
  assert.equal(childWorkCount("review", "plan"), plan);
  assert.equal(inFlightFullReviewCount(), full + 1);
  phase = "review:plan-only:" + HEAD + ":proofs";
  assert.equal(childWorkCount("review", "plan"), plan + 1);
  assert.equal(inFlightFullReviewCount(), full);
  assert.equal(reviewsInPlanLane(filing), true);
  assert.equal(reviewsInPlanLane({ ...filing, headSha: "e".repeat(40) }), false);
});

test("an in-process filing releases its full charge when its own diff is classified", async (t) => {
  resetPlanLaneHeadDiffs();
  t.after(resetPlanLaneHeadDiffs);
  const pass = passFixture(t);
  const filing = { ...view(902341, true), planFilingSource: "unreadable" as const };
  const full = inFlightFullReviewCount();
  try {
    await pass.start(filing);
    assert.equal(inFlightFullReviewCount(), full + 1);
    const report = pass.phases.get(filing.prNumber);
    assert.ok(report);
    report("plan-only:" + "e".repeat(40) + ":proofs");
    assert.equal(inFlightFullReviewCount(), full + 1);
    report("plan-only:" + HEAD + ":proofs");
    assert.equal(inFlightFullReviewCount(), full);
    assert.equal(reviewsInPlanLane(filing), true);
  } finally {
    await pass.settle();
  }
});

test("a timed-out head diff read never registers an emitter filing as a full review", async (t) => {
  resetPlanLaneHeadDiffs();
  t.after(resetPlanLaneHeadDiffs);
  const ledger = writeLedger([], { scope: t });
  const filing = { ...view(902342, true), planFilingSource: "emitter-ledger" as const };
  const timedOut = { readPrHeadDiff: async () => { throw new Error("gh pr diff timed out after 60000ms and was killed"); } };
  await resolveUnreadPlanLanes([filing], { ...timedOut, ledgerPath: ledger.path, runId: "SWEEP-UNREAD" }, DEFAULT_SWEEP_POLICY, NOW);
  assert.equal(planLaneHeadDiffReading(filing), "unread");
  assert.equal(reviewsInPlanLane(filing), true);
  const rows = readFileSync(ledger.path, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(row => row.step === "sweep.plan_lane_diff_unread");
  assert.deepEqual(rows.map(row => [row.pr_number, row.head_sha, row.lane, row.reason]),
    [[902342, HEAD, "plan-review", "gh pr diff timed out after 60000ms and was killed"]]);
  // The pass that admits it charges no full review, and a later pass retries the read and takes its answer.
  const full = inFlightFullReviewCount();
  const pass = passFixture(t);
  try {
    await pass.start(filing);
    assert.equal(inFlightFullReviewCount(), full);
  } finally {
    await pass.settle();
  }
  await resolveUnreadPlanLanes([filing], { readPrHeadDiff: async () => PLAN_ONLY_HEAD + "\n" +
    "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b" }, DEFAULT_SWEEP_POLICY, NOW);
  assert.equal(planLaneHeadDiffReading(filing), "code");
  assert.equal(reviewsInPlanLane(filing), false);
  // W1-T15331 invariant code-reviews-unchanged: with no positive filing receipt, an unread diff keeps the code lane.
  const unreceipted = { ...view(902343, false), planFilingSource: "unreadable" as const };
  await resolveUnreadPlanLanes([unreceipted], timedOut, DEFAULT_SWEEP_POLICY, NOW);
  assert.equal(planLaneHeadDiffReading(unreceipted), "unread");
  assert.equal(reviewsInPlanLane(unreceipted), false);
});

test("a source file renamed into plan/ carries its source path into the filing classification", () => {
  const files = [
    { filename: "plan/tasks.d/W1-T900332-plan-lane.yaml", status: "added" },
    { filename: "plan/notes/moved.ts", previous_filename: "src/lib/moved.ts", status: "renamed" },
  ];
  const read = hydratePlanFilingFiles("craigoley", "remudero", [{ number: 902344, headRefOid: HEAD }],
    () => files, createPlanFilingFileCache(), { missCap: 1 }).get(902344);
  assert.deepEqual(read, { state: "complete", cache: "miss",
    paths: ["plan/tasks.d/W1-T900332-plan-lane.yaml", "plan/notes/moved.ts", "src/lib/moved.ts"] });
  for (const entry of [null, { filename: "" }, { filename: "plan/x.md", previous_filename: 7 }]) {
    const bad = hydratePlanFilingFiles("craigoley", "remudero", [{ number: 902345, headRefOid: HEAD }],
      () => [entry], createPlanFilingFileCache(), { missCap: 1 }).get(902345);
    assert.deepEqual(bad, { state: "unreadable", reason: "malformed" });
  }
});
