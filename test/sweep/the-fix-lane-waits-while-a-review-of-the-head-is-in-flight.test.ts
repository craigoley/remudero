/**
 * W1-T15005: a fix round pushed while a review of the PR's head is still running supersedes that review, which then refuses
 * to post ("review input changed after this verdict started"). OBSERVED 2026-11-26: about 12 of 276 review runs ended so,
 * and under CPU contention a review takes 30 to 90 minutes. The sweep's fix dispatch now waits while a live review owns the
 * PR's current head, and dispatches as before once that review settles or its owner is proven dead.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import * as sweep from "#src/lib/sweep.js";
import type { FixDispatchEnvelope, FixDispatchEvidence, OpenPrView, RollupCheckEntry } from "#src/lib/sweep.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { reviewCommand, runReview, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { postReviewPending } from "#src/lib/review.js";
import { createDetachedWorkHost, readWorkSpec, spawnRunChild } from "#src/lib/run-child.js";
import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ghStubPath } from "#test/helpers/gh-stub.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "a".repeat(40);
const OTHER = "c".repeat(40);
const TASK = "W1-T15005X";
const BRANCH = `run-${TASK}-1795700000000`;
const PR_URL = "https://github.com/o/fixture/pull/15005";
const RED: RollupCheckEntry[] = [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }];
const EVIDENCE: FixDispatchEvidence = { unmetCriteria: [], ciFailures: [{ name: "ci", logTail: "red at the head" }] };

type Row = { step: string } & Record<string, unknown>;

let liveSeq = 0;
/** A review of `head` running in this process, through the real review mutex a review run child holds
 *  (registerChildWork) until it settles. Returns its settle. */
function liveReview(view: Pick<OpenPrView, "prNumber" | "taskId" | "reviewInputDigest">, head = HEAD): () => void {
  const runId = `t15005-live-${++liveSeq}`;
  sweep.registerChildWork({ runId, kind: "review", taskId: view.taskId ?? "PR-15005", prNumber: view.prNumber, headSha: head,
    reviewKey: `${sweep.reviewOutcomeTaskIdFor(view)}@${head}` });
  return () => { sweep.settleChildWork(runId); };
}

/** The sweep's real fix dispatch over a ledger holding `ledger`, with every effect past the deferral point faked. By
 *  default a review of the head is running (`live`); `live: false` is a review that ended by an exit writing no row. */
