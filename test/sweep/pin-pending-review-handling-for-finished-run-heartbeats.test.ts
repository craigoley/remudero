// W1-T15624: a review saved as pending for a task hold is a deliberate hold. The run that saved it has finished, and a
// heartbeat it left must not free that claim for another review before the hold is lifted (#23332 was reviewed five times
// on one head in nine hours). Every view here is built by the production producer (`buildOpenPrViewsAsync`) from GitHub's
// pending status and the ledger's rows, then swept by `runSweep` with the hold read through the production hold watch.
import assert from "node:assert/strict";
import { hostname } from "node:os";
import { test, type TestContext } from "node:test";
import { resetTaskHolds, type TaskHoldWatch } from "#src/lib/held-task-comment.js";
import { appendLedger } from "#src/lib/ledger.js";
import { REVIEW_CONTEXT, REVIEW_ENGINE_REVISION, REVIEW_HEARTBEAT_STEP, REVIEWER_CHECKOUT_VANISHED_REASON, reviewInputDigest } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, resetEligibilityRefreshes, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { taskHoldRefusal, type TaskHoldReading } from "#src/lib/task-dispatch-hold.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const PR_NUMBER = 23332;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const HEAD = "5d1c0a7e9b3f4a6c8e2d1b0f9a8c7e6d5b4a3f21";
const TASK = "W1-T17888";
const BODY = `Remudero-Task: ${TASK}`;
const FINISHED_RUN = `review-PR${PR_NUMBER}-1797945166529`;
const DIGEST = reviewInputDigest(HEAD, BODY);
const HELD: TaskHoldReading = { outcome: "held", taskId: TASK }, CLEAR: TaskHoldReading = { outcome: "clear" };

/** The heartbeat the finished run leaves: just written, aged past the measured silence bound, or its checkout reported gone. */
type Beat = "fresh" | "silent" | "vanished";
/** What the owner assessment reads of the finished run's process: still there (a recycled pid) or gone. */
type Owner = "active" | "dead";

const stamped = (minutes: number) => ({ ts: ago(minutes), host: hostname(), actor_pid: process.pid });
const ofRun = (runId: string, headSha: string, prUrl: string) => ({ run_id: runId, task_id: TASK, head_sha: headSha, pr_url: prUrl,
  review_input_digest: reviewInputDigest(headSha, BODY) });
const beatRow = (runId: string, headSha: string, prNumber: number, minutes: number, phase: string): Record<string, unknown> =>
  ({ ...stamped(minutes), ...ofRun(runId, headSha, PR_URL), step: REVIEW_HEARTBEAT_STEP, lane: "review", pr_number: prNumber, phase });

/** `count` reviews at other heads that beat every 2 minutes and settled: the history the silence bound is measured from. */
function completedReviews(count: number): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < count; r++) {
    const runId = `review-PR${20000 + r}-${1796900000000 + r}`, head = `${String(r).padStart(2, "0")}${"e".repeat(38)}`;
    const prUrl = `https://github.com/craigoley/remudero/pull/${20000 + r}`, start = 400 - r * 25;
    ["claimed", "classified", "proofs", "judge"].forEach((phase, i) => rows.push({ ...beatRow(runId, head, 20000 + r, start - i * 2, phase), pr_url: prUrl }));
    rows.push({ ...stamped(start - 8), ...ofRun(runId, head, prUrl), step: "review.posted", context: REVIEW_CONTEXT, state: "success", evidence: "executed" });
  }
  return rows;
}

/** The ledger of a pull request whose review run saved its pass as pending for a set hold 20 minutes ago, then left `beat`. */
function heldPassLedger(t: TestContext, beat: Beat): string {
  const claim = { ...stamped(20), ...ofRun(FINISHED_RUN, HEAD, PR_URL), review_engine_revision: REVIEW_ENGINE_REVISION };
  const rows: Record<string, unknown>[] = [...completedReviews(12),
    { ...claim, step: "review.pending_posted", owner_pid: process.pid, owner_started_at: ago(20), head_hold: true },
    beatRow(FINISHED_RUN, HEAD, PR_NUMBER, 20, "claimed"), beatRow(FINISHED_RUN, HEAD, PR_NUMBER, 19, "proofs"),
    { ...stamped(18.5), ...ofRun(FINISHED_RUN, HEAD, PR_URL), step: "review.dispatch_hold_held", attempted_state: "success",
      reason: taskHoldRefusal(HELD)!, outcome: "pending" },
    { ...stamped(18), ...ofRun(FINISHED_RUN, HEAD, PR_URL), step: "review.posted", context: REVIEW_CONTEXT, state: "pending" }];
  if (beat === "fresh") rows.push(beatRow(FINISHED_RUN, HEAD, PR_NUMBER, 1, "judge"));
  if (beat === "silent") rows.push(beatRow(FINISHED_RUN, HEAD, PR_NUMBER, 18, "judge"));
  if (beat === "vanished") rows.push({ ...stamped(17), ...ofRun(FINISHED_RUN, HEAD, PR_URL), step: "review.stood_down", reason: REVIEWER_CHECKOUT_VANISHED_REASON });
  return writeLedger(rows, { scope: t }).path;
}

