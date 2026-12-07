import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import timers, { setImmediate as turn } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import {
  asyncProofSpawnerWith, judgeReviewAsync, pinnedVitestCli,
  registerReviewerCheckout, REVIEW_PENDING_CEILING_MINUTES, reviewLanePr, type ReviewVerdict,
} from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView } from "#src/lib/sweep.js";
import { acquireTestSlot, acquireTestSlotAsync, TEST_SLOT_WAIT_BOUND_MS } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PROOF_TIMEOUT_MS = 180_000;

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

test("a review proof stops waiting for a test slot before its review's ceiling", async (t) => {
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
  const dir = heldPool(t);
  const cpuReached = new Error("CPU admission reached");
  let cpuAdmissions = 0, otherSettled = false, laneSettled = false;
  const spawn = asyncProofSpawnerWith(async () => { cpuAdmissions++; throw cpuReached; });
  // No review lane at all: a CLI or run-child review.
  const proof = assert.rejects(spawn(process.execPath, [pinnedVitestCli(dir), "run"], dir, PROOF_TIMEOUT_MS), cpuReached);
  // A waiter that is not a review proof, even inside an admitted review's lane.
  const other = reviewLanePr.run({ prUrl: "https://github.com/acme/example/pull/1" }, () =>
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