function dispatcher(t: TestContext, ledger: Row[] | "unreadable", view: Partial<OpenPrView> = {}, live: boolean | string = true,
  beforeBranchClaim?: (ledgerPath: string) => void, persistEffects = false) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15005-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const head = view.headSha ?? HEAD;
  for (const dir of ["state/inflight", "repos/fixture", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  const ledgerPath = join(root, "state/ledger.ndjson");
  // A live ledger not yet written: the read fails with ENOENT.
  if (ledger !== "unreadable") appendFileSync(ledgerPath, ledger.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const rows: Row[] = [];
  const append = (row: Row) => appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`);
  const seen = { claimKeys: 0, dispatched: 0 };
  const task = { id: TASK, title: "repair", files: [], acceptance: [], verify: "auto", status: "queued", risk: "low" };
  const effects = sweep.buildSweepEffects({
    owner: "o", repo: "fixture", localRepoName: "remudero", repoRoot: REPO_ROOT, config: { root, claudeBin: "/bin/true" } as Config,
    ledgerPath, runId: "SWEEP-T15005",
    plan: { tasks: [task], byId: new Map([[task.id, task]]) }, policy: sweep.DEFAULT_SWEEP_POLICY,
    log: (step: string, extra?: Record<string, unknown>) => {
      const row = { step, ...extra };
      rows.push(row);
      if (persistEffects) append(row);
    },
    say: () => {}, reviewRunner: async () => 0, issuesImpl: { create: () => assert.fail("no issue") },
    stallNotice: () => {}, armImpl: () => "armed", armSessionPrsOverride: false, updateBranchImpl: async () => "updated",
    captureRepairFeedbackImpl: () => {}, ghRunImpl: () => {}, disarmImpl: () => undefined,
    readJsonImpl: async () => ({}), updatePrBodyImpl: async () => {},
    registeredWorktreeOwnerImpl: () => { beforeBranchClaim?.(ledgerPath); return undefined; },
    registeredOwnerRecovery: { capture: () => { throw new Error("owner snapshot unreadable in this fixture"); }, remove: () => undefined },
    boundedWorktreeOwnerPathImpl: (path: string) => path,
    dispatchFixPreflightStandDownImpl: async () => undefined,
    fixBranchClaimKeyImpl: () => { seen.claimKeys++; return "t15005-claim"; },
    createFixRungWorktreeImpl: () => undefined, captureWorktreeSnapshotImpl: () => ({ headSha: head }),
    buildFixRungDispatchArgsImpl: () => { seen.dispatched++; return {}; },
    openTaskIdsFromPlanImpl: () => new Set([task.id]), readPackageScriptsImpl: () => ({}), worktreeRemoveImpl: () => {},
    ghJsonImpl: (args: string[]) => args[0] === "pr" ? { headRefName: BRANCH, headRefOid: head, body: "", files: [] }
      : { state: "open", head: { sha: head }, mergeable_state: "clean" },
    restRollupForImpl: async () => RED,
    readRequiredContextsImpl: () => ["ci"],
    fetchCiFailuresImpl: () => EVIDENCE.ciFailures,
    runFixRungImpl: async (args: { deps: { log(step: string, fields: object): void } }) => {
      if (persistEffects && view.scannerBlocker === undefined) {
        args.deps.log("fix.dispatch", { run_id: "fixture-fix-rung", head_sha: head, mode: "ci" });
        return { outcome: "done", strikes: 1, retriggers: 0 };
      }
      return { outcome: "stood_down", strikes: 0, retriggers: 0 };
    },
  } as unknown as sweep.BuildSweepEffectsDeps);
  const pr = { prNumber: 15005, taskId: TASK, headSha: HEAD, headRefName: BRANCH, priorStrikes: 0, prUrl: PR_URL,
    checksState: "red", mergeState: "clean", reviewState: "pending", unmetCriteria: [], ...view } as unknown as OpenPrView;
  const dispatch = async () => {
    const settle = live === false ? undefined : liveReview(pr, typeof live === "string" ? live : head);
    try { return await effects.dispatchFix!(pr, EVIDENCE); } finally { settle?.(); }
  };
  return { rows, seen, dispatch, effects, ledgerPath, pr, root, append };
}

const claim = (run: string, head = HEAD, extra: Record<string, unknown> = {}): Row =>
  ({ step: "review.pending_posted", run_id: run, pr_url: PR_URL, task_id: TASK, head_sha: head, ts: "2026-11-26T16:00:00.000Z", ...extra });
const settled = (run: string, step = "review.posted"): Row =>
  ({ step, run_id: run, pr_url: PR_URL, task_id: TASK, head_sha: HEAD, state: "failure", ts: "2026-11-26T16:30:00.000Z" });
const deferrals = (rows: Row[]) => rows.filter((row) => row.step === "sweep.fix_deferred_review_in_flight");

test("W1-T15005 criterion 1: a fix round waits while a review of the current head is in flight", async (t) => {
  const { owner } = await otherProcessOwner(t);
  const pending = claim("review-PR15005-live", HEAD, owner);
  const live = liveSweepFixture(t, [pending]);
  await live.pass();
  live.assertWait("review-PR15005-live");
  assert.equal(live.seen.dispatched, 0);

  const d = dispatcher(t, [claim("review-PR15005-1")]);
  const outcome = await d.dispatch();
  assert.match(sweep.fixRoundNotRunReason(outcome) ?? "", /fix round waits: review review-PR15005-1/);
  assert.equal(sweep.dispatchFixSpent(outcome), false, "and spends no strike");
  assert.deepEqual(deferrals(d.rows).map((row) => [row.pr_number, row.head, row.review_run]), [[15005, HEAD, "review-PR15005-1"]],
    "THE CLAIM: one row names the review run");
  assert.equal(d.seen.claimKeys, 0, "no branch claim is taken");
  assert.equal(d.seen.dispatched, 0);
  // A takeover's new owner is the one in flight.
  const taken = dispatcher(t, [claim("review-PR15005-1"), claim("review-PR15005-2", HEAD, { took_over_run_id: "review-PR15005-1" })]);
  await taken.dispatch();
  assert.deepEqual(deferrals(taken.rows).map((row) => row.review_run), ["review-PR15005-2"]);

  // OBSERVED 2026-11-27 (review of 198c86322): a live `rmd review` in its own process wrote its claim with owner pid
  // "active", yet the sweep's mutex held no key for it, so a real runSweep on red CI wrote 0 deferrals and took the claim.
  // A review owned by ANOTHER live process on this host holds the head too, with no key in this process's mutex.
  const operatorClaim = [claim("review-PR15005-op", HEAD, owner)];
  const elsewhere = dispatcher(t, operatorClaim, {}, false);
  assert.match(sweep.fixRoundNotRunReason(await elsewhere.dispatch()) ?? "", /fix round waits: review/, "THE CLAIM: another process's live review holds the round");
  assert.deepEqual(deferrals(elsewhere.rows).map((row) => [row.pr_number, row.head, row.review_run]), [[15005, HEAD, "review-PR15005-op"]],
    "THE CLAIM: one row names the other process's review run");
  assert.equal(elsewhere.seen.claimKeys, 0, "no branch claim is taken");
  // The same through one real sweep pass with the run-child host on: the sweep defers before any fix child is spawned.
  const swept = dispatcher(t, operatorClaim, {}, false);
  const hosted = await hostedPass(t, swept, undefined);
  assert.deepEqual(hosted.envelopes, [], "THE CLAIM: no fix child is spawned while another process's review is live");
  assert.deepEqual(deferrals(hosted.sweepRows).map((row) => row.review_run), ["review-PR15005-op"]);
  assert.equal(swept.seen.claimKeys, 0);

  // OBSERVED 2026-11-28 (review of 3c2e9e095b): the daemon's own task review (run-task-verb -> runReview, run child off)
  // posted its pending claim under the daemon's pid and held nothing the sweep reads, so a real runSweep on red CI took
  // the branch claim with 0 deferrals. Every path that posts a pending claim in the sweep's process is driven for real.
  await daemonTaskReviewHoldsItsHead(t);
  await reviewCommandHoldsItsHead(t);
  await sweepReviewLaneHoldsItsHead(t);
});

test("W1-T15005 criterion 2: a fix round dispatches once the review ends or its owner dies", async (t) => {
  // A prior rung handed this head back after writing fix.dispatch. A distinct preparation can
  // then meet a fresh review claim, whether the sweep awaits the preparation or hosts it.
  for (const [route, ending] of [
    ["child", "dead"], ["detached", "posted"], ["inline", "posted"], ["codeql-child", "posted"],
  ] as const) {
    const run = `review-PR15005-${route}`;
    const { owner, kill } = await otherProcessOwner(t);
    const earlier: Row[] = route === "codeql-child" ? [] : [
      { step: "fix.dispatch", run_id: "prior-rung", pr_number: 15005, task_id: TASK, head_sha: HEAD, mode: "ci" },
      { step: "fix.stood_down", run_id: "prior-rung", task_id: TASK, head_sha: HEAD, sha: HEAD,
        site: "rung.ci_handoff", outcome: "handed_off", owner: "sweep" },
    ];
    let arrived = false;
    const fixture = liveSweepFixture(t, earlier, route, (ledgerPath) => {
      if (arrived) return;
      arrived = true;
      appendFileSync(ledgerPath, `${JSON.stringify(claim(run, HEAD, owner))}\n`);
    });
    await fixture.pass();
    fixture.assertWait(run);
    assert.equal(fixture.seen.dispatched, 0, `${route}: no worker was prepared during the review`);
    assert.equal(fixture.rowsOf("fix.dispatch").length, earlier.length === 0 ? 0 : 1);
    const waitingDisposition = fixture.rowsOf("sweep.disposed").at(-1);

    if (ending === "posted") fixture.append(settled(run));
    else await kill();
    await fixture.pass();
    assert.equal(fixture.seen.dispatched, 1, `${route}: the ended review releases the deferred attempt`);
    await fixture.pass();
    assert.equal(fixture.seen.dispatched, 1, `${route}: the resumed round dispatches only once`);
    assert.equal(waitingDisposition?.acted, route !== "inline", "a child handoff can precede the deferral receipt");
  }

  const ended: Array<[string, Row[], Partial<OpenPrView>]> = [
    ["a posted verdict", [claim("review-PR15005-1"), settled("review-PR15005-1")], {}],
    ["a stood-down review", [claim("review-PR15005-1"), settled("review-PR15005-1", "review.stood_down")], {}],
    ["a post refusal", [claim("review-PR15005-1"), settled("review-PR15005-1", "review.post_refused")], {}],
    ["an owner proven dead", [claim("review-PR15005-1")], { reviewPendingOwnerDead: true, reviewPendingOwnerRunId: "review-PR15005-1" }],
  ];
  for (const [why, ledger, view] of ended) {
    const d = dispatcher(t, ledger, view);
    await d.dispatch();
    assert.equal(deferrals(d.rows).length, 0, `THE CLAIM: ${why} ends the wait`);
    assert.equal(d.seen.claimKeys, 1, `${why}: the round takes its branch claim as today`);
  }
  // Positive control: the same dead proof for ANOTHER run leaves the live one waiting.
  const other = dispatcher(t, [claim("review-PR15005-1")], { reviewPendingOwnerDead: true, reviewPendingOwnerRunId: "review-PR15005-0" });
  await other.dispatch();
  assert.equal(deferrals(other.rows).length, 1, "a proof about another run does not end this one");

  // A review owned by another process: it waits while that process lives, and dispatches once it is gone.
  const { owner, kill } = await otherProcessOwner(t);
  const operatorClaim = [claim("review-PR15005-op", HEAD, owner)];
  const alive = dispatcher(t, operatorClaim, {}, false);
  await alive.dispatch();
  assert.equal(deferrals(alive.rows).length, 1, "positive control: the other process's review is live");
  await kill();
  const gone = dispatcher(t, operatorClaim, {}, false);
  await gone.dispatch();
  assert.equal(deferrals(gone.rows).length, 0, "THE CLAIM: an owner process that died ends the wait");
  assert.equal(gone.seen.claimKeys, 1, "the round takes its branch claim as today");
});

test("W1-T15005 criterion 1: a fix round waits while a review of the current head is in flight after dispatch preparation", async (t) => {
  const { owner } = await otherProcessOwner(t);
  const run = "review-PR15005-during-prep";
  let prepared = false;
  const d = dispatcher(t, [], { reviewState: "none" }, false, (ledgerPath) => {
    prepared = true;
    appendFileSync(ledgerPath, `${JSON.stringify(claim(run, HEAD, owner))}\n`);
  });
  const carried = sweep.decideReviewInFlight(d.pr, EVIDENCE, d.ledgerPath);
  assert.deepEqual(carried.reviewInFlight, { headSha: HEAD, checked: true });

  assert.match(sweep.fixRoundNotRunReason(await d.effects.dispatchFix!(d.pr, carried)) ?? "", /fix round waits: review/);
  assert.equal(prepared, true, "the review arrives during dispatch preparation");
  assert.deepEqual(d.seen, { claimKeys: 0, dispatched: 0 });
  assert.deepEqual(deferrals(d.rows).map((row) => [row.pr_number, row.head, row.review_run]), [[15005, HEAD, run]]);
});

test("W1-T15005 criterion 1: a fix round waits while a review of the current head is in flight across child admission", async (t) => {
  const oldRun = "review-PR15005-ended-in-daemon";
  const oldClaim = claim(oldRun, HEAD, { owner_pid: process.pid, owner_started_at: new Date().toISOString(), host: hostname() });
  const d = dispatcher(t, [oldClaim], { reviewState: "none" }, false);
  const stateRoot = dirname(d.ledgerPath);
  const engineHash = "b".repeat(64);
  const engine = join(stateRoot, "engines", engineHash);
  mkdirSync(engine, { recursive: true });
  writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha: HEAD, sourceHash: engineHash, builtAt: Date.now() }));
  const entry = join(engine, "entry.cjs");
  writeFileSync(entry, 'process.stdout.write("detached-work-v1:" + process.argv[3]);\n');

  const rows: Row[] = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  let spawnCalls = 0;
  let childReviewReads: unknown;
  let inProcessCalls = 0;
  let reservationReleases = 0;
  let permits = 0;
  let reservations = 0;
  const reservation = { id: "fix-memory", releaseOccupancy: () => { reservationReleases++; } } as LearnedReservation;
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let grant!: (reservation: LearnedReservation) => void;
  const pending = new Promise<LearnedReservation>((resolve) => { grant = resolve; });
  sweep.installDetachedWorkHost(createDetachedWorkHost({
    stateRoot, root: d.root, repoDir: d.root, repo: "fixture", log, readMode: () => "on",
    readLedger: () => [{ step: "daemon.freshness_drain.completed", duration_ms: 9_000,
      waited_on: [{ what: "detached", kind: "fix-dispatch", settled_after_ms: 6_000 }] }],
    spawn: (input) => spawnRunChild(input, {
      mainSha: async () => HEAD, engine: { isCurrent: () => true },
      launch: () => ({ kind: "bundle", argv: [entry], cwd: d.root, engineRoot: engine, reason: "fixture" }),
      reserve: async () => {
        if (++reservations !== 1) return reservation;
        enter();
        return pending;
      },
      spawn: (_command, argv) => {
        spawnCalls++;
        const work = readWorkSpec(argv.at(-1)!);
        assert.ok(work && work !== "malformed");
        const envelope = sweep.readFixDispatchEnvelope(work.inputs?.envelope);
        assert.ok(envelope);
        childReviewReads = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
          import { reviewInFlightAtDispatch } from "#src/lib/sweep.js";
          const [path, raw] = process.argv.slice(1);
          const { pr, evidence } = JSON.parse(raw);
          console.log(JSON.stringify([
            reviewInFlightAtDispatch(pr, path),
            reviewInFlightAtDispatch(pr, path, evidence.reviewInFlight?.inactiveLocalClaims),
          ]));
        `, d.ledgerPath, JSON.stringify(envelope)], { cwd: REPO_ROOT, encoding: "utf8" }));
        throw new Error("fixture stops at child spawn");
      },
    }),
  }));
  t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
  const deps = {
    ledgerPath: d.ledgerPath, runId: "SWEEP-T15005-admission", detachFixWait: true,
    readLedger: () => rows, appendLine: (_path: string, row: Row) => { rows.push(row); }, log,
    arm: () => {}, close: () => assert.fail("a red PR cannot merge"), escalate: () => {},
    dispatchFix: () => { inProcessCalls++; },
    fixAdmissionLockDir: join(stateRoot, "fix-admission"),
    claimFixAdmission: () => {
      permits++;
      return { admitted: true, release: () => { permits--; } };
    },
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
  } as unknown as sweep.SweepDeps;

  const run = "review-PR15005-during-admission";
  await withLiveWritesAllowed(async () => {
    const pass = sweep.runSweep([d.pr], deps);
    await Promise.race([entered, pass.then(() => assert.fail("the first fix must reach the reservation wait"))]);
    try {
      const reviewer = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { postReviewPending } from "#src/lib/review.js";
        const [ledgerPath, sha, taskId, runId, prUrl] = process.argv.slice(1);
        const result = await postReviewPending({ owner: "o", repo: "fixture", ledgerPath, sha, taskId, runId, prUrl,
          reviewInputDigest: "operator-fixture-input",
          fetchLifecycle: () => ({ merged: false, closed: false }), fetchStatus: () => ({ statuses: [] }), post: () => {} });
        process.send(result.posted);
        setInterval(() => {}, 60_000);
      `, d.ledgerPath, HEAD, TASK, run, PR_URL], { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit", "ipc"] });
      const exited = once(reviewer, "exit");
      t.after(async () => { reviewer.kill(); await exited; });
      assert.equal(await Promise.race([once(reviewer, "message").then(([posted]) => posted),
        exited.then(([code]) => assert.fail(`review exited before posting its claim (${code})`))]), true);
      assert.equal(readLedgerLines(d.ledgerPath).find((row) => row.run_id === run)?.owner_pid, reviewer.pid);
    } finally {
      grant(reservation);
      await pass;
      await sweep.drainDetachedSweepActions();
    }
    assert.equal(spawnCalls, 0, "the live claim prevents a fix child spawn");
    assert.equal(inProcessCalls, 0, "the wait does not fall back to an in-process fix");
    assert.equal(existsSync(join(stateRoot, "runs")), false, "the withheld child has no run spec");
    assert.equal(permits, 0, "the sweep released its admission charge");
    assert.equal(reservationReleases, 1, "the child released the granted memory reservation");
    assert.equal(rows.some((row) => row.step === "sweep.fix.dispatch_failed"), false);
    assert.deepEqual(deferrals(rows).map((row) => [row.pr_number, row.head, row.review_run]), [[15005, HEAD, run]]);

    appendFileSync(d.ledgerPath, `${JSON.stringify(settled(run))}\n`);
    await sweep.runSweep([d.pr], deps);
    await sweep.drainDetachedSweepActions();
    assert.equal(spawnCalls, 1, "the same head can dispatch after the verdict even while the reviewer process is alive");
    assert.deepEqual(childReviewReads, [oldRun, null], "the child distinguishes the daemon's ended review from a live owner");
    assert.equal(deferrals(rows).length, 1);
  });
});

test("W1-T15005 criterion 3: a PR with no review in flight dispatches as today", async (t) => {
  for (const [route, review] of [["inline", true], ["codeql-child", true], ["codeql-child", false]] as const) {
    const { owner } = await otherProcessOwner(t);
    const run = "review-PR15005-before-repair";
    const history = review ? [claim(run, HEAD, owner)] : [];
    const fixture = liveSweepFixture(t, history, route);
    if (review) {
      await fixture.pass();
      fixture.append(settled(run));
    }
    await fixture.pass();
    if (!review) {
      assert.deepEqual(fixture.rowsOf("review.pending_posted"), []);
      fixture.append(claim(run, HEAD, owner));
      fixture.append(settled(run));
    }
    for (let pass = 0; pass < 3; pass++) await fixture.pass();
    assert.deepEqual(fixture.rowsOf("review.pending_posted"), [claim(run, HEAD, owner)]);
    assert.equal(fixture.seen.dispatched, 1, `${route}, claim present=${review}: the unchanged head dispatches once`);
    if (route === "codeql-child") {
      const markers = fixture.rowsOf(sweep.CODEQL_BLOCKER_DISPATCH_STEP);
      assert.equal(markers.length, review ? 2 : 1, "one intent per attempt, including the deferred one");
      assert.equal(fixture.rowsOf("fix.dispatch").length, 0, "the CodeQL disposition dedups without a fix.dispatch row");
    }
    if (review) fixture.assertWait(run);
    else assert.equal(fixture.rowsOf("sweep.fix_deferred_review_in_flight").length, 0);
  }

  const cases: Array<[string, Row[], Partial<OpenPrView>]> = [
    ["no review at all", [], { reviewState: "none" }],
    ["a review of another head", [claim("review-PR15005-1", OTHER)], {}],
    ["a review of another PR", [{ ...claim("review-PR15005-1"), pr_url: "https://github.com/o/fixture/pull/1" }], {}],
    ["a red verdict on the head", [claim("review-PR15005-1"), settled("review-PR15005-1")], { reviewState: "failure" }],
    ["a pending hold the run already posted", [claim("review-PR15005-1"), { ...settled("review-PR15005-1"), state: "pending" }], {}],
  ];
  for (const [why, ledger, view] of cases) {
    const d = dispatcher(t, ledger, view);
    await d.dispatch();
    assert.equal(deferrals(d.rows).length, 0, `THE CLAIM: ${why} defers nothing`);
    assert.equal(d.seen.claimKeys, 1, `${why}: the round takes its branch claim exactly as today`);
  }
  // A claim THIS process wrote whose review is no longer running (no key in the mutex): its own pid is alive by
  // definition, so it is never judged by pid, and the round dispatches.
  const own = { owner_pid: process.pid, owner_started_at: new Date(Date.now() - 60_000).toISOString(), host: hostname() };
  for (const [why, ledger, view] of [["an own-process claim no longer running", [claim("review-PR15005-1", HEAD, own)], {}]] as typeof cases) {
    const d = dispatcher(t, ledger, view, false);
    await d.dispatch();
    assert.equal(deferrals(d.rows).length, 0, `THE CLAIM: ${why} defers nothing`);
    assert.equal(d.seen.claimKeys, 1, `${why}: the round takes its branch claim exactly as today`);
  }
  assert.equal(sweep.reviewInFlightOnHead({ prNumber: 15005, headSha: HEAD, prUrl: PR_URL, taskId: TASK, reviewState: "success" }, [claim("r")]), undefined,
    "a non-pending head never waits, whatever the ledger holds");
});

test("W1-T15005: legacy rows for an unfiled PR use its PR ledger key", async (t) => {
  const unfiledClaim: Row = { step: "review.pending_posted", run_id: "review-PR15005-1", task_id: "PR-15005", head_sha: HEAD };
  const unfiled = { taskId: undefined };
  const live = dispatcher(t, [unfiledClaim], unfiled);
  await live.dispatch();
  assert.deepEqual(deferrals(live.rows).map((row) => row.review_run), ["review-PR15005-1"],
    "a taskless legacy claim still owns the PR's current head");
  assert.equal(live.seen.claimKeys, 0);

  const held = { ...unfiledClaim, step: "review.capped_pass_held" };
  assert.equal(sweep.reviewInFlightOnHead({ prNumber: 15005, headSha: HEAD, prUrl: PR_URL, taskId: undefined,
    reviewState: "pending" }, [unfiledClaim, held]), undefined, "a taskless held pass ends that claim");
});

test("a live ledger not yet written holds no review in flight, so the fix round dispatches as before", async (t) => {
  const d = dispatcher(t, "unreadable");
  await d.dispatch();
  assert.equal(deferrals(d.rows).length, 0, "nothing defers");
  assert.equal(d.seen.claimKeys, 1, "the round takes its branch claim as today");
});

test("W1-T15005 criterion 3: a review that ended with no verdict holds nothing, so a red head's fix round dispatches", async (t) => {
  const reclaimed = (outcome: string): Row => ({ step: sweep.REVIEW_IN_PROCESS_RECLAIMED_STEP, run_id: "SWEEP-PASS", task_id: TASK,
    pr_number: 15005, head_sha: HEAD, outcome, ts: "2026-11-26T16:40:00.000Z" });
  const ended: Array<[string, Row[]]> = [
    // The review lane aborted it: review.lane_aborted is its last row, and the daemon that ran it is still alive.
    ["a lane-aborted review", [claim("review-PR15005-1"), settled("review-PR15005-1", "review.lane_aborted")]],
    // The sweep reclaimed the stuck in-process review under its own run id: aborted, then released unsettled.
    ["an aborted in-process review", [claim("review-PR15005-1"), reclaimed("aborted")]],
    ["a review released unsettled", [claim("review-PR15005-1"), reclaimed("aborted"), reclaimed("released-unsettled")]],
  ];
  for (const [why, ledger] of ended) {
    // Every pass reads the same rows: a review that ended without a verdict never comes back to life.
    for (let pass = 0; pass < 3; pass++) {
      const d = dispatcher(t, ledger);
      await d.dispatch();
      assert.equal(deferrals(d.rows).length, 0, `THE CLAIM: ${why} defers nothing (pass ${pass + 1})`);
      assert.equal(d.seen.claimKeys, 1, `${why}: the red head's round takes its branch claim as today`);
    }
  }
  // Positive controls: a reclaim of another PR or head ends nothing, and a claim posted after the reclaim is in flight.
  for (const [why, ledger] of [
    ["a reclaim of another PR", [claim("review-PR15005-1"), { ...reclaimed("aborted"), pr_number: 1 }]],
    ["a reclaim of another head", [claim("review-PR15005-1"), { ...reclaimed("aborted"), head_sha: OTHER }]],
    ["a new claim after the reclaim", [claim("review-PR15005-1"), reclaimed("released-unsettled"), claim("review-PR15005-2")]],
  ] as Array<[string, Row[]]>) {
    const d = dispatcher(t, ledger);
    await d.dispatch();
    assert.equal(deferrals(d.rows).length, 1, `${why} still waits`);
  }
});

