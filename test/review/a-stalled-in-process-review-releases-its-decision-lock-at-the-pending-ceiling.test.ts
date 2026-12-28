/**
 * W1-T16241 — a review that runs in the sweep's own process holds its decision lock until it settles. One that never settles
 * held it for good: the sweep aborted it at the pending ceiling and ran the review again, and every re-run stood down as
 * "identical review decision is already in flight". The review's own ledger rows now decide at the ceiling.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import { appendLedger } from "#src/lib/ledger.js";
import {
  asyncProofSpawnerWith, claimReviewDecision, judgeReviewAsync, pinnedVitestCli, registerReviewerCheckout, REVIEW_HEARTBEAT_STEP,
  type ReviewDecisionClaim,
} from "#src/lib/review.js";
import {
  DEFAULT_SWEEP_POLICY, holdReviewOfHead, inFlightReviewCount, REVIEW_IN_PROCESS_RECLAIMED_STEP, runSweepLightPass, trackInFlightReview,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { acquireTestSlot } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const MINUTE = 60_000;
const DIGEST = `sha256:${"d".repeat(64)}`;
const HEAD = "a".repeat(40);

let nextPr = 16_241_000;

/** An instance with a ledger of its own, and one pull request whose first review a light pass starts in this process. */
function fixture(t: TestContext, startedAt = Date.parse("2026-12-20T08:00:00Z")) {
  const { dir } = ownedFixtureDir(t, "stalled-review");
  const state = join(dir, "instance", "state"), ledger = join(state, "ledger.ndjson");
  for (const path of [state, join(dir, ".config", "remudero")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(dir, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: process.execPath, root: join(dir, "instance") }));
  const prNumber = nextPr++, taskId = `PR-${prNumber}`, prUrl = `https://github.com/acme/app/pull/${prNumber}`;
  const runId = `review-PR${prNumber}-1`;
  const claims: ReviewDecisionClaim["kind"][] = [];
  const view = (over: Partial<OpenPrView> = {}): OpenPrView => ({
    prNumber, prUrl, taskId, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, headSha: HEAD,
    lastActivityAt: fixedClock(startedAt).iso(), createdAt: fixedClock(startedAt).iso(), autoMergeArmed: false, ...over,
  });
  const write = (step: string, atMs: number, fields: Row = {}): void =>
    appendLedger(ledger, { run_id: runId, task_id: taskId, step, pr_number: prNumber, head_sha: HEAD, ...fields }, { clock: fixedClock(atMs) });
  const pass = (prView: OpenPrView, now: number, postReview: () => Promise<void>) => runSweepLightPass([prView], {
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath: ledger, runId: "SWEEP-T16241",
    now: () => now, postReview,
  } satisfies SweepDeps, DEFAULT_SWEEP_POLICY);
  /** A review's own claim, exactly as the review command makes it: the head's hold first, then the decision lock. The
   *  returned call gives both back, as the command's own end does. */
  const claim = async (run: string): Promise<() => void> => {
    const releaseHead = holdReviewOfHead({ prUrl, headSha: HEAD }, { ledgerPath: ledger, runId: run });
    const claimed = await claimReviewDecision({ ledgerPath: ledger, taskId, prUrl, digest: DIGEST });
    claims.push(claimed.kind);
    return () => { if (claimed.kind === "owned") claimed.release(); releaseHead(); };
  };
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  let first: Promise<unknown> | undefined;
  let review: Promise<void> | undefined;
  /** Starts the first review. After its claim it does `work`, then hangs: it ignores its abort, as a stuck await does. */
  const start = async (work: () => Promise<void> = async () => {}): Promise<void> => {
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    first = pass(view(), startedAt, () => review = (async () => {
      const release = await claim(runId);
      began();
      await work();
      await finished;
      release();
    })());
    await started;
  };
  /** A later pass, on the pending status the first review posted, whose claim the ledger attributes to its run. Its review only makes its claim, and gives it back. */
  const later = (minutes: number) => pass(view({ reviewState: "pending",
    reviewPendingSince: fixedClock(startedAt).iso(), reviewPendingOwnerRunId: runId }),
    startedAt + minutes * MINUTE, async () => { (await claim(`review-PR${prNumber}-2`))(); });
  const rows = (step: string): Row[] => readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line) as Row)
    .filter(row => row.step === step);
  /** Ends the first review and waits for it, not only for its pass, so no slot wait outlives this fixture's directory. */
  const settle = async (): Promise<void> => { finish(); await first; await review; };
  /** Who may take the decision now: a second reviewer is refused exactly while the first review holds the lock. */
  const decision = async (): Promise<ReviewDecisionClaim["kind"]> => {
    const claimed = await claimReviewDecision({ ledgerPath: ledger, taskId, prUrl, digest: DIGEST });
    if (claimed.kind === "owned") claimed.release();
    return claimed.kind;
  };
  return { dir, state, ledger, startedAt, prNumber, prUrl, runId, claims, claim, write, start, later, rows, settle, decision };
}

