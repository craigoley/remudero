import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, reviewAdmissionBound, runSweepLightPass, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

// OBSERVED 2026-12-21 on the core host ledger (desk RECON DU, DV, DW): core #23051 was green and first in the light pass's
// review order at 14:40, 15:08 and 15:39Z, yet from 14:30 to 15:40Z it was refused at its start check 12 times with
// "semantic post-review admission bound 0" while 13 later picks started. Its walk to the start check was slow (at 15:09:12 and
// 15:09:43Z it was still walking); #23067 and #23066, picked later, reached their checks first at 15:09:49Z and took the room.

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const TURN_MS = MINUTE;
const oneLane = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };
const BOUND_ZERO = "not admitted this pass: semantic post-review admission bound 0";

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
async function quiet(): Promise<void> {
  for (let i = 0; i < 40; i++) await settle();
}

/** A green, never-reviewed fleet PR; a lower number is older in the review order. */
function pr(n: number): OpenPrView {
  return {
    prNumber: n, prUrl: `https://github.com/craigoley/remudero/pull/${n}`, taskId: `W1-T${n}`,
    headSha: n.toString(16).padStart(40, "0"), headRefName: `run-W1-T${n}-1797216538303`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW - MINUTE).toISOString(), createdAt: new Date(NOW - (500 - (n % 100)) * MINUTE).toISOString(),
  };
}

/** Three measured reservation-to-start waits of one minute: an unstarted pick then holds its turn for one minute. */
const SAMPLES = [1, 2, 3].map((i) => ({ step: "sweep.review_admitted", pr_number: 900 + i, reserved_to_start_ms: TURN_MS }));

/** One daemon at width 1. `slow(n)` holds n's next walk before its start check; each review runs until `finish(n)`. */
function harness() {
  const rows: Record<string, unknown>[] = SAMPLES.map((row) => ({ ...row }));
  const walks = new Map<number, Gate>();
  const reviews = new Map<number, Gate>();
  const moved = new Set<number>();
  const started: number[] = [];
  let running = 0;
  let peak = 0;
  let clock = NOW;
  let closing = false;
  const review = (n: number): Gate => {
    let g = reviews.get(n);
    if (!g) { reviews.set(n, g = gate()); if (closing) g.resolve(); }
    return g;
  };
  const walking = new Set<number>();
  const deps: SweepDeps = {
    ledgerPath: "/unused", runId: "DAEMON-1797868737930-1", now: () => clock,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ...row }); },
    readActiveWorkerCount: () => 0,
    selectAdaptiveReviewWidth: ({ observeOrdinaryWidth }) => { observeOrdinaryWidth?.(1); return 1; },
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    guardEveryHeadAtAct: true,
    readLiveHeadSha: async (p) => {
      const walk = walks.get(p.prNumber);
      if (walk) {
        walking.add(p.prNumber);
        await walk.promise;
        walks.delete(p.prNumber);
        walking.delete(p.prNumber);
      }
      return moved.has(p.prNumber) ? "f".repeat(40) : p.headSha;
    },
    readOpenPrsForRefill: async () => [],
    postReview: async (p) => {
      started.push(p.prNumber);
      peak = Math.max(peak, ++running);
      try {
        await review(p.prNumber).promise;
      } finally {
        running--;
      }
    },
  };
  const disposed = (n: number) => rows.filter((r) => r.step === "sweep.disposed" && r.pr_number === n)
    .map((r) => String(r.stand_down_reason ?? ""));
  return {
    deps, rows, started, disposed, walking,
    slow: (n: number) => { const g = gate(); walks.set(n, g); return g; },
    move: (n: number) => moved.add(n),
    review, advance: (ms: number) => { clock += ms; },
    peak: () => peak, running: () => running,
    async close(passes: Promise<unknown>[]) {
      closing = true;
      for (const g of [...walks.values(), ...reviews.values()]) g.resolve();
      await Promise.all(passes);
      await drainInFlightReviews({ boundMs: 2000 });
      await eventually(() => reviewAdmissionBound(1).inFlight === 0 && running === 0, "a reservation outlived its review");
    },
  };
}

/** Head A loses its start once: pass 1 picks A, whose walk is slow; pass 2 picks B, which starts first; A then finds no room. */
async function aLosesItsStartOnce(h: ReturnType<typeof harness>, a: number, b: number, passes: Promise<unknown>[]): Promise<void> {
  const walk = h.slow(a);
  passes.push(runSweepLightPass([pr(a)], h.deps, oneLane));
  await eventually(() => h.walking.has(a), `pass 1 did not pick ${a}`);
  passes.push(runSweepLightPass([pr(a), pr(b)], h.deps, oneLane));
  await eventually(() => h.started.includes(b), `the overlapping pass did not start ${b}`);
  walk.resolve();
  await eventually(() => h.disposed(a).some((r) => r.startsWith(BOUND_ZERO)), `${a} was not refused at its start`);
  assert.deepEqual(h.started, [b]);
}