test("W1-T15005 criterion 3: a review that ended its pass on a held pending status holds nothing on later passes", async (t) => {
  // OBSERVED 2026-11-26 (review of 83132de7b): a real capped runReview writes review.pending_posted, then
  // review.capped_pass_held, and returns; no settled row follows, and its daemon stays alive. Each row below carries the
  // fields its producer in src/lib/review.ts writes (publishCappedHold, publishSemanticHold, publishTaskHold).
  const held: Array<[string, Row]> = [
    ["a capped pass held", { step: "review.capped_pass_held", run_id: "review-PR15005-1", task_id: TASK, head_sha: HEAD,
      attempted_state: "success", reason: "capped", outcome: "pending", ts: "2026-11-26T16:30:00.000Z" }],
    ["a semantic pass refused", { step: "review.semantic_pass_refused", run_id: "review-PR15005-1", task_id: TASK, head_sha: HEAD,
      pr_url: PR_URL, attempted_state: "success", reason: "no semantic judgement", reviewer_outcome: null, ts: "2026-11-26T16:30:00.000Z" }],
    ["a dispatch hold held", { step: "review.dispatch_hold_held", run_id: "review-PR15005-1", task_id: TASK, head_sha: HEAD,
      attempted_state: "success", reason: "dispatch_hold", outcome: "pending", ts: "2026-11-26T16:30:00.000Z" }],
  ];
  for (const [why, row] of held) {
    for (let pass = 0; pass < 3; pass++) {
      const d = dispatcher(t, [claim("review-PR15005-1"), row]);
      await d.dispatch();
      assert.equal(deferrals(d.rows).length, 0, `THE CLAIM: ${why} defers nothing (pass ${pass + 1})`);
      assert.equal(d.seen.claimKeys, 1, `${why}: the red head's round takes its branch claim as today`);
    }
    // Positive controls: a hold by another run, or on another head, ends nothing; a new claim after the hold is in flight.
    for (const [control, ledger] of [
      ["a hold by another run", [claim("review-PR15005-1"), { ...row, run_id: "review-PR15005-0" }]],
      ["a hold on another head", [claim("review-PR15005-1"), { ...row, head_sha: OTHER }]],
      ["a new claim after the hold", [claim("review-PR15005-1"), row, claim("review-PR15005-2")]],
    ] as Array<[string, Row[]]>) {
      const d = dispatcher(t, ledger);
      await d.dispatch();
      assert.equal(deferrals(d.rows).length, 1, `${why}: ${control} still waits`);
    }
  }
  assert.deepEqual([...sweep.REVIEW_HELD_PASS_STEPS].sort(), [...held.map(([, row]) => row.step)].sort(), "each held step is exercised above");
});

