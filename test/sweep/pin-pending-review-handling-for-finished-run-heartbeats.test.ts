// W1-T15624: a review saved as pending for a task hold is a deliberate hold. The run that saved it has finished, and a
// heartbeat it wrote must not free that claim for another review before the hold is lifted (#23332 was reviewed five times
// on one head in nine hours). These tests drive the production view (heartbeat read, hold read) and the sweep's admission.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { resetTaskHolds, type TaskHoldWatch } from "#src/lib/held-task-comment.js";
import { appendLedger } from "#src/lib/ledger.js";
import { REVIEW_HEARTBEAT_STEP, REVIEWER_CHECKOUT_VANISHED_REASON } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, resetEligibilityRefreshes, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { taskHoldRefusal, type TaskHoldReading } from "#src/lib/task-dispatch-hold.js";
import { HOLD_PR as PR, HOLD_PR_URL as PR_URL, holdInstance } from "#test/helpers/review-head-hold-fixture.js";

const TASK = "W1-T17888", MINUTE = 60_000;
const HEAD = "c3".repeat(20);
const HELD: TaskHoldReading = { outcome: "held", taskId: TASK }, CLEAR: TaskHoldReading = { outcome: "clear" };

/** What a finished run's ledger rows say about its claim when the sweep reads its heartbeat. */
type Beat = "fresh" | "silent" | "vanished";

/** One daemon over one open green pull request whose review was saved as pending for a set hold, on a clock the test moves. */
function daemon(t: TestContext) {
  const { ledgerPath } = holdInstance(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const reset = () => { resetTaskHolds(); resetEligibilityRefreshes(); };
  reset();
  t.after(reset);
  const reviewed: string[] = [];
  const state = { reading: HELD as TaskHoldReading, view: {} as Partial<OpenPrView> };
  const watch: TaskHoldWatch = { read: async () => state.reading, tell: async () => {} };
  const pr = (): OpenPrView => ({ prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1797945166529`,
    reviewInputDigest: `v2:${HEAD}`, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    isPlanFiling: false, priorReviewAttemptsForInput: 0, mergeState: "clean", lastActivityAt: new Date(start - MINUTE).toISOString(),
    createdAt: new Date(start - 60 * MINUTE).toISOString(), ...state.view });
  const run = `review-PR${PR}-${start}`;
  const row = () => ({ run_id: run, task_id: TASK, pr_url: PR_URL, head_sha: HEAD, review_input_digest: `v2:${HEAD}`, ts: new Date().toISOString() });
  /** The finished run's pass, saved as pending because the hold was set, as the review's publisher writes it. */
  const savePass = () => {
    const at = row();
    appendLedger(ledgerPath, { ...at, step: "review.pending_posted", owner_pid: process.pid, owner_started_at: at.ts });
    appendLedger(ledgerPath, { ...at, step: "review.dispatch_hold_held", attempted_state: "success", reason: taskHoldRefusal(HELD)!, outcome: "pending" });
    appendLedger(ledgerPath, { ...at, step: "review.posted", state: "pending" });
    state.view = { reviewState: "pending", reviewPendingSince: at.ts, reviewPendingOwnerRunId: run, reviewPendingStatusRunId: run };
  };
  /** The heartbeat the finished run presents, as of the clock's now. */
  const presentBeat = (beat: Beat) => {
    if (beat === "vanished") appendLedger(ledgerPath, { ...row(), step: "review.stood_down", reason: REVIEWER_CHECKOUT_VANISHED_REASON });
    else appendLedger(ledgerPath, { ...row(), step: REVIEW_HEARTBEAT_STEP, pr_number: PR, phase: "judge" });
  };
  const passAt = async (minutes: number) => {
    t.mock.timers.setTime(start + minutes * MINUTE);
    const deps: SweepDeps = { ledgerPath, runId: "SWEEP-T15624", now: () => Date.now(), taskHoldWatch: watch,
      log: (step, extra) => { appendLedger(ledgerPath, { run_id: "SWEEP-T15624", task_id: TASK, step, ...extra }); },
      arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {},
      postReview: async (view) => { reviewed.push(view.headSha); } };
    await runSweepLightPass([pr()], deps, DEFAULT_SWEEP_POLICY);
    for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  };
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((r) => r.step === step);
  return { state, reviewed, passAt, savePass, presentBeat, rows, run };
}

test("W1-T15624 criterion 1: a fresh heartbeat from a finished run does not re-review a deliberately held pending review", async (t) => {
  const d = daemon(t);
  d.savePass();
  d.presentBeat("fresh");
  for (const minute of [1, 2, 3]) {
    d.presentBeat("fresh");
    await d.passAt(minute);
  }
  assert.deepEqual(d.reviewed, [], "a beat from the run that saved the pass is no reason to review the head again");
  assert.equal(d.rows("review.heartbeat").length, 4, "the heartbeats were in the ledger for the sweep to read");
});

test("W1-T15624 criterion 2: a held pending review remains held across finished-run heartbeats until its release condition", async (t) => {
  const d = daemon(t);
  d.savePass();
  let minute = 0;
  // Each heartbeat a finished run can present: one just written, one that has aged past the silence floor, and a checkout that vanished.
  for (const beat of ["fresh", "silent", "vanished"] as const) {
    d.presentBeat(beat);
    for (const wait of [1, 20, 100]) {
      minute += wait;
      await d.passAt(minute);
      assert.deepEqual(d.reviewed, [], `a ${beat} heartbeat admitted no review ${wait} minutes on, with the hold still set`);
    }
  }
  assert.equal(d.rows("review.heartbeat").length, 2, "the fresh and the aged beat were both in the ledger for the sweep to read");
});

test("W1-T15624 criterion 3: a released pending-review hold admits exactly one re-review despite a finished-run heartbeat", async (t) => {
  const d = daemon(t);
  d.savePass();
  d.presentBeat("fresh");
  await d.passAt(1);
  assert.deepEqual(d.reviewed, []);
  d.state.reading = CLEAR;
  d.presentBeat("fresh");
  await d.passAt(2);
  assert.deepEqual(d.reviewed, [HEAD], "the first pass after the release admits the one re-review, whatever the beat says");
  assert.equal(d.rows("sweep.disposed").at(-1)?.owner_gone_cause, "hold-lifted");
});
