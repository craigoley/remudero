/**
 * W1-T15111: a fix round hosted in a run child (src/run-task.ts runFixDispatchWork, src/lib/sweep.ts runFixDispatchChild)
 * judged a review of its head live by the claim row's owner pid. For a claim the daemon wrote, that pid is the daemon's,
 * which stays alive after the review ends, so the pid proves nothing about the review. A review now records its head hold
 * beside the ledger (src/lib/review.ts holdReviewHead) and marks its claim `head_hold: true`; a marked
 * claim is live exactly while a live record exists, in any process. The hosted owned-conflict round also records its
 * worker round, which only the in-process round did before.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import * as sweep from "#src/lib/sweep.js";
import type { FixDispatchEvidence, OpenPrView } from "#src/lib/sweep.js";
import type { Config } from "#src/lib/config.js";
import { liveReviewHeadHolders, postReviewPending } from "#src/lib/review.js";
import { loadPlan } from "#src/lib/plan.js";
import { runDetachedWork } from "#test/helpers/run-task-test.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { REVIEW_FIX_CI_FAILURES, reviewFixDispatchFixture } from "#test/helpers/review-fix-dispatch-fixture.js";

const HEAD = "a".repeat(40);
const MOVED = "d".repeat(40);
const TASK = "W1-T15111X";
const PR_URL = "https://github.com/o/fixture/pull/15111";

type Row = { step: string } & Record<string, unknown>;
/** Where a review records its head hold beside a ledger (src/lib/review.ts reviewHeadHoldDir). */
const reviewHeadHoldDir = (ledgerPath: string): string => join(dirname(ledgerPath), "inflight", "review-heads");
const deferrals = (rows: Row[]) => rows.filter((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP);

function dispatcher(t: TestContext, head = HEAD, reviewRunner?: () => Promise<number>, headLookup?: () => unknown) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15111-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["state/inflight", "repos/fixture", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "state", "ledger.ndjson"), "");
  return reviewFixDispatchFixture(root, head, TASK, PR_URL, reviewRunner, headLookup);
}

/** The sweep's decision as a fix child receives it: no review of `decidedHead` was in flight when the sweep checked. */
function decidedEvidence(decidedHead = HEAD): FixDispatchEvidence {
  return { unmetCriteria: [], ciFailures: REVIEW_FIX_CI_FAILURES, reviewInFlight: { headSha: decidedHead, checked: true } };
}

/** The real hosted fix child, run in this process on the envelope the sweep built for `pr` and `evidence`. */
async function hostedChild(d: ReturnType<typeof dispatcher>, evidence: FixDispatchEvidence, liveHead = d.pr.headSha,
  afterChildStarts?: () => Promise<void>) {
  const envelope = sweep.buildFixDispatchEnvelope(d.pr, evidence, { fixKey: `${TASK}@${d.pr.headSha}`, decidedAtMs: 1 });
  const childRows: Row[] = [];
  await withLiveWritesAllowed(() => sweep.runFixDispatchChild({ envelope: JSON.parse(JSON.stringify(envelope)) }, {
    readLivePr: async () => {
      await afterChildStarts?.();
      return { state: "OPEN", merged: false, headSha: liveHead };
    },
    readMergeFacts: async () => ({ mergeable: "CONFLICTING", headSha: liveHead }),
    readTask: () => ({ found: true, merged: false, retired: false }),
    hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
    dispatcher: () => ({ dispatchFix: d.effects.dispatchFix! }),
    log: (step, extra) => { childRows.push({ step, ...extra }); },
  }));
  return childRows;
}

interface Reviewer {
  child: ChildProcess;
  runId: string;
  release: () => Promise<unknown>;
  reacquire: () => Promise<unknown>;
  kill: () => Promise<void>;
}

/** A review in ANOTHER process: the real holdReviewOfHead, then the real postReviewPending (its GitHub post faked) on
 *  `ledgerPath`. It stays alive until killed; `release` ends its hold (the review ended) while the process lives on, as
 *  the daemon's process outlives the review it ran. */
