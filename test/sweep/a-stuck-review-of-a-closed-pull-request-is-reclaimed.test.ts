/**
 * W1-T16880 — a stuck in-process review whose pull request merged or closed while it hung is reclaimed.
 *
 * OBSERVED 2026-12-13: #22201's feedback-landing review (registered as makeLandingReviewRequest registers it: kind
 * landing-review, prNumber only) wrote its pending and its ci_risk row, then nothing; the PR merged and the review stayed
 * registered, counted by the restart drain and the review lanes, because the W1-T11340 reclaim walks only the pass's open
 * PRs. These tests hold a review open as production does, let its PR drop out of the next pass's open list, and answer
 * the act-time live read with the PR's state.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_SWEEP_POLICY, LANDING_REVIEW_KIND, REVIEW_IN_PROCESS_RECLAIMED_STEP, currentReviewSignal, inFlightReviewCount,
  restartDrainInventory, runSweepLightPass, trackInFlightReview, type LiveStateResult, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

const CEILING_MS = DEFAULT_SWEEP_POLICY.pendingCeilingMinutes * 60_000;
const ONE_LANE = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1 };
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function pr(prNumber: number, now: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`, taskId: `PR-${prNumber}`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(now - 60_000).toISOString(), createdAt: new Date(now - 120_000).toISOString(),
    headSha: `${prNumber}d4272fe6`, ...over,
  };
}

interface Pass { rows: Record<string, unknown>[]; reads: number[]; admitted: number[] }

/** A light pass at `now` whose act-time live read answers `states[prNumber]` (OPEN when absent), or throws for "throw". */
function deps(now: number, pass: Pass, states: Record<number, string> = {}, over: Partial<SweepDeps> = {}): SweepDeps {
  return {
    ledgerPath: "/unused", runId: "SWEEP-T16880", now: () => now, readLedger: () => [], readActiveWorkerCount: () => 0,
    appendLine: (_path, row) => { pass.rows.push(row as Record<string, unknown>); },
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: (p) => { pass.admitted.push(p.prNumber); },
    readLiveStateAtAct: (view): LiveStateResult => {
      pass.reads.push(view.prNumber);
      const state = states[view.prNumber] ?? "OPEN";
      if (state === "throw") throw new Error(`gh: read of #${view.prNumber} failed`);
      return { ok: true, state, headSha: view.headSha };
    },
    ...over,
  };
}
const fresh = (): Pass => ({ rows: [], reads: [], admitted: [] });
const reclaimed = (pass: Pass): Record<string, unknown>[] => pass.rows.filter((r) => r.step === REVIEW_IN_PROCESS_RECLAIMED_STEP);
const drainLists = (prNumber: number): boolean => restartDrainInventory().some((item) => item.what === "review" && item.pr === prNumber);

interface Held { aborted: () => boolean; finish: () => Promise<void> }

/** A light pass's review of `held`, held open by its postReview seam; it settles on its lane's abort when `honorsAbort`. */
async function lightPassReview(held: OpenPrView, now: number, honorsAbort: boolean): Promise<Held> {
  let letGo!: () => void;
  const gate = new Promise<void>((resolve) => { letGo = resolve; });
  let started!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; });
  let sawAbort = false;
  const first = runSweepLightPass([held], deps(now, fresh(), {}, {
    postReview: async () => {
      const signal = currentReviewSignal();
      started();
      await new Promise<void>((resolve, reject) => {
        void gate.then(resolve);
        signal?.addEventListener("abort", () => {
          sawAbort = true;
          if (honorsAbort) reject(signal.reason);
        }, { once: true });
      });
    },
  }), ONE_LANE);
  await began;
  return { aborted: () => sawAbort, finish: async () => { letGo(); await first; await settle(); } };
}

/** A landing review registered exactly as makeLandingReviewRequest registers it; it hangs past its abort (as #22201's did). */
function landingReview(prNumber: number): Held {
  let letGo!: () => void;
  const gate = new Promise<void>((resolve) => { letGo = resolve; });
  let sawAbort = false;
  const work = trackInFlightReview(() => {
    currentReviewSignal()?.addEventListener("abort", () => { sawAbort = true; }, { once: true });
    return gate;
  }, { prNumber, kind: LANDING_REVIEW_KIND });
  return { aborted: () => sawAbort, finish: async () => { letGo(); await work; await settle(); } };
}

