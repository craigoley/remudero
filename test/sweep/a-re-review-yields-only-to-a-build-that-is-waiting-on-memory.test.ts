/**
 * W1-T17054 — while host memory is short, a head that already has a verdict and needs a fresh review gives way only to a
 * runnable build that host memory itself is holding, and only when that build has waited longer.
 *
 * Both claimants are the production ones. The build is held by a real runDaemon whose lane governor reads a short host;
 * nothing here tells the sweep that a build waits. The review is a passed head whose verdict runSweep's reviewer-code
 * requeue withdrew, through the real postReviewPending with GitHub a PATH-shim `gh`. Both run on one clock.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { reviewerCodeAdvanceFor } from "#src/cli/commands/sweep.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { GhPaceFloorStandDownError } from "#src/lib/github-transport.js";
import {
  HOST_MEMORY_SHARED_STEP, laneTarget, publishSharedHostMemory, setSharedHostMemoryReader, SHARED_HOST_MEMORY_STALE_MS,
  type LaneGovernorPorts, type LaneMemoryReading,
} from "#src/lib/lane-governor.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlan } from "#src/lib/plan.js";
import { selectRuntimeReviewWidth, type ReviewCapacityPolicy } from "#src/lib/review-capacity.js";
import { judgeReview } from "#src/lib/review.js";
import type { RunResult } from "#src/lib/run-result.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, fleetWithheldStageMs, RE_REVIEW_HELD_FOR_BUILD_REASON, REVIEW_REQUEUED_STEP, runSweep,
  runSweepLightPass, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { spentRepairTurn } from "#test/helpers/spent-repair-turn.js";

type Row = Record<string, unknown>;
const OWNER = "craigoley";
const REPO = "remudero";
const CODE = "c".repeat(40);
const MAIN = "e".repeat(40);
const DAEMON = "DAEMON-1797353497220";
const MINUTE_MS = 60_000;
const POLICY = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 3, reviewLaneMin: 1, reviewLaneMax: 4 };
const BOUNDS = { minWidth: 1, baseWidth: 3, maxWidth: 4 };
const CALM = { cpuPsiSomeAvg10Pct: 0, cpuPsiFullAvg10Pct: 0, memoryPsiSomeAvg10Pct: 0 };
const RESERVE_MIB = 2_048;
/** Under the host reserve, so the host arm admits no build, with enough left that the review width is uncut. */
const SHORT_MIB = 1_938;
/** Room for one build (its typical peak and unreserved tail) and not for a build and a review. */
const ONE_BUILD_MIB = RESERVE_MIB + 2_313 + 400;
const ROOMY_MIB = 30_000;

const gh = ghShim([{ when: "/statuses?", stdout: "[[]]\n" }, { when: "statuses/", stdout: "{}\n" }], { kind: "t17054-gh" });
process.env.PATH = `${gh.dir}:${process.env.PATH}`;

function reading(hostBaseAvailableMib: number, extra: Partial<LaneMemoryReading> = {}): LaneMemoryReading {
  return {
    containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false, containerBasis: "unbounded",
    hostBaseAvailableMib, hostReserveMib: RESERVE_MIB, perLaneMib: 2_313, perLaneTypicalMib: 843, containerPressed: false, highEvents: 10,
    ...extra,
  };
}

