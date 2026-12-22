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
import { acquireInflightLock } from "#src/lib/inflight-lock.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { fixChildPrecedenceHold, recordChildAdmissionReading, recordDaemonPrecedenceCadence, yieldingFixClaim } from "#src/lib/review-precedence.js";
import { selectRuntimeReviewWidth } from "#src/lib/review-capacity.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { DEFAULT_POLL_INTERVAL_MS } from "#src/lib/poll-interval.js";
import { ghStubPath } from "#test/helpers/gh-stub.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "a".repeat(40);
const OTHER = "c".repeat(40);
const TASK = "W1-T15005X";
const BRANCH = `run-${TASK}-1795700000000`;
const PR_URL = "https://github.com/o/fixture/pull/15005";
class FixtureCheckoutRefusedError extends Error {
  readonly localSha = OTHER;
  readonly originSha = HEAD;
}
const RED: RollupCheckEntry[] = [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }];
const EVIDENCE: FixDispatchEvidence = { unmetCriteria: [], ciFailures: [{ name: "ci", logTail: "red at the head" }] };

type Row = { step: string } & Record<string, unknown>;
/** The daemon's run id, which its sweep passes and their effects' rows carry for one boot. */
const DAEMON_RUN = "DAEMON-15005";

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
  beforeBranchClaim?: (ledgerPath: string) => void, sinks: { logToLedger?: boolean; checkoutRefused?: boolean;
    onRound?: (ledgerPath: string) => void | Promise<void> } = {}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15005-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const head = view.headSha ?? HEAD;
  for (const dir of ["state/inflight", "repos/fixture", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  const ledgerPath = join(root, "state/ledger.ndjson");
  // A live ledger not yet written: the read fails with ENOENT.
  if (ledger !== "unreadable") appendFileSync(ledgerPath, ledger.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const rows: Row[] = [];
  const seen = { claimKeys: 0, dispatched: 0 };
  const task = { id: TASK, title: "repair", files: [], acceptance: [], verify: "auto", status: "queued", risk: "low" };
  const effects = sweep.buildSweepEffects({
    owner: "o", repo: "fixture", localRepoName: "remudero", repoRoot: process.cwd(), config: { root, claudeBin: "/bin/true" } as Config,
    ledgerPath, runId: "SWEEP-T15005",
    plan: { tasks: [task], byId: new Map([[task.id, task]]) }, policy: sweep.DEFAULT_SWEEP_POLICY,
    // `sinks.logToLedger`: production's CLI sink, which appends every effects row to the live ledger under the sweep's run id.
    log: (step: string, extra?: Record<string, unknown>) => {
      rows.push({ step, ...extra });
      // Stamped as appendLedger stamps every row, so rotation retains it as it retains production rows.
      const row = { ts: new Date().toISOString(), run_id: DAEMON_RUN, task_id: "SWEEP", step, lane: "sweep", ...extra };
      if (sinks.logToLedger) appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`);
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
    createFixRungWorktreeImpl: () => { if (sinks.checkoutRefused) throw new FixtureCheckoutRefusedError(); },
    fixRungCheckoutRefusedErrorImpl: FixtureCheckoutRefusedError,
    captureWorktreeSnapshotImpl: () => ({ headSha: head }),
    buildFixRungDispatchArgsImpl: () => { seen.dispatched++; return {}; },
    openTaskIdsFromPlanImpl: () => new Set([task.id]), readPackageScriptsImpl: () => ({}), worktreeRemoveImpl: () => {},
    ghJsonImpl: (args: string[]) => args[0] === "pr" ? { headRefName: BRANCH, headRefOid: head, body: "", files: [] }
      : { state: "open", head: { sha: head }, mergeable_state: "clean" },
    restRollupForImpl: async () => RED,
    readRequiredContextsImpl: () => ["ci"],
    fetchCiFailuresImpl: () => EVIDENCE.ciFailures,
    // `sinks.onRound`: the rows a started round writes (src/cli/commands/fix.ts), for a fixture whose rounds must leave them.
    runFixRungImpl: async () => { await sinks.onRound?.(ledgerPath); return { outcome: "stood_down", strikes: 0, retriggers: 0 }; },
  } as unknown as sweep.BuildSweepEffectsDeps);
  const pr = { prNumber: 15005, taskId: TASK, headSha: HEAD, headRefName: BRANCH, priorStrikes: 0, prUrl: PR_URL,
    checksState: "red", mergeState: "clean", reviewState: "pending", unmetCriteria: [], ...view } as unknown as OpenPrView;
  const dispatch = async () => {
    const settle = live === false ? undefined : liveReview(pr, typeof live === "string" ? live : head);
    try { return await effects.dispatchFix!(pr, EVIDENCE); } finally { settle?.(); }
  };
  return { rows, seen, dispatch, effects, ledgerPath, pr, root };
}

const claim = (run: string, head = HEAD, extra: Record<string, unknown> = {}): Row =>
  ({ step: "review.pending_posted", run_id: run, pr_url: PR_URL, task_id: TASK, head_sha: head, ts: "2026-11-26T16:00:00.000Z", ...extra });
const settled = (run: string, step = "review.posted"): Row =>
  ({ step, run_id: run, pr_url: PR_URL, task_id: TASK, head_sha: HEAD, state: "failure", ts: "2026-11-26T16:30:00.000Z" });
const deferrals = (rows: Row[]) => rows.filter((row) => row.step === "sweep.fix_deferred_review_in_flight");

test("W1-T15005 criterion 1: a fix round waits while a review of the current head is in flight", async (t) => {
  const d = dispatcher(t, [claim("review-PR15005-1")]);
  const outcome = await d.dispatch();
  assert.equal(outcome, false, "THE CLAIM: the round is not dispatched");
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
  const { owner } = await otherProcessOwner(t);
  const operatorClaim = [claim("review-PR15005-op", HEAD, owner)];
  const elsewhere = dispatcher(t, operatorClaim, {}, false);
  assert.equal(await elsewhere.dispatch(), false, "THE CLAIM: another process's live review holds the round");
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

  // An acted:true disposition may be only a detached handoff: the child can stop before it writes
  // fix.dispatch. A later review claim must release that unconfirmed handoff's dedup so the pass
  // after review.posted or owner death can dispatch. Exercise the real runSweep fold across passes.
  const retryAfterHandoff = async (ending: "posted" | "dead") => {
    const d = dispatcher(t, [], { reviewState: "none" }, false);
    const rows: Row[] = [];
    const append = (row: Row) => {
      rows.push(row);
      appendFileSync(d.ledgerPath, `${JSON.stringify(row)}\n`);
    };
    let pass = 0;
    let fixDispatches = 0;
    sweep.installDetachedWorkHost({
      hosts: new Set(["review", "fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
      spawnFix: async ({ envelope }) => {
        pass++;
        if (pass === 1) return { runId: `handoff-${ending}`, settled: Promise.resolve() };
        const settled = sweep.runFixDispatchChild({ envelope }, {
          readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
          readTask: () => ({ found: true, merged: false, retired: false }),
          hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
          dispatcher: () => ({ dispatchFix: async (...args) => { fixDispatches++; return d.effects.dispatchFix!(...args); } }),
          log: (step, extra) => { append({ step, ...extra }); },
        });
        return { runId: `retry-${ending}`, settled };
      },
    });
    t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
    const run = async (runId: string) => withLiveWritesAllowed(async () => sweep.runSweep([d.pr], {
      ledgerPath: d.ledgerPath, runId, detachFixWait: true,
      readLedger: () => readLedgerLines(d.ledgerPath), appendLine: (_path: string, row: Row) => append(row),
      log: (step: string, extra?: Record<string, unknown>) => append({ step, ...extra }),
      arm: () => {}, close: () => assert.fail("a red PR is not closed"), escalate: () => {},
      dispatchFix: d.effects.dispatchFix!, claimFixAdmission: () => ({ admitted: true }),
      readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
    } as unknown as sweep.SweepDeps));

    await run(`SWEEP-T15005-${ending}-handoff`);
    await sweep.drainDetachedSweepActions();
    assert.equal(rows.findLast((row) => row.step === "sweep.disposed")?.acted, true,
      `${ending}: the first pass records the real detached handoff`);
    const { owner, kill: killOwner } = ending === "dead" ? await otherProcessOwner(t) : { owner: {}, kill: async () => {} };
    append(claim(`review-PR15005-${ending}-after-handoff`, HEAD, owner));
    if (ending === "posted") append(settled(`review-PR15005-${ending}-after-handoff`));
    else await killOwner();

    await run(`SWEEP-T15005-${ending}-retry`);
    await sweep.drainDetachedSweepActions();
    assert.equal(pass, 2, `${ending}: the ended review releases the unconfirmed handoff dedup`);
    assert.equal(fixDispatches, 1, `${ending}: the real runSweep detached path dispatches once`);
  };
  await retryAfterHandoff("posted");
  await retryAfterHandoff("dead");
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

  assert.equal(await d.effects.dispatchFix!(d.pr, carried), false);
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

test("W1-T15005 criterion 3: a CodeQL repair declined on a held branch claim, then a review of the head, leaves the ordinary fix lane as today", async (t) => {
  const view: Partial<OpenPrView> = { checksState: "green", reviewState: "success", mergeable: true,
    mergeableState: "blocked", autoMergeArmed: true };
  const scannerBlocker = { kind: "codeql-singleton", headSha: HEAD, mergeCommitSha: "b".repeat(40),
    alert: { alertNumber: 915005, ruleId: "js/test-rule", path: "src/example.ts", line: 15, message: "finding" } };
  const d = dispatcher(t, [], view, false, undefined, { logToLedger: true,
    onRound: (ledgerPath) => appendFileSync(ledgerPath, `${JSON.stringify({ run_id: "fix-W1-T15005", task_id: TASK,
      step: "fix.dispatch", head_sha: HEAD, round_id: "fix-round-1" })}\n`) });
  Object.assign(d.pr, { scannerBlocker });
  const claimKey = "t15005-claim";
  const branchClaim = acquireInflightLock(join(d.root, "state", "inflight"), claimKey, { run_id: "other-fix-round" });
  t.after(() => branchClaim.release());
  const reviews: string[] = [];
  const append = (row: Row) => appendFileSync(d.ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
  const run = async () => withLiveWritesAllowed(async () => {
    await sweep.runSweep([d.pr], {
      ledgerPath: d.ledgerPath, runId: DAEMON_RUN,
      readLedger: () => readLedgerLines(d.ledgerPath), appendLine: (_path: string, row: Row) => append(row),
      log: (step: string, extra?: Record<string, unknown>) => append({ run_id: DAEMON_RUN, task_id: "SWEEP", step, ...extra }),
      arm: () => {}, close: () => assert.fail("an open PR is not closed"), escalate: () => {},
      dispatchFix: d.effects.dispatchFix!, claimFixAdmission: () => ({ admitted: true }),
      readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
      postReview: async (pr: OpenPrView) => {
        const runId = `review-PR15005-codeql-${reviews.length + 1}`;
        reviews.push(runId);
        const posted = await postReviewPending({ owner: "o", repo: "fixture", sha: pr.headSha, taskId: TASK, runId,
          ledgerPath: d.ledgerPath, prUrl: PR_URL, fetchLifecycle: () => ({ merged: false, closed: false }),
          fetchStatus: () => ({ statuses: [] }), post: () => {} });
        assert.equal(posted.posted, true, "the real pending review claim posts for the unchanged head");
        append({ run_id: runId, task_id: TASK, step: "review.posted", pr_url: PR_URL, head_sha: HEAD,
          state: "success", capped: false, plan_only: false });
      },
    } as unknown as sweep.SweepDeps);
    await sweep.drainDetachedSweepActions();
  });

  await run();
  assert.ok(readLedgerLines(d.ledgerPath).some((row) => row.step === "sweep.fix.checkout_claim_declined" &&
    row.reason === "inflight_lock_owner"), "the real CodeQL fix path declines the held branch claim");
  branchClaim.release();
  d.pr.reviewState = "none";
  d.pr.autoMergeArmed = false;
  await run();
  assert.deepEqual(reviews, ["review-PR15005-codeql-1"], "the declined CodeQL repair allows a review to start");
  assert.equal(readLedgerLines(d.ledgerPath).filter((row) => row.step === "review.pending_posted").length, 1,
    "postReviewPending writes the review claim");
  assert.equal(readLedgerLines(d.ledgerPath).filter((row) => row.step === "review.posted").length, 1,
    "the review posts a verdict on the same head");

  // The CodeQL branch-claim decline above belongs to its own route; it is not evidence that the fix lane
  // waited for a review. Once that route has posted its verdict, exercise the ordinary red-CI fix lane
  // on the same head with no live review. The durable fix.dispatch row is the observable round output.
  Object.assign(d.pr, { scannerBlocker: undefined, checksState: "red", reviewState: "success", autoMergeArmed: true });
  await run();
  d.pr.reviewState = "success";
  const rows = readLedgerLines(d.ledgerPath);
  assert.equal(rows.filter((row) => row.step === "fix.dispatch" && row.head_sha === HEAD).length, 1,
    "THE CLAIM: with the branch claim free and no review in flight, the same head records one ordinary fix round");
  assert.equal(rows.filter((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP).length, 0,
    "no review remains in flight when the fix round dispatches");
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

  // The CodeQL lane writes its dedup marker before child admission. A later review claim must
  // release that unconfirmed marker too, or the lane never reaches the wait/retry path.
  const ended = dispatcher(t, [
    { step: sweep.CODEQL_BLOCKER_DISPATCH_STEP, task_id: TASK, pr_number: 15005, head_sha: HEAD,
      dedupe_key: `15005@${HEAD}#915005` },
    claim("review-PR15005-codeql-ended"), settled("review-PR15005-codeql-ended"),
  ], { checksState: "green", reviewState: "success", mergeable: true, mergeableState: "blocked", autoMergeArmed: true }, false);
  Object.assign(ended.pr, d.pr);
  const retried = await hostedPass(t, ended, undefined, true, [
    { step: sweep.CODEQL_BLOCKER_DISPATCH_STEP, task_id: TASK, pr_number: 15005, head_sha: HEAD,
      dedupe_key: `15005@${HEAD}#915005` },
    claim("review-PR15005-codeql-ended"), settled("review-PR15005-codeql-ended"),
  ]);
  assert.equal(retried.envelopes.length, 1, "THE CLAIM: the completed review releases the CodeQL handoff dedup");
  assert.equal(ended.seen.claimKeys, 1, "the retry child takes its branch claim");
  assert.equal(deferrals([...retried.sweepRows, ...ended.rows]).length, 0);
});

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
  assert.equal(await exactHead.dispatch(), false, "THE CLAIM: the daemon does not dispatch during its review");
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
  assert.equal(await d.dispatch(), false, "THE CLAIM: the lane's review still holds the round after its nested reviews return");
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
  assert.equal(deferred, false, "the dispatch defers on the carried decision");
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
        during = await d.dispatch();
        return { kind: "unreadable", reason: "fixture: the review ends here" };
      },
    });
  });
  const claims = readLedgerLines(d.ledgerPath).filter((row) => row.step === "review.pending_posted");
  assert.deepEqual(claims.map((row) => [row.run_id, row.owner_pid, row.head_sha, row.pr_url]),
    [["review-PR15005-task", process.pid, HEAD, PR_URL]], "the real pending post wrote the daemon's claim under its own pid");
  assert.equal(during, false, "THE CLAIM: the daemon's task review holds the round while it runs");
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
        during.materialize = await d.dispatch();
        return { worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } };
      },
      runReview: async () => {
        during.review = await d.dispatch();
        return { state: "success", headSha: head, reviewerOutcome: "success", criteria: [], testTheater: false,
          summary: "fixture review complete", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false };
      },
    } satisfies ReviewCommandDeps));
  console.log = printed;
  const claims = readLedgerLines(d.ledgerPath).filter((row) => row.step === "review.pending_posted");
  assert.equal(claims.length, 1, "the real pending post wrote rmd review's claim");
  assert.equal(claims[0]!.owner_pid, process.pid);
  assert.deepEqual(during, { materialize: false, review: false }, `THE CLAIM: rmd review holds the round (exit ${code})`);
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
      during = await d.dispatch();
    },
  } as unknown as sweep.SweepDeps;
  await withLiveWritesAllowed(async () => { await sweep.runSweep([reviewable], deps); await sweep.drainDetachedSweepActions(); });
  assert.equal(reviews, 1, "the sweep's review lane ran one review of the head");
  assert.equal(during, false, "THE CLAIM: a fix round waits while the sweep's own review runs");
  assert.deepEqual(deferrals(d.rows).map((row) => row.review_run), ["review-PR15005-lane"]);
  assert.equal(d.seen.claimKeys, 0);
}

