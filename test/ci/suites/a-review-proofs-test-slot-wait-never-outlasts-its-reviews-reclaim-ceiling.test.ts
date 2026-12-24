import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import timers, { setImmediate as turn } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import {
  asyncProofSpawnerWith, judgeReviewAsync, pinnedVitestCli,
  registerReviewerCheckout, REVIEW_PENDING_CEILING_MINUTES, reviewAdmissionEnv, reviewLanePr, underHandedReviewAdmission,
  type ReviewVerdict,
} from "#src/lib/review.js";
import { createDetachedWorkHost, readWorkSpec, runDetachedReview, type DetachedWorkSpec } from "#src/lib/run-child.js";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView } from "#src/lib/sweep.js";
import { acquireTestSlot, acquireTestSlotAsync, TEST_SLOT_WAIT_BOUND_MS } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PROOF_TIMEOUT_MS = 180_000;

/** The held-pool clock fixture relies on Linux-only process and slot-poll behavior. */
function heldPoolNeedsLinux(t: Pick<TestContext, "skip">, platform = process.platform): boolean {
  if (platform === "linux") return false;
  t.skip("held-pool fixture requires Linux: the holder's start time is read from /proc, independent of mocked Date; the async slot poll reads no vm_stat between mocked sleeps");
  return true;
}

const proofRows = (ledger: string): Array<Record<string, unknown>> =>
  readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(row => row.step === "review.proof_execution");

/** Proof rows are written only for a checkout the reviewer cut, so the fixture dir is registered as one. */
const judgeOneProof = (dir: string, ledger: string, execute: () => Promise<"pass">): Promise<ReviewVerdict> => {
  registerReviewerCheckout(dir);
  return judgeReviewAsync([{ claim: "the marker exists", proof: "unit test: the marker exists" }], {
    diff: "", report: "the marker exists", headCheckoutDir: dir, proofLedgerPath: ledger,
    sampleLoad: () => ({ load1: 3 }), asyncExecProof: execute,
  });
};

