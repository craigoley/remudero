/**
 * W1-T16971 — a review the open-PR reclaim aborted is released once its head leaves the open list.
 *
 * The reclaim aborts a stuck in-process review on a listed pull request and, if it never settles, used to release it only
 * when a later pass listed that same head again. A merge, a close or a push takes the head off the list for good, so the
 * review stayed registered, its head reserved and its mutex entry held, until the process exited. These tests hold a
 * light pass's review open through its postReview seam, let a stale pending abort it, and then change the open list. Views
 * carry an input digest in production's form (head and body), the ledger is a real file, and the passes get the whole list as production does.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  DEFAULT_SWEEP_POLICY, REVIEW_IN_PROCESS_RECLAIMED_STEP, currentReviewSignal, inFlightReviewCount, registerChildWork,
  restartDrainInventory, reviewOfHeadRunningHere, runSweepLightPass, settleChildWork,
  type LiveStateResult, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

const CEILING_MS = DEFAULT_SWEEP_POLICY.pendingCeilingMinutes * 60_000;
const ONE_LANE = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1 };
const MINUTE = 60_000;
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The digest form production gives a view: it changes with the head and with the body. */
const inputDigest = (headSha: string, body: string): string =>
  `v2:${createHash("sha256").update(JSON.stringify({ headSha, body })).digest("hex")}`;