/** A real {@link sweep.runSweep} pass loop over `d`'s ledger, with production's sinks: the sweep's rows, and its effects'
 *  rows (`dispatcher(..., true)`), append to the one live ledger the next pass reads. `hosted`: the run-child host is on,
 *  and its fix child runs the real {@link sweep.runFixDispatchChild} on the sweep's envelope, logging to that ledger too.
 *  Every pass runs under one daemon's run id, as the daemon's sweep passes do within one boot. */
function daemonPasses(t: TestContext, d: ReturnType<typeof dispatcher>, hosted: boolean, beforeFixChild?: () => Promise<void>) {
  // Stamped as appendLedger stamps every row, so rotation retains it as it retains production rows.
  const append = (row: Row) => { appendFileSync(d.ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`); };
  const admittedChildren: Promise<unknown>[] = [];
  let children = 0;
  if (hosted) {
    sweep.installDetachedWorkHost({
      hosts: new Set(["review", "fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
      spawnFix: async ({ envelope }) => {
        const runChild = () => sweep.runFixDispatchChild({ envelope }, {
          readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
          readTask: () => ({ found: true, merged: false, retired: false }),
          hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
          dispatcher: () => ({ dispatchFix: d.effects.dispatchFix! }),
          log: (step, extra) => { append({ run_id: `work-fix-dispatch-${TASK}-${children}`, task_id: TASK, step, ...extra }); },
        });
        const settled = (beforeFixChild ? beforeFixChild().then(runChild) : runChild()).catch(() => undefined);
        if (beforeFixChild) admittedChildren.push(settled);
        return { runId: `work-fix-dispatch-${TASK}-${++children}`, settled };
      },
    });
    t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
  }
  return async (afterDispatch?: () => Promise<void>) => {
    const runId = DAEMON_RUN;
    await withLiveWritesAllowed(async () => {
      await sweep.runSweep([d.pr], {
        ledgerPath: d.ledgerPath, runId, detachFixWait: true,
        readLedger: () => readLedgerLines(d.ledgerPath), appendLine: (_path: string, row: Row) => append(row),
        log: (step: string, extra?: Record<string, unknown>) => append({ run_id: runId, task_id: "SWEEP", step, lane: "sweep", ...extra }),
        arm: () => {}, close: () => assert.fail("an open PR is not closed"), escalate: () => {},
        dispatchFix: d.effects.dispatchFix!, claimFixAdmission: () => ({ admitted: true }),
        readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
      } as unknown as sweep.SweepDeps);
      await afterDispatch?.();
      await sweep.drainDetachedSweepActions();
      await Promise.all(admittedChildren.splice(0));
    });
  };
}

test("W1-T15005 criterion 2: a fix round deferred by an `rmd review` claimed during preparation dispatches once that review posts, though an older fix.dispatch sits at the head", async (t) => {
  // OBSERVED 2026-11-29 (review of 1f77c275ad): the head already held the run's own fix.dispatch and its CI hand-off to
  // the sweep (src/cli/commands/fix.ts, fix.dispatch and the rung.ci_handoff fix.stood_down). An `rmd review` claimed
  // the head while the sweep's round was in dispatch preparation: the round deferred, but the pass was disposed acted:true
  // (a detached round), and after review.posted three real passes dispatched 0 ("fix already dispatched"), because the
  // release was withheld whenever ANY fix.dispatch existed at the head. A no-claim control dispatched.
  const runRow = { run_id: `run-${TASK}-1795700000000`, task_id: TASK, head_sha: HEAD };
  const prior: Row[] = [
    { ...runRow, step: "fix.dispatch", round_id: "fix-round-1", worker_run_id: "fix-worker-1", strike: 1, strike_cap: 3,
      unmet_count: 0, unmet_claims: [], round: "ci-log", mode: "ci-log", ts: "2026-11-29T03:40:00.000Z" },
    { ...runRow, step: "fix.ci_not_green", strike: 1, ci: "freshness_handoff", sha: HEAD, ts: "2026-11-29T03:52:00.000Z" },
    { ...runRow, step: "fix.stood_down", site: "rung.ci_handoff", strike: 1, outcome: "handed_off", owner: "sweep",
      trigger: "freshness", reason: "freshness_yield", sha: HEAD, ts: "2026-11-29T03:53:00.000Z" },
  ];
  // A round that starts writes its fix.dispatch at the head it repairs, as every round the control dispatches does.
  let rounds = 0;
  const startedRound = (ledgerPath: string) => {
    appendFileSync(ledgerPath, `${JSON.stringify({ run_id: `${DAEMON_RUN}-fix-${++rounds}`, task_id: TASK, step: "fix.dispatch",
      head_sha: HEAD, round_id: `fix-round-${rounds + 1}`, strike: 1, strike_cap: 3, round: "ci-log", mode: "ci-log" })}\n`);
  };
  for (const hosted of [false, true]) {
    const where = hosted ? "in a fix child" : "in the sweep's process";
    // Control: the same rows with no review dispatch one round, then dedup as today.
    const control = dispatcher(t, prior, { reviewState: "none" }, false, undefined, { logToLedger: true, onRound: startedRound });
    const controlPass = daemonPasses(t, control, hosted);
    for (let pass = 0; pass < 4; pass++) await controlPass();
    assert.equal(control.seen.claimKeys, 1, `${where}: control: with no review the head dispatches one round, then dedups`);
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();

    const run = `review-PR15005-rmd-review-${hosted ? "child" : "sweep"}`;
    let releaseReview: (() => void) | undefined;
    t.after(() => releaseReview?.());
    const d = dispatcher(t, prior, { reviewState: "none" }, false, (ledgerPath) => {
      if (releaseReview) return;
      releaseReview = sweep.holdReviewOfHead({ prUrl: PR_URL, headSha: HEAD }, { ledgerPath, runId: run });
      appendFileSync(ledgerPath, `${JSON.stringify({ ...claim(run, HEAD), head_hold: true })}\n`);
    }, { logToLedger: true, onRound: startedRound });
    const pass = daemonPasses(t, d, hosted);
    await pass();
    assert.ok(releaseReview, `${where}: the review claims the head during dispatch preparation`);
    assert.equal(d.seen.claimKeys, 0, `${where}: criterion 1 holds: the round waits for the live review`);
    const waits = readLedgerLines(d.ledgerPath).filter((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP);
    assert.deepEqual(waits.map((row) => row.review_run), [run], `${where}: the wait is ledgered`);

    appendFileSync(d.ledgerPath, `${JSON.stringify({ ...settled(run), ts: "2026-11-29T04:30:00.000Z" })}\n`);
    releaseReview();
    for (let after = 0; after < 3; after++) await pass();
    assert.equal(d.seen.claimKeys, 1,
      `${where}: THE CLAIM: once the review posts, the fix round dispatches as today: one round, as the control dispatched`);
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();
  }
});

test("W1-T15111 criterion 1: a wait named by the daemon's review attempt id ends on that review's own rows", () => {
  // OBSERVED 2026-12-01 (review of 0c301a2ae): the daemon holds a head under the attempt id it hands the review
  // (buildSweepEffects postReview), so a deferral names that id. The review writes its rows under its own run id and
  // carries the attempt id as review_attempt_id. The wait matched run_id alone, so the retry after the review ended did
  // not re-seed the dedup: the head stayed open to another round as if the review were still live.
  const pr = { prNumber: 15005, headSha: HEAD, prUrl: PR_URL, taskId: TASK };
  const attempt = "review-PR15005-attempt-1";
  const wait: Row = { step: sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP, pr_number: 15005, head: HEAD, head_sha: HEAD, review_run: attempt };
  const acted: Row = { step: "sweep.disposed", pr_number: 15005, head_sha: HEAD, acted: true, disposition: "blocked-fixable" };
  for (const ending of ["review.posted", "review.capped_pass_held"]) {
    const end = { ...settled("review-PR15005-1796100000000", ending), review_attempt_id: attempt };
    assert.equal(sweep.fixAttemptYieldedToReview([wait], pr), true, "positive control: the wait stands while the review runs");
    assert.equal(sweep.fixAttemptYieldedToReview([wait, end, acted], pr), false,
      `THE CLAIM: ${ending} under the review's own run id ends the attempt's wait, so the retry re-seeds the dedup`);
    assert.equal(sweep.fixAttemptYieldedToReview([wait, { ...end, review_attempt_id: "review-PR15005-attempt-0" }, acted], pr), true,
      `${ending} of another attempt ends nothing`);
  }
});

test("W1-T15005 criterion 3: a PR whose head carries an ended review's claim dispatches its fix round exactly as often as with no review rows", async (t) => {
  // OBSERVED 2026-11-29 (review of 1f77c275ad): with no review in flight (a finished claim and its review.posted at the
  // head), a CodeQL repair whose dispatchFix returns without writing fix.dispatch was dispatched on 4 of 4 real passes,
  // while the same rows without the claim (origin/main's dedup) dispatched once and then read "already dispatched": the
  // CodeQL dedup dropped its key row for any review.pending_posted at the head, in any order.
  const ended = (state: string): Row[] => [claim("review-PR15005-ended"), { ...settled("review-PR15005-ended"), state }];
  const codeqlView: Partial<OpenPrView> = { checksState: "green", reviewState: "success", mergeable: true,
    mergeableState: "blocked", autoMergeArmed: true };
  const scannerBlocker = { kind: "codeql-singleton", headSha: HEAD, mergeCommitSha: "b".repeat(40),
    alert: { alertNumber: 915005, ruleId: "js/test-rule", path: "src/example.ts", line: 15, message: "finding" } };
  const counted = async (rows: Row[], view: Partial<OpenPrView>, extra: Record<string, unknown>, hosted: boolean): Promise<number> => {
    const d = dispatcher(t, rows, view, false, undefined, { logToLedger: true });
    Object.assign(d.pr, extra);
    const pass = daemonPasses(t, d, hosted);
    for (let n = 0; n < 4; n++) await pass();
    const waits = readLedgerLines(d.ledgerPath).filter((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP);
    assert.equal(waits.length, 0, "no review is in flight, so nothing waits");
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();
    return d.seen.claimKeys;
  };
  const cases: Array<[string, Row[], Partial<OpenPrView>, Record<string, unknown>, boolean]> = [
    ["a CodeQL-blocked PR", ended("success"), codeqlView, { scannerBlocker }, false],
    ["a CodeQL-blocked PR in a fix child", ended("success"), codeqlView, { scannerBlocker }, true],
  ];
  for (const [why, reviewRows, view, extra, hosted] of cases) {
    const control = await counted([], view, extra, hosted);
    const reviewed = await counted(reviewRows, view, extra, hosted);
    assert.equal(control, 1, `${why}: control: with no review rows the head dispatches once, then dedups`);
    assert.equal(reviewed, control, `${why}: THE CLAIM: an ended review's rows change nothing: ${reviewed} vs ${control} dispatches`);
  }
});