async function otherProcessReview(t: TestContext, ledgerPath: string, head = HEAD, publish = true, takeHold = true): Promise<Reviewer> {
  const runId = `review-PR15111-${head.slice(0, 4)}-${Date.now()}`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { holdReviewOfHead } from "#src/lib/sweep.js";
    import { postReviewPending } from "#src/lib/review.js";
    const [ledgerPath, sha, taskId, runId, prUrl, publish, takeHold] = process.argv.slice(1);
    const hold = () => holdReviewOfHead({ prUrl, headSha: sha }, { ledgerPath, runId });
    const release = takeHold === "true" ? hold() : () => {};
    const result = publish === "true" && await postReviewPending({ owner: "o", repo: "fixture", ledgerPath, sha, taskId, runId, prUrl,
      reviewInputDigest: "t15111-input",
      fetchLifecycle: () => ({ merged: false, closed: false }), fetchStatus: () => ({ statuses: [] }), post: () => {} });
    process.on("message", (m) => {
      if (m === "reacquire") { hold(); process.send("held"); }
      if (m !== "release") return;
      try { release(); process.send("released"); }
      catch (error) { process.send({ code: error.code, message: error.message }); }
    });
    process.send({ posted: result !== false && result.posted });
    setInterval(() => {}, 1 << 30);
  `, ledgerPath, head, TASK, runId, PR_URL, String(publish), String(takeHold)], { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  const kill = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } };
  t.after(kill);
  const posted = await Promise.race([once(child, "message").then(([m]) => m),
    exited.then(([code]) => assert.fail(`the review exited before posting its claim (${String(code)})`))]);
  assert.deepEqual(posted, { posted: publish });
  const request = async (message: string) => {
    const done = once(child, "message");
    child.send(message);
    return Promise.race([done.then(([reply]) => reply),
      exited.then(([code]) => assert.fail(`the review exited before replying to ${message} (${String(code)})`))]);
  };
  return { child, runId, release: () => request("release"), reacquire: () => request("reacquire"), kill };
}

test("W1-T15111 criterion 1: a fix child defers on a review live in another process", async (t) => {
  // The review starts after the sweep decided (no review in flight) and after the child was spawned.
  const d = dispatcher(t);
  const review = await otherProcessReview(t, d.ledgerPath);
  const claim = readLedgerLines(d.ledgerPath).find((row) => row.step === "review.pending_posted" && row.run_id === review.runId);
  assert.equal(claim?.head_hold, true, "the claim is marked: its process held the head and recorded the hold");
  assert.equal(claim?.owner_pid, review.child.pid);
  assert.equal(readdirSync(reviewHeadHoldDir(d.ledgerPath)).length, 1, "one record sits beside the ledger");

  const childRows = await hostedChild(d, decidedEvidence());
  assert.deepEqual(deferrals(d.rows).map((row) => [row.pr_number, row.head_sha, row.review_run]), [[15111, HEAD, review.runId]],
    "THE CLAIM: the hosted fix child defers with one row naming the other process's review");
  assert.equal(d.seen.claimKeys, 0, "no branch claim is taken");
  assert.equal(childRows.some((row) => row.step === "sweep.fix.child_refused"), false, "a deferral is not a refusal");

  const unpublished = dispatcher(t);
  let activeRun: string | undefined;
  await hostedChild(unpublished, decidedEvidence(), HEAD, async () => {
    const active = await otherProcessReview(t, unpublished.ledgerPath, HEAD, false);
    activeRun = active.runId;
    assert.deepEqual(readLedgerLines(unpublished.ledgerPath), []);
  });
  assert.deepEqual(deferrals(unpublished.rows).map((row) => row.review_run), [activeRun],
    "a review that starts during the child recheck is visible before it publishes pending");
  assert.equal(unpublished.seen.claimKeys, 0);

  for (const failedRead of [async () => { throw new Error("GitHub PR-state read timed out"); }, async () => undefined]) {
    const late = dispatcher(t);
    let lateReview: Reviewer | undefined;
    const envelope = sweep.buildFixDispatchEnvelope(late.pr, decidedEvidence(), {
      fixKey: `${TASK}@${HEAD}`, decidedAtMs: 1, dedupeKey: "timeout-key",
    });
    const run = () => runDetachedWork({ kind: "fix-dispatch", inputs: { envelope } }, { runId: "fixture-fix", taskId: TASK }, {
      config: { root: late.root } as Config,
      hold: () => undefined,
      readPr: async () => { lateReview ??= await otherProcessReview(t, late.ledgerPath, HEAD, false); return failedRead(); },
      claimFixAdmission: () => assert.fail("unreadable PR state cannot admit a fix"),
      dispatcher: () => assert.fail("unreadable PR state cannot dispatch a fix"),
    });
    await withLiveWritesAllowed(run);
    assert.ok(lateReview, "the review started while the production PR-state read was in flight");
    const rows = readLedgerLines(late.ledgerPath) as Row[];
    assert.deepEqual(deferrals(rows).map((row) => [row.head_sha, row.review_run, row.dedupe_key]), [[HEAD, lateReview.runId, "timeout-key"]]);
    assert.equal(rows.some((row) => row.step === "sweep.fix.child_refused"), false);
    assert.equal(await lateReview.release(), "released");
    await assert.rejects(() => withLiveWritesAllowed(run), /fix dispatch refused/);
    assert.equal(deferrals(readLedgerLines(late.ledgerPath) as Row[]).length, 1, "the same read failure without a hold still refuses");
  }

  const moved = dispatcher(t, MOVED);
  const movedEnvelope = sweep.buildFixDispatchEnvelope({ ...moved.pr, headSha: HEAD }, {
    ...decidedEvidence(), mergeConflict: { files: [], oursLog: "", theirsLog: "" },
  }, { fixKey: `${TASK}@${HEAD}`, decidedAtMs: 1 });
  let confirmingReview: Reviewer | undefined;
  await withLiveWritesAllowed(() => runDetachedWork({ kind: "fix-dispatch", inputs: { envelope: movedEnvelope } },
    { runId: "fixture-confirming-head", taskId: TASK }, {
      config: { root: moved.root } as Config, hold: () => undefined,
      readPr: async ([verb]) => {
        if (verb === "api") {
          confirmingReview = await otherProcessReview(t, moved.ledgerPath, MOVED, false);
          return { mergeable: false, head: { sha: MOVED } };
        }
        if (confirmingReview === undefined) return { state: "OPEN", headRefOid: MOVED };
        throw new Error("GitHub adopted-head confirmation timed out");
      },
      claimFixAdmission: () => assert.fail("unconfirmed head cannot admit a fix"),
      dispatcher: () => assert.fail("unconfirmed head cannot dispatch a fix"),
    }));
  assert.ok(confirmingReview);
  assert.deepEqual(deferrals(readLedgerLines(moved.ledgerPath) as Row[]).map((row) => [row.head_sha, row.review_run]),
    [[MOVED, confirmingReview.runId]], "failed confirmation checks the review of the head the child was adopting");
});

test("W1-T15111 criterion 1: a fix child defers on a review live in another process during daemon review startup", async (t) => {
  const d = dispatcher(t, MOVED);
  const latch = () => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return { promise, resolve, reject };
  };
  const startup = latch();
  const launch = latch();
  const childExit = latch();
  const attempt = "review-daemon-startup";
  t.after(() => {
    launch.resolve();
    childExit.resolve();
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();
  });
  sweep.installDetachedWorkHost({
    hosts: new Set(["review"]), mode: () => "on",
    spawnReview: async () => {
      startup.resolve();
      await launch.promise;
      return { runId: "hosted-review-fixture", settled: childExit.promise };
    },
  });

  const planPath = join(d.root, "tasks.yaml");
  writeFileSync(planPath, "[]");
  const envelope = sweep.buildFixDispatchEnvelope({ ...d.pr, headSha: HEAD }, decidedEvidence(), { fixKey: `${TASK}@${HEAD}`, decidedAtMs: 1 });
  const fixChild = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { once } from "node:events";
    import { loadPlan } from "#src/lib/plan.js";
    import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
    import { runDetachedWork } from "#test/helpers/run-task-test.js";
    import { reviewFixDispatchFixture } from "#test/helpers/review-fix-dispatch-fixture.js";
    const [root, planPath, rawEnvelope, dispatchHead] = process.argv.slice(1);
    const envelope = JSON.parse(rawEnvelope);
    const { headSha, prUrl, prNumber, taskId } = envelope.pr;
    const fixture = reviewFixDispatchFixture(root, dispatchHead, taskId, prUrl);
    await withLiveWritesAllowed(() => runDetachedWork({ kind: "fix-dispatch", prNumber, headSha, inputs: { envelope } },
      { runId: "fixture-fix-child", taskId }, {
        config: { root }, planPath,
        planSnapshot: () => ({ plan: loadPlan(planPath), staleDispatch: false }),
        readPr: async () => {
          const resume = once(process, "message");
          process.send("fix-child-started");
          await resume;
          return { state: "OPEN", headRefOid: headSha };
        },
        hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
        dispatcher: () => ({ dispatchFix: fixture.effects.dispatchFix }),
      }));
    process.send({ rows: fixture.rows, claimKeys: fixture.seen.claimKeys });
    process.disconnect();
  `, d.root, planPath, JSON.stringify(envelope), MOVED], { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(fixChild, "exit");
  t.after(async () => {
    if (fixChild.exitCode === null && fixChild.signalCode === null) fixChild.kill();
    await exited;
  });
  const readChildMessage = () => Promise.race([once(fixChild, "message").then(([message]) => message),
    exited.then(([code]) => assert.fail(`fix child exited before sending its next message (${String(code)})`))]);
  assert.equal(await readChildMessage(), "fix-child-started");

  const reviewAction = Promise.resolve(d.effects.postReview!(d.pr, { kind: "full-review" }, attempt));
  await Promise.race([startup.promise, reviewAction.then(() => assert.fail("review returned before reaching startup"))]);
  assert.equal(readLedgerLines(d.ledgerPath).some((row) => row.step === "review.pending_posted"), false,
    "the daemon is launching the review before any pending publication");
  const fixed = readChildMessage();
  fixChild.send("continue");
  const observed = await fixed as { rows: Row[]; claimKeys: number };
  assert.ok(observed.rows.some((row) => row.step === "sweep.fix.head_adopted" && row.to_head === MOVED));
  assert.deepEqual(deferrals(observed.rows).map((row) => [row.review_run, row.head_sha]), [[attempt, MOVED]]);
  assert.equal(observed.claimKeys, 0, "the hosted fix takes no branch claim during review startup");
  assert.equal((await exited)[0], 0);

  launch.resolve();
  await reviewAction;
  assert.equal(liveReviewHeadHolders(d.ledgerPath, MOVED).length, 1, "the daemon still holds the head after child registration");
  childExit.reject(new Error("the review child exited unsuccessfully"));
  await sweep.drainDetachedSweepActions();
  assert.deepEqual(liveReviewHeadHolders(d.ledgerPath, MOVED), [], "child settlement releases the daemon's hold");
  await hostedChild(d, decidedEvidence(MOVED));
  assert.equal(d.seen.claimKeys, 1, "the next hosted round dispatches");

  sweep.installDetachedWorkHost(undefined);
  const failed = dispatcher(t, HEAD, async () => { throw new Error("in-process review failed"); });
  await assert.rejects(async () => failed.effects.postReview!(failed.pr, { kind: "full-review" }, attempt), /in-process review failed/);
  assert.deepEqual(liveReviewHeadHolders(failed.ledgerPath, HEAD), [], "an in-process throw also releases the hold");
});

