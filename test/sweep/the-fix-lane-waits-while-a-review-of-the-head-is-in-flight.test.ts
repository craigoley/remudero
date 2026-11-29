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
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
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
  beforeBranchClaim?: (ledgerPath: string) => void,
  sinks: { logToLedger?: boolean; onRound?: (ledgerPath: string) => void; readHead?: () => object } = {}) {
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
      const row = { run_id: DAEMON_RUN, task_id: "SWEEP", step, lane: "sweep", ...extra };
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
    createFixRungWorktreeImpl: () => undefined, captureWorktreeSnapshotImpl: () => ({ headSha: head }),
    buildFixRungDispatchArgsImpl: () => { seen.dispatched++; return {}; },
    openTaskIdsFromPlanImpl: () => new Set([task.id]), readPackageScriptsImpl: () => ({}), worktreeRemoveImpl: () => {},
    ghJsonImpl: (args: string[]) => args[0] === "pr" ? sinks.readHead?.() ?? { headRefName: BRANCH, headRefOid: head, body: "", files: [] }
      : { state: "open", head: { sha: head }, mergeable_state: "clean" },
    restRollupForImpl: async () => RED,
    readRequiredContextsImpl: () => ["ci"],
    fetchCiFailuresImpl: () => EVIDENCE.ciFailures,
    // `sinks.onRound`: the rows a started round writes (src/cli/commands/fix.ts), for a fixture whose rounds must leave them.
    runFixRungImpl: async () => { sinks.onRound?.(ledgerPath); return { outcome: "stood_down", strikes: 0, retriggers: 0 }; },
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
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();
  };
  await retryAfterHandoff("posted");
  await retryAfterHandoff("dead");
  await codeqlRetryAfterRotation(t);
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
  await ownedConflictPreparationFailures(t);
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

