/**
 * W1-T17764 — an idle daemon inside its minimum lifetime holds its freshness restart while green pull requests wait for
 * review, or while reviews run in their own children, for at most 30 minutes past the quiet window. On 2026-12-21 an idle
 * daemon restarted past about 20 waiting heads; on 2026-12-22 one restarted 16 seconds after it started its fourth review.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDaemon, type DaemonFreshness } from "#src/lib/daemon.js";
// Namespace imports: the new exports do not exist at the merge base, and a named import would fail the file at load.
import * as judge from "#src/lib/deploy-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import * as precedence from "#src/lib/review-precedence.js";
import { registerChildWork, resetChildWork, settleChildWork } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MINUTE = 60_000;
const START = Date.parse("2026-12-21T00:00:00Z");
const QUIET_MS = judge.FRESHNESS_COALESCE_WINDOW_MS.value;
const threshold = { value: 18, reason: "test score limit" };
const change = (files = ["src/lib/daemon.ts"]) => [{ sha: "a1", files }];

/** The judge at `nowMs`, for an advance at minute 20 whose quiet window ends at minute 30. */
function at(nowMs: number, reviewsWaiting: number | undefined, over: Partial<Parameters<typeof judge.coalesceFreshnessRestart>[0]> = {}) {
  const decision = judge.decideFreshnessRestart({ changes: change(), busy: false, staleSinceMs: 20 * MINUTE, nowMs,
    state: { total: 0, scoredShas: [] }, threshold, ageHorizonMs: 600 * MINUTE });
  return judge.coalesceFreshnessRestart({ decision, newSha: "a1", lastAdvanceAtMs: 20 * MINUTE, staleSinceMs: 20 * MINUTE, nowMs,
    window: { value: 10 * MINUTE, reason: "test quiet window" }, threshold, lifetimeStartedAtMs: 0, minLifetimeMs: 180 * MINUTE,
    ...(reviewsWaiting === undefined ? {} : { reviewsWaiting }), ...over });
}

/** One sweep pass's reading of the whole review queue: each pull request in `prs` is green and waits for review. */
function record(nowMs: number, prs: readonly number[]): void {
  const waitingSince = new Date(nowMs - MINUTE).toISOString();
  precedence.recordChildAdmissionReading(nowMs,
    prs.map((pr) => ({ step: "sweep.disposed", pr_number: pr, blocker: "awaiting-review", blocker_since: waitingSince, head_sha: `h${pr}` })),
    prs.map((pr) => ({ prNumber: pr, headSha: `h${pr}`, checksState: "green" })), [], { reason: "backlog-not-sustained" });
}

/** An idle daemon that main moved past ten minutes after its boot; each sweep reads the queue `waitingAt` gives, or none.
 *  `onSweep` starts and settles review children as a sweep does. */