test("W1-T16880 criterion 1: a light pass's stuck review of a merged pull request is aborted, recorded and frees its lane", async () => {
  const NOW = Date.now();
  const merged = pr(22201, NOW);
  const held = await lightPassReview(merged, NOW, true);
  try {
    assert.equal(drainLists(22201), true, "the hung review is registered where the restart drain looks");
    const before = inFlightReviewCount();
    const pass = fresh();
    // #22201 merged while its review hung: the next pass's open list no longer holds it.
    await runSweepLightPass([pr(22250, NOW)], deps(NOW + CEILING_MS + 60_000, pass, { 22201: "MERGED" }), ONE_LANE);
    assert.equal(held.aborted(), true, "the stuck review's own controller was aborted");
    const rows = reclaimed(pass);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.outcome, "aborted");
    assert.equal(rows[0]?.pr_number, 22201);
    assert.equal(rows[0]?.task_id, "PR-22201");
    assert.equal(rows[0]?.head_sha, merged.headSha);
    assert.equal(rows[0]?.live_state, "MERGED", "the row carries the live state the reclaim acted on");
    assert.equal(rows[0]?.ceiling_minutes, DEFAULT_SWEEP_POLICY.pendingCeilingMinutes);
    assert.ok(Number(rows[0]?.run_age_ms) >= CEILING_MS, "the row carries the run's age against the ceiling");
    await settle();
    assert.equal(drainLists(22201), false, "the settled review leaves the restart drain's inventory");
    assert.ok(inFlightReviewCount() < before, "and the in-flight review count");
    assert.deepEqual(pass.admitted, [22250], "its one review lane is freed and this pass admits the next PR");
  } finally {
    await held.finish();
  }
});

test("W1-T16880 criterion 1: a hung landing review of a merged pull request is aborted, then released on the next pass", async () => {
  const NOW = Date.now();
  const held = landingReview(22201);
  try {
    const before = inFlightReviewCount();
    const later = NOW + CEILING_MS + 60_000;
    const first = fresh();
    await runSweepLightPass([pr(22250, NOW)], deps(later, first, { 22201: "MERGED" }), DEFAULT_SWEEP_POLICY);
    assert.equal(held.aborted(), true, "the landing review's controller was aborted");
    assert.deepEqual(reclaimed(first).map((r) => [r.outcome, r.pr_number, r.task_id, r.live_state]),
      [["aborted", 22201, "SWEEP", "MERGED"]]);
    assert.equal(reclaimed(first)[0]?.head_sha, undefined, "a landing review registers no head");
    assert.equal(drainLists(22201), true, "it ignored its abort, so this pass leaves it registered");
    const second = fresh();
    await runSweepLightPass([pr(22250, NOW)], deps(later + 60_000, second, { 22201: "MERGED" }), DEFAULT_SWEEP_POLICY);
    assert.deepEqual(reclaimed(second).map((r) => [r.outcome, r.pr_number]), [["released-unsettled", 22201]]);
    assert.equal(drainLists(22201), false, "the abandoned review no longer holds a restart drain");
    assert.ok(inFlightReviewCount() < before, "nor the in-flight review count");
    assert.equal(second.reads.includes(22201), false, "a released review is not read again");
  } finally {
    await held.finish();
  }
});