test("W1-T15111 criterion 1: a fix child defers on a live review when its GitHub head lookup fails", async (t) => {
  // The production head lookup can time out. A review that took its hold after the spawn must still defer the round.
  const timedOut = () => { throw new Error("gh pr view timed out"); };
  const d = dispatcher(t, HEAD, undefined, timedOut);
  const review = await otherProcessReview(t, d.ledgerPath, HEAD, false);
  await hostedChild(d, decidedEvidence());
  assert.deepEqual(deferrals(d.rows).map((row) => [row.head_sha, row.review_run]), [[HEAD, review.runId]],
    "THE CLAIM: the hold is read before the head lookup, so a failed lookup never hides it");
  assert.equal(d.rows.some((row) => row.step === "sweep.fix.error"), false, "a live review is a deferral, not a fix error");
  assert.equal(d.seen.claimKeys, 0);

  // The review takes its hold while the lookup is in flight; the lookup then fails.
  const lateRun = "review-PR15111-late";
  let releaseLate: (() => void) | undefined;
  const late = dispatcher(t, HEAD, undefined, () => {
    releaseLate = sweep.holdReviewOfHead({ prUrl: PR_URL, headSha: HEAD }, { ledgerPath: late.ledgerPath, runId: lateRun });
    throw new Error("gh pr view timed out");
  });
  t.after(() => releaseLate?.());
  await hostedChild(late, decidedEvidence());
  assert.deepEqual(deferrals(late.rows).map((row) => row.review_run), [lateRun],
    "a hold taken during the failed lookup is read on the failure path");
  assert.equal(late.rows.some((row) => row.step === "sweep.fix.error"), false);

  // With no review, the failed lookup still surfaces as before.
  const quiet = dispatcher(t, HEAD, undefined, timedOut);
  await assert.rejects(hostedChild(quiet, decidedEvidence()), /gh pr view timed out/);
  assert.ok(quiet.rows.some((row) => row.step === "sweep.fix.error"), "the failed lookup is still a fix error");
  assert.deepEqual(deferrals(quiet.rows), [], "no review, no deferral");
});

