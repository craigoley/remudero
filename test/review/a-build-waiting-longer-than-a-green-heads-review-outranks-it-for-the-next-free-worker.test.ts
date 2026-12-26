/**
 * W1-T15291 — a build waiting longer than a green head's review outranks it for the next free worker.
 *
 * W1-T12712 held every NEW build lane and fix round while the review width sat at host-worker-budget and a green head
 * had waited longer than one cadence. On 2026-11-28 the heads waited for hours (fix rounds already running held the
 * budget), so no build started from 14:35Z. The next free worker now goes to the oldest waiter, a tie to the review.
 *
 * Build demand is the selector's own output: a candidate a tick or refill selection offered that REVIEW precedence or
 * the memory governor then held stamps it; a selection that offers none, and every task start, clears it.
 * The daemon cases run `runDaemon`; the sweep cases run `runSweepLightPass` with the production fix admission.
 * Nothing stands in for the precedence or for the daemon's stamp; a case that needs a stale stamp seeds one through
 * the same setter the daemon writes (`recordBuildDemandSince`).
 *
 * W1-T15456 (operator 2026-11-30 20:55Z: "slow builders to create more room for reviewers and fixers"): a waiting green
 * head now holds a build however long the build has waited. The cases that showed an older build passing a head now show
 * it held; the fix-side mirror (fix rounds and builds by wait) is unchanged.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";

import { resolveFleetControlHold, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { appendLedger } from "#src/lib/ledger.js";
import { loadPlan } from "#src/lib/plan.js";
import { DEFAULT_POLL_INTERVAL_MS } from "#src/lib/poll-interval.js";
import {
  PRECEDENCE_WIDTH_REASON, recordBuildDemandSince, reviewPrecedence, reviewPrecedenceHold, yieldingFixClaim, resetPrecedenceReadings,
} from "#src/lib/review-precedence.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, drainInFlightReviews, runSweepLightPass,
  type OpenPrView, type QueueGovernorResult, type SweepDeps,
} from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const CADENCE = DEFAULT_POLL_INTERVAL_MS;
const MINUTE = 60_000;
const at = (time: string): number => Date.parse(`2026-11-28T${time}Z`);
const iso = (ms: number): string => new Date(ms).toISOString();
/** Today's reading: the last dispatch claim, the two heads' wait, and the operator session's measurement. */
const BUILD_SINCE = at("14:35:53");
const HEADS_SINCE = at("16:39:35");
const NOW = at("18:01:00");
const HEADS = [21041, 20913];
const ONE_LANE = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };

type Row = Record<string, unknown>;
type Logged = { step: string; fields: Record<string, unknown> };

/** The newest width decision; `null` is a ledger with none. */
const widthRows = (reason: string | null): Row[] => reason === null ? [] : [{ step: "review.capacity", reason }];
const waitingRow = (prNumber: number, sinceMs: number, blocker = "awaiting-review"): Row => ({
  step: "sweep.disposed", pr_number: prNumber, blocker, blocker_since: iso(sinceMs), head_sha: `head-${prNumber}`,
});
const headView = (prNumber: number) => ({ prNumber, headSha: `head-${prNumber}`, checksState: "green" });

/** The sweep's reading at `nowMs`: the width reason and the green heads waiting for review since `sinceMs`. */
function recordReading(nowMs: number, sinceMs = HEADS_SINCE, width: string | null = PRECEDENCE_WIDTH_REASON,
  heads = HEADS): void {
  yieldingFixClaim("light", () => ({ admitted: true }), [...widthRows(width), ...heads.map((pr) => waitingRow(pr, sinceMs))],
    nowMs, undefined, heads.map(headView));
}

/** One NEW fix round for `prNumber`, whose pull request has waited since `sinceMs`, decided at `nowMs`. */
function fixRound(prNumber: number, sinceMs: number, nowMs: number, width: string | null = PRECEDENCE_WIDTH_REASON,
  answer: { admitted: true } | { admitted: false; reason: string } = { admitted: true }) {
  let consulted = 0;
  const claim = yieldingFixClaim("light", () => { consulted++; return answer; },
    [...widthRows(width), waitingRow(prNumber, sinceMs, "own-red")], nowMs, undefined, []);
  const grant = claim({ prNumber });
  return { grant, consulted, answer };
}

/** Ends any held spell and recorded build demand this process carries from an earlier test. */
function reset(): void {
  resetPrecedenceReadings();
  recordBuildDemandSince(undefined);
  yieldingFixClaim("light", () => ({ admitted: true }), [], NOW, undefined, [])({ prNumber: 1 });
  reviewPrecedenceHold("dispatch", NOW, CADENCE);
}

const memoryHeld = (tier: "container-short" | "host-short" = "container-short"): QueueGovernorResult => ({
  deferred: true, observedOpenCount: 6, wipLimit: 12, measuredBound: 0, tier: "draining",
  pressure: { tier, binding: tier === "container-short" ? "container" : "host", availableMib: 1_800, floorMib: 3_072 },
});

/**
 * The memory governor holding each lane's dispatch while `on()`: the tick-wide gate (the first read of a tick) admits,
 * and the per-dispatch gate (the second) holds, so the held tick samples its idle lane, as a held dispatch does.
 */
function memoryGovernor(on: () => boolean, tier: "container-short" | "host-short" = "container-short") {
  let reads = 0;
  return (): QueueGovernorResult | undefined => ++reads % 2 === 0 && on() ? memoryHeld(tier) : undefined;
}

function daemonFixture(t: TestContext, ids: string[], opts: {
  clock: { ms: number }; ticks: number; laneCount?: number; governed?: () => QueueGovernorResult | undefined;
  onSleep?: (sleeps: number) => void; runOne?: DaemonDeps["runOne"]; isOpenPr?: DaemonDeps["isOpenPr"];
  checkPause?: DaemonDeps["checkPause"]; wip?: { limit: number; openPrCount: () => number };
  adoptRunChildren?: DaemonDeps["adoptRunChildren"];
}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15291-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "tasks.yaml");
  writeFileSync(path, ids.map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const started: string[] = [];
  const finished: string[] = [];
  const rows: Logged[] = [];
  let sleeps = 0;
  const deps: DaemonDeps = {
    // The host's memory, heap and boot checkout never decide here; the fixture's clock replaces the pinned one.
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => finished.includes(id),
    runOne: opts.runOne ?? (async (id) => {
      started.push(id);
      finished.push(id);
      return { verdict: "merged", taskId: id, runId: `${id}-run`, merged: true, costUsd: 0 };
    }),
    sleep: async () => { sleeps++; opts.onSleep?.(sleeps); await flush(); },
    now: () => new Date(opts.clock.ms),
    checkStop: () => sleeps >= opts.ticks ? "fixture done" : undefined,
    workerAdmissionHold: () => undefined,
    ...(opts.adoptRunChildren ? { adoptRunChildren: opts.adoptRunChildren } : {}),
    ...(opts.governed ? { checkQueueGovernor: opts.governed } : {}),
    ...(opts.isOpenPr ? { isOpenPr: opts.isOpenPr } : {}),
    ...(opts.checkPause ? { checkPause: opts.checkPause } : {}),
    ...(opts.wip ? { openPrCount: opts.wip.openPrCount } : {}),
    log: (step, fields = {}) => rows.push({ step, fields }),
  };
  return {
    run: (max = 1) => runDaemon(loadPlan(path), deps, {
      pollIntervalMs: CADENCE, max, ...(opts.laneCount === undefined ? {} : { laneCount: opts.laneCount }),
      ...(opts.wip ? { wipLimit: opts.wip.limit } : {}),
    }),
    deps, started, finished, rows,
    yields: () => rows.filter((row) => row.step === "sweep.budget_yield"),
  };
}