test("W1-T15005 criterion 3: a claim whose review is no longer running holds nothing, whatever rows it left", async (t) => {
  // OBSERVED 2026-11-27 (review of 49e977384): a real runReview that throws at publish (a GitHub rate limit) writes no
  // ending row after its claim, and the daemon stays alive. In flight now needs the review itself running: its key in the
  // review mutex, released when the attempt settles by any exit.
  const exits: Array<[string, Row[]]> = [
    ["a throw after the claim (no row)", [claim("review-PR15005-1")]],
    ["a throw after reviewer progress", [claim("review-PR15005-1"), { step: "review.reviewer.materialized", run_id: "review-PR15005-1",
      task_id: TASK, pr_url: PR_URL, head_sha: HEAD, ts: "2026-11-26T16:10:00.000Z" }]],
    ["a throw after proof execution", [claim("review-PR15005-1"), { step: "review.proof_execution", run_id: "review-PR15005-1",
      task_id: TASK, head_sha: HEAD, ts: "2026-11-26T16:12:00.000Z" }]],
    ["a pending-post error", [claim("review-PR15005-1"), { step: "review.pending_post.error", run_id: "review-PR15005-1",
      task_id: TASK, pr_url: PR_URL, head_sha: HEAD, ts: "2026-11-26T16:13:00.000Z" }]],
  ];
  for (const [why, ledger] of exits) {
    for (let pass = 0; pass < 3; pass++) {
      const d = dispatcher(t, ledger, {}, false);
      await d.dispatch();
      assert.equal(deferrals(d.rows).length, 0, `THE CLAIM: ${why} defers nothing once its review stopped running (pass ${pass + 1})`);
      assert.equal(d.seen.claimKeys, 1, `${why}: the round takes its branch claim as today`);
    }
    // Positive control: the same rows with the review still running wait.
    const running = dispatcher(t, ledger);
    await running.dispatch();
    assert.equal(deferrals(running.rows).length, 1, `${why}: a review still running waits`);
  }
  // A review running on ANOTHER head is not this head's review.
  const elsewhere = dispatcher(t, [claim("review-PR15005-1")], {}, OTHER);
  await elsewhere.dispatch();
  assert.equal(deferrals(elsewhere.rows).length, 0, "a live review of another head holds nothing");
});