const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await nextTurn(); };
async function until(predicate: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

/** An enforcing fleet daemon polling once a minute from `startMs`. Short of host memory it starts task A, and from its
 *  next poll on the lane governor's host arm refuses every other runnable task. */
async function buildLane(t: TestContext, startMs: number, tasks: readonly string[] = ["A", "B"], over: Partial<DaemonDeps> = {},
  starts: readonly string[] = ["A"]) {
  const dir = makeTempDir("t17054-daemon");
  const planFile = join(dir, "tasks.yaml");
  writeFileSync(planFile, tasks.map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const host = { ms: startMs, memory: reading(SHORT_MIB), wipLimit: 8, pause: undefined as string | undefined, stop: undefined as string | undefined };
  const steps: Row[] = [];
  const started: string[] = [];
  const merged = new Set<string>();
  const finish = new Map<string, () => void>();
  const sleepers: Array<() => void> = [];
  const read = (): LaneMemoryReading => host.memory;
  const laneGovernor: LaneGovernorPorts = {
    mode: () => "enforce", cpuCount: () => 8,
    read: () => { publishSharedHostMemory(host.memory, host.ms); return host.memory; },
  };
  setSharedHostMemoryReader(read);
  const run = runDaemon(loadPlan(planFile), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id: string) => merged.has(id),
    refreshMergedAsync: async () => (id: string) => merged.has(id),
    log: (step: string, extra?: Row) => { steps.push({ step, ...extra }); },
    runOne: (id: string) => new Promise<RunResult>((resolve) => {
      started.push(id);
      finish.set(id, () => {
        merged.add(id);
        resolve({ taskId: id, merged: true, verdict: "merged", costUsd: 0, prUrl: `https://x/${id}` } as unknown as RunResult);
      });
    }),
    sleep: () => new Promise<void>((resolve) => { sleepers.push(resolve); }),
    now: () => new Date(host.ms),
    checkFreshness: () => ({ stale: false }),
    checkStop: () => host.stop,
    checkPause: () => host.pause,
    readQueueAdmission: () => ({ wipLimit: host.wipLimit, observedOpenCount: 0 }),
    laneGovernor, ...over,
  } as unknown as DaemonDeps, { laneCount: 3, pollIntervalMs: MINUTE_MS });
  const poll = async (): Promise<void> => {
    host.ms += MINUTE_MS;
    for (const wake of sleepers.splice(0)) wake();
    await settle();
  };
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    host.stop = "test over";
    let ended = false;
    void run.finally(() => { ended = true; });
    for (let i = 0; i < 2_000 && !ended; i++) {
      for (const [id, done] of finish) { finish.delete(id); done(); }
      await poll();
    }
    assert.equal(ended, true, "the daemon stopped");
    await run;
    setSharedHostMemoryReader(undefined);
    publishSharedHostMemory({ unread: "test over" }, host.ms);
  };
  t.after(stop);
  await settle();
  assert.deepEqual(started, starts, "short of memory, at most one build runs");
  return {
    host, steps, started, poll, stop,
    finish: (id: string) => { const done = finish.get(id)!; finish.delete(id); done(); },
    /** Polls until the daemon's clock reads `ms`. */
    runTo: async (ms: number) => { while (host.ms < ms) await poll(); },
    targets: () => steps.filter((row) => row.step === "dispatch.lane_target"),
  };
}

let nextPr = 95_400;