/**
 * Today's day on one build lane: from the last claim at 14:35:53 the memory governor holds the build (as it did from
 * 14:20Z to 17:32Z) and the daemon ticks every 20 minutes; at 18:01 the memory hold has lifted and the sweep's newest
 * reading has the two heads waiting for review since 16:39:35 under host-worker-budget.
 */
function todaysDay(t: TestContext, opts: { buildFrom?: number; onSleep?: (clockMs: number) => void; runOne?: DaemonDeps["runOne"];
  headsSince?: number } = {}) {
  const clock = { ms: opts.buildFrom ?? BUILD_SINCE };
  let governed = true;
  const d = daemonFixture(t, ["W1-T15182"], {
    clock, ticks: 20, runOne: opts.runOne,
    governed: memoryGovernor(() => governed),
    onSleep: () => {
      clock.ms = Math.min(NOW, clock.ms + 20 * MINUTE);
      opts.onSleep?.(clock.ms);
      if (clock.ms === NOW) { governed = false; recordReading(NOW, opts.headsSince); }
    },
  });
  return { ...d, clock };
}

test("W1-T15456 criterion 1 (was W1-T15291 criterion 1): build demand stamped before every waiting green head is held by review precedence on dispatch and lane-refill", async (t) => {
  reset();
  recordReading(NOW);
  const logged: Logged[] = [];
  const log = (step: string, fields: Record<string, unknown> = {}) => logged.push({ step, fields });
  assert.equal(reviewPrecedence({
    waitingGreenHeads: HEADS.map((prNumber) => ({ prNumber, sinceMs: HEADS_SINCE })), cadenceMs: CADENCE, nowMs: NOW,
    widthReason: PRECEDENCE_WIDTH_REASON, buildWaitingSinceMs: BUILD_SINCE,
  }), "yield", "the heads go first though the build (about 205 minutes) has waited longer than they have (about 81)");
  for (const surface of ["dispatch", "lane-refill"]) {
    const hold = reviewPrecedenceHold(surface, NOW, CADENCE, log, BUILD_SINCE);
    assert.equal(hold?.control, "REVIEW", surface);
    assert.match(hold!.detail, /2 green head\(s\) wait for review .*\(#21041, #20913\)/, surface);
  }
  const spell = logged.filter((row) => row.step === "sweep.budget_yield");
  assert.equal(spell.length, 1, "one row opens the held spell");
  assert.equal(spell[0]!.fields.build_waiting_since, iso(BUILD_SINCE), "the row carries how long the build has waited");

  // End to end: the memory governor held the tick's offered build from 14:35:53, which stamped it; at 18:01 the heads
  // still wait, so the build stays held behind them.
  reset();
  const d = todaysDay(t);
  await d.run();
  assert.deepEqual(d.started, [], "the waiting reviews keep the freed slot");
  assert.equal(d.yields().length, 1, "one row for the held spell across ticks");
  assert.deepEqual(d.yields()[0]!.fields.waiting_heads, HEADS);
});

test("W1-T15291 criterion 2: a build whose demand was stamped after the oldest waiting head still yields, and a tie goes to the review", async (t) => {
  reset();
  const heads = HEADS.map((prNumber) => ({ prNumber, sinceMs: HEADS_SINCE }));
  const pure = { waitingGreenHeads: heads, cadenceMs: CADENCE, nowMs: NOW, widthReason: PRECEDENCE_WIDTH_REASON };
  assert.equal(reviewPrecedence({ ...pure, buildWaitingSinceMs: at("17:00:00") }), "yield", "the heads waited longer");
  assert.equal(reviewPrecedence({ ...pure, buildWaitingSinceMs: HEADS_SINCE }), "yield", "a tie goes to the review");
  // W1-T15456: an older build no longer passes the heads.
  assert.equal(reviewPrecedence({ ...pure, buildWaitingSinceMs: HEADS_SINCE - 1 }), "yield", "an older build still yields");
  assert.equal(reviewPrecedence({ ...pure, buildWaitingSinceMs: BUILD_SINCE }), "yield", "a much older build still yields");

  // The hold names the same heads as origin/main's, and one row opens the spell.
  recordReading(NOW);
  const before = reviewPrecedenceHold("dispatch", NOW, CADENCE);
  reset();
  recordReading(NOW);
  const logged: Logged[] = [];
  const log = (step: string, fields: Record<string, unknown> = {}) => logged.push({ step, fields });
  for (const buildSince of [at("17:00:00"), HEADS_SINCE]) {
    const hold = reviewPrecedenceHold("dispatch", NOW, CADENCE, log, buildSince);
    assert.equal(hold?.control, "REVIEW", iso(buildSince));
    assert.deepEqual(hold, before, "the same hold, naming the same heads");
    assert.match(hold!.detail, /2 green head\(s\) wait for review .*\(#21041, #20913\)/);
  }
  const spell = logged.filter((row) => row.step === "sweep.budget_yield");
  assert.equal(spell.length, 1, "one row for the held spell");
  assert.equal(spell[0]!.fields.lane, "build");
  assert.deepEqual(spell[0]!.fields.waiting_heads, HEADS);
  assert.equal(spell[0]!.fields.build_waiting_since, iso(at("17:00:00")), "the row carries when the build began waiting");

  // End to end: a daemon whose build demand is stamped at 17:00, after the heads, is still held at 18:01.
  reset();
  const d = todaysDay(t, { buildFrom: at("17:00:00") });
  await d.run();
  assert.deepEqual(d.started, [], "the build yields to the heads that waited longer");
  assert.equal(d.yields().length, 1, "one row for the held spell across ticks");
  assert.equal(d.yields()[0]!.fields.lane, "build");
  assert.deepEqual(d.yields()[0]!.fields.waiting_heads, HEADS);
});

function sweepFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15291-sweep-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { ms: NOW };
  const dispatched: number[] = [];
  const deps: SweepDeps = {
    ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-T15291", now: () => clock.ms,
    readActiveWorkerCount: () => 0,
    readFixPressure: () => ({ availableMib: 65_536, floorMib: 1_024 }),
    actionable: (d) => d === "post-review" || d === "blocked-fixable",
    arm: () => { assert.fail("nothing here arms"); },
    close: () => { assert.fail("nothing here closes"); },
    escalate: () => { assert.fail("nothing here escalates"); },
    dispatchFix: (pr) => { dispatched.push(pr.prNumber); },
    postReview: async () => {},
  };
  deps.log = (step, extra = {}) => appendLedger(deps.ledgerPath, { run_id: "SWEEP-T15291", task_id: "SWEEP", step, ...extra });
  const rows = () => readLedgerLines(deps.ledgerPath);
  const append = (row: Row) => appendLedger(deps.ledgerPath, { run_id: "SWEEP", task_id: "SWEEP", step: String(row.step), ...row });
  const pass = async (prs: OpenPrView[]) => {
    await runSweepLightPass(prs, deps, ONE_LANE);
    await drainInFlightReviews({ boundMs: 1_000 });
    await drainDetachedSweepActions();
  };
  return { deps, clock, dispatched, rows, append, pass };
}

function ownRed(prNumber: number): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha: `head-${prNumber}`,
    checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: iso(NOW), redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "assertion failed in this diff" }],
  };
}

