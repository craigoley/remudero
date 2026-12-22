// OBSERVED 2026-12-22: #23126, #23182 and #23174 each passed review, met one failed read of their task's dispatch_hold, and
// stayed pending for hours. The run that held the pass was over, but its claim still refused every re-run.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, UNREAD_HOLD_RETRY_MAX_MS, UNREAD_HOLD_RETRY_MS, unreadHoldRetryView, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { readPullRequestNamedTaskHold } from "#src/lib/task-dispatch-hold.js";

const TASK = "W1-T17813";
const PR_URL = "https://github.com/acme/remudero/pull/23174";
const UNREAD = `held: ${TASK}'s dispatch_hold is unreadable (ops-unreadable)`;
const MINUTE = 60_000;

function holdSources(answers: string[], paused: string[] = []) {
  return {
    stateDir: "/nonexistent/state",
    readMainPlan: async () => ({ byId: new Map<string, { dispatch_hold?: boolean }>() }),
    pause: async () => { paused.push("pause"); },
    lookup: async () => {
      const next = answers.shift();
      if (next === "unread") return { outcome: "unreadable" as const, reason: "ops-unreadable" };
      return { outcome: "found" as const, task: next === "held" ? { dispatch_hold: true } : {} };
    },
  };
}
const pullRow = async () => ({ body: `Remudero-Task: ${TASK}\n`, head: { ref: `run-${TASK}-1`, sha: "a" } });
const notAFiling = () => false;

test("W1-T17940: a hold that could not be read is read once more before a pass is held", async () => {
  const paused: string[] = [];
  const cleared = await readPullRequestNamedTaskHold(PR_URL, holdSources(["unread", "clear"], paused), pullRow, notAFiling);
  assert.deepEqual(cleared.reading, { outcome: "clear" });
  assert.deepEqual(paused, ["pause"], "the second read waits first");
  let reads = 0;
  const droppedSocket = async () => {
    if (reads++ === 0) throw new Error("UND_ERR_SOCKET other side closed");
    return pullRow();
  };
  const socket = await readPullRequestNamedTaskHold(PR_URL, holdSources(["clear"]), droppedSocket, notAFiling);
  assert.deepEqual(socket.reading, { outcome: "clear" });
});

test("W1-T17940: a hold unread twice still holds, and a hold that is set is read once", async () => {
  const unread = await readPullRequestNamedTaskHold(PR_URL, holdSources(["unread", "unread", "clear"]), pullRow, notAFiling);
  assert.equal(unread.reading.outcome, "unread", "two failed reads hold the pass");
  const late = await readPullRequestNamedTaskHold(PR_URL, holdSources(["unread", "held"]), pullRow, notAFiling);
  assert.deepEqual(late.reading, { outcome: "held", taskId: TASK });
  const paused: string[] = [];
  const held = await readPullRequestNamedTaskHold(PR_URL, holdSources(["held"], paused), pullRow, notAFiling);
  assert.deepEqual(held.reading, { outcome: "held", taskId: TASK });
  assert.deepEqual(paused, []);
});

/** A head whose passes were held at `heldAgo` minutes, oldest first, as the review's publisher writes them. */
function heldHead(t: TestContext, reason: string, heldAgo: number[]) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-unread-hold-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const ledgerPath = join(dir, "ledger.ndjson");
  const at = (minutes: number) => new Date(now - minutes * MINUTE).toISOString();
  const common = { task_id: TASK, pr_url: PR_URL, head_sha: "held-head", review_input_digest: "held-input" };
  let run = "";
  for (const minutes of heldAgo) {
    run = `review-PR23174-${minutes}`;
    appendLedger(ledgerPath, { ...common, run_id: run, step: "review.pending_posted", owner_pid: process.pid,
      owner_started_at: at(minutes + 20), ts: at(minutes + 20) });
    appendLedger(ledgerPath, { ...common, run_id: run, step: "review.dispatch_hold_held", attempted_state: "success", reason,
      outcome: "pending", ts: at(minutes) });
    appendLedger(ledgerPath, { ...common, run_id: run, step: "review.posted", state: "pending", ts: at(minutes) });
  }
  const pr: OpenPrView = {
    prNumber: 23174, prUrl: PR_URL, taskId: TASK, headSha: "held-head", reviewInputDigest: "held-input", reviewState: "pending",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: at(heldAgo.at(-1)!),
    reviewPendingSince: at(heldAgo.at(-1)!), reviewPendingOwnerRunId: run, reviewPendingStatusRunId: run,
  };
  const reviewed: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-unread-hold", now: () => now,
    arm: () => assert.fail("a held pass cannot arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: (candidate) => { reviewed.push(candidate.prNumber); },
    reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
  };
  const sweep = async () => {
    await runSweep([pr], deps, DEFAULT_SWEEP_POLICY);
    return { reviewed, row: readLedgerLines(ledgerPath).findLast((row) => row.step === "sweep.disposed") };
  };
  return { pr, now, lines: () => readLedgerLines(ledgerPath), sweep };
}

test("W1-T17940: a pass held on an unread hold is reviewed again after a wait", async (t) => {
  const due = await heldHead(t, UNREAD, [11]).sweep();
  assert.deepEqual(due.reviewed, [23174], JSON.stringify(due.row));
  assert.equal(due.row?.owner_gone_cause, "hold-unread");
  const old = await heldHead(t, UNREAD, [180]).sweep();
  assert.deepEqual(old.reviewed, [23174], "an old hold is not refused by its finished run's claim");
});

test("W1-T17940: an unread hold waits between tries, and a hold that is set is not retried", async (t) => {
  assert.deepEqual((await heldHead(t, UNREAD, [9]).sweep()).reviewed, [], "too soon after the first try");
  assert.deepEqual((await heldHead(t, UNREAD, [40, 11]).sweep()).reviewed, [], "the wait doubles after a second held pass");
  assert.deepEqual((await heldHead(t, UNREAD, [45, 21]).sweep()).reviewed, [23174]);
  assert.deepEqual((await heldHead(t, `held: ${TASK} carries dispatch_hold`, [29]).sweep()).reviewed, []);
  const many = heldHead(t, UNREAD, [900, 800, 700, 600, 500, 61]);
  assert.equal(unreadHoldRetryView(many.pr, many.lines(), many.now).reviewPendingOwnerGone, "hold-unread");
  assert.equal(UNREAD_HOLD_RETRY_MAX_MS / UNREAD_HOLD_RETRY_MS, 6, "the wait stops growing at an hour");
  // A review that has claimed the head since owns it.
  const claimed = [...many.lines(), { step: "review.pending_posted", run_id: "newer", task_id: TASK, pr_url: PR_URL, head_sha: "held-head" }];
  assert.equal(unreadHoldRetryView(many.pr, claimed, many.now), many.pr);
});
