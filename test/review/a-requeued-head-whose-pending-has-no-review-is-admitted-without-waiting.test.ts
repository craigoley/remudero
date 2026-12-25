/**
 * W1-T16985 — a reviewer-code requeue posts remudero-review pending over the verdict it withdraws. When its review is then
 * stood down, the pending names no running review, and the next light pass with room admits the head instead of reading
 * that pending as a review in flight.
 *
 * The pending is the production one: runSweep's requeue through reviewerCodeAdvanceFor and the real postReviewPending, with
 * GitHub a PATH-shim `gh`. The light pass then reads the view the producer derives from the rows that left behind.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewerCodeAdvanceFor } from "#src/cli/commands/sweep.js";
import { GhPaceFloorStandDownError } from "#src/lib/github-transport.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeReview, postReviewPending, REVIEW_ENGINE_REVISION, REVIEWER_CODE_ADVANCED } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  DEFAULT_SWEEP_POLICY, deriveDisposition, drainInFlightReviews, holdReviewOfHead, registerChildWork, REVIEW_REQUEUED_STEP,
  runSweep, runSweepLightPass, settleChildWork, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { spentRepairTurn } from "#test/helpers/spent-repair-turn.js";

const OWNER = "craigoley";
const REPO = "remudero";
const CODE = "c".repeat(40);
const MAIN = "e".repeat(40);
const DAEMON = "DAEMON-1797353497220";
const MINUTE_MS = 60_000;
const ONE_LANE = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };
type Row = Record<string, unknown>;

const gh = ghShim([{ when: "/statuses?", stdout: "[[]]\n" }, { when: "statuses/", stdout: "{}\n" }], { kind: "t16985-gh" });
process.env.PATH = `${gh.dir}:${process.env.PATH}`;

let nextPr = 91_700;
interface Shape { withdrawn?: "success" | "failure"; checks?: "green" | "pending" }

function fixture({ withdrawn = "failure", checks = "green" }: Shape = {}) {
  const prNumber = nextPr++;
  const prUrl = `https://github.com/${OWNER}/${REPO}/pull/${prNumber}`;
  const taskId = `W1-T${prNumber}`;
  const headSha = String(prNumber).padEnd(40, "a");
  const reviewInputDigest = `v2:t16985-${prNumber}`;
  const reviewKey = `input:${JSON.stringify([taskId, prUrl, headSha, reviewInputDigest])}`;
  const ledgerPath = join(makeTempDir("t16985"), "state", "ledger.ndjson");
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const base = Date.now();
  const iso = (minutesAgo: number) => new Date(base - minutesAgo * MINUTE_MS).toISOString();
  gh.addRoute({ when: `commits/${headSha}/status`, stdout: JSON.stringify({ sha: headSha, statuses: [
    { context: "remudero-review", state: withdrawn, description: `remudero-review: ${withdrawn === "success" ? "PASS" : "FAIL"}` }] }) + "\n" });
  gh.addRoute({ when: `pulls/${prNumber}`, stdout: JSON.stringify({ state: "open", merged: false, head: { sha: headSha } }) + "\n" });

  const input = { task_id: taskId, pr_url: prUrl, head_sha: headSha, review_input_digest: reviewInputDigest };
  const criterion = { claim: "the change works", proof: "grep: t16985 in src/x.ts" };
  const judged = judgeReview([criterion], { diff: "diff --git a/src/x.ts b/src/x.ts\n+t16985\n", report: "the change works.",
    headCheckoutDir: "/head", execProof: () => "pass" });
  const firstRun = `review-PR${prNumber}-1`;
  const write = (row: Row & { run_id: string; step: string }) => withLiveWritesAllowed(() => appendLedger(ledgerPath, { ...input, ...row }));
  write({ ts: iso(95), run_id: firstRun, step: "review.pending_posted", owner_pid: process.pid, owner_started_at: iso(95), head_hold: true });
  write({ ts: iso(90), run_id: firstRun, step: "review.posted", state: withdrawn, reviewer_code_sha: CODE, reviewer_outcome: withdrawn,
    decision_verdict: { ...judged, state: withdrawn } });
  write(spentRepairTurn({ ts: iso(90), run_id: firstRun, task_id: taskId, head_sha: headSha }, prNumber));

  const view: OpenPrView = {
    prNumber, prUrl, taskId, headSha, reviewInputDigest, reviewState: withdrawn, reviewedHeadSha: headSha, checksState: checks,
    ...(checks === "pending" ? { checksPendingSince: iso(20) } : {}), reviewVerdictPostedAt: iso(90),
    unmetCriteria: withdrawn === "failure" ? [{ ...criterion, met: false, reason: "not shown", proof_exec: "executed_fail" }] : [], priorStrikes: 0, autoMergeArmed: true,
    headRefName: `run-${taskId}-1797356075613`, createdAt: iso(200), lastActivityAt: iso(90),
  };
  const started: string[] = [];
  const effects: string[] = [];
  const reads = { count: 0 };
  const deps: SweepDeps = {
    ledgerPath, runId: DAEMON, now: () => base + 6 * MINUTE_MS,
    reviewerCodeAdvance: reviewerCodeAdvanceFor({ owner: OWNER, repo: REPO, ledgerPath, runId: DAEMON }, async () =>
      ({ status: "stale", codeSha: MAIN, originMainSha: MAIN, advance: "material", changedPaths: ["src/lib/review.ts"] }) as never),
    readActiveWorkerCount: () => 0, selectAdaptiveReviewWidth: () => 1,
    arm: () => { effects.push("arm"); }, close: () => { effects.push("close"); },
    dispatchFix: () => { effects.push("fix"); }, escalate: () => { effects.push("escalate"); },
    postReview: (pr) => { started.push(pr.headSha); },
  };
  const rows = (step?: string) => readLedgerLines(ledgerPath).filter((row) => step === undefined || row.step === step) as Row[];
  const statusPosts = () => gh.calls().filter((call) => call.includes(`statuses/${headSha}`));
  const full = async (over: Partial<SweepDeps> = {}) => {
    await withLiveWritesAllowed(() => runSweep([view], { ...deps, now: () => base, repairAdmissionSurface: "full", ...over }, ONE_LANE));
  };
  /** The full pass that admits the requeue, so posts its pending (W1-T17049), and whose review then stands down on the
   *  gh budget floor before it starts: the pending names no running review. */
  const requeueStoodDown = async () => {
    await full({ postReview: () => { throw new GhPaceFloorStandDownError({ resource: "core", remaining: 20, limit: 5000 }); } });
    assert.deepEqual(started, [], "the full pass stands its review down");
    const claim = rows("review.pending_posted").at(-1)!;
    assert.equal(claim.run_id, DAEMON, JSON.stringify(rows().map((row) => [row.step, row.reason])));
    assert.equal(claim.head_hold, false, "the pending is the requeue's own announcement");
    assert.match(String(rows("sweep.disposed").at(-1)?.stand_down_reason), /gh budget at or below the stand-down floor/);
    return pendingView();
  };
  /** The view the producer builds from this ledger while GitHub shows the newest claim's pending. */
  const pendingView = (over: Partial<OpenPrView> = {}): OpenPrView => {
    const claim = rows("review.pending_posted").at(-1)!;
    return { ...view, reviewState: "pending", unmetCriteria: [], reviewPendingSince: String(claim.ts), reviewVerdictPostedAt: String(claim.ts),
      reviewPendingOwnerRunId: String(claim.run_id), reviewPendingStatusRunId: String(claim.run_id), ...over };
  };
  const light = async (views: OpenPrView[], over: Partial<SweepDeps> = {}) => {
    await withLiveWritesAllowed(() => runSweepLightPass(views, { ...deps, ...over }, ONE_LANE));
  };
  const countedReader: NonNullable<SweepDeps["readLedger"]> = (path) => { reads.count++; return readLedgerLines(path) as never; };
  return { prNumber, prUrl, taskId, headSha, reviewInputDigest, reviewKey, ledgerPath, base, iso, input, view, deps, started, effects, reads,
    countedReader, write, rows, statusPosts, full, requeueStoodDown, pendingView, light };
}