test("W1-T15111 criterion 1: a fix child that adopts a moved head defers on a review of the new head", async (t) => {
  // The sweep decided against HEAD; the head moved to MOVED, which another process is now reviewing.
  const d = dispatcher(t, MOVED);
  const review = await otherProcessReview(t, d.ledgerPath, MOVED, false);
  // The child's recheck still reads HEAD; its dispatch's own head read finds MOVED and adopts it (adoptMovedFixHead).
  await hostedChild({ ...d, pr: { ...d.pr, headSha: HEAD } }, decidedEvidence(HEAD), HEAD);
  assert.ok(d.rows.some((row) => row.step === "sweep.fix.head_adopted" && row.to_head === MOVED), "the round adopted MOVED");
  assert.deepEqual(deferrals(d.rows).map((row) => [row.head_sha, row.review_run]), [[MOVED, review.runId]],
    "THE CLAIM: the adopted head's live review defers the round");
  assert.equal(d.seen.claimKeys, 0);

  const conflicted = dispatcher(t, MOVED);
  const reviewingConflict = await otherProcessReview(t, conflicted.ledgerPath, MOVED, false);
  const decidedPr = { ...conflicted.pr, headSha: HEAD };
  const childRows = await hostedChild({ ...conflicted, pr: decidedPr }, {
    ...decidedEvidence(HEAD), mergeConflict: { files: [], oursLog: "", theirsLog: "" },
  }, MOVED);
  assert.ok(childRows.some((row) => row.step === "sweep.fix.child_head_adopted" && row.to_head === MOVED));
  assert.deepEqual(deferrals(conflicted.rows).map((row) => [row.head_sha, row.review_run]), [[MOVED, reviewingConflict.runId]]);
  assert.equal(conflicted.seen.claimKeys, 0, "the hosted conflicted recheck also defers on the adopted head");
});