function ownedConflictView(): OpenPrView {
  const branch = "review-replay-garden-1795700000000";
  const prUrl = "https://github.com/example/fixture/pull/15006";
  return { prNumber: 15006, prUrl, headRefName: branch, headSha: HEAD, mergeState: "dirty", mergeableState: "dirty",
    checksState: "none", reviewState: "pending", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    mergeConflict: { files: [{ path: "test/fixtures/review-replay/sample.ndjson", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "h", theirsLog: "m" },
  } as unknown as OpenPrView;
}

function ownedConflictDeps(ledgerPath: string): Omit<sweep.SweepDeps, "dispatchFix" | "appendLine"> {
  return {
    ledgerPath, runId: "owned-conflict-t15005", readLedger: () => readLedgerLines(ledgerPath),
    arm: () => assert.fail("a dirty PR cannot arm"), close: () => assert.fail("a dirty PR is not closed"), escalate: () => {},
    readMainTip: () => "b".repeat(40),
    claimFixAdmission: () => ({ admitted: true }), readActiveWorkerCount: () => 0,
    readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
    readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]", headRepoFork: false }),
    regenerateConflict: async () => ({ outcome: "fell-through", paths: [], reason: "no deterministic tier in this fixture" }),
    postConflictComment: () => {},
  };
}

async function ownedConflictPreparationFailures(t: TestContext): Promise<void> {
  const failures = [
    { name: "declined head identity", readHead: () => ({}), step: "sweep.fix.checkout_claim_declined", detachFixWait: false },
    { name: "a throwing head lookup", readHead: () => { throw new Error("head lookup failed before branch acquisition"); },
      step: "sweep.fix.dispatch_failed", detachFixWait: true },
  ];
  for (const { name, readHead, step, detachFixWait } of failures) {
    const d = dispatcher(t, [], { ...ownedConflictView(), taskId: undefined, reviewState: "none" }, false, undefined,
      { readHead, logToLedger: true });
    let dispatches = 0;
    let judgments = 0;
    const escalations: string[] = [];
    const deps: sweep.SweepDeps = {
      ...ownedConflictDeps(d.ledgerPath), detachFixWait,
      appendLine: (path, row) => appendLedger(path, row),
      dispatchFix: (...args) => { dispatches++; return d.effects.dispatchFix!(...args); },
      fixProgressJudge: async (input) => {
        judgments++;
        assert.equal(input.remedyHistory?.length, 1, `${name}: the judge receives the failed preparation attempt`);
        return { verdict: "escalate", loop: "preparation failure", reason: "the owned conflict did not move" };
      },
      escalate: (_pr, reason) => { escalations.push(reason); },
    };
    const pass = () => withLiveWritesAllowed(async () => {
      await sweep.runSweep([{ ...d.pr }], deps);
      await sweep.drainDetachedSweepActions();
    });
    await pass();
    assert.equal(dispatches, 1, `${name}: the first pass reaches dispatch without a review`);
    assert.equal(d.seen.claimKeys, 0, `${name}: preparation failed before the branch claim`);
    const rows = readLedgerLines(d.ledgerPath);
    assert.ok(rows.some((row) => row.step === step), `${name}: the dispatch failure is observed`);
    assert.equal(rows.filter((row) => row.step === sweep.OWNED_CONFLICT_ROUND_STEP).length, 1,
      `${name}: the owned conflict attempt is recorded`);
    await pass();
    assert.equal(judgments, 1, `${name}: the next pass consults the progress judge`);
    assert.match(escalations[0]!, /the owned conflict did not move/);
    assert.equal(dispatches, 1, `${name}: the judge can escalate before a second dispatch`);
  }
}

test("W1-T15005 criterion 1: an owned conflicted head whose round waits on a review records no worker round", async (t) => {
  const pr = ownedConflictView();
  const pending = { step: "review.pending_posted", run_id: "review-PR15006-1", pr_url: pr.prUrl, head_sha: HEAD };
  const pass = async (onDisk: Row[], reviewArrivesDuringPreparation = false) => {
    const d = dispatcher(t, onDisk, { ...pr, taskId: undefined }, false, (path) => {
      if (reviewArrivesDuringPreparation) appendFileSync(path, `${JSON.stringify(pending)}\n`);
    }, { logToLedger: true, readHead: () => ({ headRefName: pr.headRefName, headRefOid: HEAD }) });
    const deps: sweep.SweepDeps = {
      ...ownedConflictDeps(d.ledgerPath), appendLine: (path, row) => appendLedger(path, row),
      dispatchFix: d.effects.dispatchFix!,
    };
    await withLiveWritesAllowed(async () => { await sweep.runSweep([d.pr], deps); await sweep.drainDetachedSweepActions(); });
    return { branchClaims: d.seen.claimKeys, waits: deferrals(d.rows),
      rounds: readLedgerLines(d.ledgerPath).filter((row) => row.step === sweep.OWNED_CONFLICT_ROUND_STEP && row.round === "worker") };
  };
  t.after(liveReview(pr));
  const waiting = await pass([pending]);
  assert.deepEqual(waiting.waits.map((row) => row.review_run), [pending.run_id]);
  assert.equal(waiting.branchClaims, 0);
  assert.deepEqual(waiting.rounds, [], "THE CLAIM: a round the review holds back records no worker round");
  const late = await pass([], true);
  assert.deepEqual(late.waits.map((row) => row.review_run), [pending.run_id]);
  assert.equal(late.branchClaims, 0);
  assert.deepEqual(late.rounds, [], "a review that arrives before branch acquisition spends no owned conflict round");
  // Positive control: once that review posts, the round is recorded before it runs, as today.
  const free = await pass([pending, { ...pending, step: "review.posted", state: "failure" }]);
  assert.equal(free.branchClaims, 1);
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
function daemonPasses(t: TestContext, d: ReturnType<typeof dispatcher>, hosted: boolean) {
  const append = (row: Row) => { appendFileSync(d.ledgerPath, `${JSON.stringify(row)}\n`); };
  let children = 0;
  if (hosted) {
    sweep.installDetachedWorkHost({
      hosts: new Set(["review", "fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
      spawnFix: async ({ envelope }) => {
        const settled = sweep.runFixDispatchChild({ envelope }, {
          readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
          readTask: () => ({ found: true, merged: false, retired: false }),
          hold: () => undefined, claimFixAdmission: () => ({ admitted: true }),
          dispatcher: () => ({ dispatchFix: d.effects.dispatchFix! }),
          log: (step, extra) => { append({ run_id: `work-fix-dispatch-${TASK}-${children}`, task_id: TASK, step, ...extra }); },
        }).catch(() => undefined);
        return { runId: `work-fix-dispatch-${TASK}-${++children}`, settled };
      },
    });
    t.after(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });
  }
  return async () => {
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
      await sweep.drainDetachedSweepActions();
    });
  };
}

async function codeqlRetryAfterRotation(t: TestContext): Promise<void> {
  for (const ending of ["verdict", "owner death"] as const) {
    const { owner, kill } = await otherProcessOwner(t);
    const run = "review-PR15005-rotation";
    const d = dispatcher(t, [claim(run, HEAD, owner)], {
      checksState: "green", reviewState: "success", mergeable: true, mergeableState: "blocked", autoMergeArmed: true,
    }, false, undefined, { logToLedger: true });
    Object.assign(d.pr, { scannerBlocker: { kind: "codeql-singleton", headSha: HEAD, mergeCommitSha: "b".repeat(40),
      alert: { alertNumber: 915005, ruleId: "js/test-rule", path: "src/example.ts", line: 15, message: "finding" } } });
    const pass = daemonPasses(t, d, false);
    await pass();
    assert.equal(d.seen.claimKeys, 0, `${ending}: the live reviewer holds the CodeQL repair`);

    const ceilingBytes = 16_000;
    appendLedger(d.ledgerPath, { run_id: DAEMON_RUN, task_id: "SWEEP", step: "test.rotation_padding", data: "x".repeat(ceilingBytes) });
    assert.equal(rotateLedger(d.ledgerPath, { ceilingBytes, smoothingWindowMs: 0 }).rotated, true);
    const rows = readLedgerLines(d.ledgerPath);
    const intent = rows.findIndex((row) => row.step === sweep.CODEQL_BLOCKER_DISPATCH_STEP);
    assert.ok(intent >= 0, "the CodeQL dispatch intent survived rotation");
    const deferred = rows.findIndex((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP &&
      row.pr_number === 15005 && row.head_sha === HEAD && row.review_run === run &&
      row.dedupe_key === rows[intent]!.dedupe_key);
    assert.ok(deferred > intent, "rotation keeps the deferral after the dispatch intent it releases");

    if (ending === "verdict") appendLedger(d.ledgerPath, { ...settled(run), run_id: run, task_id: TASK, state: "success" });
    else await kill();
    for (let n = 0; n < 3; n++) await pass();
    assert.equal(d.seen.claimKeys, 1, `${ending}: the rotated wait ends and the unchanged head dispatches exactly once`);
  }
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

    const { owner } = await otherProcessOwner(t);
    const run = `review-PR15005-rmd-review-${hosted ? "child" : "sweep"}`;
    let claimed = false;
    const d = dispatcher(t, prior, { reviewState: "none" }, false, (ledgerPath) => {
      if (claimed) return;
      claimed = true;
      appendFileSync(ledgerPath, `${JSON.stringify(claim(run, HEAD, owner))}\n`);
    }, { logToLedger: true, onRound: startedRound });
    const pass = daemonPasses(t, d, hosted);
    await pass();
    assert.equal(claimed, true, `${where}: the review claims the head during dispatch preparation`);
    assert.equal(d.seen.claimKeys, 0, `${where}: criterion 1 holds: the round waits for the live review`);
    const waits = readLedgerLines(d.ledgerPath).filter((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP);
    assert.deepEqual(waits.map((row) => row.review_run), [run], `${where}: the wait is ledgered`);

    appendFileSync(d.ledgerPath, `${JSON.stringify({ ...settled(run), ts: "2026-11-29T04:30:00.000Z" })}\n`);
    for (let after = 0; after < 3; after++) await pass();
    assert.equal(d.seen.claimKeys, 1,
      `${where}: THE CLAIM: once the review posts, the fix round dispatches as today: one round, as the control dispatched`);
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();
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

    const { owner } = await otherProcessOwner(t);
    const run = `review-PR15005-scanner-${hosted ? "child" : "sweep"}`;
    let claimed = false;
    const d = dispatcher(t, reviewed, view, false, (ledgerPath) => {
      if (claimed) return;
      claimed = true;
      appendFileSync(ledgerPath, `${JSON.stringify(claim(run, HEAD, owner))}\n`);
    }, { logToLedger: true });
    const pass = daemonPasses(t, d, hosted);
    await pass();
    assert.equal(claimed, true, `${where}: the review claims the head during dispatch preparation`);
    assert.equal(d.seen.claimKeys, 0, `${where}: criterion 1 holds: the scanner fix waits for the live review`);
    const waits = readLedgerLines(d.ledgerPath).filter((row) => row.step === sweep.FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP);
    assert.deepEqual(waits.map((row) => row.review_run), [run], `${where}: the wait is ledgered`);

    appendFileSync(d.ledgerPath, `${JSON.stringify(verdict(run, "2026-11-29T10:40:00.000Z"))}\n`);
    for (let after = 0; after < 3; after++) await pass();
    assert.equal(d.seen.claimKeys, 1,
      `${where}: THE CLAIM: once the review posts, the scanner fix dispatches as today: one round, as the control dispatched`);
    sweep.installDetachedWorkHost(undefined);
    sweep.resetChildWork();
  }
});