async function until(predicate: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

for (const withdrawn of ["failure"] as const) for (const checks of ["green", "pending"] as const) {
  test(`W1-T16985 criterion 1: the next light pass admits a stood-down requeue (${withdrawn} withdrawn, CI ${checks})`, async () => {
    const f = fixture({ withdrawn, checks });
    const pending = await f.requeueStoodDown();
    const derived = deriveDisposition(pending, ONE_LANE, f.deps.now!());
    assert.equal(derived.disposition, "wait", "the pending is younger than the ceiling and its sweep is alive");
    await f.light([pending]);
    assert.deepEqual(f.started, [f.headSha], JSON.stringify(f.rows("sweep.disposed").at(-1)));
    assert.equal(f.statusPosts().length, 1, "the requeue's pending is the only status post");
    assert.deepEqual(f.effects, []);

    // That review delivers: its verdict is newer than the requeue, so the head is not reviewed again.
    f.write({ run_id: `review-PR${f.prNumber}-2`, step: "review.posted", state: "success", reviewer_code_sha: MAIN,
      reviewer_outcome: "success", decision_verdict: { state: "success" } });
    await f.light([pending]);
    assert.equal(f.started.length, 1, "a delivered verdict ends the requeue");
  });
}

test("W1-T16985 criterion 1: a light-pass refill admits a stood-down requeue when a lane frees", async () => {
  const f = fixture();
  const pending = await f.requeueStoodDown();
  const first: OpenPrView = { ...f.view, prNumber: 1, prUrl: `https://github.com/${OWNER}/${REPO}/pull/1`, taskId: "W1-T1", headSha: "b".repeat(40),
    reviewInputDigest: "v2:first", reviewState: "none", reviewedHeadSha: undefined, autoMergeArmed: false, createdAt: f.iso(900) };
  let finishFirst!: () => void;
  const firstReview = new Promise<void>((resolve) => { finishFirst = resolve; });
  const over: Partial<SweepDeps> = {
    postReview: async (pr) => { f.started.push(pr.headSha); if (pr.headSha === first.headSha) await firstReview; },
    readOpenPrsForRefill: async () => [first, pending],
  };
  await withLiveWritesAllowed(async () => {
    await f.light([first, pending], over);
    assert.deepEqual(f.started, [first.headSha], "one lane: the older head is reviewed and the requeued head waits its turn");
    finishFirst();
    await until(() => f.started.length > 1, "the freed lane admitted nothing");
    await drainInFlightReviews({ boundMs: 2_000 });
  });
  assert.deepEqual(f.started, [first.headSha, f.headSha]);
  assert.deepEqual(f.rows("sweep.review_refilled").map((row) => row.pr_number), [f.prNumber]);
});

test("W1-T16985 criterion 1: the head is still admitted after the ledger rotates", async () => {
  const f = fixture();
  const pending = await f.requeueStoodDown();
  const filler = "x".repeat(1_000);
  withLiveWritesAllowed(() => { for (let i = 0; i < 400; i++) appendLedger(f.ledgerPath, { run_id: DAEMON, task_id: "SWEEP", step: "t16985.filler", filler }); });
  const rotated = withLiveWritesAllowed(() => rotateLedger(f.ledgerPath, { ceilingBytes: 200_000, smoothingWindowMs: 0 }));
  assert.equal(rotated.rotated, true);
  assert.equal(f.rows("t16985.filler").length < 400, true, "the rotation archived rows");
  await f.light([pending]);
  assert.deepEqual(f.started, [f.headSha], JSON.stringify(f.rows().map((row) => row.step)));
});

test("W1-T16985 criterion 2: a pending a review run posted waits, before and after the requeue's own", async () => {
  // A review's own claim, with no requeue pending behind it.
  const own = fixture();
  own.write({ run_id: DAEMON, step: REVIEW_REQUEUED_STEP, reason: REVIEWER_CODE_ADVANCED, delivered_run_id: `review-PR${own.prNumber}-1` });
  own.write({ run_id: `review-PR${own.prNumber}-2`, step: "review.pending_posted", owner_pid: process.pid, head_hold: true });
  await own.light([own.pendingView()]);
  assert.deepEqual(own.started, [], "a review run's pending waits");

  // A review claimed the requeued head after the requeue posted. The view is read before, then after, GitHub shows the new claim.
  const claimed = fixture();
  const stale = await claimed.requeueStoodDown();
  claimed.write({ run_id: `review-PR${claimed.prNumber}-2`, step: "review.pending_posted", owner_pid: process.pid, head_hold: true });
  await claimed.light([stale]);
  await claimed.light([claimed.pendingView()]);
  assert.deepEqual(claimed.started, [], "a claim newer than the requeue's waits");

  // GitHub's live status names a run this ledger view has not caught up with.
  const ahead = fixture();
  await ahead.requeueStoodDown();
  await ahead.light([ahead.pendingView({ reviewPendingStatusRunId: `review-PR${ahead.prNumber}-2` })]);
  assert.deepEqual(ahead.started, [], "a live status another run wrote waits");

  // A review that ended by publishing a hold owns the pending that shows, though it posted no claim of its own.
  const held = fixture();
  const before = await held.requeueStoodDown();
  held.write({ run_id: `review-PR${held.prNumber}-2`, step: "review.capped_pass_held", pr_url: undefined, attempted_state: "success", outcome: "pending" });
  await held.light([before]);
  assert.deepEqual(held.started, [], "a review that held its pass waits");
});

/** A review of `headSha` in another process: production's own hold beside `ledgerPath`, kept until the process is killed. */
async function reviewInAnotherProcess(t: TestContext, f: ReturnType<typeof fixture>, runId: string) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { holdReviewOfHead } from "#src/lib/sweep.js";
    const [ledgerPath, headSha, prUrl, runId] = process.argv.slice(1);
    holdReviewOfHead({ prUrl, headSha }, { ledgerPath, runId });
    process.send("held");
    setInterval(() => {}, 1 << 30);
  `, f.ledgerPath, f.headSha, f.prUrl, runId], { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  const kill = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } };
  t.after(kill);
  const [message] = await Promise.race([once(child, "message"), exited.then(([code]) => [`exited ${String(code)}`])]);
  assert.equal(message, "held");
  return kill;
}

test("W1-T16985 criterion 2: a review in another process that wrote no claim of its own is not doubled", async (t) => {
  const f = fixture();
  const pending = await f.requeueStoodDown();
  const reviewRun = `review-PR${f.prNumber}-2`;
  const kill = await reviewInAnotherProcess(t, f, reviewRun);
  // The review's own pending finds the requeue's claim young and its daemon alive: it posts nothing and carries on.
  const own = await withLiveWritesAllowed(() => postReviewPending({ owner: OWNER, repo: REPO, sha: f.headSha, taskId: f.taskId, runId: reviewRun,
    ledgerPath: f.ledgerPath, prUrl: f.prUrl, reviewInputDigest: f.reviewInputDigest, reviewEngineRevision: REVIEW_ENGINE_REVISION,
    fetchLifecycle: () => ({ merged: false, closed: false }) }));
  assert.equal(own.heldByRun, DAEMON, JSON.stringify(own));
  assert.equal(f.rows("review.pending_posted").at(-1)?.run_id, DAEMON, "the requeue's row stays the newest while the review runs");
  await f.light([pending]);
  assert.deepEqual(f.started, [], "the other process's hold keeps the head waiting");
  // Its process dies with no verdict: nothing reviews the head, so the next pass admits it.
  await kill();
  await f.light([pending]);
  assert.deepEqual(f.started, [f.headSha]);
});

test("W1-T16985 criterion 2: a review this process runs or hosts is not doubled before it writes a row", async () => {
  // A hosted review child, registered before it starts.
  const hosted = fixture();
  const hostedView = await hosted.requeueStoodDown();
  const runId = `review-PR${hosted.prNumber}-2`;
  registerChildWork({ runId, kind: "review", taskId: hosted.taskId, prNumber: hosted.prNumber, headSha: hosted.headSha, reviewKey: hosted.reviewKey });
  await hosted.light([hostedView], { selectAdaptiveReviewWidth: () => 4 });
  assert.deepEqual(hosted.started, [], "a registered child holds the head");
  settleChildWork(runId);
  await hosted.light([hostedView]);
  assert.deepEqual(hosted.started, [hosted.headSha], "its settlement releases the head");

  // A hold this process took with no record beside the ledger.
  const local = fixture();
  const localView = await local.requeueStoodDown();
  const release = holdReviewOfHead(local.view);
  await local.light([localView]);
  assert.deepEqual(local.started, [], "a local hold keeps the head waiting");
  release();
  await local.light([localView]);
  assert.deepEqual(local.started, [local.headSha]);

  // Overlapping passes: the first admitted the review and it has written nothing yet.
  const overlap = fixture();
  const overlapView = await overlap.requeueStoodDown();
  let finish!: () => void;
  const review = new Promise<void>((resolve) => { finish = resolve; });
  const over: Partial<SweepDeps> = { selectAdaptiveReviewWidth: () => 4, postReview: async (pr) => { overlap.started.push(pr.headSha); await review; } };
  await withLiveWritesAllowed(async () => {
    await Promise.all([overlap.light([overlapView], over), overlap.light([overlapView], over)]);
    await overlap.light([overlapView], over);
    assert.deepEqual(overlap.started, [overlap.headSha], "one review while it has written no row");
    finish();
    await drainInFlightReviews({ boundMs: 2_000 });
  });
  assert.equal(overlap.started.length, 1);
});

test("W1-T16985 criterion 2: an unreadable hold directory waits and says why", async () => {
  const f = fixture();
  const pending = await f.requeueStoodDown();
  const dir = join(dirname(f.ledgerPath), "inflight", "review-heads");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  writeFileSync(dir, "not a directory");
  await f.light([pending]);
  assert.deepEqual(f.started, [], "an unread hold is not evidence that no review runs");
  assert.match(String(f.rows("sweep.disposed").at(-1)?.stand_down_reason), /review holds unreadable \(ENOTDIR/);
});

test("W1-T16985 criterion 2: deciding a requeued head reads the ledger no more often than any waiting head", async () => {
  // Nothing may start, so each count is the pass's own reads: selection plus one disposition per head.
  const closed: Partial<SweepDeps> = { restartAdmission: (() => false) as unknown as NonNullable<SweepDeps["restartAdmission"]> };
  const requeued = fixture();
  const requeuedView = await requeued.requeueStoodDown();
  await requeued.light([requeuedView], { ...closed, readLedger: requeued.countedReader });
  const waiting = fixture();
  await waiting.requeueStoodDown();
  waiting.write({ run_id: `review-PR${waiting.prNumber}-2`, step: "review.pending_posted", owner_pid: process.pid, head_hold: true });
  await waiting.light([waiting.pendingView()], { ...closed, readLedger: waiting.countedReader });
  assert.equal(waiting.reads.count > 0, true);
  assert.equal(requeued.reads.count, waiting.reads.count);
});

test("W1-T16985 criterion 3: the requeue posts its pending on the pass that admits it, and nothing restores the old verdict", async () => {
  for (const withdrawn of ["failure"] as const) {
    const f = fixture({ withdrawn });
    // A pass whose review the fleet holds writes the requeue but posts nothing: the delivered verdict stays showing.
    await f.full({ workerAdmissionHold: () => "fleet PAUSE hold: image recycle" });
    assert.deepEqual(f.statusPosts(), [], "a held requeue posts no pending");
    assert.equal(f.rows(REVIEW_REQUEUED_STEP).length, 1);
    assert.equal(f.rows("review.pending_posted").at(-1)?.run_id, `review-PR${f.prNumber}-1`);
    const pending = await f.requeueStoodDown();
    const [post, ...more] = f.statusPosts();
    assert.match(String(post), /state=pending/, "the withdrawn verdict is covered on the same pass");
    assert.deepEqual(more, []);
    // Every later pass stands the review down again: none posts the old verdict back, arms the PR or fixes it.
    for (let pass = 0; pass < 3; pass++) await f.light([pending], { workerAdmissionHold: () => "fleet PAUSE hold: image recycle" });
    assert.deepEqual(f.started, []);
    assert.equal(f.statusPosts().length, 1, "no status is posted while the review waits");
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.rows("review.posted").map((row) => row.run_id), [`review-PR${f.prNumber}-1`], "no verdict row is restored");
  }
  // With room, the full pass posts the pending and starts the review at once, in that order.
  const g = fixture();
  let postsAtStart = -1;
  await g.full({ postReview: (pr) => { g.started.push(pr.headSha); postsAtStart = g.statusPosts().length; } });
  assert.deepEqual(g.started, [g.headSha]);
  assert.equal(postsAtStart, 1, "the pending is showing before the review starts");
});

test("W1-T16985 criterion 3: a requeued head with a red required check stays with the fix lane", async () => {
  for (const checksState of ["red", "pending"] as const) {
    const f = fixture({ withdrawn: "failure" });
    const pending = await f.requeueStoodDown();
    const red = { ...pending, checksState, ...(checksState === "pending" ? { checksPendingSince: f.iso(20) } : {}),
      redRequiredChecks: ["node-check"], ciFailures: [{ name: "node-check", logTail: "1 failing test" }] } as OpenPrView;
    await f.light([red]);
    assert.deepEqual(f.started, [], `checks ${checksState}`);
    assert.equal(f.rows("sweep.disposed").at(-1)?.disposition, "blocked-fixable", JSON.stringify(f.rows("sweep.disposed").at(-1)));
  }
});
