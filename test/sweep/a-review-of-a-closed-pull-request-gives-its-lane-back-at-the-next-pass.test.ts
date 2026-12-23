// OBSERVED 2026-12-21 on the fleet host (host desk, RECON FC): pull request #23094 closed at 21:28:01Z and its review began
// at 21:30:23Z, from an older list. The review kept a lane, at a width of one to three, for more than 30 minutes. A review of
// a closed pull request was aborted only once it was an hour old.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  DEFAULT_SWEEP_POLICY, LANDING_REVIEW_KIND, REVIEW_IN_PROCESS_RECLAIMED_STEP, currentReviewSignal, runSweepLightPass, trackInFlightReview,
  type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

const ONE_LANE = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1 };
const NOW = Date.now();
const MINUTE = 60_000;

function pr(prNumber: number, headSha = `head-${prNumber}`): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`, taskId: `PR-${prNumber}`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW - MINUTE).toISOString(), createdAt: new Date(NOW - 2 * MINUTE).toISOString(), headSha,
  };
}

/** One light pass over `prs`, `minutes` after the first; `state` answers the live read of a pull request it does not list. */
async function pass(prs: OpenPrView[], minutes: number, state = "OPEN", postReview?: SweepDeps["postReview"]) {
  const rows: Record<string, unknown>[] = [], admitted: number[] = [];
  await runSweepLightPass(prs, {
    ledgerPath: "/unused", runId: "closed-review", now: () => NOW + minutes * MINUTE, readLedger: () => [], readActiveWorkerCount: () => 0,
    appendLine: (_path, row) => { rows.push(row); }, arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: postReview ?? ((head) => { admitted.push(head.prNumber); }),
    readLiveStateAtAct: (view) => state === "unreadable" ? { ok: false }
      : { ok: true, state: prs.some((head) => head.prNumber === view.prNumber) ? "OPEN" : state, headSha: view.headSha },
  }, ONE_LANE);
  return { admitted, reclaimed: rows.filter((row) => row.step === REVIEW_IN_PROCESS_RECLAIMED_STEP).map((row) => [row.pr_number, row.outcome, row.live_state]) };
}

/** Starts a review of `head` that ends only when its lane aborts it or the test ends. */
async function running(t: TestContext, head: OpenPrView): Promise<() => boolean> {
  let end!: () => void, started!: () => void, aborted = false;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const began = new Promise<void>((resolve) => { started = resolve; });
  const first = pass([head], 0, "OPEN", () => {
    const signal = currentReviewSignal();
    started();
    return new Promise<void>((resolve, reject) => {
      void ended.then(resolve);
      signal?.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
    });
  });
  await began;
  t.after(async () => { end(); await first; });
  return () => aborted;
}

test("W1-T17739 criterion 1: a running review whose pull request closed or merged ends at the next pass, which gives its lane away", async (t) => {
  for (const [prNumber, state] of [[923094, "CLOSED"], [923095, "MERGED"]] as const) {
    const aborted = await running(t, pr(prNumber));
    const next = await pass([pr(prNumber + 100)], 1, state);
    assert.equal(aborted(), true, state);
    assert.deepEqual(next.reclaimed, [[prNumber, "aborted", state]]);
    assert.deepEqual(next.admitted, [prNumber + 100], "the only lane goes to the pull request that waited");
  }
});

test("W1-T17739 criterion 2: only a fresh read that names it closed or merged ends a review", async (t) => {
  const aborted = await running(t, pr(923104));
  for (const state of ["OPEN", "unreadable"]) {
    const next = await pass([pr(923204)], 1, state);
    assert.deepEqual([aborted(), next.reclaimed, next.admitted], [false, [], []], `${state}: missing from an old list proves nothing`);
  }
});

test("W1-T17739 criterion 3: a pull request that is reopened gets a new review", async (t) => {
  const head = pr(923114);
  await running(t, head);
  await pass([pr(923214)], 1, "CLOSED");
  assert.deepEqual((await pass([head], 2)).admitted, [head.prNumber]);
});

test("W1-T17739 criterion 4: a landing review keeps its hour, because its pull request is meant to merge", async (t) => {
  let end!: () => void, aborted = false;
  const work = trackInFlightReview(() => {
    currentReviewSignal()?.addEventListener("abort", () => { aborted = true; }, { once: true });
    return new Promise<void>((resolve) => { end = resolve; });
  }, { prNumber: 923124, kind: LANDING_REVIEW_KIND });
  t.after(async () => { end(); await work; });
  assert.deepEqual((await pass([pr(923224)], 30, "MERGED")).reclaimed, []);
  assert.equal(aborted, false);
});