test("W1-T15291 criterion 3: a new fix round yields to stamped build demand that began before its pull request waited", async (t) => {
  reset();
  recordBuildDemandSince(BUILD_SINCE);
  const younger = fixRound(21100, at("15:10:00"), NOW);
  assert.equal(younger.grant.admitted, false);
  assert.equal(younger.consulted, 0, "the claim is not consulted: no reservation is taken or touched");
  assert.match((younger.grant as { reason: string }).reason,
    /^review precedence: build demand has waited 205 min \(since 2026-11-28T14:35:53\.000Z\), longer than #21100 has waited \(since 2026-11-28T15:10:00\.000Z\)/);
  assert.match((younger.grant as { reason: string }).reason, /repair remains queued and will be re-derived next pass$/);
  // A fix round older than the stamp, or exactly as old, is the controller's own answer; so is any round with no stamp.
  for (const sinceMs of [at("11:38:00"), BUILD_SINCE]) {
    for (const answer of [{ admitted: true as const }, { admitted: false as const, reason: "live host capacity exhausted" }]) {
      const older = fixRound(21101, sinceMs, NOW, PRECEDENCE_WIDTH_REASON, answer);
      assert.equal(older.consulted, 1, iso(sinceMs));
      assert.equal(older.grant, answer, iso(sinceMs));
    }
  }
  recordBuildDemandSince(undefined);
  for (const answer of [{ admitted: true as const }, { admitted: false as const, reason: "live host capacity exhausted" }]) {
    const unstamped = fixRound(21100, at("15:10:00"), NOW, PRECEDENCE_WIDTH_REASON, answer);
    assert.equal(unstamped.consulted, 1, "no stamp: the claim is consulted, as on origin/main");
    assert.equal(unstamped.grant, answer);
  }
  recordBuildDemandSince(BUILD_SINCE);

  // End to end through the light pass: the round re-derives and starts once the build demand ends.
  reset();
  const f = sweepFixture(t);
  const red = ownRed(21100);
  f.append(widthRows(PRECEDENCE_WIDTH_REASON)[0]!);
  f.append(waitingRow(red.prNumber, at("15:10:00"), "own-red"));
  recordBuildDemandSince(BUILD_SINCE);
  await f.pass([red]);
  assert.deepEqual(f.dispatched, [], "the new fix round yields to the longer-waiting build");
  const disposed = f.rows().filter((row) => row.step === "sweep.disposed" && row.pr_number === red.prNumber).at(-1)!;
  assert.match(String(disposed.stand_down_reason), /^review precedence: build demand has waited/);
  recordBuildDemandSince(undefined);
  f.clock.ms += MINUTE;
  await f.pass([red]);
  assert.deepEqual(f.dispatched, [red.prNumber], "the repair was re-derived and starts on the next pass");
});

test("W1-T15291 criterion 4: a held tick selection stamps the build demand, later held ticks keep its start, and a task start clears it", async (t) => {
  // The first tick the memory governor holds stamps the demand; later held ticks keep that start, and both readers decide on it.
  reset();
  const mirror: Array<{ atMs: number; admitted: boolean; reason?: string }> = [];
  const askFixRound = (atMs: number) => {
    const round = fixRound(21100, at("15:10:00"), atMs);
    mirror.push({ atMs, admitted: round.consulted === 1, ...(round.grant.admitted ? {} : { reason: round.grant.reason }) });
  };
  let afterStart: boolean | undefined;
  const d = todaysDay(t, {
    onSleep: (clockMs) => { if (clockMs === at("17:15:53")) askFixRound(clockMs); },
    runOne: async (id) => {
      d.started.push(id);
      await flush(); // the pool notes the start once the worker's promise is in hand
      afterStart = fixRound(21100, at("15:10:00"), NOW).consulted === 1;
      recordReading(NOW);
      d.finished.push(id);
      return { verdict: "merged", taskId: id, runId: `${id}-run`, merged: true, costUsd: 0 };
    },
  });
  await d.run();
  assert.equal(mirror.length, 1);
  assert.equal(mirror[0]!.admitted, false, "at 17:15 the build demand recorded at 14:35:53 outranks a round waiting since 15:10");
  assert.match(mirror[0]!.reason!, /since 2026-11-28T14:35:53\.000Z/, "the recorded start, not a fresh one per tick");
  // W1-T15456: the heads hold the build however long it waited, so no task starts here; the start-clears case is
  // shown once nothing waits (recordReading with no heads), below.
  assert.deepEqual(d.started, [], "the waiting heads hold the build");
  assert.equal(afterStart, undefined);
  reset();
  const free = todaysDay(t, {
    headsSince: NOW, // the heads began waiting just now: inside one cadence, so nothing holds the build
    runOne: async (id) => {
      free.started.push(id);
      await flush(); // the pool notes the start once the worker's promise is in hand
      afterStart = fixRound(21100, at("15:10:00"), NOW).consulted === 1;
      free.finished.push(id);
      return { verdict: "merged", taskId: id, runId: `${id}-run`, merged: true, costUsd: 0 };
    },
  });
  await free.run();
  assert.deepEqual(free.started, ["W1-T15182"], "with no head waiting, the build starts");
  assert.equal(afterStart, true, "the task start cleared the build demand");
});

test("W1-T15291 criterion 4: a tick selection that offers no candidate clears the stamp", async (t) => {
  // The first tick's selection offers W1-T15193 and the memory governor holds it (stamp); it merges elsewhere, so the
  // next tick's selection offers nothing.
  reset();
  const clock = { ms: BUILD_SINCE };
  const seen: boolean[] = [];
  const e = daemonFixture(t, ["W1-T15193"], {
    clock, ticks: 2, governed: memoryGovernor(() => true),
    onSleep: (sleeps) => {
      clock.ms += 5 * MINUTE;
      seen.push(fixRound(21100, at("14:40:00"), clock.ms).consulted === 1);
      if (sleeps === 1) e.finished.push("W1-T15193"); // merged elsewhere: nothing is dispatchable on the next tick
    },
  });
  await e.run();
  assert.deepEqual(e.started, []);
  assert.deepEqual(seen, [false, true], "the held candidate outranks the round; once the selection offers none it does not");
});

for (const control of ["STOP", "PAUSE"] as const) {
  test(`W1-T15291 criterion 4: an empty selection clears the stamp before auto-triage admission sees ${control}`, async (t) => {
    reset();
    const clock = { ms: BUILD_SINCE };
    const fixWaitingSince = BUILD_SINCE + MINUTE;
    const detail = `operator ${control} during auto-triage`;
    let operatorHold: string | undefined;
    const dispatchCounts: number[] = [];
    const d = daemonFixture(t, ["W1-T15193"], {
      clock, ticks: 2, governed: memoryGovernor(() => true),
      onSleep: (sleeps) => {
        clock.ms += 5 * MINUTE;
        if (sleeps === 1) {
          const round = fixRound(21100, fixWaitingSince, clock.ms);
          assert.equal(round.consulted, 0, "the first selection's memory-held candidate stamped demand");
          d.finished.push("W1-T15193");
        }
      },
    });
    const fixtureStop = d.deps.checkStop!;
    d.deps.checkStop = () => (control === "STOP" ? operatorHold : undefined) ?? fixtureStop();
    d.deps.checkPause = () => control === "PAUSE" ? operatorHold : undefined;
    d.deps.workerAdmissionHold = () => resolveFleetControlHold(d.deps);
    d.deps.checkAutoTriage = ({ dispatchCount }) => {
      dispatchCounts.push(dispatchCount);
      if (dispatchCount > 0) return { fire: false, reason: "build queued" };
      operatorHold = detail;
      return { fire: true, feedbackId: "fb-t15291", reason: "idle" };
    };

    await d.run();

    assert.deepEqual(dispatchCounts, [1, 0], "the operator hold arrives after the only empty selection");
    assert.ok(d.rows.some((row) => row.step === "auto_triage.held" && row.fields.reason === `fleet ${control} hold: ${detail}`),
      "the auto-triage admission hold exited the tick");
    assert.deepEqual(d.started, []);
    assertOriginMainFixAdmission(fixWaitingSince, clock.ms, "the empty selection cleared demand before the tick exited");
  });
}

test("W1-T15291 criterion 4: a tick-wide memory hold leaves build demand as the last selection decided it", async (t) => {
  reset();
  const clock = { ms: BUILD_SINCE };
  const perLaneGovernor = memoryGovernor(() => true);
  const rounds: Array<ReturnType<typeof fixRound>> = [];
  let slept = 0;
  const d = daemonFixture(t, ["W1-T15193"], {
    clock, ticks: 3,
    governed: () => slept === 1 ? perLaneGovernor() : memoryHeld(),
    onSleep: (sleeps) => {
      slept = sleeps;
      clock.ms += 5 * MINUTE;
      const fixWaitingSince = BUILD_SINCE + (sleeps === 1 ? 1 : 6) * MINUTE;
      rounds.push(fixRound(21100, fixWaitingSince, clock.ms));
    },
  });
  await d.run();

  assert.deepEqual(d.started, []);
  assert.equal(d.rows.filter((row) => row.step === "daemon.queue_governor" && row.fields.held_by === "memory").length, 3);
  assert.deepEqual(rounds.map((round) => round.consulted), [1, 0, 0],
    "only the per-lane hold follows a selection, and the last tick-wide hold preserves its stamp");
  for (const { grant } of rounds.slice(1)) {
    assert.ok(!grant.admitted);
    assert.ok(grant.reason.includes(iso(BUILD_SINCE + 5 * MINUTE)), "the per-lane hold set the waiting start");
  }
});

/**
 * A queue whose only task has an open pull request (#21100, its own): the selector skips it and offers nothing, though
 * the idle tick's queued-minus-filtered estimate still counts it. Green heads wait under host-worker-budget on every
 * tick, so an offered candidate would be REVIEW-held and stamped; this one is not offered, so a fix round decided on
 * every tick, newer than the daemon itself, is the controller's own answer. A stale stamp clears on the empty selection.
 */
async function openPrOnlyQueue(t: TestContext, laneCount: number): Promise<void> {
  reset();
  recordBuildDemandSince(BUILD_SINCE);
  recordReading(NOW, NOW - 10 * MINUTE);
  const clock = { ms: NOW };
  const rounds: Array<ReturnType<typeof fixRound>> = [];
  const d = daemonFixture(t, ["W1-T15193"], {
    clock, ticks: 3, laneCount,
    isOpenPr: (id) => id === "W1-T15193" ? 21100 : undefined,
    onSleep: () => {
      clock.ms += 60 * MINUTE;
      for (const answer of [{ admitted: true as const }, { admitted: false as const, reason: "live host capacity exhausted" }]) {
        rounds.push(fixRound(21100, clock.ms - MINUTE, clock.ms, PRECEDENCE_WIDTH_REASON, answer));
      }
      recordReading(clock.ms, clock.ms - 10 * MINUTE); // the fix round's reading replaced the sweep's; restore the heads
    },
  });
  await d.run();
  assert.deepEqual(d.started, [], "nothing starts");
  assert.ok(d.rows.some((row) => row.step === "dispatch.skipped" && row.fields.reason === "open-pr"),
    "the selector skipped the task for its open pull request");
  assert.equal(rounds.length, 6);
  for (const round of rounds) {
    assert.equal(round.consulted, 1, "the claim is consulted, as on origin/main");
    assert.equal(round.grant, round.answer, "the fix admission is the controller's own answer");
  }
}

test("W1-T15291 criterion 4: a tick whose selection skips its only task for an open pull request stamps nothing and clears a stale stamp", async (t) => {
  await openPrOnlyQueue(t, 1);
});

/** An adopted child occupies the only lane; queued work beyond that lane budget was never offered. */
async function adoptedChildWithNoOfferedBuild(t: TestContext) {
  reset();
  recordReading(NOW);
  const clock = { ms: NOW };
  let finishAdopted!: (result: never) => void;
  const adoptedResult = new Promise<never>((resolve) => { finishAdopted = resolve; });
  const d = daemonFixture(t, ["W1-T15401"], {
    clock, ticks: 1, laneCount: 1,
    adoptRunChildren: () => [{
      started: true, runId: "adopted-W1-T15402", dir: "/not-read", pid: 1,
      taskId: "W1-T15402", settled: adoptedResult,
    }] as never,
    onSleep: () => finishAdopted({
      verdict: "merged", taskId: "W1-T15402", runId: "adopted-W1-T15402", merged: true, costUsd: 0,
    } as never),
  });
  await d.run();
  assert.deepEqual(d.started, [], "the adopted lane and the held child remain running without a new start");
  assert.equal(d.yields().length, 1, "the REVIEW hold still runs for the occupied dispatch set");
  return d;
}

test("W1-T15291 criterion 4: an adopted child plus work beyond lane budget leaves the selector's empty result unstamped", async (t) => {
  await adoptedChildWithNoOfferedBuild(t);
  assertOriginMainFixAdmission(NOW + MINUTE, NOW + 2 * MINUTE,
    "an adopted child is not a candidate the selector offered");
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — adopted children cannot turn an empty selection into fix precedence", async (t) => {
  await adoptedChildWithNoOfferedBuild(t);
  const round = fixRound(21100, NOW + MINUTE, NOW + 2 * MINUTE);
  assert.equal(round.consulted, 1, "fix admission consults the normal claim when selection offered no build");
  assert.equal(round.grant, round.answer, "the occupied child does not alter origin/main's admission");
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — an open-PR-only queue at three lanes leaves fix admission origin/main's", async (t) => {
  await openPrOnlyQueue(t, 3);
});

/**
 * Two lanes; W1-T15193 runs and the only queued task, W1-T15194, shares its file, so the partition serializes it behind
 * the running lane (`dispatch.serialized`). It is eligible but the selection does not offer it, so it is no build
 * demand: a stale stamp clears on the start, green heads begin waiting, and an hour into the lane a newer fix round is
 * the controller's own answer.
 */
async function fileOverlapBehindRunning(t: TestContext): Promise<void> {
  reset();
  recordBuildDemandSince(BUILD_SINCE);
  const ids = ["W1-T15193", "W1-T15194"];
  const clock = { ms: NOW };
  const releases = new Map<string, () => void>();
  const started: string[] = [];
  const rows: Logged[] = [];
  let cleaningUp = false;
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15291-overlap-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "tasks.yaml");
  writeFileSync(path, ids.map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/shared.ts]\n`).join(""));
  const d = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => cleaningUp,
    runOne: async (id) => {
      started.push(id);
      const result = { verdict: "merged" as const, taskId: id, runId: `${id}-run`, merged: true as const, costUsd: 0 };
      if (cleaningUp) return result;
      return new Promise((resolve) => releases.set(id, () => resolve(result)));
    },
    sleep: async () => { await flush(); },
    now: () => new Date(clock.ms),
    checkStop: () => cleaningUp ? "fixture done" : undefined,
    workerAdmissionHold: () => undefined,
    log: (step, fields = {}) => rows.push({ step, fields }),
  }, { pollIntervalMs: CADENCE, max: 1, laneCount: 2 });
  try {
    for (let i = 0; i < 30 && started.length < 1; i++) await flush();
    for (let i = 0; i < 10; i++) await flush();
    assert.deepEqual(started, ["W1-T15193"], "only the first task starts");
    const serialized = rows.find((row) => row.step === "dispatch.serialized")?.fields;
    assert.equal(serialized?.task, "W1-T15194", "the queued task is serialized behind the running lane");
    assert.equal(serialized?.blocked_by, "W1-T15193");
    recordReading(clock.ms, clock.ms - 10 * MINUTE);
    clock.ms += 60 * MINUTE;
    for (const answer of [{ admitted: true as const }, { admitted: false as const, reason: "live host capacity exhausted" }]) {
      const round = fixRound(21100, NOW + MINUTE, clock.ms, PRECEDENCE_WIDTH_REASON, answer);
      assert.equal(round.consulted, 1, "the claim is consulted, as on origin/main");
      assert.equal(round.grant, round.answer, "the overlap-blocked task is not demand the round yields to");
    }
  } finally {
    cleaningUp = true;
    for (const release of releases.values()) release();
    await d;
  }
}

test("W1-T15291 criterion 4: a queued task the running lane's files hold back is never offered, so it stamps nothing", async (t) => {
  await fileOverlapBehindRunning(t);
});

test("W1-T15291 criterion 4: the fix-side mirror reads the recorded start when it decides, not when its claim was built", () => {
  reset();
  recordBuildDemandSince(BUILD_SINCE);
  let consulted = 0;
  const claim = yieldingFixClaim("light", () => { consulted++; return { admitted: true as const }; },
    [...widthRows(PRECEDENCE_WIDTH_REASON), waitingRow(21100, at("15:10:00"), "own-red")], NOW, undefined, []);
  recordBuildDemandSince(undefined); // the demand ends while the pass awaits between building and calling the claim
  assert.deepEqual(claim({ prNumber: 21100 }), { admitted: true });
  assert.equal(consulted, 1);
  recordBuildDemandSince(BUILD_SINCE); // and demand that begins in between is read too
  const refused = claim({ prNumber: 21100 });
  assert.equal(refused.admitted, false);
  assert.match((refused as { reason: string }).reason, /since 2026-11-28T14:35:53\.000Z/);
  assert.equal(consulted, 1);
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — a task serialized behind a running lane leaves fix admission origin/main's", async (t) => {
  await fileOverlapBehindRunning(t);
});

test("W1-T15291 criterion 4: lane-change and idle-accounting samples never stamp: a started task beside an idle lane", async (t) => {
  reset();
  recordReading(NOW, NOW + MINUTE);
  let fixAdmission: ReturnType<typeof fixRound> | undefined;
  const d = daemonFixture(t, ["W1-T15193"], {
    clock: { ms: NOW }, ticks: 2, laneCount: 2,
    runOne: async (id) => {
      d.started.push(id);
      await flush(); // the start cleared the stamp; the post-admission idle-lane sample has run before this resumes
      fixAdmission = fixRound(21100, NOW + MINUTE, NOW + MINUTE);
      d.finished.push(id);
      return { verdict: "merged", taskId: id, runId: `${id}-run`, merged: true, costUsd: 0 };
    },
  });
  await d.run();
  assert.equal(d.started.length, 1);
  assert.equal(fixAdmission?.consulted, 1, "no sample beside the idle lane stamped demand that outranks a newer fix round");
  assert.equal(fixAdmission?.grant.admitted, true);
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — a freed lane the phase bound holds stamps nothing though work stays queued", async (t) => {
  // Two lanes, three tasks: the first batch starts two and the third stays queued. Green heads begin waiting; the first
  // lane frees and the phase bound holds its refill before any selection, so the third task is never offered and the
  // lane-change sample beside the idle lane stamps nothing: a fix round newer than the freed lane is origin/main's.
  reset();
  const ids = ["W1-T15193", "W1-T15194", "W1-T15195"];
  const clock = { ms: NOW };
  const releases = new Map<string, (result: { verdict: "merged"; taskId: string; runId: string; merged: true; costUsd: number }) => void>();
  const started: string[] = [];
  const rows: Logged[] = [];
  let cleaningUp = false;
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15291-batch-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "tasks.yaml");
  writeFileSync(path, ids.map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const d = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => id === ids[0] && cleaningUp,
    runOne: async (id) => {
      started.push(id);
      if (cleaningUp) return { verdict: "merged", taskId: id, runId: `${id}-run`, merged: true, costUsd: 0 };
      return new Promise((resolve) => releases.set(id, resolve));
    },
    sleep: async () => { await flush(); },
    now: () => new Date(clock.ms),
    checkStop: () => cleaningUp ? "fixture done" : undefined,
    workerAdmissionHold: () => undefined,
    log: (step, fields = {}) => rows.push({ step, fields }),
  }, { pollIntervalMs: CADENCE, max: 1, laneCount: 2 });
  const finish = (id: string) => releases.get(id)?.({ verdict: "merged", taskId: id, runId: `${id}-run`, merged: true, costUsd: 0 });
  try {
    for (let i = 0; i < 20 && started.length < 2; i++) await flush();
    assert.deepEqual(started, ids.slice(0, 2), "the first lane-capped batch starts while the third task stays queued");
    clock.ms += 60 * MINUTE;
    const laneFrees = clock.ms;
    recordReading(laneFrees, laneFrees - 10 * MINUTE);
    finish(ids[0]!);
    for (let i = 0; i < 30 && !rows.some((row) => row.step === "dispatch.lane_refill_held"); i++) await flush();
    assert.equal(rows.find((row) => row.step === "dispatch.lane_refill_held")?.fields.reason, "phase bound");
    assert.deepEqual(started, ids.slice(0, 2), "the third queued task is held beside the now-idle lane");

    clock.ms += 30 * MINUTE;
    assertOriginMainFixAdmission(laneFrees + MINUTE, clock.ms, "a task the phase bound kept from the selection is no demand");
  } finally {
    cleaningUp = true;
    for (const id of ids) finish(id);
    await d;
  }
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — only who starts next changes", async (t) => {
  // No stamp: every hold and fix admission is origin/main's.
  reset();
  for (const answer of [{ admitted: true as const }, { admitted: false as const, reason: "live host capacity exhausted" }]) {
    const round = fixRound(21100, at("15:10:00"), NOW, PRECEDENCE_WIDTH_REASON, answer);
    assert.equal(round.grant, answer);
  }
  recordReading(NOW);
  const held = reviewPrecedenceHold("dispatch", NOW, CADENCE, undefined, undefined);
  assert.equal(held?.control, "REVIEW", "with no build demand the heads hold the build as before");

  // A width reason that is no shortage of host workers, CPU or memory: nothing yields, whatever the build has waited.
  for (const width of ["backlog-not-sustained", "provider-headroom", "healthy-window", null]) {
    reset();
    recordBuildDemandSince(BUILD_SINCE);
    for (const answer of [{ admitted: true as const }, { admitted: false as const, reason: "live host capacity exhausted" }]) {
      const round = fixRound(21100, at("15:10:00"), NOW, width, answer);
      assert.equal(round.grant, answer, String(width));
    }
    recordReading(NOW, HEADS_SINCE, width);
    assert.equal(reviewPrecedenceHold("dispatch", NOW, CADENCE, undefined, BUILD_SINCE), undefined, String(width));
    assert.equal(reviewPrecedenceHold("dispatch", NOW, CADENCE, undefined, undefined), undefined, String(width));
  }
  // Other worker starts are never held.
  reset();
  recordReading(NOW);
  for (const surface of ["intake", "retro", "auto-triage", "wipe-test"]) {
    assert.equal(reviewPrecedenceHold(surface, NOW, CADENCE, undefined, at("17:00:00")), undefined, surface);
  }

  // The memory governor's container-short hold still holds a build the precedence no longer holds.
  reset();
  const clock = { ms: BUILD_SINCE };
  const d = daemonFixture(t, ["W1-T15182"], {
    clock, ticks: 4, governed: memoryGovernor(() => true, "container-short"),
    // W1-T15456: the heads begin waiting each tick (inside one cadence), so only the memory governor can hold the build.
    onSleep: () => { clock.ms = clock.ms < NOW ? NOW : clock.ms + MINUTE; recordReading(clock.ms, clock.ms); },
  });
  await d.run();
  assert.deepEqual(d.started, [], "the container-short hold still holds the build");
  assert.equal(d.yields().length, 0, "review precedence does not hold it");
  const governor = d.rows.filter((row) => row.step === "daemon.queue_governor" && row.fields.held_by === "memory");
  assert.ok(governor.length >= 3, `the memory hold is named on every tick (${governor.length})`);
  assert.equal(governor.at(-1)!.fields.pressure_tier, "container-short");

  // A running fix round is never stopped or re-dispatched, and a running build lane runs to its own end.
  reset();
  const kill = t.mock.method(process, "kill", () => { throw Error("the precedence must not signal anything"); });
  const f = sweepFixture(t);
  const [running, fresh] = [ownRed(21100), ownRed(21101)];
  let finishFix!: () => void;
  const fixRunning = new Promise<void>((resolve) => { finishFix = resolve; });
  let fixDone = false;
  f.deps.dispatchFix = (pr) => { f.dispatched.push(pr.prNumber); return fixRunning.then(() => { fixDone = true; }); };
  f.append(widthRows(PRECEDENCE_WIDTH_REASON)[0]!);
  await runSweepLightPass([running], f.deps, ONE_LANE);
  assert.deepEqual(f.dispatched, [running.prNumber]);
  const budgetBefore = f.rows().filter((row) => row.step === "sweep.fix_capacity").map((row) => row.host_worker_budget);
  recordBuildDemandSince(BUILD_SINCE);
  f.append(waitingRow(fresh.prNumber, at("15:10:00"), "own-red"));
  f.clock.ms += MINUTE;
  await runSweepLightPass([running, fresh], f.deps, ONE_LANE);
  assert.deepEqual(f.dispatched, [running.prNumber], "the new round yields; the running one is not dispatched again");
  assert.equal(fixDone, false, "the running round is still running");
  const budgetAfter = f.rows().filter((row) => row.step === "sweep.fix_capacity").map((row) => row.host_worker_budget);
  assert.ok(budgetBefore.length > 0, "the controller wrote its capacity row");
  assert.deepEqual(new Set(budgetAfter), new Set(budgetBefore), "the host worker budget value is unchanged");
  finishFix();
  await drainInFlightReviews({ boundMs: 1_000 });
  await drainDetachedSweepActions();
  assert.equal(fixDone, true, "the running round ran to its own end");

  reset();
  let aborted = false;
  const e = todaysDay(t, {
    headsSince: NOW, // W1-T15456: no head waits past one cadence when the build starts, so it starts
    runOne: async (id, ...rest) => {
      e.started.push(id);
      // While it runs, older heads arrive and a newer build demand is recorded: nothing reaches the running lane.
      recordReading(NOW, at("10:00:00"));
      recordBuildDemandSince(NOW);
      await flush();
      aborted = (rest as Array<{ signal?: AbortSignal }>).some((arg) => arg?.signal?.aborted === true);
      e.finished.push(id);
      return { verdict: "merged", taskId: id, runId: `${id}-run`, merged: true, costUsd: 0 };
    },
  });
  await e.run();
  assert.deepEqual(e.finished, ["W1-T15182"], "the running build ran to its own end");
  assert.equal(aborted, false);
  assert.equal(kill.mock.callCount(), 0);
});

/**
 * A real `runDaemon` whose lanes run until the test finishes them, with each task's file named, so a lane end or a
 * refill decides on live overlap. `max` is left open so the refill path decides each freed lane itself.
 */
function heldLanes(t: TestContext, tasks: ReadonlyArray<readonly [id: string, files: string, priority?: number, dependsOn?: string]>,
  laneCount: number, clock: { ms: number },
  wip?: { limit: number; openPrCount: () => number }, readLedgerLines?: DaemonDeps["readLedgerLines"]) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15291-lanes-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "tasks.yaml");
  writeFileSync(path, tasks.map(([id, files, priority, dependsOn]) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: [${dependsOn ?? ""}]\n  status: queued\n` +
    `  files: [${files.split(",").map((file) => `src/${file}.ts`).join(", ")}]\n${priority === undefined ? "" : `  priority: ${priority}\n`}`).join(""));
  const releases = new Map<string, () => void>();
  const started: string[] = [];
  const finished: string[] = [];
  const rows: Logged[] = [];
  let cleaningUp = false;
  const daemon = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => cleaningUp || finished.includes(id),
    runOne: async (id) => {
      started.push(id);
      const result = { verdict: "merged" as const, taskId: id, runId: `${id}-run`, merged: true as const, costUsd: 0 };
      if (cleaningUp) return result;
      return new Promise((resolve) => releases.set(id, () => { finished.push(id); resolve(result); }));
    },
    sleep: async () => { await flush(); },
    now: () => new Date(clock.ms),
    checkStop: () => cleaningUp ? "fixture done" : undefined,
    workerAdmissionHold: () => undefined,
    ...(wip ? { openPrCount: wip.openPrCount } : {}),
    ...(readLedgerLines ? { readLedgerLines } : {}),
    log: (step, fields = {}) => rows.push({ step, fields }),
  }, { pollIntervalMs: CADENCE, max: 10, laneCount, ...(wip ? { wipLimit: wip.limit } : {}) });
  const settle = async (until: () => boolean): Promise<void> => {
    for (let i = 0; i < 60 && !until(); i++) await flush();
    for (let i = 0; i < 10; i++) await flush();
  };
  const refillHeld = () => rows.filter((row) => row.step === "dispatch.lane_refill_held");
  return {
    started, rows, refillHeld, settle,
    /** Merged by another daemon: the next selection no longer offers it. */
    mergeElsewhere: (id: string) => { finished.push(id); },
    finish: async (id: string) => {
      const before = refillHeld().length + rows.filter((row) => row.step === "dispatch.lane_refilled").length;
      releases.get(id)!();
      await settle(() => refillHeld().length + rows.filter((row) => row.step === "dispatch.lane_refilled").length > before);
    },
    stop: async () => {
      cleaningUp = true;
      for (const release of releases.values()) release();
      await daemon;
    },
  };
}