/** A failed head, judged ninety minutes before `base`, whose verdict the sweep's own reviewer-code requeue withdrew at `base`. */
function failedHead() {
  const prNumber = nextPr++;
  const prUrl = `https://github.com/${OWNER}/${REPO}/pull/${prNumber}`;
  const taskId = `W1-T${prNumber}`;
  const headSha = String(prNumber).padEnd(40, "a");
  const reviewInputDigest = `v2:t17054-${prNumber}`;
  const root = makeTempDir("t17054");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const base = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  gh.addRoute({ when: `commits/${headSha}/status`, stdout: JSON.stringify({ sha: headSha, statuses: [
    { context: "remudero-review", state: "failure", description: "remudero-review: FAIL" }] }) + "\n" });
  gh.addRoute({ when: `pulls/${prNumber}`, stdout: JSON.stringify({ state: "open", merged: false, head: { sha: headSha } }) + "\n" });
  const judged = judgeReview([{ claim: "the change works", proof: "grep: t17054 in src/x.ts" }], {
    diff: "diff --git a/src/x.ts b/src/x.ts\n+t17054\n", report: "the change works.", headCheckoutDir: "/head", execProof: () => "pass" });
  const write = (row: Row & { run_id: string; step: string }) => withLiveWritesAllowed(() => appendLedger(ledgerPath, {
    task_id: taskId, pr_url: prUrl, head_sha: headSha, review_input_digest: reviewInputDigest, ...row }));
  const firstRun = `review-PR${prNumber}-1`;
  const verdictAt = base - 90 * MINUTE_MS;
  write({ ts: iso(verdictAt - 5 * MINUTE_MS), run_id: firstRun, step: "review.pending_posted", owner_pid: process.pid,
    owner_started_at: iso(verdictAt - 5 * MINUTE_MS), head_hold: true });
  write({ ts: iso(verdictAt), run_id: firstRun, step: "review.posted", state: "failure", reviewer_code_sha: CODE, reviewer_outcome: "failure",
    decision_verdict: { ...judged, state: "failure" } });
  write(spentRepairTurn({ ts: iso(verdictAt), run_id: firstRun, task_id: taskId, head_sha: headSha }, prNumber));
  const view: OpenPrView = {
    prNumber, prUrl, taskId, headSha, reviewInputDigest, reviewState: "failure", reviewedHeadSha: headSha, checksState: "green",
    reviewVerdictPostedAt: iso(verdictAt), unmetCriteria: [{ claim: "the change works", proof: "grep: t in src/x.ts", met: false, reason: "not shown", proof_exec: "executed_fail" }], priorStrikes: 0, autoMergeArmed: true,
    headRefName: `run-${taskId}-1797356075613`, createdAt: iso(base - 200 * MINUTE_MS), lastActivityAt: iso(verdictAt),
  };
  const started: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: DAEMON,
    log: (step, extra) => { withLiveWritesAllowed(() => appendLedger(ledgerPath, { run_id: DAEMON, task_id: "SWEEP", step, ...extra })); },
    reviewerCodeAdvance: reviewerCodeAdvanceFor({ owner: OWNER, repo: REPO, ledgerPath, runId: DAEMON }, async () =>
      ({ status: "stale", codeSha: MAIN, originMainSha: MAIN, advance: "material", changedPaths: ["src/lib/review.ts"] }) as never),
    readActiveWorkerCount: () => 0,
    selectAdaptiveReviewWidth: ({ queueDepth, nowMs, ledgerLines, memoryPass }) => selectRuntimeReviewWidth({
      root, queueDepth, activeWorkers: 0, nowMs, ledgerLines, policy: POLICY.reviewCapacity, ...BOUNDS, log: () => {}, cpuWeightShare: 1,
      readHostObservation: () => ({ memAvailableMib: ROOMY_MIB, ...CALM }), ...(memoryPass === undefined ? {} : { memoryPass }),
    }),
    arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: (pr) => { started.push(pr.prNumber); },
  };
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step) as Row[];
  const full = (views: OpenPrView[], nowMs: number, over: Partial<SweepDeps> = {}) => withLiveWritesAllowed(() =>
    runSweep(views, { ...deps, now: () => nowMs, repairAdmissionSurface: "full", ...over }, POLICY));
  const light = (views: OpenPrView[], nowMs: number, over: Partial<SweepDeps> = {}) => withLiveWritesAllowed(() =>
    runSweepLightPass(views, { ...deps, now: () => nowMs, ...over }, POLICY));
  return {
    prNumber, prUrl, taskId, headSha, root, base, iso, view, deps, started, rows, write, full, light,
    /** The light pass that writes the requeue at `base` without admitting the head, so it posts no pending. */
    withdraw: async (): Promise<void> => {
      await light([view], base);
      assert.deepEqual(started, []);
      assert.deepEqual(rows(REVIEW_REQUEUED_STEP).map((row) => [row.reason, row.ts]), [["reviewer-code-advanced", iso(base)]]);
      assert.equal(rows("review.pending_posted").length, 1, "only the first review's own claim");
    },
    /** The full pass that writes the requeue at `base` and admits it, so posts its pending (W1-T17049), and whose review
     *  then stands down on the gh budget floor before it starts. */
    requeue: async (): Promise<OpenPrView> => {
      await full([view], base, {
        postReview: () => { throw new GhPaceFloorStandDownError({ resource: "core", remaining: 20, limit: 5000 }); },
      });
      assert.deepEqual(started, []);
      assert.deepEqual(rows(REVIEW_REQUEUED_STEP).map((row) => [row.reason, row.ts]), [["reviewer-code-advanced", iso(base)]]);
      const claim = rows("review.pending_posted").at(-1)!;
      assert.equal(claim.run_id, DAEMON);
      assert.match(String(rows("sweep.disposed").at(-1)?.stand_down_reason), /gh budget at or below the stand-down floor/,
        "the admitted review stood down after its pending was posted");
      return { ...view, reviewState: "pending", unmetCriteria: [], reviewPendingSince: String(claim.ts), reviewVerdictPostedAt: String(claim.ts),
        reviewPendingOwnerRunId: DAEMON, reviewPendingStatusRunId: DAEMON };
    },
    /** The newest pass's audit row, and the newest disposition of this head. */
    shared: () => rows(HOST_MEMORY_SHARED_STEP).at(-1)!,
    disposed: () => rows("sweep.disposed").filter((row) => row.pr_number === prNumber).at(-1),
  };
}