test("W1-T15111 criterion 1: a held review and a requeue write different claim markers", async (t) => {
  const d = dispatcher(t);
  const post = (runId: string, requeueOnly?: true) => postReviewPending({ owner: "o", repo: "fixture", ledgerPath: d.ledgerPath, sha: HEAD, taskId: TASK,
    runId, prUrl: PR_URL, reviewInputDigest: `t15111-${runId}`, requeueOnly,
    fetchLifecycle: () => ({ merged: false, closed: false }), fetchStatus: () => ({ statuses: [] }), post: () => {} });
  // The sweep's reviewer-code requeue is an announcement until a worker holds the head.
  await withLiveWritesAllowed(() => post("requeue-1", true));
  const prHead = { prUrl: PR_URL, headSha: HEAD };
  const scope = { ledgerPath: d.ledgerPath, runId: "review-1" };
  const release = sweep.holdReviewOfHead(prHead, scope);
  const releaseNested = sweep.holdReviewOfHead(prHead, scope);
  t.after(release);
  t.after(releaseNested);
  await withLiveWritesAllowed(() => post("review-1"));
  const marks = readLedgerLines(d.ledgerPath).filter((row) => row.step === "review.pending_posted")
    .map((row) => [row.run_id, row.head_hold ?? null]);
  assert.deepEqual(marks, [["requeue-1", false], ["review-1", true]]);
  assert.equal(readdirSync(reviewHeadHoldDir(d.ledgerPath)).length, 1, "only the held review wrote a record");
  assert.equal(liveReviewHeadHolders(d.ledgerPath, HEAD).length > 0, true, "this process's record is live");
  releaseNested();
  assert.equal(liveReviewHeadHolders(d.ledgerPath, HEAD).length, 1, "the enclosing review still holds the head");
  release();
  assert.equal(liveReviewHeadHolders(d.ledgerPath, HEAD).length, 0, "the final release removed the record");
  assert.deepEqual(readdirSync(reviewHeadHoldDir(d.ledgerPath)), []);
});