test("W1-T15005 criterion 3: an untasked PR's held pass, written under PR-<n> with no url, holds nothing", async (t) => {
  // OBSERVED 2026-11-27 (review of 49e977384): for an untasked PR publishCappedHold writes task_id PR-<n> and no pr_url.
  const key = "PR-15005";
  const untaskedClaim: Row = { ...claim("review-PR15005-1"), task_id: key };
  const capped: Row = { step: "review.capped_pass_held", run_id: "review-PR15005-1", task_id: key, head_sha: HEAD,
    attempted_state: "success", reason: "capped", outcome: "pending", ts: "2026-11-26T16:30:00.000Z" };
  for (let pass = 0; pass < 3; pass++) {
    const d = dispatcher(t, [untaskedClaim, capped], { taskId: undefined });
    await d.dispatch();
    assert.equal(deferrals(d.rows).length, 0, `THE CLAIM: the untasked held pass defers nothing (pass ${pass + 1})`);
  }
  const waiting = dispatcher(t, [untaskedClaim], { taskId: undefined });
  await waiting.dispatch();
  assert.equal(deferrals(waiting.rows).length, 1, "positive control: the untasked claim with its review running waits");
});

/** One real sweep pass over `d`'s PR with the run-child host on, as `sweep.runChild.mode: auto` resolves it in production.
 *  The host's fix child runs the real {@link sweep.runFixDispatchChild} on the envelope the sweep built, in a process of its
 *  own: before it starts, the review that is live in the sweep's process is not live in the child's (`settle`). */
