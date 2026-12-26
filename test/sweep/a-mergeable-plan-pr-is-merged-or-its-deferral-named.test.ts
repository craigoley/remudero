import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  DEFAULT_SWEEP_POLICY, MERGEABLE_PLAN_PR_REASON, mergeStepReader, runSweepLightPass, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.now();
const DEFERRED = "sweep.plan_merge.deferred";
const at = (ago: number) => new Date(NOW - ago).toISOString();

function planPr(prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headSha: `head-${prNumber}`, headRefName: `run-unfiled-${prNumber}`, lastActivityAt: at(60_000),
    reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, mergeState: "clean", mergeableState: "clean", mergeable: true,
    isPlanFiling: true, changedFiles: [`plan/tasks.d/W1-T${prNumber}-task.yaml`], ...over,
  };
}

function heldRow(pr: OpenPrView, ago: number): Record<string, unknown> {
  return { ts: at(ago), run_id: "review", task_id: pr.taskId, step: "automerge.plan_pr_held",
    pr_number: pr.prNumber, pr_url: pr.prUrl, head_sha: pr.headSha,
    mergeable_state: "blocked", remedy: "retry-later" };
}

function fixture(prs: OpenPrView[], seed: Array<Record<string, unknown>> = []) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t14034-`));
  const rows: Array<Record<string, unknown>> = [...seed, ...prs.map(pr => ({
    ts: at(120_000), run_id: "review", task_id: pr.taskId, step: "review.posted",
    pr_url: pr.prUrl, head_sha: pr.headSha, state: "success", capped: false, plan_only: pr.isPlanFiling,
  }))];
  const attempts: number[] = [];
  const deps: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "T14034", now: () => NOW,
    readLedger: () => rows, readLedgerUnion: () => ({ complete: true, lines: rows }),
    appendLine: (_path, row) => { rows.push({ ts: new Date().toISOString(), ...row }); },
    log: (step, extra) => { rows.push({ ts: new Date().toISOString(), step, ...extra }); },
    actionable: d => d === "mergeable",
    arm: pr => { attempts.push(pr.prNumber); return "direct-merged"; },
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => assert.fail("unexpected escalation"), postReview: () => assert.fail("unexpected review"),
    readMainTip: async () => "main", readLiveStateAtAct: pr => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
    readActionsStatusSummary: async () => ({ components: [], incidents: [] }),
    readBranchProtectionStrict: async () => false,
  };
  const deferred = (pr: OpenPrView) => rows.filter(row =>
    row.step === DEFERRED && row.pr_number === pr.prNumber && row.head_sha === pr.headSha);
  const disposed = (pr: OpenPrView) => rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === pr.prNumber);
  return { deps, rows, attempts, deferred, disposed, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("W1-T14034 criterion 1: a second mergeable plan PR names why this pass did not select it", async () => {
  const first = planPr(1403401), second = planPr(1403402);
  const f = fixture([second, first]);
  try {
    await runSweepLightPass([second, first], f.deps);
    assert.deepEqual(f.attempts, [first.prNumber]);
    assert.equal(f.disposed(second)?.disposition, "mergeable");
    assert.equal(f.disposed(second)?.reason, MERGEABLE_PLAN_PR_REASON);
    assert.equal(f.deferred(first).length, 0);
    assert.equal(f.deferred(second).length, 1);
    const row = f.deferred(second)[0]!;
    assert.match(String(row.reason), /not selected this pass/);
    assert.match(String(row.reason), /one never-held plan PR/);
    assert.equal(row.run_id, "T14034");
    assert.equal(row.task_id, second.taskId);
    assert.equal(row.pass_id, f.rows.find(row => row.step === "sweep.pass")?.pass_id);
    assert.equal(typeof row.pass_id, "string");
  } finally { f.cleanup(); }
});

test("W1-T14034 criterion 2: unread mergeability is named and the next clean pass merges it", async () => {
  const first = planPr(1403411);
  const unread = planPr(1403412, { mergeState: undefined, mergeableState: "unknown", mergeable: undefined });
  const f = fixture([first, unread]);
  try {
    await runSweepLightPass([first, unread], f.deps);
    assert.deepEqual(f.attempts, [first.prNumber]);
    assert.equal(f.disposed(unread)?.reason, MERGEABLE_PLAN_PR_REASON);
    assert.equal(f.deferred(unread).length, 1);
    assert.match(String(f.deferred(unread)[0]!.reason), /mergeability unread/);
    await runSweepLightPass([planPr(unread.prNumber)], f.deps);
    assert.deepEqual(f.attempts, [first.prNumber, unread.prNumber]);
    assert.equal(f.disposed(unread)?.arm_attempted, true);
    assert.equal(f.disposed(unread)?.arm_outcome, "direct-merged");
    assert.equal(f.deferred(unread).length, 1, "a later successful pass adds no deferral");
  } finally { f.cleanup(); }
});

test("W1-T14034 criterion 3: the single claim keeps held order and the one never-held merge budget", async () => {
  const oldest = planPr(1403422), newer = planPr(1403421), waiting = planPr(1403423);
  const f = fixture([waiting, newer, oldest], [heldRow(oldest, 600_000), heldRow(newer, 300_000)]);
  try {
    await runSweepLightPass([waiting, newer, oldest], f.deps);
    assert.deepEqual(f.attempts, [oldest.prNumber, newer.prNumber]);
    assert.equal(f.deferred(oldest).length, 0);
    assert.equal(f.deferred(newer).length, 0);
    assert.equal(f.deferred(waiting).length, 1);
    assert.match(String(f.deferred(waiting)[0]!.reason), /not selected this pass/);
  } finally { f.cleanup(); }
});

test("a measured budget spent before the next plan merge names its stop", async () => {
  const first = planPr(1403431), second = planPr(1403432);
  const seed: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 4; i++) {
    seed.push({ ts: at(3_600_000 - i), step: "sweep.pass", pass_id: `prior-${i}`, light_pass_scope: "idle" });
    seed.push({ ts: at(3_600_000 - i), step: "sweep.summary", pass_id: `prior-${i}`, light_pass_scope: "idle", elapsed_ms: 0 });
  }
  const f = fixture([first, second], seed);
  f.deps.arm = async pr => {
    f.attempts.push(pr.prNumber);
    await new Promise(resolve => setTimeout(resolve, 10));
    return "direct-merged" as const;
  };
  try {
    await runSweepLightPass([second, first], f.deps);
    assert.deepEqual(f.attempts, [first.prNumber]);
    assert.equal(f.deferred(second).length, 1);
    assert.match(String(f.deferred(second)[0]!.reason), /measured interval budget 1ms spent/);
    assert.equal(f.deferred(second)[0]!.reason, f.disposed(second)?.stand_down_reason);
  } finally { f.cleanup(); }
});

test("another pass holding the plan claim is named without releasing that claim", async () => {
  const owner = planPr(1403441), waiting = planPr(1403442);
  const f = fixture([owner, waiting]);
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  f.deps.arm = async pr => { f.attempts.push(pr.prNumber); started(); await gate; return "direct-merged" as const; };
  const ownerPass = runSweepLightPass([owner], f.deps);
  try {
    await entered;
    await runSweepLightPass([waiting], f.deps);
    assert.deepEqual(f.attempts, [owner.prNumber]);
    assert.equal(f.deferred(waiting).length, 1);
    assert.match(String(f.deferred(waiting)[0]!.reason), /claim held by another owner/);
    assert.equal(f.deferred(owner).length, 0);
  } finally { release(); await ownerPass; f.cleanup(); }
});

test("a dry run writes no plan deferrals and a code PR gets no plan deferral", async () => {
  const first = planPr(1403451), second = planPr(1403452), code = planPr(1403453, { isPlanFiling: false });
  const f = fixture([first, second, code]);
  try {
    await runSweepLightPass([first, second], { ...f.deps, dryRun: true });
    assert.equal(f.rows.filter(row => row.step === DEFERRED).length, 0);
    await runSweepLightPass([code], { ...f.deps, actionable: () => false });
    assert.equal(f.deferred(code).length, 0);
  } finally { f.cleanup(); }
});

test("a selected plan PR keeps its guard reason and a thrown merge still counts as an attempt", async () => {
  const held = planPr(1403461, { mergeState: undefined, mergeableState: "unknown", mergeable: undefined });
  const tried = planPr(1403462);
  const f = fixture([held, tried], [{ ts: at(60_000), run_id: "judge", task_id: held.taskId,
    step: "risk_judge.escalated", pr_number: held.prNumber, head_sha: held.headSha,
    issue_url: "https://github.com/o/r/issues/1" }]);
  try {
    await runSweepLightPass([held], f.deps);
    assert.deepEqual(f.attempts, []);
    assert.equal(f.deferred(held).length, 1);
    assert.match(String(f.deferred(held)[0]!.reason), /mergeability unread.*risk judge escalated this head/);
    assert.ok(String(f.deferred(held)[0]!.reason).includes(String(f.disposed(held)?.stand_down_reason)));
    f.deps.arm = pr => { f.attempts.push(pr.prNumber); throw new Error("merge transport unavailable"); };
    await runSweepLightPass([tried], f.deps);
    assert.deepEqual(f.attempts, [tried.prNumber]);
    assert.match(String(f.disposed(tried)?.action_error), /merge transport unavailable/);
    assert.equal(f.deferred(tried).length, 0, "a failed call is an attempt, so it is never logged as deferred");
  } finally { f.cleanup(); }
});

/** #23825, 2026-12-24: the verdict's row was written 49 s before GitHub dated its status. */
function statusAfterRow(prNumber: number, over: Partial<OpenPrView> = {}): { pr: OpenPrView; posted: Record<string, unknown> } {
  const pr = planPr(prNumber, { reviewInputDigest: "v2:judged", priorReviewAttemptsForInput: 1,
    reviewInputLastAttemptAt: at(120_000), reviewVerdictPostedAt: at(71_000), ...over });
  return { pr, posted: { ts: at(120_000), run_id: "review", task_id: pr.taskId, step: "review.posted", pr_number: prNumber,
    pr_url: pr.prUrl, head_sha: pr.headSha, state: "success", capped: false, plan_only: pr.isPlanFiling,
    review_input_digest: "v2:judged", decision_verdict: { state: "success", cannotEvaluate: false, criteria: [] } } };
}

test("W1-T18776 criterion 1: a plan PR whose status is dated after its recorded pass gets its merge turn", async () => {
  const { pr, posted } = statusAfterRow(1877601);
  const f = fixture([pr], [posted]);
  try {
    await runSweepLightPass([pr], f.deps);
    assert.deepEqual(f.attempts, [pr.prNumber]);
    assert.equal(f.disposed(pr)?.arm_outcome, "direct-merged");
    assert.equal(f.deferred(pr).length, 0);
  } finally { f.cleanup(); }
});

test("W1-T18776 criterion 2: a code PR whose status is dated after its recorded pass reaches the merge step", () => {
  const { pr, posted } = statusAfterRow(1877602, { isPlanFiling: false, changedFiles: ["src/a.ts"] });
  const reaches = (...rows: Array<Record<string, unknown>>) => mergeStepReader(rows, DEFAULT_SWEEP_POLICY, NOW)(pr);
  assert.equal(reaches(posted), true);
  assert.equal(reaches(posted, { ...posted, ts: at(90_000), state: "failure", decision_verdict: { state: "failure", criteria: [] } }), false,
    "a later failure for the same input is no pass");
});

test("W1-T18776 criterion 3: a success with no verdict recorded for this input is not selected for a merge", async () => {
  const { pr, posted } = statusAfterRow(1877603);
  const otherInput = { ...posted, review_input_digest: "v2:other" };
  const f = fixture([], [otherInput]);
  try {
    await runSweepLightPass([pr], f.deps);
    assert.deepEqual(f.attempts, []);
    assert.equal(f.disposed(pr)?.disposition, "post-review");
  } finally { f.cleanup(); }
  assert.equal(mergeStepReader([otherInput], DEFAULT_SWEEP_POLICY, NOW)({ ...pr, isPlanFiling: false, changedFiles: ["src/a.ts"] }), false);
});

test("W1-T18798 criterion 1: a plan PR whose listed attempt count predates its recorded pass gets its merge turn", async () => {
  // #23844, 2026-12-24 23:08Z: passed at 23:06:35Z from outside the fleet, while the list in use still counted no review of it.
  const { pr, posted } = statusAfterRow(1879801, { priorReviewAttemptsForInput: 0, reviewInputLastAttemptAt: undefined, reviewVerdictPostedAt: at(120_000) });
  const f = fixture([pr], [posted]);
  try {
    await runSweepLightPass([pr], f.deps);
    assert.deepEqual(f.attempts, [pr.prNumber]);
    assert.equal(f.deferred(pr).length, 0);
  } finally { f.cleanup(); }
});

test("invariant:no-pass-no-turn: a plan PR with no recorded pass, or a recorded failure, gets no merge turn", async () => {
  for (const [n, row] of [[1879802, undefined], [1879803, { state: "failure" }]] as const) {
    const { pr, posted } = statusAfterRow(n, { priorReviewAttemptsForInput: 0, reviewInputLastAttemptAt: undefined, reviewVerdictPostedAt: at(120_000) });
    const f = fixture([pr], row === undefined ? [] : [{ ...posted, ...row }]);
    try {
      await runSweepLightPass([pr], f.deps);
      assert.deepEqual(f.attempts, []);
    } finally { f.cleanup(); }
  }
});