/** A head no review has judged yet. */
function unjudged(f: ReturnType<typeof failedHead>, createdMsAgo: number): OpenPrView {
  const prNumber = nextPr++;
  return { prNumber, prUrl: `https://github.com/${OWNER}/${REPO}/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha: String(prNumber).padEnd(40, "b"),
    reviewInputDigest: `v2:first-${prNumber}`, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    createdAt: f.iso(f.base - createdMsAgo), lastActivityAt: f.iso(f.base - createdMsAgo) };
}

test("W1-T17054 criterion 1: short of memory with no runnable build, the light pass admits a withdrawn head to a free slot", async (t) => {
  const f = failedHead();
  const pending = await f.requeue();
  const lane = await buildLane(t, f.base - 20 * MINUTE_MS, ["A"]);
  await lane.runTo(f.base + 6 * MINUTE_MS);
  assert.equal(lane.targets().at(-1)?.binding, "host", "host memory bounds the lanes");
  await f.light([pending], lane.host.ms);
  assert.deepEqual(f.started, [f.prNumber], JSON.stringify(f.disposed()));
  assert.equal(f.shared().short, true, "the pass read a short snapshot");
  assert.notEqual(f.shared().yielded, "re-review");
  assert.equal(f.shared().withheld_prs, undefined, "and withheld nothing");
});

test("W1-T17054 criterion 1: short of memory with no runnable build, the full pass admits a withdrawn head to a free slot", async (t) => {
  const f = failedHead();
  const lane = await buildLane(t, f.base - 20 * MINUTE_MS, ["A"]);
  await lane.runTo(f.base);
  await f.full([f.view], f.base);
  assert.equal(f.rows(REVIEW_REQUEUED_STEP).length, 1, "the pass withdrew the verdict");
  assert.deepEqual(f.started, [f.prNumber], JSON.stringify(f.disposed()));
  assert.equal(f.shared().short, true);
  assert.equal(f.shared().withheld_prs, undefined);
});

test("W1-T17054 criterion 1: short of memory with no runnable build, a freed lane's refill admits a withdrawn head", async (t) => {
  const f = failedHead();
  const pending = await f.requeue();
  const first = unjudged(f, 900 * MINUTE_MS);
  const lane = await buildLane(t, f.base - 20 * MINUTE_MS, ["A"]);
  await lane.runTo(f.base + 6 * MINUTE_MS);
  let finishFirst!: () => void;
  const firstReview = new Promise<void>((resolve) => { finishFirst = resolve; });
  await withLiveWritesAllowed(async () => {
    await f.light([first, pending], lane.host.ms, {
      selectAdaptiveReviewWidth: () => 1,
      postReview: async (pr) => { f.started.push(pr.prNumber); if (pr.prNumber === first.prNumber) await firstReview; },
      readOpenPrsForRefill: async () => [first, pending],
    });
    assert.deepEqual(f.started, [first.prNumber], "one slot: the older first review takes it");
    finishFirst();
    await until(() => f.started.length > 1, "the freed lane admitted nothing");
    await drainInFlightReviews({ boundMs: 2_000 });
  });
  assert.deepEqual(f.started, [first.prNumber, f.prNumber]);
});

// Each hold below begins with a build that host memory holds and that has waited longer than the head, so the first pass
// holds the head (criterion 2); then the lane is held by something else, or the build starts, and the head goes.
type Lane = Awaited<ReturnType<typeof buildLane>>;
const ENDS: ReadonlyArray<[string, (lane: Lane) => Promise<void>]> = [
  ["an operator pause holds the lane", async (lane) => { lane.host.pause = "operator: hold"; await lane.poll(); }],
  ["the WIP limit holds the lane too", async (lane) => { lane.host.wipLimit = 1; await lane.poll(); }],
  ["the container refuses the build too", async (lane) => {
    lane.host.memory = reading(SHORT_MIB, { containerBaseMib: 9_000, containerOnsetMib: 9_100, containerArmCounts: true });
    await lane.poll();
    assert.equal(lane.targets().at(-1)?.binding, "host", "the host arm is still the tighter of the two");
  }],
  ["the container is the tighter bound", async (lane) => {
    lane.host.memory = reading(SHORT_MIB, { containerBaseMib: 9_000, containerOnsetMib: 8_000, containerArmCounts: true });
    await lane.poll();
    assert.equal(lane.targets().at(-1)?.binding, "container");
  }],
  ["the waiting build starts", async (lane) => {
    lane.finish("A");
    await settle();
    await lane.poll();
    assert.deepEqual(lane.started, ["A", "B"]);
  }],
  ["the loop has not read its lanes for longer than a snapshot lives", async (lane) => {
    lane.host.ms += SHARED_HOST_MEMORY_STALE_MS + MINUTE_MS;
  }],
];
for (const [cause, change] of ENDS) {
  test(`W1-T17054 criterion 1: a head held for a build is admitted once ${cause}`, async (t) => {
    const f = failedHead();
    const pending = await f.requeue();
    const lane = await buildLane(t, f.base - 20 * MINUTE_MS);
    await lane.runTo(f.base + 2 * MINUTE_MS);
    await f.light([pending], lane.host.ms);
    assert.deepEqual(f.started, [], "a build that has waited longer goes first");
    assert.deepEqual(f.shared().withheld_prs, [f.prNumber]);
    await change(lane);
    await f.light([pending], lane.host.ms);
    assert.deepEqual(f.started, [f.prNumber], JSON.stringify(f.disposed()));
    assert.equal(f.shared().short, true, "memory is still short");
  });
}

test("W1-T17054 criterion 1: a head held for a build is admitted once the daemon cannot read whether a build could start", async (t) => {
  for (const unread of ["openPrCount", "isIndependentFailureBlocked"] as const) {
    const f = failedHead();
    const pending = await f.requeue();
    let board = true;
    const read = (): never => { throw new Error(`${unread} unread`); };
    const lane = await buildLane(t, f.base - 20 * MINUTE_MS, ["A", "B"], unread === "openPrCount"
      ? { openPrCount: () => board ? 0 : read() } : { isIndependentFailureBlocked: () => board ? false : read() });
    await lane.runTo(f.base + 2 * MINUTE_MS);
    await f.light([pending], lane.host.ms);
    assert.deepEqual(f.started, [], "the build that has waited longer goes first");
    board = false;
    await lane.runTo(lane.host.ms + SHARED_HOST_MEMORY_STALE_MS + MINUTE_MS);
    await f.light([pending], lane.host.ms);
    assert.deepEqual(f.started, [f.prNumber], `${unread}: ${JSON.stringify(f.disposed())}`);
    assert.deepEqual(lane.started, ["A"], "and the daemon still runs its build");
    await lane.stop();
  }
});

/** The two dispatch governors that refuse every build on a memory floor, as production reads them. */
const governed = (binding: "host" | "container"): ReadonlyArray<[string, (refuses: () => boolean) => Partial<DaemonDeps>]> => {
  const floor = { binding, tier: "host-short", floorMib: 4_096, hostAvailableMib: SHORT_MIB };
  return [
    ["memory governor", (refuses: () => boolean) => ({ checkMemoryGovernor: () => refuses() ? { ...floor, deferred: true, observedAvailableMib: SHORT_MIB } : undefined })],
    ["queue governor", (refuses: () => boolean) => ({ checkQueueGovernor: () => refuses()
      ? { deferred: true, measuredBound: 0, wipLimit: 8, observedOpenCount: 0, pressure: { ...floor, availableMib: SHORT_MIB } } : undefined })],
  ] as unknown as ReadonlyArray<[string, (refuses: () => boolean) => Partial<DaemonDeps>]>;
};
for (const binding of ["host", "container"] as const) {
  for (const [name, refusing] of governed(binding)) {
    const criterion = binding === "host" ? 2 : 1;
    test(`W1-T17054 criterion ${criterion}: the ${name}'s refusal on ${binding} memory ${binding === "host" ? "holds" : "does not hold"} a head that came due later`, async (t) => {
      // Refused at the tick's own gate, then only as the chosen build is about to start.
      for (const refuses of [() => () => true, () => { let asks = 0; return () => asks++ % 2 === 1; }]) {
        const f = failedHead();
        const pending = await f.requeue();
        const lane = await buildLane(t, f.base - 20 * MINUTE_MS, ["A"], refusing(refuses()), []);
        await lane.runTo(f.base + 2 * MINUTE_MS);
        await f.light([pending], lane.host.ms);
        assert.deepEqual(f.started, binding === "host" ? [] : [f.prNumber], JSON.stringify(f.disposed()));
        assert.deepEqual(lane.started, [], "the build still waits");
        await lane.stop();
      }
    });
  }
}