test("W1-T16880 criterion 1: a light pass's review that ignores its abort releases its head on the next pass", async () => {
  const NOW = Date.now();
  const closed = pr(22202, NOW);
  const held = await lightPassReview(closed, NOW, false);
  try {
    const later = NOW + CEILING_MS + 60_000;
    const first = fresh();
    await runSweepLightPass([pr(22251, NOW)], deps(later, first, { 22202: "CLOSED" }), ONE_LANE);
    assert.equal(held.aborted(), true);
    assert.deepEqual(reclaimed(first).map((r) => [r.outcome, r.live_state]), [["aborted", "CLOSED"]]);
    assert.deepEqual(first.admitted, [], "still unsettled after its abort: the lane stays held this pass");
    const second = fresh();
    await runSweepLightPass([pr(22251, NOW)], deps(later + 60_000, second, { 22202: "CLOSED" }), ONE_LANE);
    assert.deepEqual(reclaimed(second).map((r) => [r.outcome, r.pr_number, r.head_sha]),
      [["released-unsettled", 22202, closed.headSha]]);
    assert.equal(drainLists(22202), false);
    // W1-T17809: the first pass still waits for the lane, so whichever of the two is woken first admits the head, once.
    assert.deepEqual([...first.admitted, ...second.admitted], [22251], "the released head frees its lane for the next PR");
  } finally {
    await held.finish();
  }
});

test("W1-T16880 criterion 2: a stuck review whose missing pull request reads open, or cannot be read, is left alone", async () => {
  const NOW = Date.now();
  for (const state of ["OPEN", "throw"]) {
    const held = landingReview(22203);
    try {
      const pass = fresh();
      await runSweepLightPass([pr(22252, NOW)], deps(NOW + CEILING_MS + 60_000, pass, { 22203: state }), DEFAULT_SWEEP_POLICY);
      assert.equal(held.aborted(), false, `${state}: not aborted, never presumed closed for missing from the list`);
      assert.deepEqual(reclaimed(pass), [], `${state}: no reclaim row`);
      assert.equal(drainLists(22203), true, `${state}: still registered`);
    } finally {
      await held.finish();
    }
  }
});

test("W1-T16880 criterion 2: a review under the ceiling is never read or aborted", async () => {
  const NOW = Date.now();
  const held = landingReview(22204);
  try {
    const pass = fresh();
    await runSweepLightPass([pr(22253, NOW)], deps(NOW + CEILING_MS - 60_000, pass, { 22204: "MERGED" }), DEFAULT_SWEEP_POLICY);
    assert.equal(pass.reads.includes(22204), false, "no live read for a review under its ceiling");
    assert.equal(held.aborted(), false);
    assert.deepEqual(reclaimed(pass), []);
    assert.equal(drainLists(22204), true);
  } finally {
    await held.finish();
  }
});

test("W1-T16880 criterion 3: a stuck review of an open pull request is aborted and released exactly as W1-T11340 does", async () => {
  const NOW = Date.now();
  const open = pr(22209, NOW);
  const held = await lightPassReview(open, NOW, false);
  try {
    const pending = pr(22209, NOW, { reviewState: "pending", reviewPendingSince: new Date(NOW).toISOString() });
    const later = NOW + CEILING_MS + 60_000;
    const pass = fresh();
    await runSweepLightPass([pending], deps(later, pass), ONE_LANE);
    await runSweepLightPass([pending], deps(later + 60_000, pass), ONE_LANE);
    assert.equal(held.aborted(), true);
    assert.deepEqual(reclaimed(pass).map((r) => [r.outcome, r.pr_number, r.head_sha, "live_state" in r]),
      [["aborted", 22209, open.headSha, false], ["released-unsettled", 22209, open.headSha, false]]);
    assert.deepEqual(pass.admitted, [22209], "the freed head is re-admitted as on origin/main");
  } finally {
    await held.finish();
  }
});

test("W1-T16880 criterion 3: a listed pull request is decided by the open-PR walk alone, whatever its live read says", async () => {
  const NOW = Date.now();
  const listed = pr(22210, NOW);
  const held = await lightPassReview(listed, NOW, true);
  try {
    // Listed, its review past the ceiling, but no stale pending: the open-PR walk leaves it, so nothing reclaims it,
    // even though a lagging list means its act-time read already answers MERGED.
    const pass = fresh();
    await runSweepLightPass([listed], deps(NOW + CEILING_MS + 60_000, pass, { 22210: "MERGED" }), ONE_LANE);
    assert.equal(held.aborted(), false);
    assert.deepEqual(reclaimed(pass), []);
    assert.equal(drainLists(22210), true);
  } finally {
    await held.finish();
  }
});
