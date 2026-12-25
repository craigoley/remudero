import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readLedgerLines } from "#src/lib/status.js";
import {
  DEFAULT_SWEEP_POLICY, registerChildWork, REVIEW_REQUEUED_STEP, runSweep, settleChildWork, withFullSweepRepairAdmission,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { spentRepairTurn } from "#test/helpers/spent-repair-turn.js";

function fixture(t: TestContext) {
  const now = Date.now();
  const verdictAt = new Date(now - 60_000).toISOString();
  const code = "c".repeat(40);
  const main = "e".repeat(40);
  const pr: OpenPrView = {
    prNumber: 95_049, taskId: "W1-T95049", prUrl: "https://github.com/craigoley/remudero/pull/95049",
    headSha: "a".repeat(40), reviewInputDigest: "v2:t17049", reviewState: "failure", checksState: "green",
    unmetCriteria: [{ claim: "the change works", proof: "grep: t in src/x.ts", met: false, reason: "not shown", proof_exec: "executed_fail" }], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: verdictAt,
  };
  const failed = {
    ts: verdictAt, run_id: "review-original", task_id: pr.taskId, step: "review.posted", state: "failure",
    pr_url: pr.prUrl, head_sha: pr.headSha, review_input_digest: pr.reviewInputDigest, reviewer_code_sha: code,
  };
  const { path: ledgerPath } = writeLedger([failed, spentRepairTurn({ ...failed, task_id: "W1-T95049" }, pr.prNumber)], { scope: t });
  const effects: string[] = [];
  let status: string = pr.reviewState;
  const deps: SweepDeps = {
    runId: "SWEEP-T17049", ledgerPath, now: () => now, actionable: () => true, readActiveWorkerCount: () => 0,
    arm: () => assert.fail("attempted to arm on the stale verdict"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    reviewerCodeAdvance: {
      judge: async () => ({ status: "stale", codeSha: code, originMainSha: main, changedPaths: ["package.json"] }),
      postPending: async (target) => { status = "pending"; effects.push(`pending ${target.headSha}`); return { posted: true }; },
    },
    postReview: (target, mode) => { effects.push(`${mode?.kind} ${target.headSha}`); },
  };
  const policy = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };
  const run = (over: Partial<SweepDeps> = {}) => runSweep([pr], withFullSweepRepairAdmission({ ...deps, ...over }), policy);
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step);
  return { pr, deps, effects, run, rows, status: () => status };
}

/** No room for a review while another worker, whose end will free some, still runs (W1-T18794). */
const shortOnMemory: Partial<SweepDeps> = { readActiveWorkerCount: () => 1, reviewMemoryHigh: {
  read: () => ({ kind: "bounded", cgroupDir: "/fixture", currentMib: 10_000, workingSetMib: 10_000, highMib: 11_000 }),
  estimateMib: () => 1_500,
  residents: () => [],
} };

test("W1-T17049 criterion 1: a requeue whose review is withheld by a yield posts no pending", async (t) => {
  await t.test("width", async (t) => {
    const f = fixture(t);
    const runId = "work-review-t17049-other-head";
    registerChildWork({ runId, kind: "review", taskId: "PR-95050", prNumber: 95_050, headSha: "b".repeat(40) });
    t.after(() => settleChildWork(runId));
    const summary = await f.run();
    assert.equal(f.rows("sweep.disposed").at(-1)?.disposition, "wait");
    assert.match(String(f.rows("sweep.disposed").at(-1)?.stand_down_reason), /semantic post-review admission bound 0/);
    assert.equal(summary.actions[0]?.acted, false);
    assert.match(String(summary.actions[0]?.reason), /semantic post-review admission bound 0/);
    assert.deepEqual(f.rows("sweep.review_admitted"), []);
    assert.deepEqual(f.effects, []);
    assert.equal(f.status(), "failure");
  });

  await t.test("memory", async (t) => {
    const f = fixture(t);
    const summary = await f.run(shortOnMemory);
    assert.equal(f.rows("sweep.disposed").at(-1)?.disposition, "wait");
    assert.match(String(f.rows("sweep.disposed").at(-1)?.stand_down_reason), /memory\.high headroom/);
    assert.equal(summary.actions[0]?.acted, false);
    assert.match(String(summary.actions[0]?.reason), /memory\.high headroom/);
    assert.deepEqual(f.rows("sweep.review_admitted"), []);
    assert.deepEqual(f.effects, []);
    assert.equal(f.status(), "failure");
  });
});

test("W1-T17049 criterion 2: an admitted requeue still posts one pending and admits one review", async (t) => {
  const f = fixture(t);
  await f.run({ actionable: (d) => d !== "post-review" });
  assert.deepEqual(f.effects, []);
  await f.run({ reviewerCodeAdvance: {
    ...f.deps.reviewerCodeAdvance!, mergeProbe: async () => ({ verdict: "conflict", paths: ["src/lib/sweep.ts"] }),
  } });
  assert.match(String(f.rows("sweep.disposed").at(-1)?.reason), /conflicts with origin\/main/);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.rows("sweep.review_admitted"), []);

  await f.run(shortOnMemory);
  assert.deepEqual(f.effects, []);
  await f.run();
  assert.deepEqual(f.effects, [`pending ${f.pr.headSha}`, `full-review ${f.pr.headSha}`]);
  assert.deepEqual(f.rows("sweep.review_admitted").map((row) => row.head_sha), [f.pr.headSha]);
  assert.equal(f.rows(REVIEW_REQUEUED_STEP).length, 1);
});