async function hostedPass(t: TestContext, d: ReturnType<typeof dispatcher>, settle: (() => void) | undefined, host = true,
  priorRows: Row[] = []) {
  const sweepRows: Row[] = [...priorRows];
  const envelopes: FixDispatchEnvelope[] = [];
  if (host) sweep.installDetachedWorkHost({
    hosts: new Set(["review", "fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
    spawnFix: async (input) => {
      envelopes.push(input.envelope);
      settle?.();
      const settled = sweep.runFixDispatchChild({ envelope: input.envelope }, {
        readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
        readTask: () => ({ found: true, merged: false, retired: false }),
        hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
        dispatcher: () => ({ dispatchFix: d.effects.dispatchFix! }),
        log: (step, extra) => { d.rows.push({ step, child: true, ...extra }); },
      }).catch(() => undefined);
      return { runId: `work-fix-dispatch-${TASK}-${envelopes.length}`, settled };
    },
  });
  t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
  const deps = {
    ledgerPath: d.ledgerPath, runId: "SWEEP-T15005-hosted", detachFixWait: true,
    readLedger: () => sweepRows, appendLine: (_p: string, row: Row) => { sweepRows.push(row); },
    log: (step: string, extra?: Record<string, unknown>) => { sweepRows.push({ step, ...extra }); },
    arm: () => {}, close: () => assert.fail("a red PR is not closed"), escalate: () => {},
    dispatchFix: d.effects.dispatchFix!, claimFixAdmission: () => ({ admitted: true }), readActiveWorkerCount: () => 0,
    readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
  } as unknown as sweep.SweepDeps;
  await withLiveWritesAllowed(async () => { await sweep.runSweep([d.pr], deps); await sweep.drainDetachedSweepActions(); });
  return { sweepRows, envelopes };
}

test("W1-T15005 criterion 1: a round the sweep starts as a run child waits in the sweep, before any child is spawned", async (t) => {
  // OBSERVED 2026-11-27 (review of 68cde97a3): with runChild.mode auto the round ran in a fix child, whose review mutex is
  // empty, so a real runFixDispatchChild wrote 0 deferrals and took the branch claim while the review was live.
  const d = dispatcher(t, [claim("review-PR15005-1")], {}, false);
  const settle = liveReview(d.pr);
  let settledOnce = false;
  const hosted = await hostedPass(t, d, () => { if (!settledOnce) { settledOnce = true; settle(); } });
  if (!settledOnce) settle();
  assert.deepEqual(hosted.envelopes, [], "THE CLAIM: no fix child is spawned while the review of the head is live");
  assert.deepEqual(deferrals(hosted.sweepRows).map((row) => [row.pr_number, row.head, row.review_run]), [[15005, HEAD, "review-PR15005-1"]],
    "THE CLAIM: the sweep writes the one deferral row, naming the review run");
  assert.equal(d.seen.claimKeys, 0, "no branch claim is taken");

  // Positive control: once the review is no longer running, the same pass spawns the child, which dispatches on the
  // sweep's decision (carried in its envelope) and takes its branch claim, as today.
  const free = dispatcher(t, [claim("review-PR15005-1")], {}, false);
  const freed = await hostedPass(t, free, undefined);
  assert.equal(freed.envelopes.length, 1, "positive control: the round is started as a run child");
  assert.deepEqual(freed.envelopes[0]!.evidence.reviewInFlight, { headSha: HEAD, checked: true }, "the child carries the sweep's action-time decision");
  assert.equal(free.seen.claimKeys, 1, "the child takes its branch claim");
  assert.equal(deferrals([...freed.sweepRows, ...free.rows]).length, 0);
});

test("W1-T15005 criterion 1: a review claimed during detached preparation prevents dispatch and is disposed unacted", async (t) => {
  const d = dispatcher(t, [], { reviewState: "none" }, false);
  const { owner } = await otherProcessOwner(t);
  const run = "review-PR15005-during-detached-prep";
  let preparations = 0;
  let dispatches = 0;
  sweep.installDetachedWorkHost({
    hosts: new Set(["review", "fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
    spawnFix: async (input) => {
      preparations++;
      appendFileSync(d.ledgerPath, `${JSON.stringify(claim(run, HEAD, owner))}\n`);
      assert.equal(input.reviewInFlight?.(), run, "the host's preparation read sees the arriving claim");
      return undefined; // Fall through to this process's detached path after the simulated preparation delay.
    },
  });
  t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
  const rows: Row[] = [];
  const deps = {
    ledgerPath: d.ledgerPath, runId: "SWEEP-T15005-late-review", detachFixWait: true,
    readLedger: () => rows,
    appendLine: (_path: string, row: Row) => { rows.push(row); appendFileSync(d.ledgerPath, `${JSON.stringify(row)}\n`); },
    log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); },
    arm: () => {}, close: () => assert.fail("a red PR is not closed"), escalate: () => {},
    dispatchFix: () => { dispatches++; }, claimFixAdmission: () => ({ admitted: true }),
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
  } as unknown as sweep.SweepDeps;

  await withLiveWritesAllowed(async () => { await sweep.runSweep([d.pr], deps); await sweep.drainDetachedSweepActions(); });

  assert.equal(preparations, 1, "the real runSweep detached path reached child preparation");
  assert.equal(dispatches, 0, "THE CLAIM: a live current-head review prevents dispatchFix");
  assert.deepEqual(deferrals(rows).map((row) => row.review_run), [run]);
  const disposed = rows.filter((row) => row.step === "sweep.disposed" && row.pr_number === d.pr.prNumber && row.head_sha === HEAD);
  assert.equal(disposed.some((row) => row.acted === true), false, "no acted:true disposition is written");
  assert.equal(disposed.at(-1)?.acted, false);
  assert.equal(disposed.at(-1)?.review_run, run, "the unacted disposition names the review owner");
});

test("W1-T15005 criterion 1: a CodeQL deduped wait writes one durable row with its review owner", async (t) => {
  const d = dispatcher(t, [claim("review-PR15005-codeql")], {
    checksState: "green", reviewState: "success", mergeable: true, mergeableState: "blocked", autoMergeArmed: true,
  });
  Object.assign(d.pr, { scannerBlocker: { kind: "codeql-singleton", headSha: HEAD, mergeCommitSha: "b".repeat(40),
    alert: { alertNumber: 915005, ruleId: "js/test-rule", path: "src/example.ts", line: 15, message: "finding" } } });
  const settle = liveReview(d.pr);
  t.after(settle);

  const rows: Row[] = [];
  const spawned: FixDispatchEnvelope[] = [];
  sweep.installDetachedWorkHost({
    hosts: new Set(["review", "fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
    spawnFix: async ({ envelope }) => { spawned.push(envelope); return { runId: "unexpected-fix-child", settled: Promise.resolve() }; },
  });
  t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
  const deps = {
    ledgerPath: d.ledgerPath, runId: "SWEEP-T15005-codeql", detachFixWait: true,
    readLedger: () => [claim("review-PR15005-codeql")],
    appendLine: (_p: string, row: Row) => { rows.push(row); },
    // Production's CLI log sink appends to this same ledger, so both sinks share the row census.
    log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); },
    arm: () => assert.fail("a scanner-blocked PR cannot be armed"), close: () => assert.fail("a red PR is not closed"),
    escalate: () => {}, dispatchFix: d.effects.dispatchFix!, claimFixAdmission: () => ({ admitted: true }),
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
  } as unknown as sweep.SweepDeps;
  await withLiveWritesAllowed(async () => { await sweep.runSweep([d.pr], deps); await sweep.drainDetachedSweepActions(); });

  const waiting = deferrals(rows);
  assert.equal(waiting.length, 1, `THE CLAIM: the log and durable sinks do not duplicate the deferral; rows=${JSON.stringify(rows)}`);
  assert.deepEqual({ pr: waiting[0]!.pr_number, head: waiting[0]!.head, reviewRun: waiting[0]!.review_run,
    dedupeKey: waiting[0]!.dedupe_key },
  { pr: 15005, head: HEAD, reviewRun: "review-PR15005-codeql", dedupeKey: `15005@${HEAD}#915005` });
  assert.deepEqual(spawned, [], "no fix child starts while the review owns this head");
});

function liveSweepFixture(t: TestContext, history: Row[], route: "inline" | "detached" | "child" | "codeql-child" = "inline",
  beforeBranchClaim?: (ledgerPath: string) => void) {
  const codeql = route === "codeql-child";
  const view: Partial<OpenPrView> = codeql ? {
    checksState: "green", reviewState: "success", mergeable: true, mergeableState: "blocked", autoMergeArmed: true,
    scannerBlocker: { kind: "codeql-singleton", headSha: HEAD, mergeCommitSha: "b".repeat(40),
      alert: { alertNumber: 915005, ruleId: "js/test-rule", path: "src/example.ts", line: 15, message: "finding" } },
  } : { reviewState: "none" };
  const d = dispatcher(t, history, view, false, beforeBranchClaim, true);
  if (route === "child" || route === "codeql-child") {
    sweep.installDetachedWorkHost({
      hosts: new Set(["fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
      spawnFix: async ({ envelope }) => ({
        runId: `fixture-child-${++liveSeq}`,
        settled: sweep.runFixDispatchChild({ envelope }, {
          readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
          readTask: () => ({ found: true, merged: false, retired: false }),
          hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
          dispatcher: () => ({ dispatchFix: d.effects.dispatchFix! }),
          log: (step, extra) => { d.append({ step, ...extra }); },
        }),
      }),
    });
  } else sweep.installDetachedWorkHost(undefined);
  t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
  const rowsOf = (step: string) => readLedgerLines(d.ledgerPath).filter((row) => row.step === step);
  const pass = async () => withLiveWritesAllowed(async () => {
    await sweep.runSweep([d.pr], {
      ledgerPath: d.ledgerPath, runId: "SWEEP-T15005-proof", detachFixWait: route !== "inline",
      readLedger: () => readLedgerLines(d.ledgerPath), appendLine: (_path: string, row: Row) => d.append(row),
      log: (step: string, extra?: Record<string, unknown>) => d.append({ step, ...extra }),
      arm: () => assert.fail("a blocked PR cannot be armed"), close: () => assert.fail("a blocked PR cannot be closed"),
      escalate: () => {}, dispatchFix: d.effects.dispatchFix!, claimFixAdmission: () => ({ admitted: true }),
      readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
    } as unknown as sweep.SweepDeps);
    await sweep.drainDetachedSweepActions();
  });
  return { ...d, pass, rowsOf, assertWait: (run: string) => {
    assert.deepEqual(rowsOf("sweep.fix_deferred_review_in_flight").map((row) => [row.pr_number, row.head, row.review_run]),
      [[15005, HEAD, run]]);
  } };
}

/** A review owned by ANOTHER process on this host, as an operator `rmd review` writes its claim: a real live process whose
 *  pid, host and start the claim row records (review.ts postReviewPending). Returns the claim's owner fields and its kill. */
async function otherProcessOwner(t: TestContext) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  await once(child, "spawn");
  const owner = { owner_pid: child.pid!, owner_started_at: new Date().toISOString(), host: hostname() };
  const kill = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await once(child, "exit"); } };
  t.after(kill);
  return { owner, kill };
}

test("W1-T15005 criterion 2: a round the sweep runs in its own process waits on another process's review, then dispatches", async (t) => {
  // No run-child host: the detached round runs in the sweep's process on the decision the sweep made before starting it.
  const { owner, kill } = await otherProcessOwner(t);
  const operatorClaim = [claim("review-PR15005-op", HEAD, owner)];
  const waiting = dispatcher(t, operatorClaim, {}, false);
  const held = await hostedPass(t, waiting, undefined, false);
  assert.deepEqual(deferrals(held.sweepRows).map((row) => row.review_run), ["review-PR15005-op"], "the sweep defers the round");
  assert.equal(waiting.seen.claimKeys, 0);
  await kill();
  const free = dispatcher(t, operatorClaim, {}, false);
  const freed = await hostedPass(t, free, undefined, false);
  assert.equal(deferrals([...freed.sweepRows, ...free.rows]).length, 0, "THE CLAIM: a dead owner ends the wait");
  assert.equal(free.seen.claimKeys, 1, "the in-process round takes its branch claim as today");
});

test("W1-T15005 criterion 1: a daemon review's own live pending claim holds its exact head", async (t) => {
  const reviewPr = { prNumber: 15005, taskId: TASK, prUrl: PR_URL, headSha: HEAD };
  const release = sweep.holdReviewOfHead(reviewPr);
  t.after(release);
  // reviewCommand and the daemon sweep share a process, so the pending row's owner pid is this PID.
  // The sweep must use the key reviewCommand registered, not mistake its own PID for a dead/missing owner.
  const sameProcessClaim = claim("review-PR15005-daemon", HEAD, { owner_pid: process.pid,
    owner_started_at: new Date().toISOString(), host: hostname() });
  const exactHead = dispatcher(t, [sameProcessClaim], {}, false);
  assert.match(sweep.fixRoundNotRunReason(await exactHead.dispatch()) ?? "", /fix round waits: review/, "THE CLAIM: the daemon does not dispatch during its review");
  assert.deepEqual(deferrals(exactHead.rows).map((row) => [row.pr_number, row.head, row.review_run]),
    [[15005, HEAD, "review-PR15005-daemon"]], "THE CLAIM: one exact-head deferral names the pending owner");
  assert.equal(exactHead.seen.claimKeys, 0);

  assert.equal(sweep.reviewOfHeadRunningHere({ ...reviewPr, headSha: OTHER }), false,
    "the process-local key is exact-head scoped");
  assert.equal(sweep.reviewInFlightOnHead({ ...exactHead.pr, headSha: OTHER }, [sameProcessClaim]), undefined,
    "a pending claim on another head does not hold this round");

  release();
  const settled = dispatcher(t, [sameProcessClaim], {}, false);
  await settled.dispatch();
  assert.equal(deferrals(settled.rows).length, 0, "once the local review settles, its key releases the round");
  assert.equal(settled.seen.claimKeys, 1);
});

test("W1-T15005 criterion 1: a review's own head hold never releases another live holder of that head", async (t) => {
  // In production the sweep's review lane holds the head in its review mutex while the `rmd review` it runs in this
  // process takes its own hold, and that review's runReview another. When those reviews return, the lane's review is
  // still settling: their releases must leave the lane's key, and each other, in place.
  const d = dispatcher(t, [claim("review-PR15005-lane")], {}, false);
  const settleLane = liveReview(d.pr);
  t.after(settleLane);
  const command = sweep.holdReviewOfHead(d.pr);
  const nested = sweep.holdReviewOfHead(d.pr);
  nested();
  assert.equal(sweep.reviewOfHeadRunningHere(d.pr), true, "the enclosing review still holds the head");
  command();
  assert.match(sweep.fixRoundNotRunReason(await d.dispatch()) ?? "", /fix round waits: review/, "THE CLAIM: the lane's review still holds the round after its nested reviews return");
  assert.deepEqual(deferrals(d.rows).map((row) => row.review_run), ["review-PR15005-lane"]);
  assert.equal(d.seen.claimKeys, 0);
  settleLane();
  assert.equal(sweep.reviewOfHeadRunningHere(d.pr), false, "positive control: once every holder settled, nothing holds the head");
});

test("W1-T15005: a claim another process owns is live only on an active owner assessment", () => {
  // The owner rule takes only an "active" assessment; another host or an incomplete identity proves nothing.
  const view = { prNumber: 15005, headSha: HEAD, prUrl: PR_URL, taskId: TASK, reviewState: "pending" } as const;
  const foreign = claim("review-PR15005-2", HEAD, { owner_pid: 4242, owner_started_at: "2026-11-26T15:59:00.000Z", host: "elsewhere" });
  for (const assessed of ["unknown", "dead"] as const) {
    assert.equal(sweep.reviewInFlightOnHead(view, [foreign], () => false, (row) => sweep.reviewClaimOwnerLiveElsewhere(row, () => assessed)),
      undefined, `an owner assessed ${assessed} holds nothing`);
  }
  assert.equal(sweep.reviewInFlightOnHead(view, [foreign], () => false, (row) => sweep.reviewClaimOwnerLiveElsewhere(row, () => "active")),
    "review-PR15005-2", "positive control: an active owner in another process holds the head");
  assert.equal(sweep.reviewClaimOwnerLiveElsewhere({ ...foreign, owner_pid: 4242 }, () => "active", 4242), false,
    "the same claim read by its own process is not judged by pid");
  assert.equal(sweep.reviewClaimOwnerLiveElsewhere({ ...foreign, owner_pid: undefined }, () => "active"), false,
    "a legacy claim with no owner pid is not live by this rule");
  // An ending row still ends a live other-process claim.
  assert.equal(sweep.reviewInFlightOnHead(view, [foreign, settled("review-PR15005-2")], () => false, () => true), undefined);
});

test("W1-T15005 finding 2: dispatch rechecks a fresh claim after a moved-head snapshot", async (t) => {
  const d = dispatcher(t, [claim("review-PR15005-1")], {}, false);
  const pr = d.pr;
  const release = liveReview(pr);
  t.after(release);
  // A carried positive result is checked against current claim and liveness evidence at dispatch.
  const held = await sweep.decideReviewInFlight(pr, { ...EVIDENCE, reviewInFlight: { headSha: HEAD } }, d.ledgerPath);
  assert.equal(held.reviewInFlight.reviewRun, "review-PR15005-1");
  const deferred = await d.effects.dispatchFix!(pr, held);
  assert.match(sweep.fixRoundNotRunReason(deferred) ?? "", /fix round waits: review/, "the dispatch defers on the carried decision");
  assert.equal(deferrals(d.rows).length, 1);

  // adoptMovedFixHead copies the old snapshot's `reviewState: none`. A claim posted on the
  // adopted head after that snapshot must still stop the fix round.
  const movedFixture = dispatcher(t, [claim("review-PR15005-moved", OTHER)], { reviewState: "none" }, false);
  const adopted = await sweep.adoptMovedFixHead(movedFixture.pr, { headRefOid: OTHER }, EVIDENCE, {
    readPr: async () => ({ state: "open", head: { sha: OTHER }, mergeable_state: "clean" }),
    readRollup: async () => RED,
    readRequiredContexts: () => ["ci"],
    readFailures: () => EVIDENCE.ciFailures!,
  });
  assert.ok("adopted" in adopted);
  assert.equal(adopted.adopted.reviewState, "none", "the adopted view retains its older review snapshot");
  const releaseMoved = liveReview(adopted.adopted, OTHER);
  t.after(releaseMoved);
  const fresh = await sweep.decideReviewInFlight(adopted.adopted,
    { ...EVIDENCE, reviewInFlight: { headSha: OTHER } }, movedFixture.ledgerPath);
  assert.equal(fresh.reviewInFlight.reviewRun, "review-PR15005-moved",
    "THE CLAIM: a new live claim on the dispatched head replaces the stale no-review snapshot");
});

test("W1-T15005 criterion 1: an owned conflicted head whose round waits on a review records no worker round", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15005-owned-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "ledger.ndjson");
  const branch = "review-replay-garden-1795700000000";
  const prUrl = "https://github.com/example/fixture/pull/15006";
  const pending = { step: "review.pending_posted", run_id: "review-PR15006-1", pr_url: prUrl, head_sha: HEAD };
  const pass = async (onDisk: Row[], reviewArrivesDuringPreparation = false) => {
    writeFileSync(ledgerPath, onDisk.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const ledger: Record<string, unknown>[] = [];
    let dispatched = 0;
    const deps = {
      ledgerPath, runId: "owned-conflict-t15005", readLedger: () => ledger, appendLine: (_p: string, row: Record<string, unknown>) => { ledger.push(row); },
      arm: () => assert.fail("a dirty PR cannot arm"), close: () => assert.fail("a dirty PR is not closed"), escalate: () => {},
      readMainTip: () => "b".repeat(40),
      dispatchFix: (_pr: OpenPrView, evidence: FixDispatchEvidence, _phase: sweep.DetachedFixPhaseObserver, control: sweep.DetachedFixControl) => {
        dispatched++;
        if (evidence.reviewInFlight?.reviewRun !== undefined || reviewArrivesDuringPreparation) return false;
        control.onBranchClaim?.();
        return true;
      },
      claimFixAdmission: () => ({ admitted: true }), readActiveWorkerCount: () => 0,
      readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
      readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]", headRepoFork: false }),
      regenerateConflict: async () => ({ outcome: "fell-through", paths: [], reason: "no deterministic tier in this fixture" }),
      postConflictComment: () => {},
    } as unknown as sweep.SweepDeps;
    const pr = { prNumber: 15006, prUrl, headRefName: branch, headSha: HEAD, mergeState: "dirty", mergeableState: "dirty",
      checksState: "none", reviewState: "pending", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
      lastActivityAt: new Date().toISOString(), createdAt: new Date().toISOString(),
      mergeConflict: { files: [{ path: "test/fixtures/review-replay/sample.ndjson", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "h", theirsLog: "m" },
    } as unknown as OpenPrView;
    await withLiveWritesAllowed(async () => { await sweep.runSweep([pr], deps); await sweep.drainDetachedSweepActions(); });
    return { dispatched, rounds: ledger.filter((row) => row.step === sweep.OWNED_CONFLICT_ROUND_STEP && row.round === "worker") };
  };
  const settle = liveReview({ prNumber: 15006, taskId: undefined, reviewInputDigest: undefined });
  const waiting = await pass([pending]).finally(settle);
  assert.equal(waiting.dispatched, 1, "the dispatch still decides, and defers");
  assert.deepEqual(waiting.rounds, [], "THE CLAIM: a round the review holds back records no worker round");
  const late = await pass([], true);
  assert.equal(late.dispatched, 1);
  assert.deepEqual(late.rounds, [], "a review that arrives before branch acquisition spends no owned conflict round");
  // Positive control: once that review posts, the round is recorded before it runs, as today.
  const free = await pass([pending, { ...pending, step: "review.posted", state: "failure" }]);
  assert.equal(free.rounds.length, 1, "the worker round is recorded when no review is in flight");
});

/** The review module's host as the daemon's task review reaches it: the head read, and nothing else before the pause. */
function daemonReviewHost(head: string): ReviewCommandHost {
  const unexpected = (): never => { throw new Error("unexpected review host dependency in this fixture"); };
  return {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
    attributeWorkerStreamEvent: unexpected, ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected,
    liveWorkerRunIds: new Set<string>(), materializeReviewWorktree: unexpected, readHeadShaRest: () => head,
    readMainPlanTreeSha: unexpected,
    realDeps: () => ({ reviewWorktree: { fetch: unexpected } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: (verdict) => verdict.summary,
    reviewWorkerLockId: (runId) => runId, reviewerClockBoundMs: unexpected, reviewSubjectGit: unexpected,
  };
}

/** The daemon's task review: the real {@link runReview} in this process, posting its real pending claim under this pid.
 *  The sweep dispatches while it runs (paused at its status-history read, after the claim), and again once it returned. */
async function daemonTaskReviewHoldsItsHead(t: TestContext): Promise<void> {
  const d = dispatcher(t, [], {}, false);
  // `gh` as the real pending post reads and writes it for PR 15005: an open PR, no status yet, a post accepted.
  const bin = ghStubPath(`#!/bin/sh
case "$*" in
  *"/commits/${HEAD}/status"*) echo '{"statuses":[]}' ;;
  *"/pulls/15005"*) echo '{"number":15005,"state":"open","merged":false,"html_url":"${PR_URL}","body":"","head":{"sha":"${HEAD}","ref":"${BRANCH}"}}' ;;
  *) echo '{}' ;;
esac
`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ""}`;
  t.after(() => { process.env.PATH = oldPath; rmSync(dirname(bin), { recursive: true, force: true }); });
  let during: unknown;
  await withLiveWritesAllowed(async () => {
    await runReview(daemonReviewHost(HEAD), {
      owner: "o", repo: "fixture", prUrl: PR_URL, task: { id: TASK, acceptance: [] }, report: "", settingsFile: "",
      config: { root: d.root } as Config, log: () => {}, say: () => {}, account: (result) => result,
      spawnReviewer: false, disarm: () => "not-armed" as const, ledgerPath: d.ledgerPath, runId: "review-PR15005-task",
      readReviewStatusHistory: async () => {
        during = sweep.fixRoundNotRunReason(await d.dispatch());
        return { kind: "unreadable", reason: "fixture: the review ends here" };
      },
    });
  });
  const claims = readLedgerLines(d.ledgerPath).filter((row) => row.step === "review.pending_posted");
  assert.deepEqual(claims.map((row) => [row.run_id, row.owner_pid, row.head_sha, row.pr_url]),
    [["review-PR15005-task", process.pid, HEAD, PR_URL]], "the real pending post wrote the daemon's claim under its own pid");
  assert.match(String(during), /fix round waits: review/, "THE CLAIM: the daemon's task review holds the round while it runs");
  assert.deepEqual(deferrals(d.rows).map((row) => [row.pr_number, row.head, row.review_run]), [[15005, HEAD, "review-PR15005-task"]],
    "THE CLAIM: one deferral row names the daemon's task review");
  assert.equal(d.seen.claimKeys, 0, "no branch claim is taken while it runs");
  // The claim row stands (this fixture's log writes no ending row), but the review returned: its hold is gone.
  await d.dispatch();
  assert.equal(deferrals(d.rows).length, 1, "a returned review holds nothing");
  assert.equal(d.seen.claimKeys, 1, "the round then takes its branch claim as today");
}

/** `rmd review` in the daemon's process (runPrAction, a landing review): the real {@link reviewCommand}, its real pending
 *  post, and the sweep dispatching during its worktree materialization and its review. */
async function reviewCommandHoldsItsHead(t: TestContext): Promise<void> {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const d = dispatcher(t, [], { headSha: head }, false);
  const during: Record<string, unknown> = {};
  const printed = console.log;
  console.log = () => {};
  t.after(() => { console.log = printed; });
  const code = await withLiveWritesAllowed(() => reviewCommand(daemonReviewHost(head), "run-PR-pending-1795288835761",
    ["--repo", "o/fixture"], {
      resolveOwnerRepo: () => ({ owner: "o", repo: "fixture" }),
      fetchView: () => ({ headRefOid: head, headRefName: "run-PR-pending-1795288835761", number: 15005, url: PR_URL,
        body: "## Acceptance\n- the change works | grep: review in src/lib/review.ts\n\nRemudero-Task: PR-pending" }),
      loadConfig: () => ({ root: d.root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
      executionMode: "semantic", fetchHead: () => {},
      postReviewPending: (opts) => postReviewPending({ ...opts, fetchLifecycle: () => ({ merged: false, closed: false }),
        fetchStatus: () => ({ statuses: [] }), post: () => {} }),
      postStatus: async () => ({ posted: true }),
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: head, originMainSha: head, advance: "none" }),
      materialize: async () => {
        during.materialize = sweep.fixRoundNotRunReason(await d.dispatch());
        return { worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } };
      },
      runReview: async () => {
        during.review = sweep.fixRoundNotRunReason(await d.dispatch());
        return { state: "success", headSha: head, reviewerOutcome: "success", criteria: [], testTheater: false,
          summary: "fixture review complete", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false };
      },
    } satisfies ReviewCommandDeps));
  console.log = printed;
  const claims = readLedgerLines(d.ledgerPath).filter((row) => row.step === "review.pending_posted");
  assert.equal(claims.length, 1, "the real pending post wrote rmd review's claim");
  assert.equal(claims[0]!.owner_pid, process.pid);
  assert.match(String(during.materialize), /fix round waits: review/, `materialization holds the head (exit ${code})`);
  assert.match(String(during.review), /fix round waits: review/, "the review holds the head");
  assert.deepEqual(deferrals(d.rows).map((row) => row.review_run), [claims[0]!.run_id, claims[0]!.run_id]);
  assert.equal(d.seen.claimKeys, 0);
}

/** The sweep's own review lane: a real {@link sweep.runSweep} admits a review of the head, and while that review runs
 *  (its claim posted by the real pending post under this pid) a fix round on the head waits. */
async function sweepReviewLaneHoldsItsHead(t: TestContext): Promise<void> {
  const d = dispatcher(t, [], {}, false);
  const reviewable = { ...d.pr, checksState: "green", reviewState: "none", autoMergeArmed: false,
    lastActivityAt: new Date(Date.now() - 60_000).toISOString() } as OpenPrView;
  let during: unknown;
  let reviews = 0;
  const deps = {
    ledgerPath: d.ledgerPath, runId: "SWEEP-T15005-review-lane", readLedger: () => [], appendLine: () => {},
    readActiveWorkerCount: () => 0, arm: () => {}, close: () => {}, escalate: () => {},
    dispatchFix: () => assert.fail("a green head is reviewed, not fixed"),
    postReview: async () => {
      reviews++;
      await postReviewPending({ owner: "o", repo: "fixture", sha: HEAD, taskId: TASK, runId: "review-PR15005-lane",
        ledgerPath: d.ledgerPath, prUrl: PR_URL, fetchLifecycle: () => ({ merged: false, closed: false }),
        fetchStatus: () => ({ statuses: [] }), post: () => {} });
      during = sweep.fixRoundNotRunReason(await d.dispatch());
    },
  } as unknown as sweep.SweepDeps;
  await withLiveWritesAllowed(async () => { await sweep.runSweep([reviewable], deps); await sweep.drainDetachedSweepActions(); });
  assert.equal(reviews, 1, "the sweep's review lane ran one review of the head");
  assert.match(String(during), /fix round waits: review/, "THE CLAIM: a fix round waits while the sweep's own review runs");
  assert.deepEqual(deferrals(d.rows).map((row) => row.review_run), ["review-PR15005-lane"]);
  assert.equal(d.seen.claimKeys, 0);
}