test("W1-T17646 criterion 1: a later pick's start check counts an earlier unstarted pick that already lost its start, and the earlier pick starts", { timeout: 60_000 }, async () => {
  const h = harness();
  const passes: Promise<unknown>[] = [];
  try {
    await aLosesItsStartOnce(h, 201, 202, passes);
    // #23051's case: A is picked again, walks slowly again, and a later pick C reaches its start check first.
    h.review(202).resolve();
    await eventually(() => h.running() === 0, "202's review did not end");
    const again = h.slow(201);
    passes.push(runSweepLightPass([pr(201)], h.deps, oneLane));
    await eventually(() => h.walking.has(201), "201 was not picked again");
    passes.push(runSweepLightPass([pr(201), pr(203)], h.deps, oneLane));
    await eventually(() => h.disposed(203).length > 0, "203 was not disposed");
    await quiet();
    assert.deepEqual(h.disposed(203).at(-1), `${BOUND_ZERO.replace("bound 0", "bound 1")}; held for earlier picks #201`,
      "THE CLAIM: the later pick yields its start to the earlier pick that lost its start before");
    assert.equal(h.started.includes(203), false, "the later pick started ahead of the earlier one");
    again.resolve();
    await eventually(() => h.started.includes(201), "THE CLAIM: the earlier pick did not start when it reached its check");
    assert.deepEqual(h.started, [202, 201]);
    assert.equal(h.peak(), 1, "more reviews ran at once than the width");
  } finally {
    await h.close(passes);
  }
});

test("W1-T17646 criterion 2: an earlier pick released before its start, or unstarted past its measured turn, no longer holds the room", { timeout: 60_000 }, async () => {
  for (const ending of ["released", "lapsed"] as const) {
    const h = harness();
    const passes: Promise<unknown>[] = [];
    try {
      await aLosesItsStartOnce(h, 211, 212, passes);
      h.review(212).resolve();
      await eventually(() => h.running() === 0, "212's review did not end");
      const again = h.slow(211);
      passes.push(runSweepLightPass([pr(211)], h.deps, oneLane));
      await eventually(() => h.walking.has(211), "211 was not picked again");
      if (ending === "released") {
        // Its head moves during the walk: the walk ends with no review, and its reservation is released.
        h.move(211);
        again.resolve();
        await eventually(() => !h.walking.has(211), "211's walk did not end");
        await quiet();
      } else {
        // Its walk outlasts the p95 of measured reservation-to-start waits.
        h.advance(TURN_MS + 1);
      }
      // A moved head leaves the list at its old head; a lapsed walk still holds its head, so either way 213 is picked.
      passes.push(runSweepLightPass(ending === "released" ? [pr(213)] : [pr(211), pr(213)], h.deps, oneLane));
      await eventually(() => h.started.includes(213), `THE CLAIM (${ending}): the later pick did not start`);
      assert.equal(h.disposed(213).some((r) => r.includes("held for earlier picks")), false, `${ending}: the later pick was held`);
      assert.equal(h.peak(), 1, `${ending}: more reviews ran at once than the width`);
    } finally {
      await h.close(passes);
    }
  }
});

test("W1-T17646 criterion 3: with no earlier pick that lost its start, the start checks and the width read as on origin/main", { timeout: 60_000 }, async () => {
  const h = harness();
  const passes: Promise<unknown>[] = [];
  try {
    // A pick that never lost a start holds no turn: the later pick B starts and A is refused at bound 0, exactly as before.
    await aLosesItsStartOnce(h, 221, 222, passes);
    assert.deepEqual(h.disposed(221).filter((r) => r.startsWith("not admitted")), [`${BOUND_ZERO}, in-flight 1`]);
    assert.equal(h.disposed(222).some((r) => r.startsWith("not admitted")), false);
    // At the width, the earlier pick's turn never adds a start: a full lane still refuses every pick at bound 0.
    const walk = h.slow(221);
    passes.push(runSweepLightPass([pr(221)], h.deps, oneLane));
    await quiet();
    walk.resolve();
    await eventually(() => h.disposed(221).filter((r) => r.startsWith(BOUND_ZERO)).length === 2 ||
      h.disposed(221).some((r) => r.includes("bound 0")), "221 was not refused at a full lane");
    assert.equal(h.started.includes(221), false, "a pick started past the width");
    assert.equal(h.peak(), 1, "more reviews ran at once than the width");
  } finally {
    await h.close(passes);
  }
});
