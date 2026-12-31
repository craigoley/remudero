import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, holdReviewIntake, reviewAdmissionBound, runSweepLightPass,
  type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

// A light pick charges no slot before its start, so a later pick can take the room an earlier one was chosen for. The
// refusal row names when the refused head was picked, which check refused it and which picks started in between.

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const oneLane = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };
const BOUND_ZERO_FULL = "not admitted this pass: semantic post-review admission bound 0, in-flight 1";
const REFUSED = "sweep.review_start_refused";

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
type Gate = { promise: Promise<void>; resolve: () => void };
function gate(): Gate {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
async function eventually(predicate: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await settle();
  }
  assert.fail(message);
}

const head = (n: number): string => n.toString(16).padStart(40, "0");
/** A green, never-reviewed fleet PR; a lower number is older in the review order. */
function pr(n: number): OpenPrView {
  return {
    prNumber: n, prUrl: `https://github.com/craigoley/remudero/pull/${n}`, taskId: `W1-T${n}`,
    headSha: head(n), headRefName: `run-W1-T${n}-1797216538303`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW - MINUTE).toISOString(), createdAt: new Date(NOW - (500 - (n % 100)) * MINUTE).toISOString(),
  };
}

/** One daemon at width 1. `slow(n)` holds n's next walk before its start check; each review runs until `finish(n)`. */
function harness(extra: Partial<SweepDeps> = {}) {
  const rows: Record<string, unknown>[] = [];
  const walks = new Map<number, Gate>();
  const gates: Gate[] = [];
  const walking = new Set<number>();
  const reviews = new Map<number, Gate>();
  const started: number[] = [];
  const logged: Array<{ step: string; fields: Record<string, unknown> }> = [];
  let running = 0;
  let clock = NOW;
  let closing = false;
  const review = (n: number): Gate => {
    let g = reviews.get(n);
    if (!g) { reviews.set(n, g = gate()); if (closing) g.resolve(); }
    return g;
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused", runId: "DAEMON-1798179887808-1", now: () => clock,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ...row }); },
    log: (step, fields) => { logged.push({ step, fields: { ...fields } }); },
    readActiveWorkerCount: () => 0,
    selectAdaptiveReviewWidth: ({ observeOrdinaryWidth }) => { observeOrdinaryWidth?.(1); return 1; },
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    guardEveryHeadAtAct: true,
    readLiveHeadSha: async (p) => {
      const walk = walks.get(p.prNumber);
      if (walk) {
        walks.delete(p.prNumber); // taken before the wait, so a test can hold the pick's next read too
        walking.add(p.prNumber);
        await walk.promise;
        walking.delete(p.prNumber);
      }
      return p.headSha;
    },
    postReview: async (p) => {
      started.push(p.prNumber);
      running++;
      try {
        await review(p.prNumber).promise;
      } finally {
        running--;
      }
    },
    ...extra,
  };
  return {
    deps, rows, started, walking, logged,
    refusals: () => rows.filter((r) => r.step === REFUSED),
    disposed: (n: number) => rows.filter((r) => r.step === "sweep.disposed" && r.pr_number === n)
      .map((r) => String(r.stand_down_reason ?? "")),
    slow: (n: number) => { const g = gate(); walks.set(n, g); gates.push(g); return g; },
    review, advance: (ms: number) => { clock += ms; },
    async close(passes: Promise<unknown>[]) {
      closing = true;
      for (const g of [...gates, ...reviews.values()]) g.resolve();
      await Promise.all(passes);
      await drainInFlightReviews({ boundMs: 2000 });
      await eventually(() => reviewAdmissionBound(1).inFlight === 0 && running === 0, "a reservation outlived its review");
    },
  };
}

/** Pass 1 picks A, whose walk is slow; a minute later pass 2 picks B, which starts first; A then finds no room. */
async function bTakesTheRoomOfA(h: ReturnType<typeof harness>, a: number, b: number, passes: Promise<unknown>[]): Promise<void> {
  const walk = h.slow(a);
  passes.push(runSweepLightPass([pr(a)], h.deps, oneLane));
  await eventually(() => h.walking.has(a), `pass 1 did not pick ${a}`);
  h.advance(MINUTE);
  passes.push(runSweepLightPass([pr(a), pr(b)], h.deps, oneLane));
  await eventually(() => h.started.includes(b), `the overlapping pass did not start ${b}`);
  h.advance(MINUTE);
  walk.resolve();
  await eventually(() => h.disposed(a).some((r) => r.startsWith("not admitted")), `${a} was not refused at its start`);
}

