/**
 * W1-T17943 — a new build waits when it would take a worker that a waiting review wants, and builds keep the pool's other
 * workers. On 2026-12-22 at 17:21:32Z six builds started together, one minute after a start and with 16 pull requests queued;
 * three fix rounds joined them and reviews ran one at a time from then on.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
// A namespace import: the new exports do not exist at the merge base, and a named import would fail the file at load.
import * as precedence from "#src/lib/review-precedence.js";
import { DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-22T17:21:32Z");
const BUDGET = DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget;
const LANES = DEFAULT_SWEEP_POLICY.reviewLanes;

/** One sweep pass's reading of the whole queue: `count` green pull requests wait for review. */
function queue(count: number, atMs = NOW, reason: string | undefined = "healthy-window"): void {
  const prs = Array.from({ length: count }, (_, i) => 100 + i);
  const since = new Date(atMs - 10 * MINUTE).toISOString();
  precedence.recordChildAdmissionReading(atMs,
    prs.map((pr) => ({ step: "sweep.disposed", pr_number: pr, blocker: "awaiting-review", blocker_since: since, head_sha: `h${pr}` })),
    prs.map((pr) => ({ prNumber: pr, headSha: `h${pr}`, checksState: "green" })), [], { reason });
}

const places = (over: Partial<precedence.WorkerPlaces> = {}) => () =>
  ({ budget: BUDGET, reviewLanes: LANES, active: 0, reviewWorkers: 0, reviewRuns: 0, startingBuilds: 0, ...over });
const held = (over: Partial<precedence.WorkerPlaces>, nowMs = NOW, startedAtMs?: number, log?: Parameters<typeof precedence.reviewRoomHold>[5]) =>
  precedence.reviewRoomHold("dispatch", nowMs, MINUTE, startedAtMs, places(over), log);

/** A daemon with six builds ready and six lanes; each build runs long enough for a whole batch to overlap. `onSweep` is a sweep pass; one has
 *  run before the first tick. */