/** The daemon's first refusal comes one poll after it starts. */
const HOLDS = [
  { name: "before the head's review became due", startsAt: -20, waits: true },
  { name: "after the head's review became due", startsAt: 1, waits: false },
] as const;
for (const { name, startsAt, waits } of HOLDS) {
  for (const pass of ["light", "full"] as const) {
    test(`W1-T17054 criterion 2: the ${pass} pass ${waits ? "holds" : "admits"} the head when host memory refused the build ${name}`, async (t) => {
      const f = failedHead();
      const pending = pass === "light" ? await f.requeue() : undefined;
      if (pending === undefined) await f.withdraw();
      const lane = await buildLane(t, f.base + startsAt * MINUTE_MS);
      await lane.runTo(f.base + 6 * MINUTE_MS);
      assert.deepEqual(lane.started, ["A"], "B is still waiting for memory");
      await (pending === undefined ? f.full([f.view], lane.host.ms) : f.light([pending], lane.host.ms));
      assert.deepEqual(f.started, waits ? [] : [f.prNumber], JSON.stringify(f.disposed()));
      assert.deepEqual(f.shared().withheld_prs, waits ? [f.prNumber] : undefined, "the audit row names exactly what was withheld");
      assert.equal(f.shared().yielded === "re-review", waits);
      assert.equal(f.shared().build_held_since, f.iso(f.base + (startsAt + 1) * MINUTE_MS), "and since when the build has waited");
      if (!waits || pending === undefined) return;
      // Room for the build alone: it has not started, so the head still waits behind it.
      publishSharedHostMemory(reading(ONE_BUILD_MIB), lane.host.ms);
      await f.light([pending], lane.host.ms);
      assert.deepEqual(f.started, []);
      assert.equal(f.shared().short, false);
      publishSharedHostMemory(reading(ROOMY_MIB), lane.host.ms);
      await f.light([pending], lane.host.ms);
      assert.deepEqual(f.started, [f.prNumber], "room for both: the head is reviewed");
    });
  }
}