test("W1-T15111 criterion 2: liveness comes from the holder with no time bound", async (t) => {
  // (a) The review ended (hold released) but its process lives on, like a daemon after its review. Its claim row stays,
  // with no ending row, and its owner pid is alive: the pid proves nothing, so the round dispatches.
  const ended = dispatcher(t);
  const review = await otherProcessReview(t, ended.ledgerPath);
  assert.equal(await review.release(), "released");
  assert.equal(review.child.exitCode, null, "the review's process is still alive");
  await hostedChild(ended, decidedEvidence());
  assert.equal(deferrals(ended.rows).length, 0, "THE CLAIM: a released holder never defers a round, though its pid is alive");
  assert.equal(ended.seen.claimKeys, 1, "the round takes its branch claim as today");

  const denied = dispatcher(t);
  const interrupted = await otherProcessReview(t, denied.ledgerPath);
  const dir = reviewHeadHoldDir(denied.ledgerPath);
  const [recordName] = readdirSync(dir);
  chmodSync(join(dir, recordName!), 0o400);
  chmodSync(dir, 0o500);
  try {
    assert.throws(() => sweep.holdReviewOfHead(denied.pr, { ledgerPath: denied.ledgerPath, runId: "denied-acquire" }), /EACCES|EPERM/);
    assert.match(JSON.stringify(await interrupted.release()), /EACCES|EPERM/, "the kernel denied record removal");
    assert.equal(readdirSync(dir).length, 1, "the record could not be unlinked");
    assert.equal(interrupted.child.exitCode, null);
    await hostedChild(denied, decidedEvidence());
    assert.deepEqual(deferrals(denied.rows), [], "the surviving record cannot defer an ended review");
    assert.equal(denied.seen.claimKeys, 1);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(await interrupted.reacquire(), "held");
  assert.equal(await interrupted.release(), "released");
  assert.equal(readdirSync(dir).length, 1, "retry removes only the released record");
  assert.equal(liveReviewHeadHolders(denied.ledgerPath, HEAD).length, 1, "the same run can hold the head again");

  // (b) The review's process dies holding the head (SIGKILL: no finally ran). Its record stays on disk, its holder is dead.
  const killed = dispatcher(t);
  const dying = await otherProcessReview(t, killed.ledgerPath);
  await dying.kill();
  assert.equal(readdirSync(reviewHeadHoldDir(killed.ledgerPath)).length, 1, "the dead holder's record is still on disk");
  await hostedChild(killed, decidedEvidence());
  assert.equal(deferrals(killed.rows).length, 0, "THE CLAIM: a dead holder never defers a round");
  assert.equal(killed.seen.claimKeys, 1);

  // (c) A pending row written by a still-running process is insufficient evidence in the hosted child.
  const pendingOnly = dispatcher(t);
  const legacy = await otherProcessReview(t, pendingOnly.ledgerPath, HEAD, true, false);
  assert.equal(legacy.child.exitCode, null);
  assert.equal(sweep.reviewInFlightAtDispatch(pendingOnly.pr, pendingOnly.ledgerPath), legacy.runId);
  await hostedChild(pendingOnly, decidedEvidence());
  assert.deepEqual(deferrals(pendingOnly.rows), []);
  assert.equal(pendingOnly.seen.claimKeys, 1);

  // (d) A record carries the identity of the process that acquired it. The identity is opaque to this check.
  const pid = 424242;
  const containerGeneration = { containerId: "fixture-container", initStart: "proc:1" };
  const holder = { pid, startTicks: "proc:7", containerGeneration };
  const record = { holder, pr_url: PR_URL, head_sha: HEAD, run_id: "old-review" };
  const read = { readDir: () => ["old.json"], readFile: () => JSON.stringify(record) };
  const processIdentity = (start: string) => () => ({ state: "alive" as const, start });
  const probe = { generation: () => containerGeneration, process: processIdentity(holder.startTicks) };
  assert.equal(liveReviewHeadHolders(killed.ledgerPath, HEAD, { ...read, probe }).length, 1);
  assert.equal(liveReviewHeadHolders(killed.ledgerPath, HEAD, { ...read, probe: {
    ...probe, process: processIdentity("proc:8"),
  } }).length, 0, "one start tick of difference proves this is a reused PID");
  assert.equal(liveReviewHeadHolders(killed.ledgerPath, HEAD, { ...read, probe: {
    ...probe, generation: () => ({ ...containerGeneration, initStart: "proc:9" }),
  } }).length, 0, "a different process generation cannot hold this record");
  assert.throws(() => liveReviewHeadHolders(killed.ledgerPath, HEAD, { ...read, probe: {
    ...probe, process: () => ({ state: "unknown", reason: "fixture denied process read" }),
  } }), /fixture denied process read/);
  assert.throws(() => liveReviewHeadHolders(killed.ledgerPath, HEAD, { ...read, probe: {
    ...probe, generation: () => ({ ...containerGeneration, initStart: "unknown" }),
  } }), /could not identify this process generation/);
});

test("W1-T15111 criterion 2: an unreadable record directory refuses the round instead of reading as no review", async (t) => {
  const d = dispatcher(t);
  const review = await otherProcessReview(t, d.ledgerPath);
  assert.ok(review.runId);
  const dir = reviewHeadHoldDir(d.ledgerPath);
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(dir, "not a directory");
  await assert.rejects(() => hostedChild(d, decidedEvidence()), /ENOTDIR/);
  assert.equal(d.seen.claimKeys, 0, "no branch claim without an answer");
  assert.equal(existsSync(dir), true);
});

test("W1-T15111 criterion 3: the hosted conflicted path records its owned-conflict round", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15111-owned-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "[]");
  const prUrl = "https://github.com/example/fixture/pull/15112";
  const pass = async (childDispatch: (control: sweep.DetachedFixControl) => unknown) => {
    const ledger: Row[] = [];
    writeFileSync(ledgerPath, "");
    let inProcess = 0;
    let envelopes = 0;
    let savedEnvelope: sweep.FixDispatchEnvelope | undefined;
    const children: Promise<unknown>[] = [];
    sweep.installDetachedWorkHost({
      hosts: new Set(["fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
      spawnFix: async ({ envelope }) => {
        envelopes++;
        savedEnvelope = envelope;
        const childId = `work-fix-dispatch-15112-${envelopes}`;
        const settled = runDetachedWork({ kind: "fix-dispatch", prNumber: 15112, headSha: HEAD, inputs: { envelope } },
          { runId: childId, taskId: "fixture-child" }, {
            config: { root } as Config, planPath,
            planSnapshot: () => ({ plan: loadPlan(planPath), staleDispatch: false }),
            readPr: async () => ({ state: "OPEN", headRefOid: HEAD }),
            hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
            dispatcher: () => ({ dispatchFix: async (_pr, _evidence, _phase, control) => childDispatch(control!) as never }),
          }).catch((error: unknown) => {
          assert.match(String(error), /dispatch declined before its branch claim/);
        });
        children.push(settled);
        return { runId: `work-fix-dispatch-15112-${envelopes}`, settled };
      },
    });
    t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
    const deps = {
      ledgerPath, runId: "owned-conflict-t15111", detachFixWait: true, readLedger: () => ledger,
      appendLine: (_p: string, row: Row) => { ledger.push(row); }, log: () => {},
      arm: () => assert.fail("a dirty PR cannot arm"), close: () => assert.fail("a dirty PR is not closed"), escalate: () => {},
      readMainTip: () => "b".repeat(40),
      dispatchFix: () => { inProcess++; return true; },
      claimFixAdmission: () => ({ admitted: true }), readActiveWorkerCount: () => 0,
      readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
      readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]", headRepoFork: false }),
      regenerateConflict: async () => ({ outcome: "fell-through", paths: [], reason: "no deterministic tier in this fixture" }),
      postConflictComment: () => {},
    } as unknown as sweep.SweepDeps;
    const pr = { prNumber: 15112, prUrl, headRefName: "review-replay-garden-1795800000000", headSha: HEAD, mergeState: "dirty",
      mergeableState: "dirty", checksState: "none", reviewState: "none", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
      lastActivityAt: new Date().toISOString(), createdAt: new Date().toISOString(),
      mergeConflict: { files: [{ path: "test/fixtures/review-replay/sample.ndjson", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "h", theirsLog: "m" },
    } as unknown as OpenPrView;
    await withLiveWritesAllowed(async () => {
      await sweep.runSweep([pr], deps);
      await sweep.drainDetachedSweepActions();
      await Promise.all(children);
    });
    sweep.installDetachedWorkHost(undefined);
    const rounds = (rows: readonly Record<string, unknown>[]) => rows.filter((row) => row.step === sweep.OWNED_CONFLICT_ROUND_STEP && row.round === "worker");
    return { envelopes, inProcess, savedEnvelope, childRounds: rounds(readLedgerLines(ledgerPath)), sweepRounds: rounds(ledger) };
  };

  const claimed = await pass((control) => { control.onBranchClaim?.(); control.onBranchClaim?.(); return true; });
  assert.equal(claimed.envelopes, 1, "the owned conflicted round was hosted in a fix child");
  assert.equal(claimed.inProcess, 0);
  assert.deepEqual(claimed.childRounds.map((row) => [row.pr_number, row.head_sha, row.main_sha, row.head_kind, row.task_id, row.lane, row.paths]),
    [[15112, HEAD, "b".repeat(40), "fleet", "PR-15112", "sweep-fix", ["test/fixtures/review-replay/sample.ndjson"]]],
    "THE CLAIM: the hosted round records one owned-conflict worker round at its branch claim");
  assert.deepEqual(claimed.sweepRounds, [], "the sweep does not record it a second time");

  const declined = await pass(() => { throw new Error("dispatch declined before its branch claim"); });
  assert.equal(declined.childRounds.length, 1, "a throw before the branch claim is still a round, as in process");

  const yielded = await pass(() => false);
  assert.equal(yielded.childRounds.length, 0, "a round that yielded to a live review before its claim records nothing");

  const moved = await pass((control) => { control.onHeadMovedDeferred?.(); return false; });
  assert.equal(moved.childRounds.length, 1, "a moved-head deferral is recorded, as in process");

  const adoptedRounds: Row[] = [];
  const baseSha = "e".repeat(40);
  const conflict = { files: [
    { path: "test/fixtures/review-replay/new.ndjson", oursDeleted: 2, theirsDeleted: 3 },
    { path: "test/fixtures/review-replay/other.ndjson", oursDeleted: 0, theirsDeleted: 1 },
  ], oursLog: "h2", theirsLog: "m2" };
  const readOwnedConflictSnapshot = async (pr: OpenPrView) => {
    assert.equal(pr.headSha, MOVED);
    return { baseSha, mergeConflict: conflict };
  };
  await sweep.runFixDispatchChild({ envelope: claimed.savedEnvelope }, {
    readLivePr: async () => ({ state: "OPEN", headSha: MOVED }),
    readMergeFacts: async () => ({ mergeable: "CONFLICTING", headSha: MOVED }),
    readOwnedConflictSnapshot,
    readTask: () => ({ found: false }), hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
    dispatcher: () => ({ dispatchFix: async (pr, _evidence, _phase, control) => {
      assert.equal(pr.headSha, MOVED);
      control?.onBranchClaim?.();
      return true;
    } }),
    log: (step, extra) => {
      if (step === sweep.OWNED_CONFLICT_ROUND_STEP) adoptedRounds.push({ step, ...extra });
    },
  });
  assert.deepEqual(adoptedRounds.map((row) => [row.head_sha, row.main_sha, row.paths]),
    [[MOVED, baseSha, conflict.files.map((file) => file.path)]], "the adopted head records its own conflict paths and base");

  const mergeBase = "f".repeat(40);
  for (const available of [true, false]) {
    writeFileSync(ledgerPath, "");
    let dispatches = 0;
    const compareReads: string[] = [];
    const run = () => runDetachedWork({ kind: "fix-dispatch", inputs: { envelope: claimed.savedEnvelope } },
      { runId: "fixture-moved-conflict", taskId: "PR-15112" }, {
        config: { root } as Config, planPath, planSnapshot: () => ({ plan: loadPlan(planPath), staleDispatch: false }),
        hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
        readPr: async ([verb, path]) => {
          if (verb === "pr") return { state: "OPEN", headRefOid: MOVED };
          if (path === "repos/example/fixture/pulls/15112") {
            return { mergeable: false, head: { sha: MOVED }, base: { sha: baseSha } };
          }
          assert.ok(path);
          if (path.includes("/contents/")) return { encoding: "base64", content: Buffer.from(path).toString("base64") };
          compareReads.push(path);
          if (!available) throw new Error("compare unavailable");
          if (path.endsWith(`${baseSha}...${MOVED}`)) return { merge_base_commit: { sha: mergeBase }, files:
            conflict.files.map((file) => ({ filename: file.path, deletions: file.oursDeleted })) };
          assert.equal(path, `repos/example/fixture/compare/${mergeBase}...${baseSha}`);
          return { files: conflict.files.map((file) => ({ filename: file.path, deletions: file.theirsDeleted })) };
        },
        dispatcher: () => ({ dispatchFix: (pr, evidence, _phase, control) => {
          dispatches++;
          assert.equal(pr.headSha, MOVED);
          assert.equal(evidence.baseSha, baseSha);
          assert.deepEqual(evidence.mergeConflict?.files, conflict.files);
          control?.onBranchClaim?.();
          return true;
        } }),
      });
    if (available) await withLiveWritesAllowed(run);
    else await assert.rejects(() => withLiveWritesAllowed(run), /conflict snapshot could not be read.*compare unavailable/);
    assert.equal(dispatches, Number(available));
    assert.deepEqual(compareReads, [
      `repos/example/fixture/compare/${baseSha}...${MOVED}`,
      ...(available ? [`repos/example/fixture/compare/${mergeBase}...${baseSha}`] : []),
    ]);
    const workerRounds = readLedgerLines(ledgerPath).filter((row) => row.step === sweep.OWNED_CONFLICT_ROUND_STEP);
    assert.deepEqual(workerRounds.map((row) => [row.head_sha, row.main_sha, row.paths]),
      available ? [[MOVED, baseSha, conflict.files.map((file) => file.path)]] : []);
  }
});
