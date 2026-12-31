import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const NOW = Date.UTC(2026, 11, 29);
const MERGE_ONLY = "recycle pause, and no review would end before the first run the wait waits for";
const RECYCLE_WAIT = "recycle pause, and the review would not end before the first run the wait waits for";
const REFUSED = "sweep.review_start_refused";

function pr(prNumber: number): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`,
    headSha: prNumber.toString(16).padStart(40, "0"),
    headRefName: `run-W1-T${prNumber}-1797216538303`, taskId: `W1-T${prNumber}`,
    reviewState: "none", checksState: "green", unmetCriteria: [],
    priorStrikes: 0, autoMergeArmed: false,
    createdAt: new Date(NOW - 3600_000).toISOString(), lastActivityAt: new Date(NOW - 60_000).toISOString(),
  };
}

function pausePass(restartAdmission: NonNullable<SweepDeps["restartAdmission"]>) {
  const rows: Record<string, unknown>[] = [];
  const started: number[] = [];
  const armed: number[] = [];
  const deps: SweepDeps = {
    runId: "DAEMON-1798502400000-1", ledgerPath: "/unused",
    now: () => NOW, readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    lightPassScope: "pause", restartAdmission, readActiveWorkerCount: () => 0,
    selectAdaptiveReviewWidth: () => 1,
    arm: (head) => { armed.push(head.prNumber); }, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: async (head) => { started.push(head.prNumber); },
  };
  return { deps, rows, started, armed };
}

test("W1-T19834: sweep.review_start_refused no longer recurs", async () => {
  const asked: string[] = [];
  const admission: NonNullable<SweepDeps["restartAdmission"]> = Object.assign(
    (kind: string, surface?: string) => {
      if (surface !== undefined) asked.push(kind);
      return false;
    },
    { recycleWait: true as const, heldBy: MERGE_ONLY },
  );
  const pass = pausePass(admission);
  const waiting = pr(198341);
  const ready: OpenPrView = { ...pr(198342), reviewState: "success", mergeState: "clean", changedFiles: ["src/lib/sweep.ts"] };
  const filing: OpenPrView = { ...pr(198343), isPlanFiling: true, planFilingSource: "github-files" };
  pass.rows.push({ step: "review.posted", ts: ready.lastActivityAt, task_id: ready.taskId, pr_url: ready.prUrl,
    head_sha: ready.headSha, state: "success", capped: false, plan_only: false });
  for (let i = 0; i < 2; i++) {
    await runSweepLightPass([waiting, ready, filing], pass.deps, DEFAULT_SWEEP_POLICY);
  }
  assert.deepEqual(asked, [], "a merge-only pass should make no review start attempt");
  assert.deepEqual(pass.started, []);
  assert.ok(pass.armed.includes(ready.prNumber), JSON.stringify(pass.rows.filter((row) =>
    row.step === "sweep.disposed" && row.pr_number === ready.prNumber)));
  assert.equal(pass.rows.some((row) => row.step === REFUSED), false);
  assert.ok(pass.rows.some((row) => row.step === "sweep.disposed" && row.pr_number === waiting.prNumber &&
    row.stand_down_reason === `not admitted this pass: ${MERGE_ONLY}`));
});

test("W1-T19834: the symptom is still recorded when its failure occurs", async () => {
  const pass = pausePass(Object.assign(() => false, { recycleWait: true as const, heldBy: MERGE_ONLY }));
  const waiting = pr(198344);
  await runSweepLightPass([waiting], pass.deps, DEFAULT_SWEEP_POLICY);

  let fits = true;
  pass.deps.restartAdmission = Object.assign(() => fits, { recycleWait: true as const, heldBy: RECYCLE_WAIT });
  pass.deps.guardEveryHeadAtAct = true;
  pass.deps.readLiveHeadSha = async (head) => {
    fits = false;
    return head.headSha;
  };
  await runSweepLightPass([waiting], pass.deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(pass.started, []);
  assert.deepEqual(pass.rows.filter((row) => row.step === REFUSED), [{
    run_id: pass.deps.runId, task_id: waiting.taskId, step: REFUSED, pr_number: waiting.prNumber,
    head_sha: waiting.headSha, picked_at: new Date(NOW).toISOString(),
    stand_down_reason: `not admitted this pass: ${RECYCLE_WAIT}`, started_since_pick: [],
  }]);
});
