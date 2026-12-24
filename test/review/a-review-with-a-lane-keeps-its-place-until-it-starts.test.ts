/**
 * W1-T18562 — a pull request that holds a review lane wants a worker from the pick on, and builds are counted against it. On
 * 2026-12-23 at 10:26:11Z a pass gave out four lanes, its first review began at 10:27:35Z, and two builds started in between:
 * a head with a lane counted neither as waiting nor as running.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
// Namespace imports: the new exports do not exist at the merge base, and a named import would fail the file at load.
import * as precedence from "#src/lib/review-precedence.js";
import * as sweep from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-23T10:26:11Z");
const BUDGET = sweep.DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget;
const LANES = sweep.DEFAULT_SWEEP_POLICY.reviewLanes;
const BUILDS = ["A", "B", "C"];
const settle = (): Promise<void> => new Promise((done) => setImmediate(done));

async function eventually(predicate: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await settle();
  }
  assert.fail(message);
}

/** A green, never-reviewed fleet pull request. */
const pr = (n: number): sweep.OpenPrView => ({
  prNumber: n, prUrl: `https://github.com/craigoley/remudero/pull/${n}`, taskId: `W1-T${n}`, headSha: n.toString(16).padStart(40, "0"),
  headRefName: `run-W1-T${n}-1797216538303`, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  lastActivityAt: new Date(NOW - MINUTE).toISOString(), createdAt: new Date(NOW - 500 * MINUTE).toISOString(),
});
/** The seams of a light pass with one review lane; it writes to no ledger. */
const lightDeps = (over: Partial<sweep.SweepDeps>): sweep.SweepDeps => ({
  ledgerPath: "/unused", runId: "DAEMON-1798021275475-7", now: () => NOW, readLedger: () => [], appendLine: () => {},
  readActiveWorkerCount: () => 0, selectAdaptiveReviewWidth: ({ observeOrdinaryWidth }) => { observeOrdinaryWidth?.(1); return 1; },
  arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, readOpenPrsForRefill: async () => [], ...over,
});
const lightPass = (n: number, deps: sweep.SweepDeps): Promise<void> => sweep.runSweepLightPass([pr(n)], deps,
  { ...sweep.DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 }).then(() => undefined, () => undefined);