/** One shared slot of the host in `slots`, and the instance in `home`. */
function shareSlots(t: TestContext, home: string, slots: string): void {
  for (const [key, value] of Object.entries({ HOME: home, RMD_TEST_SLOT_DIR: slots, RMD_TEST_SLOTS: "1", RMD_TEST_SLOT_PARENT: undefined })) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

const lastDisposal = (rows: Row[]): string => String(rows.at(-1)?.reason);

test("a stalled in-process review releases its decision lock at the pending ceiling", async t => {
  const f = fixture(t);
  await f.start();
  try {
    f.write("review.decision_step", f.startedAt + MINUTE);
    assert.equal(await f.decision(), "in_flight", "the control: the stalled review holds the decision");
    await f.later(62);
    const [aborted] = f.rows(REVIEW_IN_PROCESS_RECLAIMED_STEP);
    assert.equal(aborted?.outcome, "aborted");
    assert.equal(aborted?.review_run_id, f.runId, "the row names the review's run");
    assert.equal(aborted?.last_step, "review.decision_step", "and the last row that run wrote");
    assert.equal(aborted?.last_row_at, fixedClock(f.startedAt + MINUTE).iso());
    assert.equal(aborted?.decision_locks_released, 1);
    assert.equal(await f.decision(), "owned", "the lock is free though the review never settled");
    await f.later(63);
    assert.deepEqual(f.claims, ["owned", "owned"], "the re-run takes the decision instead of standing down as in flight");
  } finally {
    await f.settle();
  }
  assert.equal(await f.decision(), "owned");
});

test("the late end of a review that was given up never frees the lock of the review that re-ran", async t => {
  const f = fixture(t);
  await f.start();
  await f.later(62);
  const rerun = await claimReviewDecision({ ledgerPath: f.ledger, taskId: "PR-1", prUrl: f.prUrl, digest: DIGEST });
  assert.equal(rerun.kind, "owned");
  assert.equal(DEFAULT_SWEEP_POLICY.pendingCeilingMinutes, 60, "every pass here is placed against this ceiling");
  await f.settle();
  assert.equal(await f.decision(), "in_flight", "the re-run still holds the decision after the first review's own release");
  if (rerun.kind === "owned") rerun.release();
});

test("an in-process review still writing keeps its decision lock", async t => {
  const f = fixture(t);
  await f.start();
  try {
    f.write("review.proof_execution", f.startedAt + 40 * MINUTE);
    await f.later(62);
    assert.deepEqual(f.rows(REVIEW_IN_PROCESS_RECLAIMED_STEP), []);
    assert.equal(await f.decision(), "in_flight");
    assert.deepEqual(f.claims, ["owned"], "no second review started");
    assert.match(lastDisposal(f.rows("sweep.disposed")), /waiting on its running review review-PR\d+-1 \(last row review\.proof_execution, 22m ago\)/);
    // The same run, silent for a whole ceiling after that row, is given up.
    await f.later(101);
    assert.equal(f.rows(REVIEW_IN_PROCESS_RECLAIMED_STEP)[0]?.last_step, "review.proof_execution");
    assert.equal(await f.decision(), "owned");
  } finally {
    await f.settle();
  }
});

test("an in-process review waiting on a test slot keeps its decision lock", async t => {
  // The slot wait stamps its rows at real time, so this review is admitted 40 minutes ago and judged 65 minutes later.
  const f = fixture(t, Date.now() - 40 * MINUTE);
  const slots = join(f.dir, "slots"), cli = pinnedVitestCli(f.dir);
  for (const path of [slots, dirname(cli)]) mkdirSync(path, { recursive: true });
  writeFileSync(cli, 'console.log("proof finished");\n');
  writeFileSync(join(f.dir, "proof.txt"), "first\n");
  registerReviewerCheckout(f.dir);
  shareSlots(t, f.dir, slots);
  t.mock.method(process.stderr, "write", () => true);
  const blocker = acquireTestSlot("project-preflight");
  assert.equal(blocker.outcome, "acquired", blocker.note);
  await f.start(async () => {
    await judgeReviewAsync([{ claim: "first proof", proof: "grep: first in proof.txt" }], {
      diff: "", report: "fixture", headCheckoutDir: f.dir, proofLedgerPath: f.ledger, proofReview: { runId: f.runId, prUrl: f.prUrl },
      asyncExecProof: async () => {
        await asyncProofSpawnerWith(async () => ({ release() {} }))(process.execPath, [cli, "run"], f.dir, 5_000);
        return "pass";
      },
    });
  });
  try {
    for (let turn = 0; turn < 500 && f.rows("test_slot.waiting").length === 0; turn++) await new Promise(resolve => setTimeout(resolve, 10));
    const waits = f.rows("test_slot.waiting");
    assert.equal(waits.length, 1, "the wait is one ledger row");
    assert.equal(waits[0]!.run_id, f.runId);
    assert.match(String((waits[0]!.holders as string[])[0]), /project-preflight/);
    await f.later(65);
    assert.deepEqual(f.rows(REVIEW_IN_PROCESS_RECLAIMED_STEP), []);
    assert.equal(await f.decision(), "in_flight");
    assert.match(lastDisposal(f.rows("sweep.disposed")), /waiting on a test slot held by slot 1: pid \d+ on .*\(project-preflight\)/);
  } finally {
    blocker.release();
    await f.settle();
  }
});

test("a test slot's waiter writes its wait and the end of it to the ledger, with the holders", t => {
  const { dir } = ownedFixtureDir(t, "slot-wait-rows");
  const holder = acquireTestSlot("fixture holder", { dir, slots: 1, log: () => {}, say: () => {} });
  t.after(() => holder.release());
  let now = Date.now();
  const rows: Row[] = [];
  const lease = acquireTestSlot("waiter", { dir, slots: 1, waitBoundMs: 20, pollMs: 10, pid: 4242, log: () => {}, say: () => {},
    clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() }, sleep: ms => { now += ms; },
    ledger: row => rows.push(row) });
  assert.equal(lease.outcome, "wait_bound_exceeded");
  assert.deepEqual(rows.map(row => [row.step, row.waiter_pid]), [["test_slot.waiting", 4242], ["test_slot.wait_bound_exceeded", 4242]]);
  for (const row of rows) assert.match(String((row.holders as string[])[0]), /fixture holder/);
});