/** The head as the production producer reads it: green checks, and the finished run's pending status still on GitHub. */
async function producedView(ledgerPath: string, owner: Owner): Promise<OpenPrView> {
  const row = { number: PR_NUMBER, html_url: PR_URL, head: { ref: `run-${TASK}-1797945166529`, sha: HEAD },
    updated_at: ago(25), created_at: ago(50), body: BODY, auto_merge: null, state: "open" };
  const liveStatus = () => ({ context: REVIEW_CONTEXT, state: "pending", id: 9001,
    description: `remudero-review: review in progress (owned by run ${FINISHED_RUN})`, created_at: ago(18).replace(/\.\d{3}Z$/, "Z") });
  const fetchAsync = async (args: string[]): Promise<unknown> => {
    const path = args.at(-1)!;
    if (path.includes("state=open")) return [row];
    if (path.includes("/statuses")) return [liveStatus()];
    if (path.includes("check-runs")) {
      return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success", started_at: ago(24), completed_at: ago(21) }] };
    }
    if (path.includes("/status")) return { statuses: [liveStatus()] };
    if (path.endsWith(`/pulls/${PR_NUMBER}`)) return { ...row, mergeable: true, mergeable_state: "blocked" };
    return [];
  };
  const [pr] = await buildOpenPrViewsAsync("craigoley", "remudero", ledgerPath, {
    requiredContexts: () => ["ci-gate"], assessPendingOwner: () => owner, fetchAsync,
  });
  assert.ok(pr, "the producer built the head's view");
  assert.equal(pr.reviewState, "pending", "control: GitHub reads the finished run's claim pending");
  assert.equal(pr.checksState, "green", "control: the head's checks are green");
  assert.equal(pr.reviewPendingStatusRunId, FINISHED_RUN, "control: the view names the finished run as the claim's owner");
  assert.equal(pr.taskId, TASK, "control: the view resolved the held task");
  return pr;
}

/** A daemon over that head: each pass rebuilds the view from GitHub and the ledger, and reads the hold through the hold watch. */
function daemon(t: TestContext, beat: Beat, owner: Owner, watched = true) {
  const ledgerPath = heldPassLedger(t, beat);
  const reset = () => { resetTaskHolds(); resetEligibilityRefreshes(); };
  reset();
  t.after(reset);
  const state = { reading: HELD as TaskHoldReading };
  const watch: TaskHoldWatch = { read: async () => state.reading, tell: async () => {} };
  const posted: OpenPrView[] = [];
  const pass = async () => {
    const pr = await producedView(ledgerPath, owner);
    const deps: SweepDeps = {
      ledgerPath, runId: "sweep-w1-t15624", now: () => Date.now(), ...(watched ? { taskHoldWatch: watch } : {}),
      log: (step, extra) => { appendLedger(ledgerPath, { run_id: "sweep-w1-t15624", task_id: TASK, step, ...extra }); },
      arm: () => "armed", close: () => {}, dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
      postReview: (candidate) => { posted.push(candidate); },
      reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
        probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
    };
    await runSweep([pr], deps, DEFAULT_SWEEP_POLICY);
    // The hold read is detached from the pass; let it settle so the next pass reads it.
    for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
    return readLedgerLines(ledgerPath).findLast((row) => row.step === "sweep.disposed" && row.pr_number === PR_NUMBER);
  };
  return { state, posted, pass };
}

test("W1-T15624 criterion 1: a fresh heartbeat from a finished run does not re-review a deliberately held pending review", async (t) => {
  const d = daemon(t, "fresh", "dead");
  for (let i = 0; i < 3; i++) {
    const disposed = await d.pass();
    assert.notEqual(disposed?.disposition, "post-review", JSON.stringify(disposed));
  }
  assert.deepEqual(d.posted, [], "a beat from the run that saved the pass is no reason to review the head again");
});

test("W1-T15624 criterion 2: a held pending review remains held across finished-run heartbeats until its release condition", async (t) => {
  for (const beat of ["fresh", "silent", "vanished"] as const) {
    for (const owner of ["active", "dead"] as const) {
      // Control: the same view with no hold read is freed by a silent or vanished beat, so those rows can free the claim.
      if (beat !== "fresh" && owner === "active") {
        const control = daemon(t, beat, owner, false);
        await control.pass();
        assert.equal(control.posted.length, 1, `control: with no hold read a ${beat} heartbeat frees the finished run's claim`);
      }
      const d = daemon(t, beat, owner);
      for (let i = 0; i < 3; i++) {
        const disposed = await d.pass();
        assert.notEqual(disposed?.disposition, "post-review", `${beat}/${owner}: ${JSON.stringify(disposed)}`);
      }
      assert.deepEqual(d.posted, [], `a ${beat} heartbeat of a ${owner} owner admitted no review while the hold was set`);
    }
  }
});

test("W1-T15624 criterion 3: a released pending-review hold admits exactly one re-review despite a finished-run heartbeat", async (t) => {
  for (const beat of ["fresh", "silent", "vanished"] as const) {
    const d = daemon(t, beat, "active");
    await d.pass();
    await d.pass();
    assert.deepEqual(d.posted, [], `${beat}: held before the release`);
    d.state.reading = CLEAR;
    const released = await d.pass();
    assert.equal(d.posted.length, 1, `${beat}: the first pass after the release admits exactly one re-review ${JSON.stringify(released)}`);
    assert.equal(d.posted[0]?.headSha, HEAD);
    assert.equal(released?.disposition, "post-review");
    assert.equal(released?.owner_gone_cause, "hold-lifted");
  }
});