test("W1-T15291 criterion 2: when the build still yields, the hold and its budget_yield row name exactly origin/main's waiting heads", () => {
  // Heads waiting since 16:00 (#21041) and 17:30 (#20913); the build demand began at 17:00, after the oldest head.
  const record = (): void => {
    yieldingFixClaim("light", () => ({ admitted: true }), [
      ...widthRows(PRECEDENCE_WIDTH_REASON), waitingRow(21041, at("16:00:00")), waitingRow(20913, at("17:30:00")),
    ], NOW, undefined, HEADS.map(headView));
  };
  reset();
  record();
  const mainRows: Logged[] = [];
  const onMain = reviewPrecedenceHold("dispatch", NOW, CADENCE, (step, fields = {}) => mainRows.push({ step, fields }));
  reset();
  record();
  const logged: Logged[] = [];
  const held = reviewPrecedenceHold("dispatch", NOW, CADENCE, (step, fields = {}) => logged.push({ step, fields }), at("17:00:00"));
  assert.equal(held?.control, "REVIEW", "the head waiting since 16:00 outranks the build that began at 17:00");
  assert.deepEqual(held, onMain, "the hold names exactly origin/main's waiting heads");
  assert.match(held!.detail, /^2 green head\(s\) wait for review longer than one cadence \(#21041, #20913\)/);
  const [spell] = logged.filter((row) => row.step === "sweep.budget_yield");
  const [mainSpell] = mainRows.filter((row) => row.step === "sweep.budget_yield");
  assert.deepEqual(spell!.fields.waiting_heads, [21041, 20913], "the row names both heads, as origin/main's does");
  assert.deepEqual(spell!.fields.waiting_heads, mainSpell!.fields.waiting_heads);
  assert.equal(spell!.fields.oldest_wait_ms, mainSpell!.fields.oldest_wait_ms);
});

/** origin/main's REVIEW hold reason for the two heads `recordReading` records. */
const MAIN_REVIEW_REASON = "review precedence hold: 2 green head(s) wait for review longer than one cadence (#21041, #20913)" +
  " and the review width is held by host-worker-budget";

test("W1-T15291 criterion 4: a refill REVIEW precedence holds after its selection offers a candidate stamps the build demand then", async (t) => {
  // Two lanes; A and C share a file, B has its own. A and B start, C waits behind A. A ends: the refill's selection
  // offers C (disjoint from every running lane), and REVIEW precedence, asked after it, holds the start: A's end is the
  // stamp, and a fix round newer than it yields.
  reset();
  const clock = { ms: at("12:00:00") };
  const d = heldLanes(t, [["W1-T15301", "a"], ["W1-T15302", "b"], ["W1-T15303", "a"]], 2, clock);
  try {
    await d.settle(() => d.started.length >= 2);
    assert.deepEqual(d.started, ["W1-T15301", "W1-T15302"]);
    clock.ms += 10 * MINUTE;
    const aEnds = clock.ms;
    recordReading(aEnds, aEnds - 10 * MINUTE); // two green heads have waited 10 minutes under host-worker-budget
    await d.finish("W1-T15301");
    assert.equal(d.refillHeld().at(-1)?.fields.reason, MAIN_REVIEW_REASON, "the freed lane is held with origin/main's reason");
    assert.equal(d.rows.filter((row) => row.step === "sweep.budget_yield").length, 1, "one row opens the held spell");
    assert.deepEqual(d.started, ["W1-T15301", "W1-T15302"], "C stays queued beside the idle lane");
    clock.ms += 30 * MINUTE;
    const newer = fixRound(21100, aEnds + 10 * MINUTE, clock.ms);
    assert.equal(newer.consulted, 0, "a fix round newer than the stamp yields to it");
    assert.match((newer.grant as { reason: string }).reason, new RegExp(`since ${iso(aEnds).replace(/\./g, "\\.")}\\)`),
      "the stamp is A's end, when the refill's selection offered C and REVIEW precedence held it");
  } finally {
    await d.stop();
  }
});

/**
 * Three lanes; D and E share a file. A, B, C start; A ends and D refills; B ends and E, held back by D, is not offered:
 * the refill's selection offers nothing. `stale` seeds a stamp standing when B ends; `review` has green heads waiting.
 */
async function noDisjointRefill(t: TestContext, opts: { stale?: boolean; review?: boolean }): Promise<{ bEnds: number; clock: { ms: number } }> {
  const clock = { ms: at("12:00:00") };
  const d = heldLanes(t, [["W1-T15311", "a"], ["W1-T15312", "b"], ["W1-T15313", "c"], ["W1-T15314", "d"], ["W1-T15315", "d"]], 3, clock);
  try {
    await d.settle(() => d.started.length >= 3);
    assert.deepEqual(d.started, ["W1-T15311", "W1-T15312", "W1-T15313"]);
    clock.ms += MINUTE;
    await d.finish("W1-T15311");
    assert.deepEqual(d.started.slice(3), ["W1-T15314"], "D refills the freed lane");
    clock.ms += MINUTE;
    const bEnds = clock.ms;
    if (opts.stale) recordBuildDemandSince(bEnds - 30 * MINUTE);
    if (opts.review) recordReading(bEnds, bEnds - 10 * MINUTE);
    await d.finish("W1-T15312");
    assert.equal(d.refillHeld().at(-1)?.fields.reason, opts.review ? MAIN_REVIEW_REASON : "no disjoint runnable task within the lane budget");
    assert.deepEqual(d.started.slice(3), ["W1-T15314"], "E, held back by D's file, does not start");
    clock.ms += 30 * MINUTE;
    return { bEnds, clock };
  } finally {
    await d.stop();
  }
}

test("W1-T15291 criterion 4: a refill whose selection offers no candidate clears the stamp", async (t) => {
  reset();
  const { bEnds, clock } = await noDisjointRefill(t, { stale: true });
  assertOriginMainFixAdmission(bEnds - 20 * MINUTE, clock.ms, "the stamp standing when B ended was cleared by its refill");
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — a refill with no disjoint runnable task leaves fix admission origin/main's", async (t) => {
  // The same lanes with green heads waiting when B ends: REVIEW precedence would hold an offered candidate, but E is not
  // offered, so nothing is stamped and the held reason is origin/main's.
  reset();
  const { bEnds, clock } = await noDisjointRefill(t, { review: true });
  assertOriginMainFixAdmission(bEnds + MINUTE, clock.ms, "a task that cannot dispatch is no demand the round yields to");
});

/** Both answers of a fix round newer than `sinceMs`, decided at `nowMs`, are the controller's own (origin/main's). */
function assertOriginMainFixAdmission(sinceMs: number, nowMs: number, why: string): void {
  for (const answer of [{ admitted: true as const }, { admitted: false as const, reason: "live host capacity exhausted" }]) {
    const round = fixRound(21100, sinceMs, nowMs, PRECEDENCE_WIDTH_REASON, answer);
    assert.equal(round.consulted, 1, "the claim is consulted, as on origin/main");
    assert.equal(round.grant, round.answer, why);
  }
}

test("W1-T15291 criterion 5: invariant:order-by-wait-only — a task merged since the tick is no demand once the refill no longer offers it", async (t) => {
  // Two lanes; A, B start and C waits for a lane. C merges elsewhere; green heads wait; A ends and the refill, reading
  // afresh, offers nothing: the tick's eligible set still names C, but the refill's own selection is what decides.
  reset();
  const clock = { ms: at("12:00:00") };
  const d = heldLanes(t, [["W1-T15321", "a"], ["W1-T15322", "b"], ["W1-T15323", "c"]], 2, clock);
  try {
    await d.settle(() => d.started.length >= 2);
    assert.deepEqual(d.started, ["W1-T15321", "W1-T15322"]);
    d.mergeElsewhere("W1-T15323");
    clock.ms += MINUTE;
    const aEnds = clock.ms;
    recordReading(aEnds, aEnds - 10 * MINUTE);
    await d.finish("W1-T15321");
    assert.equal(d.refillHeld().at(-1)?.fields.reason, MAIN_REVIEW_REASON);
    clock.ms += 30 * MINUTE;
    assertOriginMainFixAdmission(aEnds + MINUTE, clock.ms, "a merged task is no demand the round yields to");
  } finally {
    await d.stop();
  }
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — a task that ran this phase is no demand when its lane frees", async (t) => {
  // Two lanes, two tasks. A ends while the heads wait: the refill's selection offers nothing (A ran this phase, B runs),
  // so A itself, still in the tick's eligible set, is not work waiting beside the freed lane.
  reset();
  const clock = { ms: at("12:00:00") };
  const d = heldLanes(t, [["W1-T15331", "a"], ["W1-T15332", "b"]], 2, clock);
  try {
    await d.settle(() => d.started.length >= 2);
    clock.ms += 10 * MINUTE;
    const aEnds = clock.ms;
    recordReading(aEnds, aEnds - 10 * MINUTE);
    await d.finish("W1-T15331");
    assert.equal(d.refillHeld().at(-1)?.fields.reason, MAIN_REVIEW_REASON);
    clock.ms += 30 * MINUTE;
    assertOriginMainFixAdmission(aEnds + MINUTE, clock.ms, "the finished task is no demand the round yields to");
  } finally {
    await d.stop();
  }
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — a refill with no lane budget left leaves fix admission origin/main's", async (t) => {
  // Three lanes, WIP limit three. A, B, C start; A ends with its pull request open, so the WIP budget is two and the
  // refill's selection may fill no lane: D, though disjoint from every running lane, is never offered, so the heads'
  // REVIEW precedence stamps nothing. A newer fix round is origin/main's.
  reset();
  const clock = { ms: at("12:00:00") };
  let openPrs = 0;
  const d = heldLanes(t, [["W1-T15341", "a"], ["W1-T15342", "b"], ["W1-T15343", "c"], ["W1-T15344", "d"]], 3, clock,
    { limit: 3, openPrCount: () => openPrs });
  try {
    await d.settle(() => d.started.length >= 3);
    assert.deepEqual(d.started, ["W1-T15341", "W1-T15342", "W1-T15343"]);
    clock.ms += MINUTE;
    const aEnds = clock.ms;
    openPrs = 1;
    recordReading(aEnds, aEnds - 10 * MINUTE);
    await d.finish("W1-T15341");
    assert.equal(d.refillHeld().at(-1)?.fields.reason, MAIN_REVIEW_REASON);
    assert.deepEqual(d.started.length, 3, "D does not start");
    clock.ms += 30 * MINUTE;
    assertOriginMainFixAdmission(aEnds + MINUTE, clock.ms, "work past the lane budget is no demand the round yields to");
  } finally {
    await d.stop();
  }
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — a task deferred for a waiting higher-priority task is never offered, so it stamps nothing", async (t) => {
  // Two lanes. A (x) and B (b) run; W (x, y; priority 1) and C (y; priority 2) depend on B. B ends while green heads
  // wait: W waits for A's file and the refill defers C for W (dispatch.deferred_for_priority), so the selection offers
  // nothing and a newer fix round is origin/main's. Two measured 30-minute runs keep the reservation from releasing.
  reset();
  const clock = { ms: at("12:00:00") };
  const history = (): string[] => ["W1-T15354", "W1-T15359"].flatMap((taskId) => [
    JSON.stringify({ step: "run.start", run_id: `h-${taskId}`, task_id: taskId, ts: iso(at("09:00:00")) }),
    JSON.stringify({ step: "verdict", run_id: `h-${taskId}`, task_id: taskId, ts: iso(at("09:30:00")), verdict: "merged" }),
  ]);
  const d = heldLanes(t, [["W1-T15351", "x", 0], ["W1-T15352", "b", 0], ["W1-T15353", "x,y", 1, "W1-T15352"],
    ["W1-T15354", "y", 2, "W1-T15352"]], 2, clock, undefined, history);
  try {
    await d.settle(() => d.started.length >= 2);
    assert.deepEqual(d.started, ["W1-T15351", "W1-T15352"]);
    clock.ms += MINUTE;
    const bEnds = clock.ms;
    recordReading(bEnds, bEnds - 10 * MINUTE);
    await d.finish("W1-T15352");
    assert.ok(d.rows.some((row) => row.step === "dispatch.deferred_for_priority" && row.fields.task === "W1-T15354"),
      "C is deferred for the waiting W");
    assert.equal(d.refillHeld().at(-1)?.fields.reason, MAIN_REVIEW_REASON);
    assert.deepEqual(d.started, ["W1-T15351", "W1-T15352"]);
    clock.ms += 30 * MINUTE;
    assertOriginMainFixAdmission(bEnds + MINUTE, clock.ms, "a deferred task is no demand the round yields to");
  } finally {
    await d.stop();
  }
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — a candidate the queue governor holds for WIP (not memory) stamps nothing", async (t) => {
  // The tick's selection offers W1-T15193 and the per-dispatch queue governor holds it by its WIP bound (held_by wip):
  // a hold other than REVIEW precedence or the memory governor leaves the stamp unset.
  reset();
  const clock = { ms: NOW };
  let reads = 0;
  const wipHeld: QueueGovernorResult = { deferred: true, observedOpenCount: 12, wipLimit: 12, measuredBound: 12, tier: "growing" };
  const d = daemonFixture(t, ["W1-T15193"], {
    clock, ticks: 3, governed: () => ++reads % 2 === 0 ? wipHeld : undefined,
    onSleep: () => { clock.ms += 5 * MINUTE; },
  });
  await d.run();
  assert.deepEqual(d.started, []);
  const held = d.rows.filter((row) => row.step === "daemon.queue_governor");
  assert.ok(held.length >= 2 && held.every((row) => row.fields.held_by === "wip"), `the WIP bound held every tick (${held.length})`);
  assertOriginMainFixAdmission(NOW + MINUTE, clock.ms, "a WIP-held candidate is no demand the round yields to");
});

test("W1-T15291 criterion 5: invariant:order-by-wait-only — a tick past its WIP budget offers nothing, so it stamps nothing and clears a stale stamp", async (t) => {
  // Two lanes, WIP limit two, two pull requests open: the tick's lane budget is zero, so its selection offers nothing
  // though W1-T15193 stays eligible. Green heads wait on every tick; a stale stamp clears and none is written.
  reset();
  recordBuildDemandSince(BUILD_SINCE);
  recordReading(NOW, NOW - 10 * MINUTE);
  const clock = { ms: NOW };
  const d = daemonFixture(t, ["W1-T15193"], {
    clock, ticks: 3, laneCount: 2, wip: { limit: 2, openPrCount: () => 2 },
    onSleep: () => { clock.ms += 5 * MINUTE; recordReading(clock.ms, clock.ms - 10 * MINUTE); },
  });
  await d.run();
  assert.deepEqual(d.started, []);
  assert.ok(d.rows.some((row) => row.step === "dispatch.wip_deferred"), "the WIP budget held the tick's lanes");
  assertOriginMainFixAdmission(NOW + MINUTE, clock.ms, "work past the WIP budget is no demand the round yields to");
});

test("W1-T15291 criterion 4: pause samples never stamp or clear the build demand", async (t) => {
  // Tick 1: the memory governor holds the offered build (stamp at 14:35:53). Ticks 2-4 are paused: each writes its
  // pause sample, and the stamp stands, so a fix round newer than it still yields to it.
  reset();
  const clock = { ms: BUILD_SINCE };
  let sleeps = 0;
  const d = daemonFixture(t, ["W1-T15193"], {
    clock, ticks: 4, governed: memoryGovernor(() => true),
    checkPause: () => sleeps >= 1 ? "operator pause" : undefined,
    onSleep: (n) => { sleeps = n; clock.ms += 5 * MINUTE; },
  });
  await d.run();
  assert.deepEqual(d.started, []);
  assert.ok(d.rows.filter((row) => row.step === "daemon.pause").length >= 2, "the paused ticks wrote their pause rows");
  const round = fixRound(21100, BUILD_SINCE + MINUTE, clock.ms);
  assert.equal(round.consulted, 0, "the stamp survived the pause samples");
  assert.match((round.grant as { reason: string }).reason, /since 2026-11-28T14:35:53\.000Z/);

  // Paused from its first tick with green heads waiting: the pause samples stamp nothing.
  reset();
  recordReading(NOW, NOW - 10 * MINUTE);
  const paused = { ms: NOW };
  const e = daemonFixture(t, ["W1-T15193"], {
    clock: paused, ticks: 3, checkPause: () => "operator pause", onSleep: () => { paused.ms += 5 * MINUTE; },
  });
  await e.run();
  assert.deepEqual(e.started, []);
  assertOriginMainFixAdmission(NOW + MINUTE, paused.ms, "a paused daemon has no demand the round yields to");
});

test("W1-T15456 criterion 2: fix rounds and builds still take turns by wait, and a build is held only by a head past one cadence under host-worker-budget", () => {
  reset();
  recordBuildDemandSince(BUILD_SINCE);
  const younger = fixRound(21100, at("15:10:00"), NOW);
  assert.equal(younger.grant.admitted, false, "a fix round newer than the build demand still yields to it");
  assert.match((younger.grant as { reason: string }).reason, /^review precedence: build demand has waited 205 min/);
  const older = fixRound(21101, at("11:38:00"), NOW);
  assert.equal(older.consulted, 1, "a fix round older than the build demand is the controller's own answer");
  const heads = HEADS.map((prNumber) => ({ prNumber, sinceMs: NOW - CADENCE / 2 }));
  assert.equal(reviewPrecedence({ waitingGreenHeads: heads, cadenceMs: CADENCE, nowMs: NOW, widthReason: PRECEDENCE_WIDTH_REASON,
    buildWaitingSinceMs: BUILD_SINCE }), "proceed", "a head inside one cadence holds no build");
  for (const width of ["backlog-not-sustained", "provider-headroom", null]) {
    recordReading(NOW, HEADS_SINCE, width);
    assert.equal(reviewPrecedenceHold("dispatch", NOW, CADENCE, undefined, BUILD_SINCE), undefined, String(width));
  }
  recordReading(NOW);
  assert.equal(reviewPrecedenceHold("dispatch", NOW + 2 * CADENCE + 1, CADENCE, undefined, BUILD_SINCE), undefined,
    "a reading older than two cadences holds nothing");
  assert.equal(reviewPrecedenceHold("dispatch", NOW, CADENCE, undefined, BUILD_SINCE)?.control, "REVIEW", "positive control");
  recordBuildDemandSince(undefined);
});