/** A private slot pool whose only slot is held, under a fake clock. */
function heldPool(t: TestContext): string {
  const { dir } = ownedFixtureDir(t, "review-proof-wait");
  const slots = join(dir, "slots");
  mkdirSync(slots);
  for (const [key, value] of Object.entries({
    RMD_TEST_SLOT_DIR: slots, RMD_TEST_SLOTS: "1", RMD_TEST_SLOT_PARENT: undefined,
  })) {
    const before = process.env[key];
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const holder = acquireTestSlot("fixture holder", { dir: slots, slots: 1, log: () => {}, say: () => {} });
  assert.equal(holder.outcome, "acquired");
  t.after(() => holder.release());
  t.mock.method(process.stderr, "write", () => true);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const sleep = t.mock.method(timers, "setTimeout", (ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  syncBuiltinESMExports();
  t.after(() => { sleep.mock.restore(); t.mock.timers.reset(); syncBuiltinESMExports(); });
  return dir;
}

/** Run `work` inside the review lane the production sweep opens for one PR. */
async function inSweepReview(dir: string, prNumber: number, work: () => void | Promise<void>): Promise<void> {
  const pr: OpenPrView = {
    prNumber, prUrl: `https://github.com/acme/example/pull/${prNumber}`, taskId: `PR-${prNumber}`, reviewState: "none",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(),
    headSha: "a".repeat(40), autoMergeArmed: false,
  };
  let review: Promise<void> | undefined;
  let started!: () => void;
  const admitted = new Promise<void>(resolve => { started = resolve; });
  await runSweepLightPass([pr], {
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    ledgerPath: join(dir, "sweep.ndjson"), runId: "SWEEP-T16175", now: () => Date.now(),
    postReview: async () => {
      review = Promise.resolve().then(work);
      started();
      await review;
    },
  }, DEFAULT_SWEEP_POLICY);
  await admitted;
  await review;
}

/** Judge one vitest proof against the held slot and require it to give up at exactly `waitMs`. */
async function assertSlotWaitEndsAt(t: TestContext, dir: string, waitMs: number): Promise<void> {
  const ledger = join(dir, "ledger.ndjson");
  const spawn = asyncProofSpawnerWith(async () => { throw new Error("unexpected CPU admission"); });
  let settled = false;
  const review = judgeOneProof(dir, ledger, async () => {
    await spawn(process.execPath, [pinnedVitestCli(dir), "run"], dir, PROOF_TIMEOUT_MS);
    return "pass";
  }).then(() => { settled = true; });
  await turn();
  t.mock.timers.tick(waitMs - 1);
  await turn();
  const settledEarly = settled;
  t.mock.timers.tick(1);
  await turn();
  const settledAtBound = settled;
  t.mock.timers.tick(TEST_SLOT_WAIT_BOUND_MS);
  await review;
  assert.deepEqual([settledEarly, settledAtBound], [false, true], "gave up at the review's bound, not before");
  assert.deepEqual(proofRows(ledger).map(row => [row.outcome, row.wait_ms]), [["slot_wait_exceeded", waitMs]]);
}

test("a review proof stops waiting for a test slot before its review's ceiling", async (t) => {
  if (heldPoolNeedsLinux(t)) return;
  assert.equal(REVIEW_PENDING_CEILING_MINUTES, DEFAULT_SWEEP_POLICY.pendingCeilingMinutes);
  for (const elapsedMinutes of [20, 50, 59]) {
    await t.test(`${elapsedMinutes}m after the review was admitted`, async (t) => {
      const dir = heldPool(t), ledger = join(dir, "ledger.ndjson");
      const waitMs = Math.max(0, (REVIEW_PENDING_CEILING_MINUTES - elapsedMinutes) * 60_000 - PROOF_TIMEOUT_MS);
      let cpuAdmissions = 0, settled = false, settledEarly = false, settledAtBound = false;
      let verdict: ReviewVerdict | undefined;
      const spawn = asyncProofSpawnerWith(async () => { cpuAdmissions++; throw new Error("unexpected CPU admission"); });
      const pr: OpenPrView = {
        prNumber: 16175 + elapsedMinutes, prUrl: `https://github.com/acme/example/pull/${16175 + elapsedMinutes}`,
        taskId: `PR-${16175 + elapsedMinutes}`, reviewState: "none", checksState: "green", unmetCriteria: [],
        priorStrikes: 0, lastActivityAt: new Date().toISOString(), headSha: "a".repeat(40), autoMergeArmed: false,
      };
      let finish!: () => void;
      const finished = new Promise<void>(resolve => { finish = resolve; });
      // The admission time comes from the production sweep's own review lane, never from this test.
      await runSweepLightPass([pr], {
        arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
        ledgerPath: join(dir, "sweep.ndjson"), runId: "SWEEP-T16175", now: () => Date.now(),
        postReview: async () => {
          try {
            t.mock.timers.tick(elapsedMinutes * 60_000);
            const review = judgeOneProof(dir, ledger, async () => {
              await spawn(process.execPath, [pinnedVitestCli(dir), "run"], dir, PROOF_TIMEOUT_MS);
              return "pass";
            }).then(result => { verdict = result; settled = true; });
            await turn();
            if (waitMs > 0) {
              t.mock.timers.tick(waitMs - 1);
              await turn();
              settledEarly = settled;
              t.mock.timers.tick(1);
            }
            await turn();
            settledAtBound = settled;
            // Drain a 45-minute wait too, so a failing run leaves no pending work.
            t.mock.timers.tick(TEST_SLOT_WAIT_BOUND_MS);
            await review;
          } finally { finish(); }
        },
      }, DEFAULT_SWEEP_POLICY);
      await finished;

      assert.equal(settledEarly, false, "still waiting just before the review's bound");
      assert.equal(settledAtBound, true, "stopped waiting at the review's bound");
      assert.equal(cpuAdmissions, 0, "no CPU admission and so no child");
      const rows = proofRows(ledger);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.outcome, "slot_wait_exceeded");
      assert.equal(rows[0]!.wait_ms, waitMs);
      assert.equal(verdict?.criteria[0]?.proof_exec, "inconclusive_load", "an unrun proof is no verdict");
      assert.equal(verdict?.state, "pending");
      assert.equal(verdict?.criteria[0]?.load?.start.load1, undefined, "it records no start load");
    });
  }

  await t.test("a run child is handed the sweep's admission through its spec", async (t) => {
    const dir = heldPool(t), admittedAtMs = Date.now();
    const spawned: DetachedWorkSpec[] = [];
    const host = createDetachedWorkHost({
      stateRoot: dir, repoDir: dir, root: dir, repo: "fixture", log: () => {}, readMode: () => "on",
      readLedger: () => [{ step: "daemon.freshness_drain.completed", duration_ms: 9_000,
        in_flight_reviews: 1, waited_on: [{ what: "review", kind: "review", settled_after_ms: 4_000 }] }],
      spawn: (async (input: { work?: DetachedWorkSpec }) => {
        spawned.push(input.work!);
        return { started: true, runId: "child-16300", dir, pid: 1, settled: Promise.resolve({}), abort: async () => ({}) };
      }) as never,
    });
    await inSweepReview(dir, 16300, async () => {
      await host.spawnReview({ pr: { prNumber: 16300, headSha: "a".repeat(40) }, reviewKey: "k", reviewAttemptId: undefined });
    });
    writeFileSync(join(dir, "spec.json"), JSON.stringify({ work: spawned[0] }));
    const work = readWorkSpec(dir);
    assert.ok(work !== undefined && work !== "malformed");
    assert.equal(work.inputs?.admittedAtMs, admittedAtMs);

    t.mock.timers.tick(20 * 60_000);
    let handedOn: string | undefined;
    await runDetachedReview(work, { runId: "child-16300", taskId: "PR-16300" }, async () => {
      handedOn = reviewAdmissionEnv({}).RMD_REVIEW_ADMITTED_AT_MS;
      // The child began 20 minutes after its admission, and its time runs from there.
      await assertSlotWaitEndsAt(t, dir, REVIEW_PENDING_CEILING_MINUTES * 60_000 - PROOF_TIMEOUT_MS);
      return 0;
    });
    assert.equal(handedOn, String(admittedAtMs), "a fresh tree the child starts is handed the same admission");
  });

  await t.test("a fresh-tree review process is bounded by the admission it is handed", async (t) => {
    const dir = heldPool(t), admittedAtMs = Date.now();
    let env: NodeJS.ProcessEnv = {};
    await inSweepReview(dir, 16301, () => { env = reviewAdmissionEnv({ RMD_REVIEW_ADMITTED_AT_MS: "1" }); });
    assert.equal(env.RMD_REVIEW_ADMITTED_AT_MS, String(admittedAtMs), "an inherited admission is replaced");

    t.mock.timers.tick(50 * 60_000);
    await underHandedReviewAdmission(async () => {
      assert.equal(env.RMD_REVIEW_ADMITTED_AT_MS, undefined, "deleted before any proof child can inherit it");
      await assertSlotWaitEndsAt(t, dir, 10 * 60_000 - PROOF_TIMEOUT_MS);
    }, env);
  });

  await t.test("an admission later than now never lengthens the wait past the ceiling", async (t) => {
    const dir = heldPool(t);
    await reviewLanePr.admitted({}, Date.now() + 60 * 60_000, () =>
      assertSlotWaitEndsAt(t, dir, 60 * 60_000 - PROOF_TIMEOUT_MS));
  });
});

test("W1-T18375 criterion 1: a review child that waited an hour for memory still gives its proofs time to get a slot", async (t) => {
  if (heldPoolNeedsLinux(t)) return;
  const dir = heldPool(t), admittedAtMs = Date.now();
  // Console #4474, 2026-12-23: the child began more than 57 minutes after its admission, and five proofs gave up within 9 ms.
  t.mock.timers.tick(70 * 60_000);
  await runDetachedReview({ kind: "review", prNumber: 4474, headSha: "a".repeat(40), admittedAtMs, inputs: {} } as DetachedWorkSpec,
    { runId: "child-4474", taskId: "PR-4474" }, async () => {
      t.mock.timers.tick(5 * 60_000);
      await assertSlotWaitEndsAt(t, dir, 55 * 60_000 - PROOF_TIMEOUT_MS);
      return 0;
    });
});

test("W1-T18375 criterion 2: a fresh-tree review the child starts counts from the child's start too", async (t) => {
  if (heldPoolNeedsLinux(t)) return;
  const dir = heldPool(t), admittedAtMs = Date.now();
  t.mock.timers.tick(70 * 60_000);
  const startedAtMs = Date.now();
  let env: NodeJS.ProcessEnv = {};
  await runDetachedReview({ kind: "review", prNumber: 4474, headSha: "a".repeat(40), admittedAtMs, inputs: {} } as DetachedWorkSpec,
    { runId: "child-4474", taskId: "PR-4474" }, async () => { env = reviewAdmissionEnv({ RMD_REVIEW_STARTED_AT_MS: "1" }); return 0; });
  assert.equal(env.RMD_REVIEW_STARTED_AT_MS, String(startedAtMs), "an inherited start is replaced");
  t.mock.timers.tick(10 * 60_000);
  await underHandedReviewAdmission(async () => {
    assert.deepEqual([env.RMD_REVIEW_ADMITTED_AT_MS, env.RMD_REVIEW_STARTED_AT_MS], [undefined, undefined], "no proof child inherits either");
    await assertSlotWaitEndsAt(t, dir, 50 * 60_000 - PROOF_TIMEOUT_MS);
  }, env);
});

test("W1-T18375 criterion 3: invariant:a-review-keeps-its-turn", async () => {
  const admittedAtMs = Date.now() - 70 * 60_000;
  let turn: number | undefined;
  await runDetachedReview({ kind: "review", prNumber: 4474, headSha: "a".repeat(40), admittedAtMs, inputs: {} } as DetachedWorkSpec,
    { runId: "child-4474", taskId: "PR-4474" }, async () => { turn = reviewLanePr.admittedAtMs(); return 0; });
  assert.equal(turn, admittedAtMs, "the line for a slot and for CPU still orders it by its admission");
  // A review with no process of its own is reclaimed by its admission, so its time still runs from there.
  assert.equal(reviewLanePr.admitted({}, admittedAtMs, () => reviewLanePr.startedAtMs()), undefined);
});

test("W1-T16914 criterion 1: darwin skips held-pool work with both Linux dependency reasons", () => {
  const reasons: string[] = [];
  const skipped = heldPoolNeedsLinux({ skip: (reason?: string) => { reasons.push(reason ?? ""); } }, "darwin");
  assert.equal(skipped, true);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0]!, /holder's start time is read from \/proc, independent of mocked Date/);
  assert.match(reasons[0]!, /async slot poll reads no vm_stat between mocked sleeps/);
});

test("W1-T16914 criterion 2: linux does not skip held-pool work", () => {
  let skipCalls = 0;
  const skipped = heldPoolNeedsLinux({ skip: () => { skipCalls++; } }, "linux");
  assert.equal(skipped, false);
  assert.equal(skipCalls, 0);
});

test("a missing or unreadable admission is no admission, across either process boundary", () => {
  for (const admittedAtMs of [undefined, null, "", "abc", "-5", "1.5", "1e3", -1, 0, 1.5, Number.NaN, Infinity, {}]) {
    assert.equal(reviewLanePr.admitted({}, admittedAtMs, () => reviewLanePr.admittedAtMs()), undefined);
  }
  for (const handed of ["", "abc", "-5", "0"]) {
    const env = { RMD_REVIEW_ADMITTED_AT_MS: handed };
    assert.equal(underHandedReviewAdmission(() => reviewLanePr.admittedAtMs(), env), undefined);
    assert.equal("RMD_REVIEW_ADMITTED_AT_MS" in env, false);
  }
  assert.equal(reviewAdmissionEnv({ RMD_REVIEW_ADMITTED_AT_MS: "7" }).RMD_REVIEW_ADMITTED_AT_MS, undefined);
  assert.equal(reviewLanePr.admitted({}, 5, () =>
    underHandedReviewAdmission(() => reviewLanePr.admittedAtMs(), {})), 5, "nothing handed keeps the current lane");
});

test("an errored review proof row says why", async (t) => {
  const { dir } = ownedFixtureDir(t, "review-proof-error");
  const cases: Array<[unknown, string]> = [
    [new Error(`${"x".repeat(250)}\nsecond line`), "x".repeat(200)],
    ...["\n", "\r\n", "\r", "\u2028", "\u2029"].map(
      (separator): [unknown, string] => [new Error(`first line${separator}second line`), "first line"]),
    ["a thrown string\nrest", "a thrown string"],
  ];
  for (const [index, [thrown, reason]] of cases.entries()) {
    const ledger = join(dir, `ledger-${index}.ndjson`);
    await judgeOneProof(dir, ledger, async () => { throw thrown; });
    const rows = proofRows(ledger);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.outcome, "error");
    assert.equal(rows[0]!.error, reason);
  }
});