test("a wait in the host's shared slots reaches the live ledger by default, and one in a private directory does not", t => {
  const f = fixture(t);
  const slots = join(f.dir, "slots");
  mkdirSync(slots);
  shareSlots(t, f.dir, slots);
  const quiet = { log: () => {}, say: () => {} };
  const holder = acquireTestSlot("fixture holder", quiet);
  t.after(() => holder.release());
  f.write("fixture.start", f.startedAt);
  acquireTestSlot("private waiter", { ...quiet, dir: slots, slots: 1, waitBoundMs: 0 });
  assert.deepEqual([...f.rows("test_slot.waiting"), ...f.rows("test_slot.wait_bound_exceeded")], []);
  acquireTestSlot("shared waiter", { ...quiet, waitBoundMs: 1_000, pollMs: 100 });
  assert.deepEqual([...f.rows("test_slot.waiting"), ...f.rows("test_slot.wait_bound_exceeded")].map(row => [row.label, row.run_id]),
    [["shared waiter", `TEST-SLOT-${process.pid}`], ["shared waiter", `TEST-SLOT-${process.pid}`]]);
});

test("a silent review whose claim only this process's running review holds is given up at the ceiling and re-run on the next pass", async t => {
  const f = fixture(t);
  // Another run that settled gives the heartbeats a measured silence bound, so the stalled review's beat reads silent.
  for (let beat = 0; beat <= 25; beat++) {
    f.write(REVIEW_HEARTBEAT_STEP, f.startedAt - (60 - beat) * MINUTE, { run_id: "review-PR1-1", head_sha: "b".repeat(40), phase: "judge" });
  }
  f.write("review.stood_down", f.startedAt - 30 * MINUTE, { run_id: "review-PR1-1", head_sha: "b".repeat(40) });
  await f.start();
  try {
    f.write("review.pending_posted", f.startedAt, { pr_url: f.prUrl, state: "pending" });
    f.write(REVIEW_HEARTBEAT_STEP, f.startedAt + MINUTE, { phase: "judge" });
    await f.later(30);
    assert.match(lastDisposal(f.rows("sweep.disposed")), /heartbeat silent 29m .*its review still running here/, "the control: the hold applies");
    await f.later(62);
    assert.deepEqual(f.rows(REVIEW_IN_PROCESS_RECLAIMED_STEP).map(row => [row.outcome, row.last_step]), [["aborted", REVIEW_HEARTBEAT_STEP]]);
    await f.later(63);
    assert.deepEqual(f.claims, ["owned", "owned"]);
  } finally {
    await f.settle();
  }
});