/** A daemon with builds A, B and C ready. Returns the row each one's start writes, and the holds. */
async function daemon(over: Partial<DaemonDeps>, onSleep: () => void = () => {}) {
  const path = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}review-lane-`)), "tasks.yaml");
  writeFileSync(path, BUILDS.map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const finished = new Set<string>();
  const starts: Record<string, unknown>[] = [];
  const holds: Record<string, unknown>[] = [];
  let sleeps = 0;
  await runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => finished.has(id),
    runOne: async (taskId) => {
      await settle();
      finished.add(taskId);
      return { taskId, runId: `${taskId}-run`, merged: true, costUsd: 0, verdict: "merged" };
    },
    now: () => new Date(NOW), sleep: async () => { sleeps++; onSleep(); await settle(); }, sweep: async () => ({}),
    checkStop: () => (finished.size === BUILDS.length || sleeps > 60 ? "replayed" : undefined), readLedgerLines: () => [],
    log: (step, extra = {}) => {
      if (step === "daemon.iteration") starts.push(extra);
      if (step === "sweep.budget_yield") holds.push({ ...extra, starts: starts.length });
    }, ...over,
  }, { laneCount: 3, pollIntervalMs: MINUTE });
  assert.equal(starts.length, BUILDS.length, "every build starts in the end");
  return { starts, holds };
}

/** A full pass's reading: green heads 100.., the first `lanes` of them given a review lane. */
function fullPass(count: number, lanes: number, reason = "healthy-window", atMs = NOW): void {
  const prs = Array.from({ length: count }, (_, i) => 100 + i);
  const since = new Date(atMs - 10 * MINUTE).toISOString();
  precedence.recordChildAdmissionReading(atMs,
    prs.map((pr) => ({ step: "sweep.disposed", pr_number: pr, blocker: "awaiting-review", blocker_since: since, head_sha: `h${pr}` })),
    prs.map((pr) => ({ prNumber: pr, headSha: `h${pr}`, checksState: "green" })), prs.slice(0, lanes).map((prNumber) => ({ prNumber })), { reason });
}
const held = (over: Partial<precedence.WorkerPlaces>, lightLanes = 0, nowMs = NOW, log?: Parameters<typeof precedence.reviewRoomHold>[5]) =>
  precedence.reviewRoomHold("dispatch", nowMs, MINUTE, undefined,
    () => ({ budget: BUDGET, reviewLanes: LANES, active: 0, reviewWorkers: 0, reviewRuns: 0, startingBuilds: 0, ...over }), log, lightLanes);

test("W1-T18562 criterion 1: a head with a review lane counts as wanting a place until its review starts, and then once", () => {
  precedence.resetPrecedenceReadings();
  // Four heads, all with a lane, none started: the case of 10:26Z. Nothing waits, and four places are wanted.
  fullPass(LANES, LANES);
  const rows: Record<string, unknown>[] = [];
  const hold = held({ active: BUDGET - LANES }, 0, NOW, (step, extra) => { rows.push({ step, ...extra }); });
  assert.match(hold?.reason ?? "", /0 green head\(s\) wait for review, 4 more have a lane and have not started, 4 review\(s\) want a worker and 4 of 8 do other work/);
  assert.deepEqual([rows[0]?.reviews_starting, rows[0]?.reviews_wanted], [LANES, LANES]);
  assert.equal(held({ active: BUDGET - LANES - 1 }), undefined, "a build that leaves the four places still starts");
  // One review starts: it is running, and no longer one that has a lane and has not begun.
  fullPass(2, 2);
  precedence.recordReviewStarted(100);
  precedence.recordReviewStarted(999);
  assert.equal(held({ active: BUDGET - 3, reviewRuns: 1 }), undefined, "two places are wanted, not three");
  assert.equal(held({ active: BUDGET - 2, reviewRuns: 1 })?.control, "REVIEW");
  // A light pass's picks count beside the waiting heads, never past the review lanes.
  fullPass(1, 0);
  assert.equal(held({ active: BUDGET - 3 }, 1), undefined);
  assert.equal(held({ active: BUDGET - 2 }, 1)?.control, "REVIEW");
  assert.equal(held({ active: BUDGET - LANES - 1 }, 40), undefined, "no more than the review lanes are kept free");
  fullPass(LANES, LANES, "provider-refused");
  assert.equal(held({ active: BUDGET }), undefined, "a review that no free worker helps keeps no place");
});

test("W1-T18562 criterion 1: a daemon's build waits beside a light pass's pick, and starts once that pick is given up", { timeout: 60_000 }, async () => {
  precedence.resetPrecedenceReadings();
  fullPass(0, 0);
  let giveUp!: () => void;
  let picked = false;
  // The pick is still on its way to its review: it reads main's tip first, and here that read hangs and then fails.
  const pass = lightPass(303, lightDeps({
    readMainTip: () => new Promise((_done, fail) => { picked = true; giveUp = () => fail(new Error("the owner of this lane is gone")); }),
    postReview: async () => assert.fail("the review never starts"),
  }));
  await eventually(() => picked, "the light pass did not pick the pull request");
  let sleeps = 0;
  const { holds } = await daemon({ readWorkerPlaces: () => ({ active: BUDGET - 1, reviewWorkers: 0, reviewRuns: 0, workerTasks: new Set() }) },
    () => { if (++sleeps === 5) giveUp(); });
  await pass;
  assert.ok(sleeps >= 5, "no build started while the pick wanted the last place");
  assert.deepEqual([holds[0]?.hold, holds[0]?.reviews_starting, holds[0]?.reviews_wanted, holds[0]?.starts], ["review-room", 1, 1, 0]);
  precedence.resetPrecedenceReadings();
});

test("W1-T18562 criterion 2: a full pass's lanes stop counting when its reading is out of date or replaced", () => {
  precedence.resetPrecedenceReadings();
  fullPass(LANES, LANES);
  assert.equal(held({ active: BUDGET - 1 }, 0, NOW + 2 * MINUTE)?.control, "REVIEW");
  assert.equal(held({ active: BUDGET - 1 }, 0, NOW + 2 * MINUTE + 1), undefined, "a pass that died holds no build");
  fullPass(0, 0);
  assert.equal(held({ active: BUDGET - 1 }), undefined, "the next pass's reading replaces it");
});

test("W1-T18562 criterion 2: a full pass's lane stops counting the moment its review starts", async () => {
  precedence.resetPrecedenceReadings();
  fullPass(1, 1);
  assert.equal(held({ active: BUDGET - 1 })?.control, "REVIEW");
  await sweep.trackInFlightReview(async () => {
    assert.equal(held({ active: BUDGET - 2, reviewRuns: sweep.inFlightReviewCount() }), undefined, "one place is wanted, not two");
  }, { prNumber: 100, headSha: "h100" });
  assert.equal(held({ active: BUDGET - 1 }), undefined, "and none after it");
});

test("W1-T18562 criterion 2: a light pass's lane counts from the pick, and stops when its review starts, never starts, or is never heard of again", { timeout: 60_000 }, async () => {
  const reviews = new Map<number, () => void>();
  const counts = () => [sweep.lightReviewLanesNotStarted(NOW), sweep.inFlightReviewCount()];
  const lapsed: number[] = [];
  let beforeStart: number[][] = [];
  let ownerDies = false;
  const deps = lightDeps({
    // The stages a picked pull request goes through before its review starts.
    markPrelude: (stage) => {
      beforeStart.push(counts());
      lapsed.push(sweep.lightReviewLanesNotStarted(NOW + precedence.BUILD_HOLD_MAX_READING_AGE_MS + 1));
      if (ownerDies && stage === "walk_setup") throw new Error("the owner of this lane is gone");
    },
    postReview: async (view) => { await new Promise<void>((done) => reviews.set(view.prNumber, done)); },
  });

  assert.deepEqual(counts(), [0, 0]);
  const first = lightPass(301, deps);
  await eventually(() => reviews.has(301), "the review did not start");
  assert.ok(beforeStart.length > 0);
  for (const seen of beforeStart) assert.deepEqual(seen, [1, 0], "before its review starts the pull request counts once, as one with a lane");
  assert.deepEqual([...new Set(lapsed)], [0], "a lane that is never heard of again stops counting after thirty minutes");
  assert.deepEqual(counts(), [0, 1], "its review started: it counts once, as running");
  reviews.get(301)!();
  await first;
  await eventually(() => sweep.inFlightReviewCount() === 0, "a finished review still counted");

  ownerDies = true;
  beforeStart = [];
  await lightPass(302, deps);
  assert.deepEqual(beforeStart.at(-1), [1, 0]);
  await eventually(() => counts()[0] === 0, "a lane whose owner failed still counted");
  assert.deepEqual([counts(), reviews.has(302)], [[0, 0], false]);
});

test("W1-T18562 criterion 3: each build's start row carries the counts the rule read, without the build itself", async () => {
  precedence.resetPrecedenceReadings();
  const run = async (readWorkerPlaces: DaemonDeps["readWorkerPlaces"], green = 3) => {
    fullPass(green, Math.min(green, 1));
    return (await daemon({ readWorkerPlaces })).starts;
  };
  const rows = await run(() => ({ active: 1, reviewWorkers: 1, reviewRuns: 1, workerTasks: new Set() }));
  assert.deepEqual(rows.map((row) => row.other_workers), [0, 1, 2], "each start counts the builds before it and not itself");
  const { room_kept, room_queue_counted, width_reason, reviews_waiting, reviews_starting, reviews_running, reviews_wanted, host_worker_budget } = rows[0]!;
  assert.deepEqual({ room_kept, room_queue_counted, width_reason, reviews_waiting, reviews_starting, reviews_running, reviews_wanted, host_worker_budget },
    { room_kept: true, room_queue_counted: true, width_reason: "healthy-window", reviews_waiting: 2, reviews_starting: 1, reviews_running: 1,
      reviews_wanted: 4, host_worker_budget: BUDGET });
  const counted = await run(() => ({ active: 3, reviewWorkers: 0, reviewRuns: 0, workerTasks: new Set(BUILDS) }));
  assert.equal(counted[0]!.other_workers, 2, "a build that already has its worker is left out too");
  // With no review waiting the rule itself reads no places, so only the start row meets the failure.
  const unread = await run(() => { throw new Error("no such directory"); }, 0);
  assert.deepEqual([unread[0]!.review_room_unread, unread[0]!.other_workers], ["no such directory", undefined], "the build starts all the same");
  assert.equal("room_kept" in (await run(undefined))[0]!, false, "a daemon that counts no workers keeps its row as it was");
  precedence.resetPrecedenceReadings();
});

test("W1-T18562 criterion 4: a hold that lasts writes its reason and counts again every ten minutes", () => {
  precedence.resetPrecedenceReadings();
  const rows: Record<string, unknown>[] = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  for (let minute = 0; minute <= 25; minute++) {
    fullPass(4, 0, "healthy-window", NOW + minute * MINUTE);
    held({ active: BUDGET - LANES }, 0, NOW + minute * MINUTE, log);
  }
  assert.deepEqual(rows.map((row) => [row.hold, row.held_ms, row.reviews_wanted]),
    [["review-room", undefined, 4], ["review-room", 10 * MINUTE, 4], ["review-room", 20 * MINUTE, 4]]);
});
