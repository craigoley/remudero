// W1-T17941: OBSERVED 2026-12-22/23. #23219 and #23224 opened with their own task on hold, took a full review and waited as
// pending with nobody told; #23332 was reviewed five times on one head in nine hours while its hold was set.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { renderHeldTaskComment, resetTaskHolds, setHoldRetryView, taskHoldWait, taskHoldWatchFor, tellHeldTask, TASK_HOLD_COMMENT_STEP,
  TASK_HOLD_READING_REASON, TASK_HOLD_READ_WAIT_MS, TASK_HOLD_SET_REASON, type TaskHoldWatch } from "#src/lib/held-task-comment.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, resetEligibilityRefreshes, runSweep, runSweepLightPass, selectReviewAdmissions, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { taskHoldRefusal, type TaskHoldReading } from "#src/lib/task-dispatch-hold.js";
import { HOLD_PR as PR, HOLD_PR_URL as PR_URL, holdInstance } from "#test/helpers/review-head-hold-fixture.js";

const TASK = "W1-T17888", MINUTE = 60_000;
const HEAD_A = "a1".repeat(20), HEAD_B = "b2".repeat(20);
const HELD: TaskHoldReading = { outcome: "held", taskId: TASK }, CLEAR: TaskHoldReading = { outcome: "clear" };
const UNREAD: TaskHoldReading = { outcome: "unread", taskId: TASK, reason: "ops-unreadable" };

/** The issue-comments API of one pull request. */
function comments() {
  const rows: Array<{ id: number; body: string; user: { login: string } }> = [];
  const gh = async (args: string[]): Promise<string> => {
    const body = args.at(-1)!.replace(/^body=/, "");
    if (args.includes("POST")) rows.push({ id: rows.length + 1, body, user: { login: "remudero-fleet[bot]" } });
    else if (args.includes("PATCH")) rows.find((row) => args.some((arg) => arg.endsWith(`/comments/${row.id}`)))!.body = body;
    return JSON.stringify([rows]);
  };
  return { rows, gh };
}

/** One daemon over one open green pull request, on a clock the test moves. `reading` is what the task's record says now. */
function daemon(t: TestContext, pass: typeof runSweepLightPass | typeof runSweep = runSweepLightPass) {
  const { ledgerPath } = holdInstance(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const reset = () => { resetTaskHolds(); resetEligibilityRefreshes(); };
  reset();
  t.after(reset);
  const github = comments(), reviewed: string[] = [];
  const state = { reading: CLEAR as TaskHoldReading | Error | Promise<TaskHoldReading>, head: HEAD_A, reads: 0, tellFails: false, view: {} as Partial<OpenPrView> };
  const watch: TaskHoldWatch = {
    read: async () => { state.reads++; if (state.reading instanceof Error) throw state.reading; return state.reading; },
    tell: async (pr, task, now) => { if (state.tellFails) throw new Error("HTTP 502"); await tellHeldTask(pr, task, now, github.gh); },
  };
  const pr = (): OpenPrView => ({ prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: state.head, headRefName: `run-${TASK}-1797945166529`,
    reviewInputDigest: `v2:${state.head}`, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    isPlanFiling: false, priorReviewAttemptsForInput: 0, mergeState: "clean", lastActivityAt: new Date(start - MINUTE).toISOString(),
    createdAt: new Date(start - 60 * MINUTE).toISOString(), ...state.view });
  /** A pass saved as pending because the hold was set, as the review's publisher writes it, and the view it leaves. */
  const savePass = (reason: string) => {
    const run = `review-PR${PR}-${Date.now()}`, ts = new Date().toISOString();
    const row = { run_id: run, task_id: TASK, pr_url: PR_URL, head_sha: state.head, review_input_digest: `v2:${state.head}`, ts };
    appendLedger(ledgerPath, { ...row, step: "review.pending_posted", owner_pid: process.pid, owner_started_at: ts });
    appendLedger(ledgerPath, { ...row, step: "review.dispatch_hold_held", attempted_state: "success", reason, outcome: "pending" });
    appendLedger(ledgerPath, { ...row, step: "review.posted", state: "pending" });
    state.view = { reviewState: "pending", reviewPendingSince: ts, reviewPendingOwnerRunId: run, reviewPendingStatusRunId: run };
  };
  const passAt = async (minutes: number, taskHoldWatch: TaskHoldWatch | undefined = watch) => {
    t.mock.timers.setTime(start + minutes * MINUTE);
    const deps: SweepDeps = { ledgerPath, runId: "SWEEP-T17941", now: () => Date.now(), taskHoldWatch,
      log: (step, extra) => { appendLedger(ledgerPath, { run_id: "SWEEP-T17941", task_id: TASK, step, ...extra }); },
      arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {},
      postReview: async (view) => { reviewed.push(view.headSha); } };
    await pass([pr()], deps, DEFAULT_SWEEP_POLICY);
    for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  };
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step);
  return { state, reviewed, github, passAt, savePass, rows, pr, ledgerPath };
}