test("W1-T17054 criterion 2: a freed lane's refill holds a head behind a build that has waited longer", async (t) => {
  const f = failedHead();
  const pending = await f.requeue();
  const first = unjudged(f, 900 * MINUTE_MS);
  const last = unjudged(f, -3 * MINUTE_MS); // queued after the held head, so only the hold lets it go first
  const lane = await buildLane(t, f.base - 20 * MINUTE_MS);
  await lane.runTo(f.base + 6 * MINUTE_MS);
  await withLiveWritesAllowed(async () => {
    const views = [first, pending, last];
    await f.light(views, lane.host.ms, { selectAdaptiveReviewWidth: () => 1, readOpenPrsForRefill: async () => views });
    await until(() => f.started.length > 1, "the freed lane admitted nothing");
    await drainInFlightReviews({ boundMs: 2_000 });
  });
  assert.deepEqual(f.started, [first.prNumber, last.prNumber], "the freed slot passes the held head for the first review behind it");
  assert.deepEqual(f.rows("sweep.review_refilled").map((row) => row.pr_number), [last.prNumber], "and spends no refill on the held head");
  assert.deepEqual(f.shared().withheld_prs, [f.prNumber]);
});

test("W1-T17054 criterion 2: a restarted daemon's build has waited since the restart, and the head since its ledger row", async (t) => {
  const f = failedHead();
  const pending = await f.requeue();
  const before = await buildLane(t, f.base - 20 * MINUTE_MS);
  await before.runTo(f.base + 2 * MINUTE_MS);
  await f.light([pending], before.host.ms);
  assert.deepEqual(f.started, [], "before the restart the build has waited longer");
  const restartedAt = before.host.ms;
  await before.stop();
  const after = await buildLane(t, restartedAt);
  await after.runTo(f.base + 6 * MINUTE_MS);
  await f.light([pending], after.host.ms);
  assert.deepEqual(f.started, [f.prNumber], "the head's wait is the older one now");
  assert.equal(f.shared().build_held_since, f.iso(f.base + 3 * MINUTE_MS));
});