async function idleDaemon(waitingAt: (minute: number) => readonly number[] | undefined, onSweep: (minute: number) => void = () => {}) {
  precedence.resetPrecedenceReadings();
  resetChildWork();
  const plan = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}idle-restart-reviews-`)), "tasks.yaml");
  writeFileSync(plan, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  let nowMs = START;
  const minute = () => (nowMs - START) / MINUTE;
  const rows: { step: string; minute: number; extra: Record<string, unknown> }[] = [];
  const summary = await runDaemon(loadPlan(plan), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async (taskId) => ({ taskId, runId: "unused", merged: true, costUsd: 0, verdict: "merged" }),
    now: () => new Date(nowMs),
    sleep: async () => { nowMs += MINUTE; },
    sweep: async () => {
      const waiting = waitingAt(minute());
      if (waiting !== undefined) record(nowMs, waiting);
      onSweep(minute());
      return {};
    },
    checkStop: () => (minute() >= 80 ? "80 minutes replayed" : undefined),
    checkFreshness: (): DaemonFreshness => minute() < 10 ? { stale: false } : { stale: true, oldSha: "a0", newSha: "a1", changes: change() },
    readLedgerLines: () => [],
    log: (step, extra = {}) => rows.push({ step, minute: minute(), extra }),
  }, { sweepWallClockBoundMs: 24 * 60 * MINUTE });
  precedence.resetPrecedenceReadings();
  resetChildWork();
  return { summary, minute: minute(), decisions: rows.filter((row) => row.step === "daemon.freshness_decision"),
    quietEndsAt: rows.find((row) => row.step === "daemon.freshness_decision")!.minute + QUIET_MS / MINUTE };
}

test("W1-T17764 criterion 1: an idle daemon with green heads waiting for review holds its restart, and names how many wait", async () => {
  assert.equal(at(30 * MINUTE, 0).reason, judge.IDLE_RELEASE, "the control: with none waiting it restarts here");
  const held = at(30 * MINUTE, 3);
  assert.equal(held.action, "hold");
  assert.match(held.reason, /\b3 green head\(s\) wait for review/);

  // The daemon passes the count its own sweep read, under a width reason that holds no build.
  const live = await idleDaemon(() => [7, 8]);
  const queueHeld = live.decisions.filter((row) => row.extra.held_by === "review_queue");
  assert.ok(queueHeld.length > 0, "the daemon held its restart for the queue");
  for (const row of queueHeld) {
    assert.equal(row.extra.action, "defer");
    assert.match(String(row.extra.reason), /\b2 green head\(s\) wait for review/);
    assert.equal(row.extra.reviews_waiting, 2);
  }
});

test("W1-T17764 criterion 2: the hold ends 30 minutes after the quiet window, and when no head waits", async () => {
  assert.equal(at(60 * MINUTE - 1, 3).action, "hold");
  assert.equal(at(60 * MINUTE, 3).reason, judge.IDLE_RELEASE);
  assert.equal(at(30 * MINUTE, undefined).reason, judge.IDLE_RELEASE, "an unknown count holds nothing");

  const stuck = await idleDaemon(() => [7]);
  assert.equal(stuck.summary.stopReason, "stale", "a queue that never clears still gets its restart");
  assert.equal(stuck.minute, stuck.quietEndsAt + 30);
  const cleared = await idleDaemon((minute) => (minute < 32 ? [7] : []));
  assert.equal(cleared.summary.stopReason, "stale");
  assert.ok(cleared.minute >= 32 && cleared.minute < cleared.quietEndsAt + 30, `restarted at minute ${cleared.minute}, once the queue was empty`);

  // The count is the reading that holds a build, for as long as that reading stands.
  precedence.resetPrecedenceReadings();
  assert.equal(precedence.greenHeadsWaitingForReview(START, MINUTE), undefined, "no reading yet");
  record(START, [7, 8]);
  assert.equal(precedence.greenHeadsWaitingForReview(START + 2 * MINUTE, MINUTE), 2);
  assert.equal(precedence.greenHeadsWaitingForReview(START + 2 * MINUTE + 1, MINUTE), undefined, "an old reading is unknown");
  precedence.resetPrecedenceReadings();
});

test("W1-T17764 criterion 3: every other release restarts exactly as before while heads wait", () => {
  const now = 30 * MINUTE;
  const heavy = Array.from({ length: 19 }, (_, i) => ({ sha: `a${i}`, files: ["src/lib/daemon.ts"] }));
  const decide = (over: Partial<Parameters<typeof judge.decideFreshnessRestart>[0]>) => judge.decideFreshnessRestart({ changes: heavy, busy: false,
    staleSinceMs: 20 * MINUTE, nowMs: now, state: { total: 0, scoredShas: [] }, threshold, ageHorizonMs: 600 * MINUTE, ...over });
  const releases: [string, Partial<Parameters<typeof judge.coalesceFreshnessRestart>[0]>][] = [
    [judge.INSTALL_INPUTS_RELEASE, { installInputsChanged: true }],
    [judge.EXPEDITE_RELEASE, { decision: decide({}), expedite: { taskId: "W1-T1", reason: "a live leak" } }],
    [judge.LOOP_STALL_RELEASE, { stallShare: 0.95 }],
    ["withheld_reviews", { decision: { ...decide({}), restartTrigger: "withheld_reviews" } }],
    ["unreadable_advance", { decision: decide({ changes: undefined }) }],
    ["window_quiet", { decision: decide({}), minLifetimeMs: 0 }],
  ];
  for (const [reason, over] of releases) {
    const before = at(now, undefined, over);
    assert.deepEqual([before.action, before.reason], ["restart", reason]);
    assert.deepEqual(at(now, 20, over), before, reason);
  }
  // Inside the quiet window, and for a busy daemon, the minimum lifetime holds under its own name as before.
  assert.deepEqual(at(now - 1, 20), at(now - 1, undefined));
  assert.equal(at(now, 20, { decision: decide({ busy: true }) }).reason, judge.MIN_LIFETIME_HOLD);
});

/** The fleet reviews running in their own children at 2026-12-22T05:31:56Z. */
const RUNNING = [23125, 23154, 23137, 23148];
const startReviews = () => {
  for (const prNumber of RUNNING) registerChildWork({ runId: `review-${prNumber}`, kind: "review", taskId: `PR-${prNumber}`, prNumber, headSha: `h${prNumber}` });
};

test("W1-T17764 criterion 4: a daemon whose reviews run in their own children holds its idle restart", async () => {
  // 2026-12-22T05:31:56.945Z: 19.3 minutes old, nothing busy in process, four review children running, and restarted.
  const nowMs = Date.parse("2026-12-22T05:31:56.945Z");
  const lifetimeStartedAtMs = nowMs - 1_159_767;
  const stallShare = 1 - 7_911_705 / 10_800_000;
  const staleSinceMs = nowMs - 11 * MINUTE;
  const decision = judge.decideFreshnessRestart({ changes: [...change(), { sha: "a2", files: ["src/lib/sweep.ts"] }], busy: false, staleSinceMs, nowMs,
    state: { total: 0, scoredShas: [] }, threshold, ageHorizonMs: 240 * MINUTE, stallShare });
  const observed = (reviewsRunning: number) => judge.coalesceFreshnessRestart({ decision, newSha: "05294c7d", lastAdvanceAtMs: staleSinceMs, staleSinceMs,
    nowMs, window: { value: 10 * MINUTE, reason: "test quiet window" }, threshold, lifetimeStartedAtMs, minLifetimeMs: 180 * MINUTE, stallShare, reviewsRunning });
  assert.match(decision.reason, /^idle: nothing in flight/);
  assert.equal(observed(0).reason, judge.IDLE_RELEASE, "the control: with no review running it restarts here");
  assert.equal(observed(RUNNING.length).action, "hold");
  assert.match(observed(RUNNING.length).reason, /\b4 review\(s\) run/);

  // The daemon counts its own children, with no reading of the queue; the hold ends with the last of them, or at its limit.
  const live = await idleDaemon(() => undefined, (minute) => {
    if (minute === 0) startReviews();
    if (minute === 35) for (const pr of RUNNING) settleChildWork(`review-${pr}`);
  });
  const held = live.decisions.filter((row) => row.extra.held_by === "review_queue");
  assert.ok(held.length > 0, "the daemon held its restart for the running reviews");
  for (const row of held) {
    assert.equal(row.extra.action, "defer");
    assert.equal(row.extra.reviews_running, 4);
    assert.ok(!("reviews_waiting" in row.extra), "no reading was current");
    assert.deepEqual(row.extra.busy_reasons, [], "a review child is not work a restart interrupts");
  }
  assert.equal(live.summary.stopReason, "stale");
  assert.ok(live.minute >= 35 && live.minute < live.quietEndsAt + 30, `restarted at minute ${live.minute}, once the reviews ended`);
  const unending = await idleDaemon(() => undefined, (minute) => { if (minute === 0) startReviews(); });
  assert.equal(unending.summary.stopReason, "stale");
  assert.equal(unending.minute, unending.quietEndsAt + 30);
});

test("W1-T17764 criterion 5: a daemon that always has reviews restarts at its normal minimum life", () => {
  // The advance lands late, so the hold's own limit would end after the minimum life does.
  for (const stallShare of [0, 0.25]) {
    const floorMs = judge.freshnessMinLifetimeForStall(180 * MINUTE, stallShare);
    const late = { lastAdvanceAtMs: floorMs - 15 * MINUTE, staleSinceMs: floorMs - 15 * MINUTE, stallShare };
    const always = { ...late, reviewsWaiting: 40, reviewsRunning: 4 };
    assert.equal(at(floorMs - 1, undefined, late).action, "restart", "the control: the idle release fires inside the minimum life");
    assert.equal(at(floorMs - 1, undefined, always).action, "hold");
    const normal = at(floorMs, undefined, late);
    assert.equal(normal.action, "restart");
    assert.deepEqual(at(floorMs, undefined, always), normal, `stall share ${stallShare}`);
  }
});