test("W1-T17941: a held task's pull request gets one comment per hold, not one per head", async (t) => {
  const d = daemon(t);
  d.state.reading = HELD;
  await d.passAt(0);
  await d.passAt(1);
  d.state.head = HEAD_B;
  await d.passAt(2);
  resetTaskHolds(); // A restarted daemon has read nothing yet.
  await d.passAt(3);
  assert.deepEqual(d.github.rows.map((row) => row.body), [renderHeldTaskComment(TASK, "held")]);
  assert.match(d.github.rows[0]!.body, new RegExp(`${TASK}, has \`dispatch_hold: true\`[\\s\\S]*remove the \`dispatch_hold\` line`));
  d.state.reading = CLEAR;
  await d.passAt(4);
  assert.deepEqual(d.github.rows.map((row) => row.body), [renderHeldTaskComment(TASK, "lifted")], "the comment stops saying it is held");
  d.state.reading = HELD;
  d.savePass(taskHoldRefusal(HELD)!);
  await d.passAt(5);
  assert.deepEqual(d.github.rows.map((row) => row.body), [renderHeldTaskComment(TASK, "lifted"), renderHeldTaskComment(TASK, "held")],
    "a hold that is set again is a new hold");
});

test("W1-T17941: the comment is found on GitHub when the ledger names none, and only the fleet's own counts", async () => {
  const { rows, gh } = comments();
  rows.push({ id: 90, body: renderHeldTaskComment(TASK, "held"), user: { login: "someone" } });
  await tellHeldTask({ prUrl: PR_URL }, TASK, "lifted", gh);
  assert.equal(rows.length, 1, "nothing of ours to close");
  await tellHeldTask({ prUrl: PR_URL }, TASK, "held", gh);
  await tellHeldTask({ prUrl: PR_URL }, TASK, "held", gh);
  assert.equal(rows.length, 2);
  await assert.rejects(tellHeldTask({ prUrl: "https://example.com/x" }, TASK, "held", gh), /not a GitHub pull request URL/);
});

for (const [name, pass] of [["light", runSweepLightPass], ["full", runSweep]] as const) {
  test(`W1-T17941: a held task's pull request is not reviewed until its hold is lifted (${name} pass)`, async (t) => {
    const d = daemon(t, pass as typeof runSweepLightPass);
    d.state.reading = HELD;
    for (const minute of [0, 1, 90, 180]) await d.passAt(minute);
    assert.deepEqual(d.reviewed, []);
    assert.equal(taskHoldWait(d.pr()), TASK_HOLD_SET_REASON);
    assert.equal(d.rows("sweep.disposed").at(-1)?.stand_down_reason, TASK_HOLD_SET_REASON, "the disposition names the hold");
    d.state.reading = CLEAR;
    await d.passAt(181);
    assert.deepEqual(d.reviewed, [HEAD_A], "THE CLAIM: the first pass after the hold is lifted reviews the head");
  });
}

// wild-trails #312, 2026-12-25: it was read as held, then became the pull request that removes the hold. It had no review 38 minutes
// later, because its hold was no longer read and the stored reading stood until a restart.
for (const [name, view] of [["names no task any more", { taskId: undefined }], ["changes only plan records", { isPlanFiling: true }]] as const) {
  test(`a pull request read as held is reviewed once it ${name}`, async (t) => {
    const d = daemon(t);
    d.state.reading = HELD;
    await d.passAt(0);
    await d.passAt(1);
    assert.deepEqual(d.reviewed, [], "its task is on hold");
    d.state.view = view;
    await d.passAt(2);
    assert.equal(taskHoldWait(d.pr()), undefined);
    assert.deepEqual(d.reviewed, [HEAD_A]);
  });
}

test("W1-T17941: a first reading that never settles holds its head's review for five minutes at most", async (t) => {
  const d = daemon(t);
  d.state.reading = new Promise(() => {});
  await d.passAt(0);
  assert.equal(taskHoldWait(d.pr()), TASK_HOLD_READING_REASON);
  await d.passAt(TASK_HOLD_READ_WAIT_MS / MINUTE);
  assert.deepEqual(d.reviewed, [HEAD_A]);
});

test("W1-T17941: a clear hold is read once per head, and one that was set is read on each pass", async (t) => {
  const d = daemon(t);
  d.state.view = { reviewState: "pending", reviewPendingSince: new Date().toISOString() };
  for (const minute of [0, 1, 2]) await d.passAt(minute);
  assert.equal(d.state.reads, 1);
  d.state.head = HEAD_B;
  d.state.reading = HELD;
  for (const minute of [3, 4, 5]) await d.passAt(minute);
  assert.equal(d.state.reads, 4);
});