test("W1-T17054 criterion 2: a head due again for an edited body waits from when that input was first eligible", async (t) => {
  for (const [eligibleAt, waits] of [[-10, true], [-30, false]] as const) {
    const f = failedHead();
    const edited: OpenPrView = { ...f.view, reviewInputDigest: `v2:edited-${f.prNumber}`, reviewState: "none" };
    // The row the sweep's own eligibility observation writes for the edited input.
    f.write({ ts: f.iso(f.base + eligibleAt * MINUTE_MS), run_id: DAEMON, step: "sweep.review_eligible", pr_number: f.prNumber,
      review_key: `input:${JSON.stringify([f.taskId, f.prUrl, f.headSha, edited.reviewInputDigest])}`,
      review_input_digest: edited.reviewInputDigest, surface: "light", observation_version: 1 });
    const lane = await buildLane(t, f.base - 20 * MINUTE_MS);
    await lane.runTo(f.base);
    await f.light([edited], lane.host.ms);
    assert.equal(f.rows("sweep.review_eligible").length, 1, "that row is the pass's own key for the head");
    assert.deepEqual(f.started, waits ? [] : [f.prNumber], `eligible ${eligibleAt} min: ${JSON.stringify(f.disposed())}`);
  }
});

test("W1-T17054 criterion 3: a held head's light-pass row says it is held for a build, and that time is the fleet's", async (t) => {
  const f = failedHead();
  const pending = await f.requeue();
  // A head that really lost the one slot is requeued before any build waits on memory, so its review is admitted.
  const g = failedHead();
  const loser = await g.requeue();
  const lane = await buildLane(t, f.base - 20 * MINUTE_MS);
  await lane.runTo(f.base + 6 * MINUTE_MS);
  await f.light([pending], lane.host.ms);
  const held = f.disposed()!;
  assert.equal(held.stand_down_reason, RE_REVIEW_HELD_FOR_BUILD_REASON);
  assert.equal(held.acted, false);
  assert.ok(Number(f.shared().review_width) >= 1, "the admission bound still had room");
  const at = Date.parse(String(held.ts));
  assert.equal(fleetWithheldStageMs([held], at + 7 * MINUTE_MS), 7 * MINUTE_MS, "a hold is a wait the fleet imposed, never the stage's own age");

  // A head that really lost the one slot still says so.
  const first = unjudged(g, 900 * MINUTE_MS);
  lane.host.pause = "operator: hold";
  await lane.poll();
  await g.light([first, loser], lane.host.ms, { selectAdaptiveReviewWidth: () => 1 });
  assert.deepEqual(g.started, [first.prNumber]);
  assert.match(String(g.disposed()?.stand_down_reason), /^not admitted this pass: semantic post-review admission bound 1; admitted #\d+ ahead$/);
});

test("W1-T17054 criterion 4: a waiting build raises no review width and no build target, and holds no first review", async (t) => {
  const f = failedHead();
  // What origin/main computes for these readings, with or without a build waiting: review width, then build target.
  const MAIN_COMPUTES: ReadonlyArray<[number, number, number]> = [[900, 2, 1], [SHORT_MIB, 3, 1], [ONE_BUILD_MIB, 3, 2], [ROOMY_MIB, 3, 8]];
  const computed = (nowMs: number): Array<[number, number, number]> => MAIN_COMPUTES.map(([mib]) => {
    publishSharedHostMemory(reading(mib), nowMs);
    const width = selectRuntimeReviewWidth({
      root: makeTempDir("t17054-width"), queueDepth: 6, activeWorkers: 0, nowMs, ledgerLines: [], policy: POLICY.reviewCapacity as ReviewCapacityPolicy,
      ...BOUNDS, log: () => {}, cpuWeightShare: 1, readHostObservation: () => ({ memAvailableMib: ROOMY_MIB, ...CALM }),
    });
    return [mib, width, laneTarget({ inFlight: 1, memory: reading(mib), cpuCount: 8 }).target];
  });
  assert.deepEqual(computed(f.base), MAIN_COMPUTES, "no build waits");
  const lane = await buildLane(t, f.base - 20 * MINUTE_MS);
  await lane.runTo(f.base + 6 * MINUTE_MS);
  assert.deepEqual(computed(lane.host.ms), MAIN_COMPUTES, "a build waits");
  assert.deepEqual(lane.targets().map((row) => row.target), lane.targets().map(() => 1), "the daemon's own target never grew");

  for (const pass of ["light", "full"] as const) {
    publishSharedHostMemory(reading(SHORT_MIB), lane.host.ms);
    const first = unjudged(f, 1 * MINUTE_MS);
    await (pass === "light" ? f.light([first], lane.host.ms) : f.full([first], lane.host.ms));
    assert.equal(f.started.at(-1), first.prNumber, `the ${pass} pass reviews a head nobody has judged, newer than the waiting build`);
    assert.equal(f.shared().withheld_prs, undefined);
  }
});