test("W1-T16175 criterion 3: other slot waiters and a review proof with no admission keep the default bound", async (t) => {
  if (heldPoolNeedsLinux(t)) return;
  const dir = heldPool(t);
  const cpuReached = new Error("CPU admission reached");
  let cpuAdmissions = 0, otherSettled = false, laneSettled = false;
  const spawn = asyncProofSpawnerWith(async () => { cpuAdmissions++; throw cpuReached; });
  // No review lane at all: a hand-run `rmd review`.
  const proof = assert.rejects(spawn(process.execPath, [pinnedVitestCli(dir), "run"], dir, PROOF_TIMEOUT_MS), cpuReached);
  // A waiter that is not a review proof, even inside an admitted review's lane.
  const other = reviewLanePr.admitted({ prUrl: "https://github.com/acme/example/pull/1" }, Date.now(), () =>
    acquireTestSlotAsync("ordinary waiter", { log: () => {}, say: () => {} }))
    .then(lease => { otherSettled = true; return lease; });
  void proof.then(() => { laneSettled = true; });
  await turn();
  t.mock.timers.tick(TEST_SLOT_WAIT_BOUND_MS - 1);
  await turn();
  assert.equal(otherSettled, false);
  assert.equal(laneSettled, false);
  assert.equal(cpuAdmissions, 0);
  t.mock.timers.tick(1);
  const [, lease] = await Promise.all([proof, other]);
  assert.equal(lease.outcome, "wait_bound_exceeded");
  assert.equal(lease.waitedMs, TEST_SLOT_WAIT_BOUND_MS);
  assert.equal(cpuAdmissions, 1, "the unslotted proof still starts, as before");
  lease.release();
});