function pr(prNumber: number, now: number, over: Partial<OpenPrView> = {}, body = `Remudero-Task: PR-${prNumber}`): OpenPrView {
  const headSha = over.headSha ?? `${prNumber}${"d4272fe6".repeat(5)}`.slice(0, 40);
  return {
    prNumber, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`, taskId: `PR-${prNumber}`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(now - MINUTE).toISOString(), createdAt: new Date(now - 2 * MINUTE).toISOString(),
    reviewInputDigest: inputDigest(headSha, body), ...over, headSha,
  };
}
/** The same head on a later pass: remudero-review now reads the stuck review's own pending. */
const pending = (view: OpenPrView, since: number): OpenPrView =>
  ({ ...view, reviewState: "pending", reviewPendingSince: new Date(since).toISOString() });

type Row = Record<string, unknown>;
class Host {
  readonly ledgerPath: string;
  readonly reads: number[] = [];
  readonly admitted: string[] = [];
  readonly states: Record<number, string> = {};
  constructor(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), "rmd-t16971-"));
    this.ledgerPath = join(root, "state", "ledger.ndjson");
    mkdirSync(dirname(this.ledgerPath), { recursive: true });
    t.after(() => rmSync(root, { recursive: true, force: true }));
  }
  /** One light pass over `own`, told the whole open list, as the CLI tells each of a tick's batches. */
  pass(now: number, own: OpenPrView[], whole: OpenPrView[] = own, over: Partial<SweepDeps> = {}, policy = DEFAULT_SWEEP_POLICY): Promise<unknown> {
    return runSweepLightPass(own, {
      ledgerPath: this.ledgerPath, runId: "SWEEP-T16971", now: () => now, readActiveWorkerCount: () => 0,
      arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
      postReview: (p) => { this.admitted.push(`${p.prNumber}@${p.headSha}`); },
      readLiveStateAtAct: (view): LiveStateResult => {
        this.reads.push(view.prNumber);
        return { ok: true, state: this.states[view.prNumber] ?? "OPEN", headSha: view.headSha };
      },
      snapshotOpenPrs: whole, ...over,
    }, policy);
  }
  rows(step = REVIEW_IN_PROCESS_RECLAIMED_STEP): Row[] {
    return readFileSync(this.ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row)
      .filter((row) => row.step === step);
  }
  reclaims(): unknown[][] { return this.rows().map((row) => [row.outcome, row.pr_number, row.head_sha]); }
}
const registered = (prNumber: number): number =>
  restartDrainInventory().filter((item) => item.what === "review" && item.pr === prNumber).length;
const at = (view: OpenPrView): string => `${view.prNumber}@${view.headSha}`;

interface Held { aborted: () => boolean; finish: () => Promise<void> }
/** A light pass's review of `view` that hangs past its abort, as a wedged await does, until the test ends or finishes it. */
async function hungReview(t: TestContext, host: Host, view: OpenPrView, now: number, onAbort: () => void = () => {}): Promise<Held> {
  let letGo!: () => void;
  const gate = new Promise<void>((resolve) => { letGo = resolve; });
  let started!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; });
  let sawAbort = false;
  const first = host.pass(now, [view], [view], {
    postReview: async () => {
      currentReviewSignal()?.addEventListener("abort", () => { sawAbort = true; onAbort(); }, { once: true });
      started();
      await gate;
    },
  });
  await began;
  const finish = async (): Promise<void> => { letGo(); await first; await settle(); };
  t.after(finish);
  return { aborted: () => sawAbort, finish };
}

for (const [how, prNumber] of [["merged", 22301], ["closed", 22302], ["moved to a new head", 22303]] as const) {
  test(`W1-T16971 criterion 1: an aborted review whose pull request ${how} is released by the next pass`, async (t) => {
    const NOW = Date.now();
    const host = new Host(t);
    const stuck = pr(prNumber, NOW);
    const held = await hungReview(t, host, stuck, NOW);
    const later = NOW + CEILING_MS + MINUTE;
    const before = inFlightReviewCount();
    // Its author edited the body while it hung, so this view derives another mutex key than the one the review claimed.
    const edited = pr(prNumber, NOW, {}, "an edited body");
    await host.pass(later, [pending(edited, NOW)], undefined, {}, ONE_LANE);
    assert.equal(held.aborted(), true, "the stuck review was aborted on its listed head");
    assert.deepEqual(host.reclaims(), [["aborted", prNumber, stuck.headSha]]);
    assert.equal(registered(prNumber), 1, "it ignored its abort, so it is still registered");
    assert.equal(reviewOfHeadRunningHere(stuck), true, "and still holds its mutex entry");

    const next = pr(22390, NOW);
    const moved = pr(prNumber, NOW, { headSha: "e".repeat(40), checksState: "pending" });
    host.states[prNumber] = how === "merged" ? "MERGED" : how === "closed" ? "CLOSED" : "OPEN";
    host.admitted.length = 0;
    await host.pass(later + MINUTE, how === "moved to a new head" ? [moved, next] : [next], undefined, {}, ONE_LANE);
    assert.deepEqual(host.reclaims(), [["aborted", prNumber, stuck.headSha], ["released-unsettled", prNumber, stuck.headSha]]);
    const row = host.rows().at(-1)!;
    assert.equal(row.task_id, `PR-${prNumber}`);
    assert.equal(row.ceiling_minutes, DEFAULT_SWEEP_POLICY.pendingCeilingMinutes);
    assert.equal(registered(prNumber), 0, "the restart drain no longer waits for it");
    assert.equal(inFlightReviewCount(), before - 1, "nor does the in-flight review count");
    assert.equal(reviewOfHeadRunningHere(stuck), false, "its mutex entry is released");
    assert.deepEqual(host.admitted, [at(next)], "its one review lane is freed, so this pass admits the next PR");
    // The reservation itself: the same head listed again (a reopen, a force-push back) is admitted, not stood down.
    const reopened = new Host(t);
    await reopened.pass(later + 2 * MINUTE, [stuck], undefined, {}, ONE_LANE);
    assert.deepEqual(reopened.admitted, [at(stuck)], "its head reservation is released");
  });
}

test("W1-T16971 criterion 1: the release takes only what the abandoned review held, never a newer head's review", async (t) => {
  const NOW = Date.now();
  const host = new Host(t);
  const old = pr(22304, NOW);
  const newer = pr(22304, NOW, { headSha: "a".repeat(40) });
  await hungReview(t, host, old, NOW);
  const running = await hungReview(t, host, newer, NOW);
  const later = NOW + CEILING_MS + MINUTE;
  // The reclaim finds its review by PR number, so a stale pending on the newer head aborts the older head's review.
  await host.pass(later, [pending(newer, NOW)]);
  assert.equal(running.aborted(), false, "the control: the review aborted is the older head's");
  assert.equal(registered(22304), 2);
  const newest = pr(22304, NOW, { headSha: "b".repeat(40), checksState: "pending" });
  await host.pass(later + MINUTE, [newest]);
  assert.deepEqual(host.rows().map((row) => row.outcome), ["aborted", "released-unsettled"]);
  assert.equal(registered(22304), 1, "only the aborted review is abandoned");
  assert.equal(reviewOfHeadRunningHere(old), false, "its own mutex entry is released");
  assert.equal(reviewOfHeadRunningHere(newer), true, "the newer review keeps its mutex entry");
  await host.pass(later + 2 * MINUTE, [newer]);
  assert.equal(host.rows("sweep.disposed").at(-1)?.stand_down_reason,
    "review already in flight for this head (admitted by an overlapping light pass)", "and its head reservation");
});

test("W1-T16971 criterion 1: a hosted review child that holds the mutex entry keeps it", async (t) => {
  const NOW = Date.now();
  const host = new Host(t);
  const stuck = pr(22305, NOW);
  await hungReview(t, host, stuck, NOW);
  const reviewKey = String(host.rows("sweep.review_admitted")[0]?.review_key);
  const later = NOW + CEILING_MS + MINUTE;
  await host.pass(later, [pending(stuck, NOW)]);
  registerChildWork({ runId: "review-PR22305-child", kind: "review", taskId: "PR-22305", prNumber: 22305, headSha: stuck.headSha, reviewKey });
  try {
    await host.pass(later + MINUTE, [pr(22391, NOW)]);
    assert.equal(host.rows().at(-1)?.outcome, "released-unsettled");
    assert.equal(registered(22305), 0, "the in-process review is abandoned");
    assert.equal(reviewOfHeadRunningHere(stuck), true, "the child's entry stays until the child settles");
  } finally {
    settleChildWork("review-PR22305-child");
  }
  assert.equal(reviewOfHeadRunningHere(stuck), false);
});

test("W1-T16971 criterion 2: an aborted review whose head is still in the whole open list waits for a pass that lists it", async (t) => {
  const NOW = Date.now();
  const host = new Host(t);
  const stuck = pr(22306, NOW);
  await hungReview(t, host, stuck, NOW);
  const listed = pending(stuck, NOW);
  const other = pr(22392, NOW);
  const later = NOW + CEILING_MS + MINUTE;
  // One tick's two batches, as the CLI runs them: each holds its own PRs and is told the whole list.
  await Promise.all([host.pass(later, [listed], [listed, other]), host.pass(later, [other], [listed, other])]);
  assert.deepEqual(host.reclaims(), [["aborted", 22306, stuck.headSha]], "not released on the tick that aborted it");
  await host.pass(later + MINUTE, [other], [other, listed]);
  assert.deepEqual(host.reclaims(), [["aborted", 22306, stuck.headSha]], "a batch that holds other PRs leaves a listed head alone");
  assert.equal(registered(22306), 1);
  assert.equal(reviewOfHeadRunningHere(stuck), true);
  await host.pass(later + 2 * MINUTE, [listed], [listed, other]);
  assert.deepEqual(host.rows().map((row) => row.outcome), ["aborted", "released-unsettled"], "the pass that lists it releases it");
  assert.equal(registered(22306), 0);
});

test("W1-T16971 criterion 2: an aborted review that settles before its head leaves the list is not released again", async (t) => {
  const NOW = Date.now();
  const host = new Host(t);
  const stuck = pr(22307, NOW);
  const held = await hungReview(t, host, stuck, NOW);
  const later = NOW + CEILING_MS + MINUTE;
  await host.pass(later, [pending(stuck, NOW)], undefined, {}, ONE_LANE);
  assert.equal(registered(22307), 1);
  await held.finish();
  assert.equal(registered(22307), 0, "it settled, which frees it");
  assert.equal(reviewOfHeadRunningHere(stuck), false);
  host.states[22307] = "MERGED";
  const next = pr(22393, NOW);
  await host.pass(later + MINUTE, [next], undefined, {}, ONE_LANE);
  assert.deepEqual(host.reclaims(), [["aborted", 22307, stuck.headSha]], "no released-unsettled row for a settled review");
  assert.deepEqual(host.admitted, [at(next)]);
});

test("W1-T16971 criterion 3: overlapping passes whose lists lack the head write one released-unsettled row", async (t) => {
  const NOW = Date.now();
  const host = new Host(t);
  const stuck = pr(22308, NOW);
  const held = await hungReview(t, host, stuck, NOW);
  host.states[22308] = "MERGED";
  const later = NOW + CEILING_MS + MINUTE;
  await host.pass(later, [pending(stuck, NOW)]);
  await Promise.all([host.pass(later + MINUTE, [pr(22394, NOW)]), host.pass(later + MINUTE, [pr(22395, NOW)])]);
  await host.pass(later + 2 * MINUTE, [pr(22394, NOW)]);
  await held.finish(); // its late settlement adds nothing
  await host.pass(later + 3 * MINUTE, [pr(22394, NOW)]);
  assert.deepEqual(host.rows().map((row) => [row.outcome, row.live_state]), [["aborted", undefined], ["released-unsettled", undefined]]);
  assert.equal(host.reads.includes(22308), false, "the off-list walk never reads a review the open-PR walk aborted");
});

test("W1-T16971 criterion 3: the off-list walk skips a review an overlapping pass aborted on its listed head", async (t) => {
  const NOW = Date.now();
  const host = new Host(t);
  const later = NOW + CEILING_MS + MINUTE;
  const stuck = pr(22309, NOW);
  const other = pr(22310, NOW);
  await hungReview(t, host, stuck, NOW);
  // The pass under test no longer lists `stuck`. While it aborts `other`, a pass with an older list aborts `stuck`.
  let overlapping: Promise<unknown> | undefined;
  await hungReview(t, host, other, NOW, () => { overlapping = host.pass(later, [pending(stuck, NOW)], [pending(stuck, NOW), other]); });
  host.states[22309] = "MERGED"; // only now: W1-T17739 ends a merged pull request's review at any pass that does not list it
  host.reads.length = 0; // the setup pass above read it, open
  await host.pass(later, [pending(other, NOW)]);
  await overlapping;
  assert.deepEqual(host.reclaims(), [["aborted", 22310, other.headSha], ["aborted", 22309, stuck.headSha]]);
  assert.equal(host.reads.includes(22309), false, "skipped: no live read and no second abort");
  assert.equal(registered(22309), 1, "and not released on the pass that aborted it");
  await host.pass(later + MINUTE, [pr(22396, NOW)]);
  assert.deepEqual(host.reclaims().slice(2).sort(), [["released-unsettled", 22309, stuck.headSha], ["released-unsettled", 22310, other.headSha]]);
});

test("W1-T16971 criterion 3: a review both walks aborted while they overlapped still gets one released-unsettled row", async (t) => {
  const NOW = Date.now();
  const host = new Host(t);
  const later = NOW + CEILING_MS + MINUTE;
  const stuck = pr(22311, NOW);
  await hungReview(t, host, stuck, NOW);
  // The off-list walk reads the PR live; until that read answers, a pass with an older list aborts the same review.
  let overlapping: Promise<unknown> | undefined;
  const read = async (view: OpenPrView): Promise<LiveStateResult> => {
    if (view.prNumber === 22311) await (overlapping ??= host.pass(later, [pending(stuck, NOW)]));
    return { ok: true, state: view.prNumber === 22311 ? "MERGED" : "OPEN", headSha: view.headSha };
  };
  await host.pass(later, [pr(22397, NOW)], undefined, { readLiveStateAtAct: read });
  assert.deepEqual(host.rows().map((row) => [row.outcome, row.live_state]), [["aborted", undefined], ["aborted", "MERGED"]],
    "the control: each walk aborted it once");
  await host.pass(later + MINUTE, [pr(22397, NOW)]);
  await host.pass(later + 2 * MINUTE, [pr(22397, NOW)]);
  assert.deepEqual(host.rows().slice(2).map((row) => [row.outcome, row.pr_number]), [["released-unsettled", 22311]]);
  assert.equal(registered(22311), 0);
  assert.equal(reviewOfHeadRunningHere(stuck), false);
});

test("W1-T16971 criterion 3: a review the off-list walk released first is not released again from its aborted head", async (t) => {
  const NOW = Date.now();
  const host = new Host(t);
  const later = NOW + CEILING_MS + MINUTE;
  const old = pr(22312, NOW);
  const newer = pending(pr(22312, NOW, { headSha: "c".repeat(40) }), NOW);
  await hungReview(t, host, old, NOW);
  // As above, but the overlapping pass aborts the old head's review from the newer head it lists.
  let overlapping: Promise<unknown> | undefined;
  const read = async (view: OpenPrView): Promise<LiveStateResult> => {
    if (view.prNumber === 22312) await (overlapping ??= host.pass(later, [newer]));
    // The newer head's read still says open: W1-T17739 ends a merged pull request's review whatever its age.
    return { ok: true, state: view.headSha === old.headSha ? "MERGED" : "OPEN", headSha: view.headSha };
  };
  const next = pr(22398, NOW);
  await hungReview(t, host, { ...newer, reviewState: "none" }, NOW + 2 * MINUTE);
  await host.pass(later, [next], undefined, { readLiveStateAtAct: read });
  assert.deepEqual(host.reclaims(), [["aborted", 22312, old.headSha], ["aborted", 22312, old.headSha]],
    "the control: both walks aborted the old head's review, and each row names that review's own head (W1-T18990)");
  // A batch of other PRs under a lagging list: the newer head is still listed, so only the off-list walk releases here.
  await host.pass(later + 10_000, [next], [next, newer]);
  await host.pass(later + 20_000, [next]);
  assert.deepEqual(host.reclaims().slice(2), [["released-unsettled", 22312, old.headSha]]);
  assert.equal(registered(22312), 1, "the newer head's own review, under its ceiling, runs on");
});