async function laterPickTakesRefillRoom(refill: ReturnType<typeof harness>, passes: Promise<unknown>[]): Promise<void> {
  passes.push(runSweepLightPass([pr(311), pr(312)], refill.deps, oneLane));
  await eventually(() => refill.started.includes(311), "311 did not start");
  const headRead = refill.slow(312);
  refill.advance(MINUTE);
  refill.review(311).resolve();
  await eventually(() => refill.walking.has(312), "the refill did not pick 312");
  const walk = refill.slow(312);
  headRead.resolve();
  await eventually(() => refill.rows.some((r) => r.step === "sweep.review_refilled") && refill.walking.has(312),
    "312's refilled walk did not begin");
  refill.advance(MINUTE);
  passes.push(runSweepLightPass([pr(312), pr(313)], refill.deps, oneLane));
  await eventually(() => refill.started.includes(313), "313 did not start");
  walk.resolve();
  await eventually(() => refill.refusals().length > 0, "the refill's refusal wrote no row");
}

const facts = (row: Record<string, unknown>) => ({ pr_number: row.pr_number, head_sha: row.head_sha,
  picked_at: row.picked_at, stand_down_reason: row.stand_down_reason, started_since_pick: row.started_since_pick });

test("W1-T17647 criterion 1: a light pick and a refill pick refused at their start check each write one row naming the pick time, the refusing check and the heads that started since", { timeout: 60_000 }, async () => {
  // A light pass's pick.
  const light = harness();
  let passes: Promise<unknown>[] = [];
  try {
    await bTakesTheRoomOfA(light, 301, 302, passes);
    assert.deepEqual(light.refusals().map(facts), [{
      pr_number: 301, head_sha: head(301), picked_at: new Date(NOW).toISOString(), stand_down_reason: BOUND_ZERO_FULL,
      started_since_pick: [{ pr_number: 302, head_sha: head(302) }],
    }]);
  } finally {
    await light.close(passes);
  }

  // A refill's pick: 311's end frees the lane, the refill picks 312, and a later pass's 313 starts while 312 walks.
  const refill = harness();
  passes = [];
  try {
    await laterPickTakesRefillRoom(refill, passes);
    assert.deepEqual(refill.refusals().map(facts), [{
      pr_number: 312, head_sha: head(312), picked_at: new Date(NOW + MINUTE).toISOString(), stand_down_reason: BOUND_ZERO_FULL,
      started_since_pick: [{ pr_number: 313, head_sha: head(313) }],
    }]);
    assert.deepEqual(refill.disposed(312).at(-1), BOUND_ZERO_FULL);
  } finally {
    await refill.close(passes);
  }

  // A plan filing's start is listed too, in pick order, though it takes no ordinary room.
  const mixed = harness();
  passes = [];
  try {
    const walk = mixed.slow(361);
    passes.push(runSweepLightPass([pr(361)], mixed.deps, oneLane));
    await eventually(() => mixed.walking.has(361), "pass 1 did not pick 361");
    mixed.advance(MINUTE);
    const filing: OpenPrView = { ...pr(362), isPlanFiling: true, planFilingSource: "github-files" };
    passes.push(runSweepLightPass([pr(361), filing], mixed.deps, oneLane));
    await eventually(() => mixed.started.includes(362), "the plan filing did not start");
    passes.push(runSweepLightPass([pr(361), pr(363)], mixed.deps, oneLane));
    await eventually(() => mixed.started.includes(363), "363 did not start");
    walk.resolve();
    await eventually(() => mixed.refusals().length > 0, "361's refusal wrote no row");
    assert.deepEqual(mixed.refusals().map(facts), [{
      pr_number: 361, head_sha: head(361), picked_at: new Date(NOW).toISOString(), stand_down_reason: BOUND_ZERO_FULL,
      started_since_pick: [{ pr_number: 362, head_sha: head(362) }, { pr_number: 363, head_sha: head(363) }],
    }]);
  } finally {
    await mixed.close(passes);
  }
});

test("W1-T17647 criterion 2: only refused picks write a row, and the heads started and the stand-down reasons are unchanged", { timeout: 60_000 }, async () => {
  const h = harness();
  const passes: Promise<unknown>[] = [];
  try {
    await bTakesTheRoomOfA(h, 321, 322, passes);
    assert.deepEqual(h.started, [322]);
    assert.deepEqual(h.disposed(321).filter((r) => r.startsWith("not admitted")), [BOUND_ZERO_FULL]);
    assert.equal(h.disposed(322).some((r) => r.startsWith("not admitted")), false);
    assert.deepEqual(h.refusals().map((r) => r.pr_number), [321], "the pick that started wrote a row");
  } finally {
    await h.close(passes);
  }
});

