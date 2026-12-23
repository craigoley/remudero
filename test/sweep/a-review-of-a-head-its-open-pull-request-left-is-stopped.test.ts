/**
 * W1-T18330: a review of a head its open pull request left is stopped, so it does not hold a review lane for a verdict
 * that would be refused.
 *
 * OBSERVED 2026-12-23: a push moved an open pull request of a product while its review waited. The review kept a lane for
 * 16 more minutes and its verdict was then refused, because a verdict is posted only for the head it judged. The reviews
 * ran as run children, so both a lane's own review and a child review are held open here.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  DEFAULT_SWEEP_POLICY, LANDING_REVIEW_KIND, REVIEW_IN_PROCESS_RECLAIMED_STEP, adoptChildWork, childWorkCount,
  currentReviewSignal, holdReviewOfHead, resetChildWork, runSweepLightPass, trackInFlightReview,
  type AdoptedWorkChild, type LiveStateResult, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

const OLD = "a".repeat(40), NEW = "b".repeat(40);
const ONE_LANE = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1 };
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
type Rows = Record<string, unknown>[];

let dir: string, ledgerPath: string;
beforeEach(() => {
  resetChildWork();
  dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}left-behind-`));
  ledgerPath = join(dir, "ledger.ndjson");
});
afterEach(() => {
  resetChildWork();
  rmSync(dir, { recursive: true, force: true });
});

function pr(headSha: string, prNumber = 193): OpenPrView {
  const now = Date.now();
  return {
    prNumber, prUrl: `https://github.com/acme/widgets/pull/${prNumber}`, taskId: `PR-${prNumber}`, headSha,
    reviewState: "none", checksState: "pending", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(now - 60_000).toISOString(), createdAt: new Date(now - 120_000).toISOString(),
  };
}

function deps(rows: Rows, live: (view: OpenPrView) => LiveStateResult, over: Partial<SweepDeps> = {}): SweepDeps {
  return {
    ledgerPath, runId: "SWEEP-T18330", readLedger: () => [], readActiveWorkerCount: () => 0,
    appendLine: (_path, row) => { rows.push(row as Record<string, unknown>); },
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, postReview: () => {},
    readLiveStateAtAct: (view) => live(view as OpenPrView), ...over,
  };
}
const open = (headSha: string) => (): LiveStateResult => ({ ok: true, state: "OPEN", headSha });
const reclaimed = (rows: Rows): Rows => rows.filter((row) => row.step === REVIEW_IN_PROCESS_RECLAIMED_STEP);
/** One light pass that lists the pull request at `listedHead` while GitHub answers `live`. */
async function pass(listedHead: string, live: (view: OpenPrView) => LiveStateResult): Promise<Rows> {
  const rows: Rows = [];
  await runSweepLightPass([pr(listedHead)], deps(rows, live), ONE_LANE);
  await settle();
  return reclaimed(rows);
}

/** A light pass's own review of the old head, held open until its lane aborts it or `finish` lets it go. */
async function laneReview(during: (onPhase?: (phase: string) => void) => void = () => {}): Promise<{ aborted: () => boolean; finish: () => Promise<void> }> {
  let letGo!: () => void, started!: () => void, sawAbort = false;
  const gate = new Promise<void>((resolve) => { letGo = resolve; });
  const began = new Promise<void>((resolve) => { started = resolve; });
  const work = runSweepLightPass([{ ...pr(OLD), checksState: "green" }], deps([], open(OLD), {
    postReview: async (_pr, _plan, _attempt, onPhase) => {
      during(onPhase);
      currentReviewSignal()?.addEventListener("abort", () => { sawAbort = true; letGo(); }, { once: true });
      started();
      await gate;
    },
  }), ONE_LANE);
  await began;
  return { aborted: () => sawAbort, finish: async () => { letGo(); await work; await settle(); } };
}

/** A review running as a run child, admitted for the old head. It ends when it is aborted, unless its abort fails. */
function childReview(over: { abort?: () => Promise<unknown>; phase?: string; kind?: string } = {}): { aborts: () => number; finish: () => Promise<void> } {
  let end!: () => void, aborts = 0;
  const settled = new Promise<void>((resolve) => { end = resolve; });
  const child: AdoptedWorkChild = {
    runId: "review-child-193", taskId: "PR-193", settled,
    work: { kind: over.kind ?? "review", prNumber: 193, headSha: OLD, reviewKey: `review:193@${OLD}` },
    readPhase: () => over.phase ?? "review:proofs",
    abort: async () => { aborts += 1; await over.abort?.(); end(); },
  };
  const work = adoptChildWork(child, () => {});
  return { aborts: () => aborts, finish: async () => { end(); await work; } };
}