test("W1-T15005 criterion 2: a code-scanning fix deferred by an `rmd review` claimed during preparation dispatches once that review posts", async (t) => {
  // OBSERVED 2026-11-29 (review of 84681493ec): a code-scanning fix writes its `code_scanning.fix_dispatch` preparing row,
  // then detaches. An `rmd review` that claimed the head during dispatchFix preparation deferred the round inside
  // dispatchFix, which writes sweep.fix_deferred_review_in_flight but no deferred_review phase row, so the preparing row
  // stayed the latest intent and codeScanningDispatchRead held the head ("a code-scanning fix was already dispatched")
  // after review.posted: three passes ran 0 rounds, while a no-claim control dispatched.
  const alert = { alertNumber: 515005, ruleId: "js/incomplete-sanitization", severity: "high", path: "src/example.ts", line: 15,
    message: "This replaces only the first occurrence" };
  const view: Partial<OpenPrView> = { checksState: "green", reviewState: "success", autoMergeArmed: false,
    codeqlHeadAlerts: { headSha: HEAD, alerts: [alert] } } as Partial<OpenPrView>;
  // The head's standing verdict, which the sweep reads before it takes the arm and code-scanning route.
  // review.posted carries the fields src/lib/review.ts writes on a delivered verdict.
  const verdict = (run: string, ts: string): Row => ({ ...settled(run), state: "success", capped: false, plan_only: false, ts });
  const reviewed: Row[] = [claim("review-PR15005-verdict"), verdict("review-PR15005-verdict", "2026-11-26T16:30:00.000Z")];
  const scannerRows = (ledgerPath: string) => readLedgerLines(ledgerPath).filter((row) => row.step === sweep.CODE_SCANNING_FIX_DISPATCH_STEP);
  for (const hosted of [false, true]) {
    const where = hosted ? "in a fix child" : "in the sweep's process";
    const control = dispatcher(t, reviewed, view, false, undefined, { logToLedger: true });
    const controlPass = daemonPasses(t, control, hosted);
    for (let pass = 0; pass < 4; pass++) await controlPass();
    assert.equal(control.seen.claimKeys, 1, `${where}: control: with no review in flight the scanner fix dispatches one round`);
    assert.ok(scannerRows(control.ledgerPath).length >= 1, `${where}: control: the route is the code-scanning fix`);
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();

    const run = `review-PR15005-scanner-${hosted ? "child" : "sweep"}`;
    let releaseReview: (() => void) | undefined;
    t.after(() => releaseReview?.());
    const d = dispatcher(t, reviewed, view, false, (ledgerPath) => {
      if (releaseReview) return;
      releaseReview = sweep.holdReviewOfHead({ prUrl: PR_URL, headSha: HEAD }, { ledgerPath, runId: run });
      appendFileSync(ledgerPath, `${JSON.stringify({ ...claim(run, HEAD), head_hold: true })}\n`);
    }, { logToLedger: true });
    const pass = daemonPasses(t, d, hosted);
    await pass();
    assert.ok(releaseReview, `${where}: the review claims the head during dispatch preparation`);
    assert.equal(d.seen.claimKeys, 0, `${where}: criterion 1 holds: the scanner fix waits for the live review`);
    const waits = readLedgerLines(d.ledgerPath).filter((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP);
    assert.deepEqual(waits.map((row) => row.review_run), [run], `${where}: the wait is ledgered`);

    appendFileSync(d.ledgerPath, `${JSON.stringify(verdict(run, "2026-11-29T10:40:00.000Z"))}\n`);
    releaseReview();
    for (let after = 0; after < 3; after++) await pass();
    assert.equal(d.seen.claimKeys, 1,
      `${where}: THE CLAIM: once the review posts, the scanner fix dispatches as today: one round, as the control dispatched`);
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();
  }
});

test("W1-T15005 criterion 3: an owned conflicted head whose dispatch declines or throws before its branch claim, with no review, records its round and asks the judge", async (t) => {
  // OBSERVED 2026-11-29 (review of 8d45b247ac): with no review in flight, an owned conflicted head whose dispatchFix
  // declined before its branch claim (the head_identity decline in buildSweepEffects) wrote no sweep.owned_conflict.round
  // row: over 2 passes, 2 dispatches, 0 round rows and 0 judge calls, where origin/main records the round before it
  // dispatches and asks the fix progress judge on the next pass. A throw before the claim is the same.
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15005-owned-decline-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prUrl = "https://github.com/example/fixture/pull/15007";
  const pr = { prNumber: 15007, prUrl, headRefName: "review-replay-garden-1795700000001", headSha: HEAD, mergeState: "dirty",
    mergeableState: "dirty", checksState: "none", reviewState: "none", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    mergeConflict: { files: [{ path: "test/fixtures/review-replay/sample.ndjson", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "h", theirsLog: "m" },
  } as unknown as OpenPrView;
  const preClaim: Array<[string, (log: (step: string, extra: Record<string, unknown>) => void) => unknown]> = [
    // The production head_identity decline (buildSweepEffects declineClaim): its row, then its answer, and no branch claim.
    ["a decline before the branch claim", (log) => {
      log("sweep.fix.checkout_claim_declined", { pr_number: 15007, reason: "head_identity",
        owner_recovery_reason: "head_identity_unreadable", head_sha: HEAD });
      return { claimDeclined: true, ownerRecoveryReason: "head_identity_unreadable" };
    }],
    ["a throw before the branch claim", () => { throw new Error("head read failed before the branch claim"); }],
  ];
  for (const [why, dispatchBeforeClaim] of preClaim) {
    for (const detached of [false, true]) {
      const where = `${why}${detached ? ", detached" : ""}`;
      const ledgerPath = join(root, `${why.replace(/\W+/g, "-")}-${detached}.ndjson`);
      writeFileSync(ledgerPath, "");
      const append = (row: Record<string, unknown>) => { appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`); };
      let dispatched = 0;
      const judged: unknown[] = [];
      const deps = {
        ledgerPath, runId: "owned-conflict-decline-t15005", detachFixWait: detached,
        readLedger: () => readLedgerLines(ledgerPath), appendLine: (_p: string, row: Record<string, unknown>) => append(row),
        log: (step: string, extra?: Record<string, unknown>) => append({ run_id: "owned-conflict-decline-t15005", step, ...extra }),
        arm: () => assert.fail("a dirty PR cannot arm"), close: () => assert.fail("a dirty PR is not closed"), escalate: () => {},
        readMainTip: () => "b".repeat(40),
        dispatchFix: () => {
          dispatched++;
          return dispatchBeforeClaim((step, extra) => append({ run_id: "owned-conflict-decline-t15005", step, ...extra }));
        },
        fixProgressJudge: async (input: unknown) => { judged.push(input); return { verdict: "continue", reason: "another round may resolve it" }; },
        claimFixAdmission: () => ({ admitted: true }), readActiveWorkerCount: () => 0,
        readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
        readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]", headRepoFork: false }),
        regenerateConflict: async () => ({ outcome: "fell-through", paths: [], reason: "no deterministic tier in this fixture" }),
        postConflictComment: () => {},
      } as unknown as sweep.SweepDeps;
      for (let pass = 0; pass < 2; pass++) {
        await withLiveWritesAllowed(async () => {
          await sweep.runSweep([{ ...pr }], deps).catch((error: unknown) => {
            if (!String((error as Error)?.message).includes("before the branch claim")) throw error;
          });
          await sweep.drainDetachedSweepActions();
        });
      }
      const ledger = readLedgerLines(ledgerPath);
      const rounds = ledger.filter((row) => row.step === sweep.OWNED_CONFLICT_ROUND_STEP && row.round === "worker");
      // In process, nothing dedups the head, so the second pass dispatches again. Detached, the first pass's acted row
      // dedups it ("fix already dispatched"), as on origin/main, so only one round runs and no judge is asked.
      assert.equal(dispatched, detached ? 1 : 2, `${where}: positive control: the owned conflicted head is dispatched as today`);
      assert.equal(rounds.length, dispatched, `${where}: THE CLAIM: each dispatch with no review in flight records its round, as today`);
      if (!detached) {
        assert.equal(judged.length, 1, `${where}: THE CLAIM: the second pass asks the fix progress judge about the recorded round`);
      }
    }
  }
});

test("W1-T15005 criterion 2: a CodeQL fix deferred by a live review dispatches once that review posts, across a ledger rotation", async (t) => {
  // OBSERVED 2026-11-29 (review of 8d45b247ac): rotation kept the CodeQL dispatch key and the sweep.disposed rows but not
  // the sweep.fix_deferred_review_in_flight row that voids the key, so after rotateLedger an unchanged head stayed
  // "already dispatched": 0 dispatches in 3 passes, where the same ledger without rotation dispatched. The review is live
  // when the pass starts (the key row is written after its claim, so only the deferral voids it) or claims the head
  // during dispatch preparation (after the key row).
  const scannerBlocker = { kind: "codeql-singleton", headSha: HEAD, mergeCommitSha: "b".repeat(40),
    alert: { alertNumber: 915005, ruleId: "js/test-rule", path: "src/example.ts", line: 15, message: "finding" } };
  const view: Partial<OpenPrView> = { checksState: "green", reviewState: "success", mergeable: true, mergeableState: "blocked",
    autoMergeArmed: true };
  for (const [arrival, rotate] of [["before", false], ["before", true], ["during", false], ["during", true]] as const) {
    const where = `a review claimed ${arrival === "before" ? "before the pass" : "during preparation"}, ` +
      (rotate ? "with a rotation after the verdict" : "control: with no rotation");
    const { owner } = await otherProcessOwner(t);
    const run = `review-PR15005-codeql-rotation-${arrival}-${rotate}`;
    let claimed = arrival === "before";
    const d = dispatcher(t, arrival === "before" ? [claim(run, HEAD, owner)] : [], view, false, (ledgerPath) => {
      if (claimed) return;
      claimed = true;
      appendFileSync(ledgerPath, `${JSON.stringify(claim(run, HEAD, owner))}\n`);
    }, { logToLedger: true });
    Object.assign(d.pr, { scannerBlocker });
    const pass = daemonPasses(t, d, false);
    await pass();
    assert.equal(claimed, true, `${where}: the review claims the head`);
    assert.equal(d.seen.claimKeys, 0, `${where}: criterion 1 holds: the CodeQL repair waits for the live review`);
    const waits = readLedgerLines(d.ledgerPath).filter((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP);
    assert.deepEqual(waits.map((row) => row.dedupe_key), [`15005@${HEAD}#915005`], `${where}: the wait names the CodeQL key`);

    appendFileSync(d.ledgerPath, `${JSON.stringify({ ...settled(run), state: "success", ts: "2026-11-29T11:10:00.000Z" })}\n`);
    if (rotate) {
      // Rotation fires on size: pad the live ledger with rows no reader keeps, well past a ceiling the kept rows fit under.
      appendFileSync(d.ledgerPath, Array.from({ length: 400 }, (_, n) => `${JSON.stringify({ ts: new Date().toISOString(),
        run_id: DAEMON_RUN, step: "t15005.rotation_padding", n, pad: "x".repeat(80) })}\n`).join(""));
      const rotated = withLiveWritesAllowed(() => rotateLedger(d.ledgerPath, { ceilingBytes: 16_384, smoothingWindowMs: 0 }));
      assert.equal(rotated.rotated, true, "positive control: the live ledger rotated");
      assert.ok(readLedgerLines(d.ledgerPath).some((row) => row.step === sweep.CODEQL_BLOCKER_DISPATCH_STEP),
        "the CodeQL dispatch key survives rotation, as it always has");
    }
    for (let after = 0; after < 3; after++) await pass();
    assert.equal(d.seen.claimKeys, 1,
      `${where}: THE CLAIM: once the review posts, the CodeQL repair dispatches as today: one round`);
  }
});

test("W1-T15005 criterion 3: an owned conflicted head whose dispatch defers on a moved head, with no review, records its round as today", async (t) => {
  // OBSERVED 2026-11-29 (coordinator review of b91fecb2fb): dispatchFix answers `false` both for a round that yielded to
  // a live review and for the moved-head deferral (sweep.fix.head_moved_deferred). Skipping the round record on every
  // `false` dropped the moved-head round, which origin/main records before it dispatches, with no review in flight.
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15005-owned-moved-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prUrl = "https://github.com/example/fixture/pull/15008";
  const pr = { prNumber: 15008, prUrl, headRefName: "review-replay-garden-1795700000002", headSha: HEAD, mergeState: "dirty",
    mergeableState: "dirty", checksState: "none", reviewState: "none", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    mergeConflict: { files: [{ path: "test/fixtures/review-replay/sample.ndjson", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "h", theirsLog: "m" },
  } as unknown as OpenPrView;
  for (const detached of [false, true]) {
    const where = detached ? "detached" : "in process";
    const ledgerPath = join(root, `moved-${detached}.ndjson`);
    writeFileSync(ledgerPath, "");
    const append = (row: Record<string, unknown>) => {
      appendFileSync(ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
    };
    let dispatched = 0;
    const deps = {
      ledgerPath, runId: "owned-conflict-moved-t15005", detachFixWait: detached,
      readLedger: () => readLedgerLines(ledgerPath), appendLine: (_p: string, row: Record<string, unknown>) => append(row),
      log: (step: string, extra?: Record<string, unknown>) => append({ run_id: "owned-conflict-moved-t15005", step, ...extra }),
      arm: () => assert.fail("a dirty PR cannot arm"), close: () => assert.fail("a dirty PR is not closed"), escalate: () => {},
      readMainTip: () => "b".repeat(40),
      // buildSweepEffects' moved-head deferral: its row (the CLI sink appends it to the live ledger), the control's
      // onHeadMovedDeferred it calls with that row, then `false`.
      dispatchFix: (_pr: OpenPrView, _evidence: FixDispatchEvidence, _phase: sweep.DetachedFixPhaseObserver,
        control?: sweep.DetachedFixControl) => {
        dispatched++;
        append({ run_id: "owned-conflict-moved-t15005", task_id: "SWEEP", step: "sweep.fix.head_moved_deferred", lane: "sweep",
          pr_number: 15008, from_head: HEAD, to_head: OTHER, reason: "the moved head's checks are still pending" });
        control?.onHeadMovedDeferred?.();
        return false;
      },
      fixProgressJudge: async () => ({ verdict: "continue", reason: "another round may resolve it" }),
      claimFixAdmission: () => ({ admitted: true }), readActiveWorkerCount: () => 0,
      readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
      readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]", headRepoFork: false }),
      regenerateConflict: async () => ({ outcome: "fell-through", paths: [], reason: "no deterministic tier in this fixture" }),
      postConflictComment: () => {},
    } as unknown as sweep.SweepDeps;
    await withLiveWritesAllowed(async () => { await sweep.runSweep([{ ...pr }], deps); await sweep.drainDetachedSweepActions(); });
    const rounds = readLedgerLines(ledgerPath).filter((row) => row.step === sweep.OWNED_CONFLICT_ROUND_STEP && row.round === "worker");
    assert.equal(dispatched, 1, `${where}: positive control: the owned conflicted head is dispatched`);
    assert.equal(rounds.length, 1, `${where}: THE CLAIM: the moved-head deferral with no review in flight records its round, as today`);
  }
});

test("W1-T15005 criterion 3: a PR with no review in flight dispatches as today after an ordinary fix stops", async (t) => {
  for (const ending of ["stood-down", "declined"] as const) {
    await t.test(ending, async (t) => {
      const countRounds = async (claimAfterRound: boolean) => {
        const prior = { task_id: TASK, head_sha: HEAD, pr_number: 15005, run_id: DAEMON_RUN };
        const history = ending === "declined"
          ? [{ ...prior, step: "fix.dispatch", mode: "ci-log" }, { ...prior, step: "fix.resolved" }]
          : [];
        const d = dispatcher(t, history, { reviewState: "none" }, false, undefined, {
          logToLedger: true,
          onRound: (path) => appendFileSync(path, `${JSON.stringify({
            step: "fix.stood_down", site: "rung.strike", task_id: TASK, pr_number: d.pr.prNumber,
            run_id: DAEMON_RUN, read_head_sha: HEAD, ts: new Date().toISOString(), reason: "stand-down before dispatch",
          })}\n`),
        });
        const pass = daemonPasses(t, d, false);
        if (ending === "declined") {
          const { owner } = await otherProcessOwner(t);
          const held = acquireInflightLock(join(d.root, "state/inflight"), "t15005-claim",
            { run_id: "fix-round-elsewhere-15005", info: { pid: owner.owner_pid, startedAt: owner.owner_started_at } });
          try { await pass(); } finally { held.release(); }
          assert.ok(d.rows.some((row) => row.step === "sweep.fix.checkout_claim_declined" && row.reason === "inflight_lock_owner"));
        } else {
          await pass();
          assert.equal(d.seen.dispatched, 1);
        }

        if (claimAfterRound) {
          const runId = `review-PR15005-after-ordinary-${ending}`;
          const posted = await withLiveWritesAllowed(() => postReviewPending({
            owner: "o", repo: "fixture", sha: HEAD, taskId: TASK, runId,
            ledgerPath: d.ledgerPath, prUrl: PR_URL, fetchLifecycle: () => ({ merged: false, closed: false }),
            fetchStatus: () => ({ statuses: [] }), post: () => {},
          }));
          assert.equal(posted.posted, true, posted.posted ? undefined : posted.reason);
          appendFileSync(d.ledgerPath, `${JSON.stringify({ ...settled(runId), ts: new Date().toISOString() })}\n`);
        }
        for (let n = 2; n <= 5; n++) await pass();
        assert.equal(readLedgerLines(d.ledgerPath).some((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP), false);
        return d.seen.dispatched;
      };

      const control = await countRounds(false);
      assert.equal(control, ending === "declined" ? 0 : 1);
      assert.equal(await countRounds(true), control, "a later review must leave the ordinary fix dedup in place");
    });
  }
});

test("W1-T15005 criterion 3: an ordinary round that stands down after an overlapping review keeps its dedup", { timeout: 10_000 }, async (t) => {
  const countRounds = async (overlappingReview: boolean) => {
    let signalStarted!: () => void;
    let releaseRound!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const released = new Promise<void>((resolve) => { releaseRound = resolve; });
    const d = dispatcher(t, [], { reviewState: "none" }, false, undefined, {
      logToLedger: true,
      onRound: async (path) => {
        signalStarted();
        await released;
        appendFileSync(path, `${JSON.stringify({ step: "fix.stood_down", site: "rung.strike", strike: 1,
          task_id: TASK, pr_number: d.pr.prNumber, read_head_sha: HEAD, run_id: DAEMON_RUN, ts: new Date().toISOString(),
          reason: "stand-down unrelated to review" })}\n`);
      },
    });
    const pass = daemonPasses(t, d, false);
    await pass(async () => {
      try {
        await started;
        assert.ok(readLedgerLines(d.ledgerPath).some((row) => row.step === "sweep.disposed" && row.acted === true),
          "the sweep recorded the in-flight repair");
        if (overlappingReview) {
          const runId = "review-PR15005-overlaps-ordinary-fix";
          const posted = await postReviewPending({
            owner: "o", repo: "fixture", sha: HEAD, taskId: TASK, runId,
            ledgerPath: d.ledgerPath, prUrl: PR_URL, fetchLifecycle: () => ({ merged: false, closed: false }),
            fetchStatus: () => ({ statuses: [] }), post: () => {},
          });
          assert.equal(posted.posted, true, posted.posted ? undefined : posted.reason);
          appendFileSync(d.ledgerPath, `${JSON.stringify({ ...settled(runId), ts: new Date().toISOString() })}\n`);
        }
      } finally {
        releaseRound();
      }
    });
    await pass();
    assert.equal(readLedgerLines(d.ledgerPath).some((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP), false);
    return d.seen.dispatched;
  };

  const control = await countRounds(false);
  assert.equal(control, 1, "the ordinary stand-down retains its dedup");
  assert.equal(await countRounds(true), control, "a completed overlapping review adds no fix round");
});

test("W1-T15005 criterion 3: a CodeQL child confirmed after an overlapping review keeps its dispatch key", async (t) => {
  for (const ending of ["declined", "stood-down", "checkout-refused", "legacy-checkout-refused"] as const) {
    await t.test(ending, async (t) => {
      const checkoutRefused = ending.endsWith("checkout-refused");
      const countRounds = async (reviewDuringAdmission: boolean) => {
        const d = dispatcher(t, [], { checksState: "green", reviewState: "success", mergeable: true,
          mergeableState: "blocked", autoMergeArmed: true }, false, undefined, {
          logToLedger: true,
          checkoutRefused,
          onRound: (path) => appendFileSync(path, `${JSON.stringify({
            step: "fix.stood_down", site: "rung.strike", task_id: TASK, pr_number: d.pr.prNumber,
            run_id: DAEMON_RUN, ts: new Date().toISOString(), reason: "stand-down unrelated to review",
          })}\n`),
        });
        Object.assign(d.pr, { scannerBlocker: { kind: "codeql-singleton", headSha: HEAD, mergeCommitSha: "b".repeat(40),
          alert: { alertNumber: 915005, ruleId: "js/test-rule", path: "src/example.ts", line: 15, message: "finding" } } });
        let reviewed = false;
        const pass = daemonPasses(t, d, true, async () => {
          if (!reviewDuringAdmission || reviewed) return;
          const rows = readLedgerLines(d.ledgerPath);
          assert.ok(rows.some((row) => row.step === sweep.CODEQL_BLOCKER_DISPATCH_STEP));
          assert.equal(rows.some((row) => row.step === "sweep.fix.prepare_timing" && row.stage === "head-lookup"), false);
          const runId = `review-PR15005-before-codeql-${ending}`;
          const posted = await postReviewPending({
            owner: "o", repo: "fixture", sha: HEAD, taskId: TASK, runId,
            ledgerPath: d.ledgerPath, prUrl: PR_URL, fetchLifecycle: () => ({ merged: false, closed: false }),
            fetchStatus: () => ({ statuses: [] }), post: () => {},
          });
          assert.equal(posted.posted, true, posted.posted ? undefined : posted.reason);
          appendFileSync(d.ledgerPath, `${JSON.stringify({ ...settled(runId), state: "success", ts: new Date().toISOString() })}\n`);
          reviewed = true;
        });
        const held = ending === "declined" ? acquireInflightLock(join(d.root, "state/inflight"), "t15005-claim",
          { run_id: "another-codeql-round" }) : undefined;
        try { await pass(); } finally { held?.release(); }
        assert.equal(reviewed, reviewDuringAdmission, "any injected review posted before the real child lookup");
        if (ending === "declined") {
          assert.ok(d.rows.some((row) => row.step === "sweep.fix.checkout_claim_declined" && row.reason === "inflight_lock_owner"));
        }
        if (checkoutRefused) {
          assert.ok(d.rows.some((row) => row.step === "sweep.fix.checkout_refused" && row.origin_sha === HEAD),
            JSON.stringify(d.rows.filter((row) => row.step.startsWith("sweep.fix."))));
        }
        if (ending === "legacy-checkout-refused") {
          const rows = readLedgerLines(d.ledgerPath);
          for (const row of rows) {
            if (row.step === "sweep.fix.checkout_refused") delete row.head_sha;
          }
          writeFileSync(d.ledgerPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
        }
        for (let n = 2; n <= 5; n++) await pass();
        const rows = readLedgerLines(d.ledgerPath);
        assert.equal(rows.some((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP), false);
        assert.ok(rows.some((row) => row.step === "sweep.fix.prepare_timing" && row.stage === "head-lookup"),
          "the CodeQL child ran after admission");
        return checkoutRefused ? d.seen.claimKeys : d.seen.dispatched;
      };

      const control = await countRounds(false);
      assert.equal(control, ending === "declined" ? 0 : 1);
      assert.equal(await countRounds(true), control, "a completed review during admission must preserve the repair key");
    });
  }
});

test("W1-T15005 criterion 3: a CodeQL repair whose round ended before any review claimed the head dispatches exactly as with no review rows", async (t) => {
  // OBSERVED 2026-11-29 (review of a34c294d1a): with no review in flight, a CodeQL repair declined on a held branch claim
  // (the inflight_lock_owner decline, no fix.dispatch). The claim freed, then reviews claimed the head and posted. The
  // CodeQL key was released for every claim after it, so 5 real passes ran 3 rounds where origin/main and a no-review
  // control run 0. A rung that stood down without fix.dispatch ran 4 rounds against 1.
  const scannerBlocker = { kind: "codeql-singleton", headSha: HEAD, mergeCommitSha: "b".repeat(40),
    alert: { alertNumber: 915005, ruleId: "js/test-rule", path: "src/example.ts", line: 15, message: "finding" } };
  const view: Partial<OpenPrView> = { checksState: "green", reviewState: "success", mergeable: true, mergeableState: "blocked",
    autoMergeArmed: true };
  const rounds = async (ending: "declined" | "stood-down", reviews: boolean): Promise<number> => {
    const d = dispatcher(t, [], view, false, undefined, { logToLedger: true });
    Object.assign(d.pr, { scannerBlocker });
    const pass = daemonPasses(t, d, false);
    let held: { release(): void } | undefined;
    if (ending === "declined") {
      // Another live round holds this branch's claim, so the first round declines before it takes the branch.
      const { owner } = await otherProcessOwner(t);
      held = acquireInflightLock(join(d.root, "state/inflight"), "t15005-claim",
        { run_id: "fix-round-elsewhere-15005", info: { pid: owner.owner_pid, startedAt: owner.owner_started_at } });
      t.after(() => held?.release());
    }
    await pass();
    held?.release();
    for (let n = 2; n <= 5; n++) {
      if (reviews) {
        // A review of the head claims it and posts, as postReviewPending and the verdict write them, before this pass.
        const run = `review-PR15005-after-${ending}-${n}`;
        appendFileSync(d.ledgerPath, [claim(run, HEAD, { ts: new Date().toISOString() }),
          { ...settled(run), state: "success", ts: new Date().toISOString() }].map((row) => `${JSON.stringify(row)}\n`).join(""));
      }
      await pass();
    }
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();
    return d.seen.dispatched;
  };
  for (const ending of ["declined", "stood-down"] as const) {
    const control = await rounds(ending, false);
    const reviewed = await rounds(ending, true);
    assert.equal(control, ending === "declined" ? 0 : 1,
      `${ending}: control: with no review rows the repair runs ${ending === "declined" ? "no round" : "one round"}, then dedups`);
    assert.equal(reviewed, control, `${ending}: THE CLAIM: reviews that claim the head after the round ended add no round: ${reviewed} vs ${control}`);
  }
});

/** W1-T15455: the newest sweep reading, as a pass records it: `waiting` green heads under the review width `reason`. */
function recordPrecedenceReading(nowMs: number, waiting: Array<{ prNumber: number; sinceMs: number }>, reason = "host-worker-budget"): void {
  const lines: Row[] = [{ step: "review.capacity", reason }, ...waiting.map((head) => ({ step: "sweep.disposed", pr_number: head.prNumber,
    blocker: "awaiting-review", blocker_since: new Date(head.sinceMs).toISOString(), head_sha: OTHER }))];
  recordChildAdmissionReading(nowMs, lines, waiting.map((head) => ({ prNumber: head.prNumber, headSha: OTHER, checksState: "green" })));
}

/** W1-T15455: the sweep's real hosted fix path into the real work host and `spawnRunChild`, with memory admission granted at
 *  once and the child spawn counted (the fixture stops there). */
async function admittedHostedPass(t: TestContext, view: Partial<OpenPrView> = { reviewState: "none" }, seed: Row[] = [],
  patch: Partial<OpenPrView> = {}) {
  const d = dispatcher(t, [], view, false);
  Object.assign(d.pr, patch);
  const stateRoot = dirname(d.ledgerPath);
  const engineHash = "d".repeat(64);
  const engine = join(stateRoot, "engines", engineHash);
  mkdirSync(engine, { recursive: true });
  writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha: HEAD, sourceHash: engineHash, builtAt: Date.now() }));
  const entry = join(engine, "entry.cjs");
  writeFileSync(entry, 'process.stdout.write("detached-work-v1:" + process.argv[3]);\n');
  const rows: Row[] = [...seed];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  const seen = { spawns: 0, inProcess: 0, releases: 0 };
  const reservation = { id: "fix-memory", releaseOccupancy: () => { seen.releases++; } } as LearnedReservation;
  sweep.installDetachedWorkHost(createDetachedWorkHost({
    stateRoot, root: d.root, repoDir: d.root, repo: "fixture", log, readMode: () => "on",
    readLedger: () => [{ step: "daemon.freshness_drain.completed", duration_ms: 9_000,
      waited_on: [{ what: "detached", kind: "fix-dispatch", settled_after_ms: 6_000 }] }],
    spawn: (input) => spawnRunChild(input, {
      mainSha: async () => HEAD, engine: { isCurrent: () => true },
      launch: () => ({ kind: "bundle", argv: [entry], cwd: d.root, engineRoot: engine, reason: "fixture" }),
      reserve: async () => reservation,
      spawn: () => { seen.spawns++; throw new Error("fixture stops at child spawn"); },
    }),
  }));
  t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
  const deps = {
    ledgerPath: d.ledgerPath, runId: "SWEEP-T15455", detachFixWait: true,
    readLedger: () => rows, appendLine: (_path: string, row: Row) => { rows.push(row); }, log,
    arm: () => {}, close: () => assert.fail("a red PR cannot merge"), escalate: () => {},
    dispatchFix: () => { seen.inProcess++; },
    fixAdmissionLockDir: join(stateRoot, "fix-admission"), claimFixAdmission: () => ({ admitted: true }),
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
  } as unknown as sweep.SweepDeps;
  await withLiveWritesAllowed(async () => { await sweep.runSweep([d.pr], deps); await sweep.drainDetachedSweepActions(); });
  return { rows, seen, stateRoot };
}

test("W1-T15455 criterion 1: a hosted fix round admitted on memory while a green head waits for review starts no child", async (t) => {
  // OBSERVED 2026-11-30 (Azure host desk): #21336 was yielded at the claim at 19:55:16Z and its fix child started at 19:58:05Z;
  // five more started 20:18:52-20:19:18Z with no yield, while 18 green heads waited for review at host-worker-budget.
  recordDaemonPrecedenceCadence(DEFAULT_POLL_INTERVAL_MS);
  t.after(() => recordDaemonPrecedenceCadence(undefined));
  recordPrecedenceReading(Date.now(), [{ prNumber: 15006, sinceMs: Date.now() - 10 * DEFAULT_POLL_INTERVAL_MS }]);
  const held = await admittedHostedPass(t);
  assert.equal(held.seen.spawns, 0, "THE CLAIM: no fix child starts while a review waits");
  assert.equal(held.seen.inProcess, 0, "the yield does not fall back to an in-process fix");
  assert.equal(held.seen.releases, 1, "the granted memory reservation goes back");
  assert.equal(existsSync(join(held.stateRoot, "runs")), false, "the withheld child has no run spec");
  const yielded = held.rows.filter((row) => row.step === sweep.FIX_CLAIM_YIELDED_STEP);
  assert.deepEqual(yielded.map((row) => [row.surface, row.pr_number, row.cause]), [["child-admission", 15005, "review_precedence"]]);
  assert.match(String(yielded[0]!.reason), /#15006/, "the row names the waiting head");
  assert.equal(held.rows.some((row) => row.step === "sweep.fix.dispatch_failed"), false, "a yield is not a failed dispatch");

  // Positive control: with no green head waiting, the same admitted round reaches its child spawn.
  recordPrecedenceReading(Date.now(), []);
  const free = await admittedHostedPass(t);
  assert.equal(free.seen.spawns, 1, "positive control: the round starts its child");
  assert.equal(free.rows.some((row) => row.step === sweep.FIX_CLAIM_YIELDED_STEP), false);

  // The daemon's own cadence decides, not a fixed 60 s: at --poll-ms 30000 a head waiting 45 s holds the round.
  recordDaemonPrecedenceCadence(30_000);
  try {
    recordPrecedenceReading(Date.now(), [{ prNumber: 15006, sinceMs: Date.now() - 45_000 }]);
    const fast = await admittedHostedPass(t);
    assert.equal(fast.seen.spawns, 0, "a 45 s wait past a 30 s cadence holds the child");
    assert.deepEqual(fast.rows.filter((row) => row.step === sweep.FIX_CLAIM_YIELDED_STEP).map((row) => row.surface), ["child-admission"]);
  } finally {
    recordDaemonPrecedenceCadence(DEFAULT_POLL_INTERVAL_MS);
  }
});

test("W1-T15455 criterion 2: the child-admission check holds only on a fresh reading of another green head waiting past one cadence", () => {
  const now = Date.now();
  const cadence = DEFAULT_POLL_INTERVAL_MS;
  recordPrecedenceReading(now, [{ prNumber: 15006, sinceMs: now - 10 * cadence }]);
  assert.match(fixChildPrecedenceHold(15005, now, cadence) ?? "", /review precedence: .*#15006/, "positive control: it holds");
  assert.equal(fixChildPrecedenceHold(15006, now, cadence), undefined, "the round's own pull request never holds it");
  assert.equal(fixChildPrecedenceHold(15005, now + 2 * cadence + 1, cadence), undefined, "a reading older than two cadences holds nothing");
  assert.equal(fixChildPrecedenceHold(15005, now + 2 * cadence, cadence), undefined, "a reading exactly two cadences old holds nothing");
  assert.match(fixChildPrecedenceHold(15005, now + 2 * cadence - 1, cadence) ?? "", /#15006/, "one just under two cadences holds");
  recordPrecedenceReading(now, [{ prNumber: 15006, sinceMs: now - cadence / 2 }]);
  assert.equal(fixChildPrecedenceHold(15005, now, cadence), undefined, "a head inside one cadence holds nothing");
  recordPrecedenceReading(now, [{ prNumber: 15006, sinceMs: now - 10 * cadence }], "provider-headroom");
  assert.equal(fixChildPrecedenceHold(15005, now, cadence), undefined, "another width reason holds nothing");
});

test("W1-T15455 criterion 2: the check decides on the daemon's configured cadence from its start, and holds nothing without one", async () => {
  const now = Date.now();
  recordDaemonPrecedenceCadence(undefined);
  recordPrecedenceReading(now, [{ prNumber: 15006, sinceMs: now - 65_000 }]);
  assert.equal(fixChildPrecedenceHold(15005, now), undefined, "no recorded cadence is no evidence of a wait");
  // The real daemon records its --poll-ms before its first sweep: at 120 s a head waiting 65 s is inside one cadence.
  const deps = { ...hostIndependentDaemonDeps(), refreshMerged: () => () => false, log: () => {},
    runOne: async () => assert.fail("no task runs"), checkStop: () => "test done", sleep: async () => {} } as unknown as DaemonDeps;
  await runDaemon({ tasks: [], byId: new Map() } as never, deps, { laneCount: 1, wipLimit: 1, pollIntervalMs: 120_000 });
  try {
    recordPrecedenceReading(Date.now(), [{ prNumber: 15006, sinceMs: Date.now() - 65_000 }]);
    assert.equal(fixChildPrecedenceHold(15005, Date.now()), undefined, "65 s is inside the configured 120 s cadence");
    recordPrecedenceReading(Date.now(), [{ prNumber: 15006, sinceMs: Date.now() - 125_000 }]);
    assert.match(fixChildPrecedenceHold(15005, Date.now()) ?? "", /#15006/, "positive control: past 120 s it holds");
  } finally {
    recordDaemonPrecedenceCadence(undefined);
  }
});

test("W1-T15455 criterion 1: a code-scanning round the work host held for review precedence stays queued: its preparation no longer settles the head", () => {
  // Review of f290f9497: the code-scanning route writes its `preparing` intent before the hosted dispatch; a child-admission
  // yield must leave the head to be re-derived next pass, not read as already dispatched.
  const preparing: Row = { step: sweep.CODE_SCANNING_FIX_DISPATCH_STEP, run_id: DAEMON_RUN, task_id: TASK, pr_number: 15005,
    head_sha: HEAD, dispatched: false, phase: "preparing" };
  const yielded = (surface: string): Row => ({ step: sweep.FIX_CLAIM_YIELDED_STEP, run_id: DAEMON_RUN, task_id: TASK,
    surface, pr_number: 15005, head_sha: HEAD, cause: "review_precedence" });
  assert.equal(sweep.codeScanningHeadSettled([preparing], 15005, HEAD), true, "positive control: a live preparation settles the head");
  assert.equal(sweep.codeScanningHeadSettled([preparing, yielded("child-admission")], 15005, HEAD), false,
    "THE CLAIM: the child-admission yield retires the preparation");
  assert.equal(sweep.codeScanningHeadSettled([preparing, yielded("light")], 15005, HEAD), true,
    "a claim-time yield, written before any preparation of its own, retires nothing here");
  assert.equal(sweep.codeScanningHeadSettled([preparing, yielded("child-admission"),
    { step: "fix.dispatch", run_id: DAEMON_RUN, task_id: TASK, head_sha: HEAD }], 15005, HEAD), true,
  "a round that then started holds the head again");
});

test("W1-T15455 criterion 1: a code-scanning round's child-admission yield outlives a rotation beside its preparing intent", (t) => {
  // Review of b02b5faac: the code-scanning route writes a `preparing` intent and its yield carries no dedupe key. Rotation
  // kept the intent and archived the unkeyed yield, so the next pass read the unchanged head as already dispatched.
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15455-scan-rotate-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const ts = new Date().toISOString();
  const preparing: Row = { ts, step: sweep.CODE_SCANNING_FIX_DISPATCH_STEP, run_id: DAEMON_RUN, task_id: TASK, pr_number: 15005,
    head_sha: HEAD, dispatched: false, phase: "preparing" };
  const yielded: Row = { ts, step: sweep.FIX_CLAIM_YIELDED_STEP, run_id: DAEMON_RUN, task_id: TASK, surface: "child-admission",
    pr_number: 15005, head_sha: HEAD, cause: "review_precedence" };
  const claimTime: Row = { ts, step: sweep.FIX_CLAIM_YIELDED_STEP, run_id: DAEMON_RUN, task_id: TASK, surface: "light",
    pr_number: 15006, head_sha: OTHER, cause: "review_precedence" };
  writeFileSync(ledgerPath, [preparing, yielded, claimTime, ...Array.from({ length: 400 }, (_, n) => ({ ts, run_id: DAEMON_RUN,
    step: "t15455.rotation_padding", n, pad: "x".repeat(80) }))].map((row) => `${JSON.stringify(row)}\n`).join(""));
  assert.equal(sweep.codeScanningHeadSettled([preparing, yielded], 15005, HEAD), false, "before rotation the yield retires the intent");
  const rotated = withLiveWritesAllowed(() => rotateLedger(ledgerPath, { ceilingBytes: 16_384, smoothingWindowMs: 0 }));
  assert.equal(rotated.rotated, true, "positive control: the live ledger rotated");
  const live = readLedgerLines(ledgerPath) as unknown as Row[];
  assert.equal(live.some((row) => row.step === "t15455.rotation_padding"), false, "positive control: the padding was archived");
  assert.ok(live.some((row) => row.step === sweep.CODE_SCANNING_FIX_DISPATCH_STEP), "the preparing intent is retained");
  assert.equal(sweep.codeScanningHeadSettled(live, 15005, HEAD), false,
    "THE CLAIM: the unkeyed child-admission yield is retained too, so the head stays queued for the next pass");
  assert.equal(live.some((row) => row.step === sweep.FIX_CLAIM_YIELDED_STEP && row.surface === "light"), false,
    "a claim-time yield, which voids nothing, archives as before");
});

test("W1-T15455 criterion 1: a CodeQL round the work host held for review precedence voids its dedup key, so the next pass retries it", async (t) => {
  // Review of b7b4bee10: the CodeQL route writes its dedup key row before the hosted dispatch, and a child-admission yield left
  // it standing, so the next pass read the unchanged head as dispatched and never retried it once review pressure cleared.
  recordDaemonPrecedenceCadence(DEFAULT_POLL_INTERVAL_MS);
  t.after(() => recordDaemonPrecedenceCadence(undefined));
  const view: Partial<OpenPrView> = { checksState: "green", reviewState: "success", mergeable: true, mergeableState: "blocked",
    autoMergeArmed: true };
  const patch = { scannerBlocker: { kind: "codeql-singleton", headSha: HEAD, mergeCommitSha: "b".repeat(40),
    alert: { alertNumber: 915455, ruleId: "js/test-rule", path: "src/example.ts", line: 15, message: "finding" } } } as Partial<OpenPrView>;
  const key = `15005@${HEAD}#915455`;
  recordPrecedenceReading(Date.now(), [{ prNumber: 15006, sinceMs: Date.now() - 10 * DEFAULT_POLL_INTERVAL_MS }]);
  const held = await admittedHostedPass(t, view, [], patch);
  assert.equal(held.seen.spawns, 0, "the CodeQL round starts no child while a review waits");
  assert.equal(held.rows.filter((row) => row.step === sweep.CODEQL_BLOCKER_DISPATCH_STEP && row.dedupe_key === key).length, 1,
    "the route wrote its dedup key row before the hosted dispatch");
  assert.deepEqual(held.rows.filter((row) => row.step === sweep.FIX_CLAIM_YIELDED_STEP).map((row) => [row.surface, row.dedupe_key]),
    [["child-admission", key]], "the yield row names the key it voids");

  // The live ledger rotates between the two passes, as production's does on size (review of 41eeb67a9: the key row was
  // retained and the yield archived). Pad it with rows no reader keeps, well past a ceiling the kept rows fit under.
  const ledgerDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15455-rotate-`));
  t.after(() => rmSync(ledgerDir, { recursive: true, force: true }));
  const ledgerPath = join(ledgerDir, "ledger.ndjson");
  writeFileSync(ledgerPath, [...held.rows, ...Array.from({ length: 400 }, (_, n) => ({ ts: new Date().toISOString(),
    run_id: DAEMON_RUN, step: "t15455.rotation_padding", n, pad: "x".repeat(80) }))].map((row) => `${JSON.stringify(row)}\n`).join(""));
  const rotated = withLiveWritesAllowed(() => rotateLedger(ledgerPath, { ceilingBytes: 16_384, smoothingWindowMs: 0 }));
  assert.equal(rotated.rotated, true, "positive control: the live ledger rotated");
  const live = readLedgerLines(ledgerPath) as unknown as Row[];
  assert.equal(live.some((row) => row.step === "t15455.rotation_padding"), false, "positive control: the padding was archived");
  assert.ok(live.some((row) => row.step === sweep.CODEQL_BLOCKER_DISPATCH_STEP && row.dedupe_key === key), "the key row is retained");
  assert.ok(live.some((row) => row.step === sweep.FIX_CLAIM_YIELDED_STEP && row.dedupe_key === key),
    "THE CLAIM: the keyed child-admission yield is retained beside it");

  // Review pressure clears: the next pass over the rotated ledger retries the unchanged head.
  recordPrecedenceReading(Date.now(), []);
  const retried = await admittedHostedPass(t, view, live, patch);
  assert.equal(retried.seen.spawns, 1, "THE CLAIM: the unchanged head is retried, not read as dispatched");
  const deduped = (rows: Row[]) => rows.some((row) => row.step === "sweep.disposed" &&
    /CodeQL blocker repair already dispatched/.test(String(row.stand_down_reason)));
  assert.equal(deduped(retried.rows), false);

  // Control: the same key row with no yield after it still dedups the head, as before.
  const keyRow = held.rows.find((row) => row.step === sweep.CODEQL_BLOCKER_DISPATCH_STEP)!;
  const control = await admittedHostedPass(t, view, [keyRow], patch);
  assert.equal(control.seen.spawns, 0, "control: a dispatched key with no yield starts no second child");
  assert.equal(deduped(control.rows), true, "control: the head reads as dispatched");
});

const T15455 = Date.UTC(2026, 11, 1, 12, 0, 0);
const isoAt = (ms: number) => new Date(ms).toISOString();
const ONE_LANE = { ...sweep.DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };

function greenHead(prNumber: number): OpenPrView {
  return { prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha: `green-${prNumber}`,
    checksState: "green", reviewState: "none", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: isoAt(T15455 - 600_000), createdAt: isoAt(T15455 - 900_000) };
}

function redHead(prNumber: number): OpenPrView {
  return { prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha: `red-${prNumber}`,
    checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: isoAt(T15455), redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "assertion failed in this diff" }] };
}

/** W1-T15455: the real light pass, with the production fix admission controller, over a ledger the test writes. */
function lightPass(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15455-light-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dispatched: number[] = [];
  const deps: sweep.SweepDeps = {
    ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-T15455", now: () => T15455,
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 65_536, floorMib: 1_024 }),
    actionable: (disposition) => disposition === "post-review" || disposition === "blocked-fixable",
    arm: () => { assert.fail("nothing here arms"); }, close: () => { assert.fail("nothing here closes"); },
    escalate: () => { assert.fail("nothing here escalates"); },
    dispatchFix: (pr) => { dispatched.push(pr.prNumber); }, postReview: async () => {},
  };
  deps.log = (step, extra = {}) => appendLedger(deps.ledgerPath, { run_id: "SWEEP-T15455", task_id: "SWEEP", step, ...extra });
  const rows = () => readLedgerLines(deps.ledgerPath);
  const width = (reason: string) => appendLedger(deps.ledgerPath, { run_id: "SWEEP", task_id: "SWEEP", step: "review.capacity", reason });
  const waiting = (pr: OpenPrView, sinceMs: number) => appendLedger(deps.ledgerPath, {
    run_id: "SWEEP", task_id: pr.taskId!, step: "sweep.disposed", pr_number: pr.prNumber, disposition: "post-review",
    blocker: "awaiting-review", blocker_since: isoAt(sinceMs), head_sha: pr.headSha,
  });
  const standDown = (prNumber: number) =>
    String(rows().filter((row) => row.step === "sweep.disposed" && row.pr_number === prNumber).at(-1)?.stand_down_reason ?? "");
  const pass = async (prs: OpenPrView[], over: Partial<sweep.SweepDeps> = {}) => {
    await sweep.runSweepLightPass(prs, { ...deps, ...over }, ONE_LANE);
    await sweep.drainInFlightReviews({ boundMs: 1_000 });
    await sweep.drainDetachedSweepActions();
  };
  return { deps, dispatched, rows, width, waiting, standDown, pass };
}

/** Ends a held spell an earlier test left in this process, through the public entry point. */
const endFixSpell = () => yieldingFixClaim("light", () => ({ admitted: true }), [], T15455, undefined, [])({ prNumber: 1 });

test("W1-T15455 criterion 1: a fix-only light batch's child-admission reading names a green head another batch of the pass leaves waiting", async (t) => {
  // Review of b7b4bee10: the CLI splits review heads from fixes into separate light batches, so a fix-only batch's own
  // list held no green head and the reading the child-admission check decides on erased the wait.
  endFixSpell();
  const f = lightPass(t);
  const [waits, red] = [greenHead(15460), redHead(15461)];
  f.width("host-worker-budget");
  f.waiting(waits, T15455 - 600_000);
  await f.pass([red]);
  assert.equal(fixChildPrecedenceHold(red.prNumber, T15455, DEFAULT_POLL_INTERVAL_MS), undefined,
    "control: with no snapshot the batch sees no waiting head");
  endFixSpell();
  f.dispatched.length = 0;
  await f.pass([red], { snapshotOpenPrs: [waits, red] });
  assert.match(fixChildPrecedenceHold(red.prNumber, T15455, DEFAULT_POLL_INTERVAL_MS) ?? "", /#15460/,
    "THE CLAIM: the fix-only batch's reading holds a hosted child for the snapshot's waiting head");
  assert.deepEqual(f.dispatched, [red.prNumber], "the claim gate reads its own batch, unchanged: the in-process round is not held");
});

test("W1-T15455 criterion 2: a head a light pass already holds a review lane for does not hold a fix child", async (t) => {
  endFixSpell();
  const f = lightPass(t);
  const [reviewing, red] = [greenHead(15462), redHead(15463)];
  f.width("host-worker-budget");
  f.waiting(reviewing, T15455 - 600_000);
  let finish!: () => void;
  const running = new Promise<void>((resolve) => { finish = resolve; });
  const started: number[] = [];
  // The review batch admits the head and its review stays in flight while the fix-only batch runs.
  await sweep.runSweepLightPass([reviewing], { ...f.deps, postReview: async (pr) => { started.push(pr.prNumber); await running; } }, ONE_LANE);
  assert.deepEqual(started, [reviewing.prNumber], "the review batch holds the head's lane");
  try {
    await f.pass([red], { snapshotOpenPrs: [reviewing, red] });
    assert.equal(fixChildPrecedenceHold(red.prNumber, T15455, DEFAULT_POLL_INTERVAL_MS), undefined,
      "THE CLAIM: a head in review is not a waiting head");
  } finally {
    finish();
    await sweep.drainInFlightReviews({ boundMs: 1_000 });
    await sweep.drainDetachedSweepActions();
  }

  // Review of b02b5faac: a hosted review runs as a registered run child, which no light-pass reservation records.
  const hosted = greenHead(15467);
  f.waiting(hosted, T15455 - 600_000);
  endFixSpell();
  await f.pass([red], { snapshotOpenPrs: [hosted, red] });
  assert.match(fixChildPrecedenceHold(red.prNumber, T15455, DEFAULT_POLL_INTERVAL_MS) ?? "", /#15467/,
    "positive control: with no review running, the head waits and holds the child");
  const runId = "t15455-hosted-review";
  sweep.registerChildWork({ runId, kind: "review", taskId: hosted.taskId!, prNumber: hosted.prNumber, headSha: hosted.headSha,
    reviewKey: `${sweep.reviewOutcomeTaskIdFor(hosted)}@${hosted.headSha}` });
  try {
    endFixSpell();
    await f.pass([red], { snapshotOpenPrs: [hosted, red] });
    assert.equal(fixChildPrecedenceHold(red.prNumber, T15455, DEFAULT_POLL_INTERVAL_MS), undefined,
      "THE CLAIM: a head a hosted review child runs on is not a waiting head");
  } finally {
    sweep.settleChildWork(runId);
  }
});

test("W1-T15455 criterion 2: the child-admission check decides on the pass's own width decision, and the claim gate is unchanged", async (t) => {
  // Review of b7b4bee10: the pass read the ledger before its width decision wrote this pass's review.capacity row, so a
  // memory-pressure cut was published as host-worker-budget (and the reverse). Review of 41eeb67a9: the claim gate must
  // stay as it was, deciding on the ledger's row at the fixed 60 s cadence; only the new check reads the pass's decision.
  // W1-T17747: a memory cut yields too now, so provider-headroom stands here for a width decision that lets work start.
  const decides = (reason: string | Error): Partial<sweep.SweepDeps> => ({
    selectAdaptiveReviewWidth: ({ onWidthReason }) => {
      if (reason instanceof Error) throw reason;
      onWidthReason?.(reason);
      return 1;
    },
  });
  const setup = (ledgerReason: string, waitMs: number) => {
    endFixSpell();
    const f = lightPass(t);
    const [admitted, waits, red] = [greenHead(15464), greenHead(15465), redHead(15466)];
    f.width(ledgerReason);
    f.waiting(admitted, T15455 - 900_000);
    f.waiting(waits, T15455 - waitMs);
    return { f, prs: [admitted, waits, red], red };
  };
  const run = async (ledgerReason: string, over: Partial<sweep.SweepDeps>, waitMs = 600_000, cadenceMs = DEFAULT_POLL_INTERVAL_MS) => {
    const { f, prs, red } = setup(ledgerReason, waitMs);
    await f.pass(prs, over);
    return { dispatched: [...f.dispatched], child: fixChildPrecedenceHold(red.prNumber, T15455, cadenceMs) };
  };
  const held = await run("provider-headroom", decides("host-worker-budget"));
  assert.match(held.child ?? "", /#15465/, "THE CLAIM: this pass's host-worker-budget decision holds the hosted child");
  assert.deepEqual(held.dispatched, [15466], "the claim gate decides on the ledger's provider-headroom row, as before");
  const freed = await run("host-worker-budget", decides("provider-headroom"));
  assert.equal(freed.child, undefined, "THE CLAIM: this pass's provider-headroom decision holds no hosted child");
  assert.deepEqual(freed.dispatched, [], "the claim gate decides on the ledger's host-worker-budget row, as before");
  const failed = await run("provider-headroom", decides(new Error("selector fixture failure")));
  assert.equal(failed.child, undefined, "a failed width decision falls back to the base width and holds nothing");
  const ledger = await run("host-worker-budget", {});
  assert.match(ledger.child ?? "", /#15465/, "with no adaptive selector the ledger's row decides");
  // The reviewer's case: at --poll-ms 120000 a head waiting 100 s holds neither the claim nor the child.
  const slow = await run("provider-headroom", decides("host-worker-budget"), 100_000, 120_000);
  assert.deepEqual(slow.dispatched, [15466], "the claim reaches the capacity controller, as before");
  assert.equal(slow.child, undefined, "100 s is inside the configured 120 s cadence");

  // The full pass reads its ledger before its own width decision too; its child-admission reading takes that decision.
  const full = async (ledgerReason: string, reason: string) => {
    const { f, prs, red } = setup(ledgerReason, 600_000);
    await sweep.runSweep(prs, { ...f.deps, repairAdmissionSurface: "full", ...decides(reason) }, ONE_LANE);
    await sweep.drainInFlightReviews({ boundMs: 1_000 });
    await sweep.drainDetachedSweepActions();
    return fixChildPrecedenceHold(red.prNumber, T15455, DEFAULT_POLL_INTERVAL_MS);
  };
  assert.match(await full("provider-headroom", "host-worker-budget") ?? "", /#15465/,
    "THE CLAIM: the full pass's own host-worker-budget decision holds the hosted child");
  assert.equal(await full("host-worker-budget", "provider-headroom"), undefined,
    "THE CLAIM: the full pass's own provider-headroom decision holds none");
});

test("W1-T15455 criterion 2: the runtime width hands every decision's reason to its caller, logged or not", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15455-width-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reasons: string[] = [];
  const logged: string[] = [];
  const decide = (nowMs: number) => selectRuntimeReviewWidth({
    root, queueDepth: 3, activeWorkers: 0, nowMs, ledgerLines: [], policy: sweep.DEFAULT_SWEEP_POLICY.reviewCapacity,
    baseWidth: 2, minWidth: 1, maxWidth: 4, log: (step, extra) => { if (step === "review.capacity") logged.push(String(extra?.reason)); },
    onDecision: (reason) => reasons.push(reason),
  });
  decide(T15455);
  decide(T15455 + 1_000);
  assert.equal(reasons.length, 2, "THE CLAIM: each decision's reason reaches the caller");
  assert.equal(logged.length, 1, "while only the first of two identical decisions writes its row");
  assert.equal(reasons[0], logged[0]);
});

test("W1-T15455 criterion 2: in the full pass too, a head already under review does not hold a fix child", async (t) => {
  // Review of 1f67be723: the full pass recorded its candidates less only its own queue, so at width 1 a green head that a
  // light pass held a lane for, or that a hosted review child ran on, still counted as waiting and held the fix child.
  const decides: Partial<sweep.SweepDeps> = { selectAdaptiveReviewWidth: ({ onWidthReason }) => { onWidthReason?.("host-worker-budget"); return 1; } };
  const fullPass = async (underReview?: (f: ReturnType<typeof lightPass>, head: OpenPrView) => Promise<() => Promise<void>>) => {
    endFixSpell();
    const f = lightPass(t);
    const [admitted, waits, red] = [greenHead(15468), greenHead(15469), redHead(15470)];
    f.width("host-worker-budget");
    f.waiting(admitted, T15455 - 900_000);
    f.waiting(waits, T15455 - 600_000);
    const settle = underReview ? await underReview(f, waits) : async () => {};
    try {
      endFixSpell();
      await sweep.runSweep([admitted, waits, red], { ...f.deps, repairAdmissionSurface: "full", ...decides }, ONE_LANE);
      return fixChildPrecedenceHold(red.prNumber, T15455, DEFAULT_POLL_INTERVAL_MS);
    } finally {
      await settle();
      await sweep.drainInFlightReviews({ boundMs: 1_000 });
      await sweep.drainDetachedSweepActions();
    }
  };
  assert.match(await fullPass() ?? "", /#15469/, "positive control: with no review running, the second head waits and holds the child");
  const lightLane = await fullPass(async (f, head) => {
    let finish!: () => void;
    const running = new Promise<void>((resolve) => { finish = resolve; });
    const started: number[] = [];
    await sweep.runSweepLightPass([head], { ...f.deps, postReview: async (pr) => { started.push(pr.prNumber); await running; } }, ONE_LANE);
    assert.deepEqual(started, [head.prNumber], "the light pass holds the head's lane");
    return async () => { finish(); };
  });
  assert.equal(lightLane, undefined, "THE CLAIM: a head a light pass holds a review lane for is not a waiting head in the full pass");
  const hostedChild = await fullPass(async (_f, head) => {
    const runId = "t15455-full-hosted-review";
    sweep.registerChildWork({ runId, kind: "review", taskId: head.taskId!, prNumber: head.prNumber, headSha: head.headSha,
      reviewKey: `${sweep.reviewOutcomeTaskIdFor(head)}@${head.headSha}` });
    return async () => { sweep.settleChildWork(runId); };
  });
  assert.equal(hostedChild, undefined, "THE CLAIM: a head a hosted review child runs on is not a waiting head in the full pass");
});
