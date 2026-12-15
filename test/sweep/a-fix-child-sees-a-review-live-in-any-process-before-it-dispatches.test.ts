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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import * as sweep from "#src/lib/sweep.js";
import type { FixDispatchEvidence, OpenPrView } from "#src/lib/sweep.js";
import type { Config } from "#src/lib/config.js";
import { holdReviewHead, liveReviewHeadHolders, postReviewPending } from "#src/lib/review.js";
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

interface Reviewer { child: ChildProcess; runId: string; release: () => Promise<void>; kill: () => Promise<void> }

/** A review in ANOTHER process: the real holdReviewOfHead, then the real postReviewPending (its GitHub post faked) on
 *  `ledgerPath`. It stays alive until killed; `release` ends its hold (the review ended) while the process lives on, as
 *  the daemon's process outlives the review it ran. */
async function otherProcessReview(t: TestContext, ledgerPath: string, head = HEAD, publish = true, takeHold = true): Promise<Reviewer> {
  const runId = `review-PR15111-${head.slice(0, 4)}-${Date.now()}`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { holdReviewOfHead } from "#src/lib/sweep.js";
    import { postReviewPending } from "#src/lib/review.js";
    const [ledgerPath, sha, taskId, runId, prUrl, publish, takeHold] = process.argv.slice(1);
    const release = takeHold === "true" ? holdReviewOfHead({ prUrl, headSha: sha }, { ledgerPath, runId }) : () => {};
    const result = publish === "true" && await postReviewPending({ owner: "o", repo: "fixture", ledgerPath, sha, taskId, runId, prUrl,
      reviewInputDigest: "t15111-input",
      fetchLifecycle: () => ({ merged: false, closed: false }), fetchStatus: () => ({ statuses: [] }), post: () => {} });
    process.on("message", (m) => { if (m === "release") { release(); process.send("released"); } });
    process.send({ posted: result !== false && result.posted });
    setInterval(() => {}, 1 << 30);
  `, ledgerPath, head, TASK, runId, PR_URL, String(publish), String(takeHold)], { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  const kill = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } };
  t.after(kill);
  const posted = await Promise.race([once(child, "message").then(([m]) => m),
    exited.then(([code]) => assert.fail(`the review exited before posting its claim (${String(code)})`))]);
  assert.deepEqual(posted, { posted: publish });
  const release = async () => {
    const done = once(child, "message");
    child.send("release");
    assert.equal((await done)[0], "released");
  };
  return { child, runId, release, kill };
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
        // W1-T17013: no CI run for the head is live, so this CI-red round's act-time read lets it proceed.
        readCiRuns: async () => ({ workflow_runs: [] }),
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

test("W1-T15111 criterion 1: a fix child defers on a live review when its live PR read fails", async (t) => {
  // The production child (src/run-task.ts runFixDispatchWork) reads the PR's live state before dispatchFix. That read can time
  // out, and a review that took its hold after the spawn must still defer the round instead of refusing the child.
  const run = async (d: ReturnType<typeof dispatcher>, readPr: () => Promise<unknown>) => {
    const planPath = join(d.root, "tasks.yaml");
    writeFileSync(planPath, "[]");
    const envelope = sweep.buildFixDispatchEnvelope(d.pr, decidedEvidence(), { fixKey: `${TASK}@${HEAD}`, decidedAtMs: 1 });
    const childRows: Row[] = [];
    const settled = await withLiveWritesAllowed(() => runDetachedWork(
      { kind: "fix-dispatch", prNumber: d.pr.prNumber, headSha: HEAD, inputs: { envelope: JSON.parse(JSON.stringify(envelope)) } },
      { runId: "fixture-fix-child", taskId: TASK }, {
        config: { root: d.root } as Config, planPath,
        planSnapshot: () => ({ plan: loadPlan(planPath), staleDispatch: false }),
        readPr: readPr as never,
        hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
        dispatcher: () => ({ dispatchFix: d.effects.dispatchFix! }),
        log: (step: string, extra?: Record<string, unknown>) => { childRows.push({ step, ...extra }); },
      })).then(() => undefined, (error: unknown) => error);
    return { childRows, settled };
  };
  const timedOut = async () => { throw new Error("gh pr view timed out"); };

  // A hold taken while the live PR read is in flight: the read then times out.
  const lateRun = "review-PR15111-live-read";
  let releaseLate: (() => void) | undefined;
  const late = dispatcher(t);
  t.after(() => releaseLate?.());
  const during = await run(late, async () => {
    releaseLate = sweep.holdReviewOfHead({ prUrl: PR_URL, headSha: HEAD }, { ledgerPath: late.ledgerPath, runId: lateRun });
    return timedOut();
  });
  assert.equal(during.settled, undefined, "a deferral settles the child; it is not a refusal");
  assert.deepEqual(deferrals(during.childRows).map((row) => [row.head_sha, row.review_run]), [[HEAD, lateRun]],
    "THE CLAIM: the hold is read again when the live PR read fails");
  assert.equal(during.childRows.some((row) => row.step === "sweep.fix.child_refused"), false);
  assert.equal(late.seen.claimKeys, 0);

  // A hold that already stands when the child starts: no network read is made at all.
  const held = dispatcher(t);
  const review = await otherProcessReview(t, held.ledgerPath, HEAD, false);
  let reads = 0;
  const before = await run(held, async () => { reads++; return timedOut(); });
  assert.equal(before.settled, undefined);
  assert.equal(reads, 0, "the hold is read before the live PR read");
  assert.deepEqual(deferrals(before.childRows).map((row) => row.review_run), [review.runId]);

  // With no review, the failed read still refuses the child.
  const quiet = dispatcher(t);
  const refused = await run(quiet, timedOut);
  assert.match(String(refused.settled), /fix dispatch refused: the recheck could not read its evidence/);
  assert.deepEqual(deferrals(refused.childRows), []);
  assert.ok(refused.childRows.some((row) => row.step === "sweep.fix.child_refused"));
});

test("W1-T15111 criterion 1: every early exit of a fix child reads the hold of each head it held", async (t) => {
  // The class, not one exit: any refusal or error before the branch claim reads the hold again, for the decided head, a
  // head the recheck adopted, and a head dispatchFix adopted. After the claim a round ran, and its error stands.
  const d = dispatcher(t);
  const review = await otherProcessReview(t, d.ledgerPath, MOVED, false);
  const conflicted: FixDispatchEvidence = { ...decidedEvidence(HEAD), mergeConflict: { files: [], oursLog: "", theirsLog: "" } };
  const child = (evidence: FixDispatchEvidence, overrides: Partial<sweep.FixDispatchChildPorts>) => {
    const rows: Row[] = [];
    const envelope = sweep.buildFixDispatchEnvelope(d.pr, evidence, { fixKey: `${TASK}@${HEAD}`, decidedAtMs: 1 });
    const settled = withLiveWritesAllowed(() => sweep.runFixDispatchChild({ envelope: JSON.parse(JSON.stringify(envelope)) }, {
      readLivePr: async () => ({ state: "OPEN", merged: false, headSha: HEAD }),
      readMergeFacts: async () => ({ mergeable: "CONFLICTING", headSha: MOVED }),
      readTask: () => ({ found: true, merged: false, retired: false }),
      hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
      dispatcher: () => assert.fail("no dispatcher in this case"),
      reviewInFlight: (pr) => sweep.liveReviewOfHead(pr, d.ledgerPath),
      log: (step, extra) => { rows.push({ step, ...extra }); },
      ...overrides,
    })).then(() => undefined, (error: unknown) => error);
    return settled.then((error) => ({ rows, error }));
  };

  // The recheck adopts MOVED (still conflicting, reviewed elsewhere), then its plan read fails.
  const planFailed = await child(conflicted, {
    readLivePr: async () => ({ state: "OPEN", merged: false, headSha: MOVED }),
    readTask: () => { throw new Error("plan fetch failed"); },
  });
  assert.equal(planFailed.error, undefined, "a deferral settles the child");
  assert.deepEqual(deferrals(planFailed.rows).map((row) => [row.head_sha, row.review_run]), [[MOVED, review.runId]],
    "THE CLAIM: the refusal reads the hold of the head the recheck adopted");
  assert.equal(planFailed.rows.some((row) => row.step === "sweep.fix.child_refused"), false, "the refusal row is replaced");

  // dispatchFix adopts MOVED itself and then throws before its branch claim.
  const movedPr = { ...d.pr, headSha: MOVED };
  const innerAdopted = await child(decidedEvidence(), {
    dispatcher: () => ({ dispatchFix: async (_pr, _evidence, _phase, control) => {
      control?.onHeadAdopted?.(movedPr);
      throw new Error("worktree preparation failed");
    } }),
  });
  assert.equal(innerAdopted.error, undefined);
  assert.deepEqual(deferrals(innerAdopted.rows).map((row) => [row.head_sha, row.review_run]), [[MOVED, review.runId]],
    "an error after dispatchFix adopted a head reads that head's hold");

  // After the branch claim a round ran: its error stands, and no deferral is written.
  const claimed = await child(decidedEvidence(), {
    dispatcher: () => ({ dispatchFix: async (_pr, _evidence, _phase, control) => {
      control?.onHeadAdopted?.(movedPr);
      control?.onBranchClaim?.();
      throw new Error("the worker failed");
    } }),
  });
  assert.match(String(claimed.error), /the worker failed/);
  assert.deepEqual(deferrals(claimed.rows), []);

  // With no review on any held head, a refusal is still written and thrown.
  await review.release();
  const quiet = await child(decidedEvidence(), { readTask: () => { throw new Error("plan fetch failed"); } });
  assert.match(String(quiet.error), /fix dispatch refused: the recheck could not read its evidence \(plan fetch failed\)/);
  assert.ok(quiet.rows.some((row) => row.step === "sweep.fix.child_refused"));
  assert.deepEqual(deferrals(quiet.rows), []);

  // A hold that cannot be read refuses the child: it is never read as no review.
  const unreadable = await child(decidedEvidence(), { reviewInFlight: () => { throw new Error("EACCES: review-heads"); } });
  assert.match(String(unreadable.error), /fix dispatch refused: the review head hold could not be read \(EACCES: review-heads\)/);
  assert.deepEqual(deferrals(unreadable.rows), []);
});

test("W1-T15111 criterion 1: the daemon holds a head under the attempt id its review writes on its rows", async (t) => {
  // A deferral names the hold's run. The daemon's hold must name an id the review's own rows carry (review_attempt_id),
  // so the wait ends with the review: never the sweep's run id, which no review row carries, even when no attempt id came in.
  sweep.installDetachedWorkHost(undefined);
  const seen: Array<{ attempt: unknown; holders: string[] }> = [];
  const d = dispatcher(t, HEAD, (async (_prNumber: number, _plan?: boolean, attempt?: string) => {
    seen.push({ attempt, holders: liveReviewHeadHolders(d.ledgerPath, HEAD).map((holder) => holder.run_id) });
    return 0;
  }) as never);
  await d.effects.postReview!(d.pr, { kind: "full-review" }, "review-PR15111-given");
  await d.effects.postReview!(d.pr, { kind: "full-review" });
  assert.deepEqual(seen[0], { attempt: "review-PR15111-given", holders: ["review-PR15111-given"] }, "a given attempt id is held");
  assert.match(String(seen[1]?.attempt), /^review-PR15111-[0-9a-f-]{36}$/, "with none given, the daemon mints one and hands it on");
  assert.deepEqual(seen[1]?.holders, [seen[1]?.attempt], "THE CLAIM: the hold names the id the review carries, never the sweep run");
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
  await review.release();
  assert.equal(review.child.exitCode, null, "the review's process is still alive");
  await hostedChild(ended, decidedEvidence());
  assert.equal(deferrals(ended.rows).length, 0, "THE CLAIM: a released holder never defers a round, though its pid is alive");
  assert.equal(ended.seen.claimKeys, 1, "the round takes its branch claim as today");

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

test("W1-T15111 criterion 2: a single release whose unlink the kernel denies still ends the hold", async (t) => {
  // Production releases once (the daemon's settlement callback never retries), and the holder process stays up. A denied
  // unlink must still leave the review reading as ended, or it defers fix rounds for as long as the daemon lives.
  const d = dispatcher(t);
  const denied = () => { throw Object.assign(new Error("EACCES: permission denied, unlink"), { code: "EACCES" }); };
  const release = holdReviewHead({ prUrl: PR_URL, headSha: HEAD }, { ledgerPath: d.ledgerPath, runId: "review-unlink-denied" },
    { remove: denied });
  const dir = reviewHeadHoldDir(d.ledgerPath);
  assert.equal(liveReviewHeadHolders(d.ledgerPath, HEAD).length, 1, "positive control: the record reads live while held");
  release();
  assert.equal(readdirSync(dir).length, 1, "the denied unlink left the file in place");
  assert.deepEqual(liveReviewHeadHolders(d.ledgerPath, HEAD), [], "THE CLAIM: one release ends the hold although the file stays");
  const fixRows = await hostedChild(d, decidedEvidence());
  assert.deepEqual(deferrals(d.rows), [], "the ended review never defers a round");
  assert.equal(fixRows.some((row) => row.step === "sweep.fix.child_refused"), false);
  assert.equal(d.seen.claimKeys, 1, "the round dispatches");

  // When the record can be neither rewritten nor removed, the release throws and keeps its hold, so the failure is seen.
  const stuck = dispatcher(t);
  const stuckRelease = holdReviewHead({ prUrl: PR_URL, headSha: HEAD }, { ledgerPath: stuck.ledgerPath, runId: "review-stuck" },
    { remove: denied });
  const stuckDir = reviewHeadHoldDir(stuck.ledgerPath);
  const recordPath = join(stuckDir, readdirSync(stuckDir)[0]!);
  const record = readFileSync(recordPath, "utf8");
  rmSync(recordPath);
  mkdirSync(recordPath);
  assert.throws(stuckRelease, /EACCES/, "neither step landed: the release reports it");
  rmSync(recordPath, { recursive: true });
  writeFileSync(recordPath, record);
  assert.equal(liveReviewHeadHolders(stuck.ledgerPath, HEAD).length, 1, "the hold is kept for a release that can still land");
  stuckRelease();
  assert.deepEqual(liveReviewHeadHolders(stuck.ledgerPath, HEAD), [], "a later release ends it once the record is writable");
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
  await sweep.runFixDispatchChild({ envelope: claimed.savedEnvelope }, {
    readLivePr: async () => ({ state: "OPEN", headSha: MOVED }),
    readMergeFacts: async () => ({ mergeable: "CONFLICTING", headSha: MOVED }),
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
  assert.deepEqual(adoptedRounds.map((row) => row.head_sha), [MOVED], "the attempt is recorded against the adopted head");
  assert.deepEqual(adoptedRounds.map((row) => [row.paths, row.decided_head_sha]), [[undefined, HEAD]],
    "the decided head's conflict paths never ride under the adopted head; the row names the head they came from");
});
