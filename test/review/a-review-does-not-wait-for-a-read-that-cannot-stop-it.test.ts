/**
 * W1-T19025 — A REVIEW DOES NOT WAIT FOR A READ THAT CANNOT STOP IT.
 *
 * OBSERVED 2026-12-22..25 (core ledger): the refresh ask ruled "not due" 1,090 times and "refreshed" 10 times, and each ask held its
 * head's review until a later pass. The rule updates only a head next in line, so for the rest the answer was known beforehand. A new
 * head of a task last read as not on hold waited the same way for its hold to be read again.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { BeforeReviewRefresh } from "#src/lib/arm-auto-merge.js";
import { resetTaskHolds, type TaskHoldWatch } from "#src/lib/held-task-comment.js";
import { DEFAULT_SWEEP_POLICY, resetEligibilityRefreshes, runSweep, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import type { TaskHoldReading } from "#src/lib/task-dispatch-hold.js";
import { HOLD_PR as PR, HOLD_PR_URL as PR_URL, holdInstance } from "#test/helpers/review-head-hold-fixture.js";
import { appendLedger } from "#src/lib/ledger.js";

const MINUTE = 60_000;
const HEAD_A = "a1".repeat(20), HEAD_B = "b2".repeat(20);
const CLEAR: TaskHoldReading = { outcome: "clear" };
const NEVER = new Promise<never>(() => {});

/** One daemon over open green pull requests, on a clock the test moves; timers stay real. The first is the oldest. */
function daemon(t: TestContext, pass: typeof runSweepLightPass | typeof runSweep = runSweepLightPass) {
  const { ledgerPath } = holdInstance(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const reset = () => { resetTaskHolds(); resetEligibilityRefreshes(); };
  reset();
  t.after(reset);
  const reviewed: string[] = [];
  const view = (index: number, headSha: string): OpenPrView => ({ prNumber: PR + index, prUrl: PR_URL.replace(new RegExp(`${PR}$`), String(PR + index)),
    taskId: `W1-T${19025 + index}`, headSha, headRefName: `run-W1-T${19025 + index}-1798232984000`, reviewInputDigest: `v2:${headSha}`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, isPlanFiling: false,
    priorReviewAttemptsForInput: 0, mergeState: "clean", lastActivityAt: new Date(start - (90 - index) * MINUTE).toISOString(),
    createdAt: new Date(start - (90 - index) * MINUTE).toISOString() });
  const passAt = async (minutes: number, prs: OpenPrView[], over: Partial<SweepDeps>) => {
    t.mock.timers.setTime(start + minutes * MINUTE);
    await pass(prs, { ledgerPath, runId: "SWEEP-T19025", now: () => Date.now(), log: () => {}, arm: () => "armed", close: () => {},
      dispatchFix: () => {}, escalate: () => {}, postReview: async (pr) => { reviewed.push(pr.headSha); }, ...over } as SweepDeps,
      { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1 });
    for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  };
  return { ledgerPath, reviewed, view, passAt };
}

for (const [name, pass] of [["light", runSweepLightPass], ["full", runSweep]] as const) {
  test(`W1-T19025 criterion ${name === "light" ? 1 : 2}: a head that is not next in line is reviewed while its refresh ask still runs, in a ${name} pass`, async (t) => {
    const d = daemon(t, pass as typeof runSweepLightPass);
    const asked: Array<[string, boolean]> = [];
    await d.passAt(0, [d.view(0, HEAD_A), d.view(1, HEAD_B)], { refreshHeadAtEligibility: (pr, _lines, _released, next) => {
      asked.push([pr.headSha, next === true]);
      return NEVER;
    } });
    assert.deepEqual(asked, [[HEAD_A, true], [HEAD_B, false]], "both heads were asked about, and only the first is next in line");
    assert.deepEqual(d.reviewed, [HEAD_B], "THE CLAIM: the ask that can change nothing holds no review; the one that can still does");
  });
}

test("W1-T19025 criterion 3: a head an earlier update already replaced is not reviewed while its ask runs", async (t) => {
  const d = daemon(t);
  const [first, second] = [d.view(0, HEAD_A), d.view(1, HEAD_B)];
  appendLedger(d.ledgerPath, { run_id: "SWEEP-T19025", task_id: second.taskId!, step: "automerge.direct_merge_updated", pr_url: second.prUrl,
    prior_head_sha: HEAD_B, reason: "main_changed_own_files", own_files_cause: "overlap" });
  let rule!: (ruling: BeforeReviewRefresh) => void;
  const ask: SweepDeps["refreshHeadAtEligibility"] = (pr) => pr.headSha === HEAD_A ? NEVER : new Promise((resolve) => { rule = resolve; });
  await d.passAt(0, [first, second], { refreshHeadAtEligibility: ask });
  assert.deepEqual(d.reviewed, [], "its new head is on the way");
  rule({ outcome: "refreshed", updated: false, cause: "overlap", files: [] });
  await d.passAt(1, [first, second], { refreshHeadAtEligibility: ask });
  assert.deepEqual(d.reviewed, [], "and the ruling keeps it out");
});

/** A hold watch whose answer the test sets. */
function holds() {
  const state = { reading: CLEAR as TaskHoldReading | Promise<TaskHoldReading>, reads: 0 };
  const taskHoldWatch: TaskHoldWatch = { read: async () => { state.reads++; return state.reading; }, tell: async () => {} };
  return { state, taskHoldWatch };
}

test("W1-T19025 criterion 4: a new head of a task last read as not on hold is reviewed while its hold is read again", async (t) => {
  const d = daemon(t);
  const { state, taskHoldWatch } = holds();
  await d.passAt(0, [d.view(0, HEAD_A)], { taskHoldWatch });
  state.reading = NEVER;
  await d.passAt(1, [d.view(0, HEAD_B)], { taskHoldWatch });
  assert.equal(state.reads, 2, "the new head's hold is still read");
  assert.deepEqual(d.reviewed, [HEAD_A, HEAD_B], "THE CLAIM: the read in progress holds no review");
});

test("W1-T19025 criterion 5: a hold set since the last head still stops the review once it is read", async (t) => {
  const d = daemon(t);
  const { state, taskHoldWatch } = holds();
  const checking = { ...d.view(0, HEAD_A), checksState: "pending" as const };
  await d.passAt(0, [checking], { taskHoldWatch });
  assert.equal(state.reads, 1);
  state.reading = { outcome: "held", taskId: "W1-T19025" };
  await d.passAt(1, [d.view(0, HEAD_B)], { taskHoldWatch });
  assert.deepEqual(d.reviewed.filter((head) => head === HEAD_B), [], "the head of a held task takes no reviewer");
});

test("W1-T19025 criterion 6: a new head whose hold could not be read is read again by the next pass", async (t) => {
  const d = daemon(t);
  const { state, taskHoldWatch } = holds();
  const waiting = (head: string): OpenPrView => ({ ...d.view(0, head), reviewState: "pending", reviewPendingSince: new Date().toISOString() });
  await d.passAt(0, [waiting(HEAD_A)], { taskHoldWatch });
  state.reading = { outcome: "unread", taskId: "W1-T19025", reason: "ops-unreadable" };
  await d.passAt(1, [waiting(HEAD_B)], { taskHoldWatch });
  await d.passAt(2, [waiting(HEAD_B)], { taskHoldWatch });
  assert.equal(state.reads, 3, "an old clear answer does not end the reads of a head never read");
});