test("W1-T17941: a pass held on a set hold is released on the next pass after the hold is lifted", async (t) => {
  const d = daemon(t);
  await d.passAt(0, undefined);
  d.reviewed.length = 0;
  d.savePass(taskHoldRefusal(HELD)!);
  d.state.reading = HELD;
  // #23332: the finished run had been silent for 93 minutes, and its claim was freed for a sixth review.
  for (const minute of [1, 95, 300]) await d.passAt(minute);
  assert.deepEqual(d.reviewed, [], "silence frees no claim while the hold is set");
  d.state.reading = CLEAR;
  await d.passAt(301);
  assert.deepEqual(d.reviewed, [HEAD_A]);
  assert.equal(d.rows("sweep.disposed").at(-1)?.owner_gone_cause, "hold-lifted");
  const newer = { ...d.pr(), reviewPendingStatusRunId: "review-PR-newer" };
  assert.equal(setHoldRetryView(newer, readLedgerLines(d.ledgerPath)), newer, "a review that has claimed the head since keeps it");
});

test("W1-T17941: a hold that cannot be read posts no comment and changes no refusal", async (t) => {
  const d = daemon(t);
  d.state.reading = new Error("read ECONNRESET");
  await d.passAt(0);
  assert.deepEqual([d.reviewed, d.github.rows], [[HEAD_A], []], "the head is admitted as before, and nobody is told anything");
  assert.equal(taskHoldRefusal(UNREAD), `held: ${TASK}'s dispatch_hold is unreadable (ops-unreadable)`, "the publisher still holds it");
  d.savePass(taskHoldRefusal(UNREAD)!);
  const saved = d.pr();
  assert.equal(setHoldRetryView(saved, readLedgerLines(d.ledgerPath)), saved, "an unread hold's saved pass keeps its own retry");
  d.state.head = HEAD_B;
  d.state.view = {};
  d.state.reading = HELD;
  await d.passAt(1);
  d.state.reading = UNREAD;
  await d.passAt(2);
  assert.equal(taskHoldWait(d.pr()), TASK_HOLD_SET_REASON, "a failed read is no evidence that a set hold was lifted");
});

test("W1-T17941: a comment that fails leaves the wait in place and is tried again", async (t) => {
  const d = daemon(t);
  d.state.reading = HELD;
  d.state.tellFails = true;
  await d.passAt(0);
  assert.deepEqual(d.reviewed, []);
  assert.deepEqual(d.rows(TASK_HOLD_COMMENT_STEP).map((row) => [row.state, row.reason]), [["failed", "HTTP 502"]]);
  d.state.tellFails = false;
  await d.passAt(1);
  assert.equal(d.github.rows.length, 1);
});

test("W1-T17941: the live watch judges the task the live pull request names, not the one its listed view named", async (t) => {
  const { root } = holdInstance(t);
  const asked: string[] = [];
  const paths: string[] = [];
  const row = async (path: string) => { paths.push(path); return { body: `text\n\nRemudero-Task: ${TASK}\n`, head: { ref: "run-W1-T1-1", sha: HEAD_A } }; };
  const config = { root } as Parameters<typeof taskHoldWatchFor>[0];
  const watch = taskHoldWatchFor(config, row, { readMainPlan: async () => ({ byId: new Map() }),
    lookup: async (id) => { asked.push(id); return { outcome: "found", task: { dispatch_hold: true } }; } });
  const view = { prUrl: PR_URL, prNumber: PR, headSha: HEAD_A, headRefName: "run-W1-T1-1", body: "Remudero-Task: W1-T2\n" } as OpenPrView;
  assert.deepEqual(await watch.read(view), HELD);
  assert.deepEqual(asked, [TASK]);
  assert.equal(paths.length, 1, "one read of the live pull request");
});

test("W1-T17941: a held task's pull request takes no review slot from the one behind it", async (t) => {
  const d = daemon(t);
  const other = "https://github.com/o/r/pull/77";
  const behind = { ...d.pr(), prNumber: 77, prUrl: other, taskId: "W1-T2", headSha: HEAD_B, reviewInputDigest: `v2:${HEAD_B}`,
    headRefName: "run-W1-T2-1", createdAt: new Date().toISOString() };
  const deps: SweepDeps = { ledgerPath: d.ledgerPath, runId: "SWEEP-T17941", now: () => Date.now(), log: () => {},
    taskHoldWatch: { read: async (pr) => pr.taskId === TASK ? HELD : CLEAR, tell: async () => {} },
    arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: async (view) => { d.reviewed.push(view.headSha); } };
  await runSweepLightPass([d.pr(), behind], deps, { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1 });
  for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  assert.deepEqual(d.reviewed, [HEAD_B]);
  const none = { delivered: new Set<string>(), refused: new Set<string>() };
  const waiting = { ...behind, prNumber: 78, prUrl: "https://github.com/o/r/pull/78" };
  const picked = selectReviewAdmissions([d.pr(), waiting], DEFAULT_SWEEP_POLICY, Date.now(), none, 1);
  assert.deepEqual(picked.spawning.map((pr) => pr.prNumber), [78], "with one slot, the older held head is not picked for it");
});