async function daemon(over: Partial<DaemonDeps>, onSweep: (nowMs: number) => void = () => {},
  { lanes = 6, onStart = () => {} }: { lanes?: number; onStart?: (nowMs: number) => void } = {}) {
  precedence.resetPrecedenceReadings();
  onSweep(NOW);
  const ids = ["A", "B", "C", "D", "E", "F"];
  const path = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}review-room-`)), "tasks.yaml");
  writeFileSync(path, ids.map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const running = new Set<string>();
  let nowMs = NOW, sleeps = 0, most = 0, firstStartMs: number | undefined;
  const finished = new Set<string>();
  const besideAtStart: Record<string, number> = {};
  const rows: { step: string; extra: Record<string, unknown> }[] = [];
  await runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => finished.has(id),
    runOne: async (taskId) => {
      firstStartMs ??= nowMs;
      besideAtStart[taskId] = running.size;
      most = Math.max(most, running.add(taskId).size);
      onStart(nowMs);
      await new Promise((done) => setTimeout(done, taskId === "A" ? 20 : 80));
      running.delete(taskId);
      finished.add(taskId);
      return { taskId, runId: `${taskId}-run`, merged: true, costUsd: 0, verdict: "merged" };
    },
    now: () => new Date(nowMs),
    sleep: async () => {
      nowMs += MINUTE;
      sleeps++;
      await new Promise((done) => setTimeout(done, 5));
    },
    sweep: async () => { onSweep(nowMs); return {}; },
    checkStop: () => (finished.size === ids.length || sleeps > 60 ? "replayed" : undefined),
    readLedgerLines: () => [],
    log: (step, extra = {}) => rows.push({ step, extra }),
    readWorkerPlaces: () => ({ active: running.size, reviewWorkers: 0, reviewRuns: 0, workerTasks: running }),
    ...over,
  }, { laneCount: lanes, pollIntervalMs: MINUTE });
  precedence.resetPrecedenceReadings();
  return { most, besideAtStart, firstStartMs, finished: finished.size, first: rows.find((row) => row.step === "dispatch.concurrent_set")?.extra.tasks as string[],
    governed: rows.filter((row) => row.step === "dispatch.lane_governed"), yields: rows.filter((row) => row.step === "sweep.budget_yield") };
}

test("W1-T17943 criterion 1: a new build waits when it would take a worker that a waiting review wants", () => {
  precedence.resetPrecedenceReadings();
  queue(16);
  assert.equal(held({ active: BUDGET - LANES - 1 }), undefined, "one worker is left beside the four the reviews want");
  const hold = held({ active: BUDGET - LANES });
  assert.equal(hold?.control, "REVIEW", "the width still reads healthy, and the build waits");
  assert.match(hold!.reason, /16 green head\(s\) wait for review, 4 review\(s\) want a worker and 4 of 8 do other work/);
  assert.equal(held({ active: BUDGET - 1, reviewWorkers: LANES, reviewRuns: LANES }), undefined, "running reviews hold their own places, not a build's");
  assert.equal(held({ active: LANES + 1, reviewWorkers: 1, reviewRuns: 1 })?.control, "REVIEW", "waiting reviews want the places the running ones leave");
  // A review that still runs its proofs in the daemon has no worker yet: the four workers are all builds, and it wants a place.
  queue(4);
  assert.equal(held({ active: BUDGET - LANES, reviewRuns: 1 })?.control, "REVIEW", "a review with no worker frees no place for a build");
  queue(1);
  assert.equal(held({ active: BUDGET - 3, reviewRuns: 1 }), undefined);
  assert.equal(held({ active: BUDGET - 2, reviewRuns: 1 })?.control, "REVIEW", "the running review and the waiting one want two places");
  assert.equal(held({ active: 2, startingBuilds: 4 }), undefined);
  assert.equal(held({ active: 2, startingBuilds: BUDGET - 3 })?.control, "REVIEW", "builds with no worker yet take places beside the running workers");
  queue(1);
  assert.equal(held({ active: BUDGET - 2 }), undefined, "one waiting review wants one place");
  assert.equal(held({ active: BUDGET - 1 })?.control, "REVIEW");
});

test("W1-T17943 criterion 2: a batch lets in only the builds that leave the waiting reviews their workers", async () => {
  const batch = await daemon({ readWorkerPlaces: undefined });
  assert.equal(batch.first.length, 6, "the control: with no count of the workers the whole batch starts");
  const live = await daemon({});
  assert.equal(live.first.length, BUDGET - LANES, "before the first queue count every review lane is kept free");
  assert.equal(live.most, BUDGET - LANES, "no later start takes a worker the reviews want either");
  assert.equal(live.finished, 6, "the builds that waited all run in the end");
  const row = live.governed[0]!;
  assert.match(String(row.extra.reason), /^review room hold: the review queue is not counted yet, 4 review\(s\) want a worker/);
  assert.equal(live.yields.filter((r) => r.extra.hold === "review-room").length > 0, true, "the hold is on the ledger");
  const waiting = await daemon({}, (nowMs) => queue(16, nowMs));
  assert.deepEqual([waiting.first.length, waiting.most, waiting.finished], [BUDGET - LANES, BUDGET - LANES, 6]);
  // Four fix rounds already run: no build starts until the queue is empty, five minutes later.
  const full = await daemon({ readWorkerPlaces: () => ({ active: 4, reviewWorkers: 0, reviewRuns: 0, workerTasks: new Set() }) }, (nowMs) => queue(nowMs < NOW + 5 * MINUTE ? 16 : 0, nowMs));
  assert.ok(full.firstStartMs! >= NOW + 5 * MINUTE, "a full pool holds the first build of a tick too");
  assert.equal(full.finished, 6);
  // Five builds start on an empty queue, none has a worker yet, and pull requests come to wait: the lane that frees first counts
  // the four builds still in flight, so the sixth waits for one of them.
  const setup = await daemon({ readWorkerPlaces: () => ({ active: 0, reviewWorkers: 0, reviewRuns: 0, workerTasks: new Set() }) }, (nowMs) => queue(0, nowMs),
    { lanes: 5, onStart: (nowMs) => queue(16, nowMs) });
  assert.deepEqual([setup.most, setup.finished], [5, 6]);
  assert.ok(setup.besideAtStart.F! < BUDGET - LANES, "one of the four ends before the sixth starts");
  // Two fix rounds run beside four builds that still set up. A build that has no worker is added to the fix workers.
  const mixed = await daemon({ readWorkerPlaces: () => ({ active: 2, reviewWorkers: 0, reviewRuns: 0, workerTasks: new Set() }) }, (nowMs) => queue(0, nowMs),
    { lanes: 4, onStart: (nowMs) => queue(16, nowMs) });
  assert.deepEqual([mixed.most, mixed.finished], [4, 6]);
  assert.ok(mixed.besideAtStart.E! <= BUDGET - LANES - 3, "two fix rounds and one build leave the last free place");
  const empty = await daemon({}, (nowMs) => queue(0, nowMs));
  assert.deepEqual([empty.first.length, empty.finished], [6, 6], "with no review waiting the whole batch starts");
});

test("W1-T17943 criterion 3: with no count of the queue the hold ends after thirty minutes, and it never stops every build", () => {
  precedence.resetPrecedenceReadings();
  assert.equal(held({ active: 3 }, NOW, NOW), undefined, "a start with no count still lets builds in at once");
  assert.equal(held({ active: 4 }, NOW + 30 * MINUTE, NOW)?.control, "REVIEW");
  assert.equal(held({ active: 4 }, NOW + 30 * MINUTE + 1, NOW), undefined, "a sweep that never counts holds nothing for good");
  assert.equal(held({ active: 4 }, NOW), undefined, "a daemon with no sweep keeps no room");
  queue(16);
  assert.equal(held({ active: 4 }, NOW + 2 * MINUTE)?.control, "REVIEW");
  assert.equal(held({ active: 4 }, NOW + 2 * MINUTE + 1, NOW), undefined, "an old count is no evidence of a wait");
  for (const waiting of [1, 4, 16, 60]) { queue(waiting); assert.equal(held({ active: 0 }), undefined, `${waiting} waiting: a first build still starts`); }
});

test("W1-T17943 invariant: with no review waiting, or none that could use the place, builds start as before", () => {
  precedence.resetPrecedenceReadings();
  const unread = () => assert.fail("the workers are counted only when a review may want one");
  queue(0);
  assert.equal(precedence.reviewRoomHold("dispatch", NOW, MINUTE, NOW, unread), undefined);
  for (const [reason, keeps] of Object.entries(precedence.WIDTH_REASON_KEEPS_ROOM)) {
    queue(16, NOW, reason);
    assert.equal(held({ active: BUDGET })?.control, keeps ? "REVIEW" : undefined, reason);
  }
  for (const surface of ["intake", "retro", "auto-triage", "drained_queue_plan", "wipe-test"]) {
    assert.equal(precedence.reviewRoomHold(surface, NOW, MINUTE, NOW, unread), undefined, `${surface} is no build start`);
  }
  queue(16, NOW, "toString");
  assert.equal(held({ active: BUDGET })?.control, "REVIEW", "an unknown reason keeps room");
});

test("W1-T17943 one row marks each held spell, with the counts it was held on", () => {
  precedence.resetPrecedenceReadings();
  const rows: Record<string, unknown>[] = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  queue(2);
  for (let i = 0; i < 3; i++) held({ active: 7, reviewWorkers: 1, reviewRuns: 1, startingBuilds: 1 }, NOW, undefined, log);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { step: "sweep.budget_yield", lane: "build", surface: "dispatch", hold: "review-room", width_reason: "healthy-window",
    cadence_ms: MINUTE, waiting_heads: [100, 101], reviews_wanted: 3, other_workers: 7, reviews_running: 1, starting_builds: 1, host_worker_budget: BUDGET });
  held({ active: 0 }, NOW, undefined, log);
  held({ active: 7 }, NOW, undefined, log);
  assert.equal(rows.length, 2, "a new spell writes a new row");
});