describe("W1-T18330: a review of a head its open pull request left", () => {
  test("W1-T18330 criterion 1: a lane's review is aborted at once when its open pull request moved to another head", async () => {
    const review = await laneReview();
    try {
      const rows = await pass(NEW, open(NEW));
      assert.equal(review.aborted(), true);
      assert.deepEqual(rows.map((r) => [r.outcome, r.pr_number, r.head_sha, r.live_head_sha]), [["aborted", 193, OLD, NEW]]);
    } finally { await review.finish(); }
  });

  test("W1-T18330 criterion 2: a run child's review is stopped once and its lane is freed when its pull request moved", async () => {
    const review = childReview();
    try {
      assert.equal(childWorkCount("review"), 1);
      const rows = await pass(NEW, open(NEW));
      assert.equal(review.aborts(), 1);
      assert.deepEqual(rows.map((r) => [r.outcome, r.child_run_id, r.head_sha, r.live_head_sha]),
        [["aborted", "review-child-193", OLD, NEW]]);
      assert.equal(childWorkCount("review"), 0, "the settled child frees its lane");
      assert.deepEqual(await pass(NEW, open(NEW)), [], "a later pass has nothing left to stop");
    } finally { await review.finish(); }
  });

  test("W1-T18330 criterion 2: a stop that fails says so, is not repeated, and leaves the child registered", async () => {
    const review = childReview({ abort: () => Promise.reject(new Error("no such process")) });
    try {
      const rows = await pass(NEW, open(NEW));
      assert.deepEqual(rows.map((r) => r.outcome), ["aborted", "abort-failed"]);
      assert.match(String(rows[1]?.error), /no such process/);
      await pass(NEW, open(NEW));
      assert.equal(review.aborts(), 1);
      assert.equal(childWorkCount("review"), 1);
    } finally { await review.finish(); }
  });

  test("W1-T18330 criterion 3: a review is left alone unless the list and a live read both name another head", async () => {
    const cases: [string, string, (view: OpenPrView) => LiveStateResult][] = [
      ["the list still names the reviewed head", OLD, open(NEW)],
      ["the live read names the reviewed head", NEW, open(OLD)],
      ["the live read fails", NEW, () => ({ ok: false })],
      ["the live read throws", NEW, () => { throw new Error("gh: read failed"); }],
      ["the live read names no head", NEW, () => ({ ok: true, state: "OPEN" })],
    ];
    for (const [name, listed, live] of cases) {
      const child = childReview();
      try {
        assert.deepEqual(await pass(listed, live), [], `child: ${name}`);
        assert.equal(child.aborts(), 0, `child: ${name}`);
      } finally { await child.finish(); }
      const lane = await laneReview();
      try {
        assert.deepEqual(await pass(listed, live), [], `lane: ${name}`);
        assert.equal(lane.aborted(), false, `lane: ${name}`);
      } finally { await lane.finish(); }
    }
  });

  test("W1-T18330 criterion 4: a review that took the new head itself is left alone", async () => {
    let release: (() => void) | undefined;
    const lane = await laneReview(() => { release = holdReviewOfHead(pr(NEW)); });
    try {
      assert.deepEqual(await pass(NEW, open(NEW)), []);
      assert.equal(lane.aborted(), false);
    } finally { release?.(); await lane.finish(); }
    const child = childReview();
    const releaseShared = holdReviewOfHead(pr(NEW), { ledgerPath, runId: "review-child-193" });
    try {
      assert.deepEqual(await pass(NEW, open(NEW)), []);
      assert.equal(child.aborts(), 0);
    } finally { releaseShared(); await child.finish(); }
  });

  test("W1-T18330 criterion 4: a posted review, a landing review and another kind of child are left alone", async () => {
    const posted = childReview({ phase: "review:posted" });
    try { assert.deepEqual(await pass(NEW, open(NEW)), []); assert.equal(posted.aborts(), 0); } finally { await posted.finish(); }
    resetChildWork();
    const fix = childReview({ kind: "fix" });
    try { assert.deepEqual(await pass(NEW, open(NEW)), []); assert.equal(fix.aborts(), 0); } finally { await fix.finish(); }
    const lane = await laneReview((onPhase) => onPhase?.("posted"));
    try { assert.deepEqual(await pass(NEW, open(NEW)), []); assert.equal(lane.aborted(), false); } finally { await lane.finish(); }
    let letGo!: () => void, aborted = false;
    const landing = trackInFlightReview(() => {
      currentReviewSignal()?.addEventListener("abort", () => { aborted = true; }, { once: true });
      return new Promise<void>((resolve) => { letGo = resolve; });
    }, { prNumber: 193, kind: LANDING_REVIEW_KIND });
    try { await settle(); assert.deepEqual(await pass(NEW, open(NEW)), []); assert.equal(aborted, false); } finally { letGo(); await landing; }
  });
});