test("a row that only a rotated ledger file holds still counts, and an unreadable one proves no silence", async t => {
  const f = fixture(t);
  await f.start();
  try {
    const stamp = (minutes: number) => fixedClock(f.startedAt + minutes * MINUTE).iso().replace(/[:.]/g, "-");
    const rotated = join(f.state, `ledger.${stamp(45)}.ndjson.gz`);
    writeFileSync(rotated, gzipSync(`${JSON.stringify({ ts: fixedClock(f.startedAt + 44 * MINUTE).iso(), run_id: f.runId, task_id: "x", step: "review.reviewer" })}\n{torn ${JSON.stringify(f.runId)}\n`));
    await f.later(62);
    assert.match(lastDisposal(f.rows("sweep.disposed")), /last row review\.reviewer, 18m ago/);
    writeFileSync(rotated, "not a gzip file");
    await f.later(63);
    assert.match(lastDisposal(f.rows("sweep.disposed")), /waiting on a read of its review's ledger rows/);
    assert.deepEqual(f.rows(REVIEW_IN_PROCESS_RECLAIMED_STEP), []);
    assert.equal(await f.decision(), "in_flight");
  } finally {
    await f.settle();
  }
});

test("a stalled review that a full pass started, whose head no light pass reserves, is given up too", async t => {
  const f = fixture(t);
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const review = trackInFlightReview(async () => {
    const release = await f.claim(f.runId);
    began();
    await finished;
    release();
  }, { prNumber: f.prNumber, headSha: HEAD, admittedAtMs: f.startedAt });
  await started;
  const running = inFlightReviewCount();
  try {
    assert.equal(await f.decision(), "in_flight");
    await f.later(62);
    assert.deepEqual(f.rows(REVIEW_IN_PROCESS_RECLAIMED_STEP).map(row => row.outcome), ["aborted"]);
    assert.equal(await f.decision(), "owned");
    await f.later(63);
    assert.ok(inFlightReviewCount() < running, "the next pass forgets the review that ignored its abort");
  } finally {
    finish();
    await review;
  }
});