test("W1-T17647: the restart latch refusing a selected head writes its row, and a held refill pick writes one too", { timeout: 60_000 }, async () => {
  const latched = harness({ restartAdmission: () => false });
  await runSweepLightPass([pr(331)], latched.deps, oneLane);
  assert.deepEqual(latched.started, []);
  assert.deepEqual(latched.refusals().map(facts), [{
    pr_number: 331, head_sha: head(331), picked_at: new Date(NOW).toISOString(),
    stand_down_reason: "not admitted this pass: restart latched, and the review would outlast its drain", started_since_pick: [],
  }]);
  assert.deepEqual(latched.disposed(331), [latched.refusals()[0]!.stand_down_reason]);
  assert.equal(Object.hasOwn(latched.refusals()[0]!, "reason"), false, "the repeated-refusal invariant would count it");

  const held = harness();
  const passes: Promise<unknown>[] = [];
  let release = (): void => {};
  try {
    passes.push(runSweepLightPass([pr(341), pr(342)], held.deps, oneLane));
    await eventually(() => held.started.includes(341), "341 did not start");
    const headRead = held.slow(342);
    held.review(341).resolve();
    await eventually(() => held.walking.has(342), "the refill did not pick 342");
    release = holdReviewIntake("rmd stop");
    headRead.resolve();
    await eventually(() => held.refusals().length > 0, "the held refill pick wrote no row");
    assert.deepEqual(held.refusals().map((r) => [r.pr_number, r.stand_down_reason]), [[342, "not admitted this pass: rmd stop"]]);
    assert.deepEqual(held.started, [341]);
  } finally {
    release();
    await held.close(passes);
  }
});

test("W1-T17647: a recycle wait refusing a picked head writes its row, and a failed row write is logged and changes no refusal", { timeout: 60_000 }, async () => {
  for (const failing of [false, true]) {
    let asked = 0;
    const recycleWait = Object.assign(() => ++asked === 1, { recycleWait: true as const, heldBy: "recycle pause" });
    const written: Record<string, unknown>[] = [];
    const h = harness({
      restartAdmission: recycleWait,
      appendLine: (_path, row) => {
        if (failing && row.step === REFUSED) throw new Error("disk full");
        written.push({ ...row });
      },
    });
    const n = failing ? 352 : 351;
    const passes: Promise<unknown>[] = [runSweepLightPass([pr(n)], h.deps, oneLane)];
    try {
      await Promise.all(passes);
      assert.deepEqual(h.started, []);
      assert.deepEqual(written.filter((r) => r.step === "sweep.disposed").map((r) => r.stand_down_reason),
        ["not admitted this pass: recycle pause"]);
      assert.deepEqual(written.filter((r) => r.step === REFUSED).map((r) => r.stand_down_reason),
        failing ? [] : ["not admitted this pass: recycle pause"]);
      assert.deepEqual(h.logged.filter((l) => l.step === REFUSED).map((l) => [l.fields.pr_number, l.fields.error]),
        failing ? [[n, "disk full"]] : []);
    } finally {
      await h.close(passes);
    }
  }
});

test("W1-T19990 criterion 1: a light pick refused at its start for the admission bound writes hold_class capacity on its refusal row", { timeout: 60_000 }, async () => {
  const h = harness();
  const passes: Promise<unknown>[] = [];
  try {
    await bTakesTheRoomOfA(h, 301, 302, passes);
    assert.deepEqual(h.refusals().map((row) => row.hold_class), ["capacity"]);
  } finally {
    await h.close(passes);
  }
});

test("W1-T19990 criterion 2: a refill pick refused at its start for the admission bound writes hold_class capacity on its refusal row", { timeout: 60_000 }, async () => {
  const h = harness();
  const passes: Promise<unknown>[] = [];
  try {
    await laterPickTakesRefillRoom(h, passes);
    assert.deepEqual(h.refusals().map((row) => row.hold_class), ["capacity"]);
  } finally {
    await h.close(passes);
  }
});

test("W1-T19990 criterion 3: a refused start row keeps its five fields as main writes them", { timeout: 60_000 }, async () => {
  const h = harness();
  const passes: Promise<unknown>[] = [];
  try {
    await bTakesTheRoomOfA(h, 301, 302, passes);
    assert.deepEqual(h.refusals().map(facts), [{
      pr_number: 301, head_sha: head(301), picked_at: new Date(NOW).toISOString(), stand_down_reason: BOUND_ZERO_FULL,
      started_since_pick: [{ pr_number: 302, head_sha: head(302) }],
    }]);
  } finally {
    await h.close(passes);
  }
});

test("W1-T19990 criterion 4: an admitted light pick's disposition row carries no hold_class field", { timeout: 60_000 }, async () => {
  const h = harness();
  const passes = [runSweepLightPass([pr(301)], h.deps, oneLane)];
  try {
    await eventually(() => h.started.includes(301), "301 did not start");
    await Promise.all(passes);
    const row = h.rows.find((row) => row.step === "sweep.disposed" && row.pr_number === 301 && row.acted === true);
    assert.ok(row);
    assert.equal(Object.hasOwn(row, "hold_class"), false);
  } finally {
    await h.close(passes);
  }
});

test("W1-T19990 criterion 5: an unadmitted light pick's disposition row keeps its stand_down_reason and hold_class values", { timeout: 60_000 }, async () => {
  const h = harness();
  const passes: Promise<unknown>[] = [];
  try {
    await bTakesTheRoomOfA(h, 301, 302, passes);
    const row = h.rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === 301);
    assert.ok(row);
    assert.equal(row.stand_down_reason, BOUND_ZERO_FULL);
    assert.equal(row.hold_class, "capacity");
  } finally {
    await h.close(passes);
  }
});
