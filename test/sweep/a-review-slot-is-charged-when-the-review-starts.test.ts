import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { FLOW_SNAPSHOT_SUBDIR, type FlowSnapshot } from "#src/lib/flow-snapshot.js";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, readSweepFlowPlan, reviewAdmissionBound, reviewPhaseSplit, runSweepLightPass,
  type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// Observed 2026-12-13/14 on the core host ledger (daemon booted 18:58Z): four refills each wrote sweep.review_refilled at
// in_flight 4 and took 75-118 min to reach their review. Every review.capacity row from 01:21Z to 02:23Z read
// cpu_phase_in_flight 4 with no review child running, while 21-26 reviews queued and every light pass stood its heads
// down at "semantic post-review admission bound 0, in-flight 4".

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const WIDTH = 4;
const fourLanes = { ...DEFAULT_SWEEP_POLICY, reviewLanes: WIDTH, reviewLaneMin: 1, reviewLaneMax: WIDTH };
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

/** An open fleet PR as the GitHub list read returns it: CI green, never reviewed, oldest first in review order. */
function pr(n: number): OpenPrView {
  return {
    prNumber: n, prUrl: `https://github.com/craigoley/remudero/pull/${n}`, taskId: `W1-T${n}`,
    headSha: n.toString(16).padStart(40, "0"), headRefName: `run-W1-T${n}-1797216538303`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW - MINUTE).toISOString(), createdAt: new Date(NOW - (500 - (n % 100)) * MINUTE).toISOString(),
  };
}
const prs = (from: number, to: number): OpenPrView[] => Array.from({ length: to - from + 1 }, (_, i) => pr(from + i));

/**
 * One daemon's light passes over a shared open-PR list. A head's sweep reads its live head before it acts (the
 * last-good-list guard); `holdAtAct` keeps that read, and so the head's review, waiting. A review runs until released.
 */
function harness(extra: Partial<SweepDeps> = {}) {
  const rows: Record<string, unknown>[] = [];
  const reviews = new Map<number, Gate>();
  const acts = new Map<number, Gate>();
  const holdAtAct = new Set<number>();
  const waitingAtAct = new Set<number>();
  let holdRefillsAtAct = false;
  let closing = false;
  const started: number[] = [];
  let running = 0;
  let peak = 0;
  let open: OpenPrView[] = [];
  const review = (n: number): Gate => {
    let g = reviews.get(n);
    if (!g) { reviews.set(n, g = gate()); if (closing) g.resolve(); }
    return g;
  };
  const act = (n: number): Gate => {
    let g = acts.get(n);
    if (!g) { acts.set(n, g = gate()); if (closing) g.resolve(); }
    return g;
  };
  const refilled = (n?: number) => rows.filter((r) => r.step === "sweep.review_refilled" && (n === undefined || r.pr_number === n));
  const deps: SweepDeps = {
    ledgerPath: "/unused", runId: "DAEMON-1797188199051-7", now: () => NOW,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ...row }); },
    readActiveWorkerCount: () => 0,
    selectAdaptiveReviewWidth: ({ flowReviewShare, observeOrdinaryWidth }) => {
      observeOrdinaryWidth?.(WIDTH);
      return flowReviewShare === undefined ? WIDTH : Math.min(WIDTH, flowReviewShare);
    },
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    guardEveryHeadAtAct: true,
    readLiveHeadSha: async (p) => {
      // A refill reads its head once as it reserves (before its refilled row); its sweep reads it again before acting.
      if (holdAtAct.has(p.prNumber) || (holdRefillsAtAct && refilled(p.prNumber).length > 0)) {
        waitingAtAct.add(p.prNumber);
        await act(p.prNumber).promise;
        waitingAtAct.delete(p.prNumber);
      }
      return p.headSha;
    },
    readOpenPrsForRefill: async () => [...open],
    postReview: async (p) => {
      started.push(p.prNumber);
      peak = Math.max(peak, ++running);
      try {
        await review(p.prNumber).promise;
      } finally {
        running--;
        // The verdict posted and the PR merged: it leaves the open list.
        open = open.filter((o) => o.prNumber !== p.prNumber);
      }
    },
    ...extra,
  };
  const disposed = (n: number) => rows.filter((r) => r.step === "sweep.disposed" && r.pr_number === n);
  const admitted = (n: number) => rows.some((r) => r.step === "sweep.review_admitted" && r.pr_number === n);
  /** Four reviews run and post; each freed lane refills a tail head whose sweep then waits before its review. */
  const holdFourRefills = async (): Promise<void> => {
    open = prs(101, 108);
    await runSweepLightPass([...open], deps, fourLanes);
    await eventually(() => started.length === 4, "the first pass did not start four reviews");
    assert.deepEqual([...started].sort(), [101, 102, 103, 104]);
    holdRefillsAtAct = true;
    for (const [i, n] of [101, 102, 103, 104].entries()) {
      review(n).resolve();
      await eventually(() => refilled().length >= i + 1, `the lane review ${n} freed was not refilled`);
    }
    await eventually(() => refilled().length === 4 && running === 0, "four refills were not reserved");
    await quiet();
  };
  const finish = async (): Promise<void> => {
    closing = true;
    holdAtAct.clear();
    holdRefillsAtAct = false;
    for (const g of [...acts.values(), ...reviews.values()]) g.resolve();
    await drainInFlightReviews({ boundMs: 2000 });
    await eventually(() => reviewAdmissionBound(WIDTH).inFlight === 0 && running === 0,
      "a reservation outlived its review: the review count did not return to 0");
  };
  return {
    deps, rows, started, review, act, holdAtAct, waitingAtAct, refilled, holdRefills: () => { holdRefillsAtAct = true; }, disposed, admitted, holdFourRefills, finish,
    running: () => running, peak: () => peak, setOpen: (next: OpenPrView[]) => { open = next; }, open: () => open,
  };
}

/** Leak probe: with one started review held at width 1, a later pass must read that review as the whole width. */
async function assertEveryChargeReturned(): Promise<void> {
  assert.equal(reviewAdmissionBound(WIDTH).inFlight, 0, "every reservation was released");
  const probe = harness({ selectAdaptiveReviewWidth: () => 1 });
  try {
    probe.setOpen([pr(191)]);
    await runSweepLightPass([pr(191)], probe.deps, fourLanes);
    await eventually(() => probe.started.includes(191), "the probe review did not start");
    await runSweepLightPass([pr(192)], probe.deps, fourLanes);
    assert.deepEqual(probe.disposed(192).map((r) => r.stand_down_reason), [`${BOUND_ZERO}, in-flight 1`],
      "an unstarted mark outlived its reservation, so a started review was not charged");
  } finally {
    await probe.finish();
  }
}

test("W1-T16878 criterion 1: refills that have not reached their review leave the next light pass a bound above 0", { timeout: 60_000 }, async () => {
  const h = harness();
  try {
    await h.holdFourRefills();
    const refills = h.refilled();
    assert.deepEqual(refills.map((r) => r.pr_number), [105, 106, 107, 108]);
    for (const row of refills) {
      assert.equal(row.width, WIDTH);
      for (const field of ["in_flight", "snapshot_age_ms", "view_age_ms"]) assert.equal(typeof row[field], "number", field);
    }
    for (const n of [105, 106, 107, 108]) assert.equal(h.admitted(n), false, `refill ${n} reached its review`);
    // The host's reading at 01:21-02:23Z: four CPU-phase reviews, none in the judge phase, none running.
    assert.deepEqual({ ...reviewPhaseSplit(WIDTH), providerBound: undefined },
      { cpuPhaseInFlight: 4, judgePhaseInFlight: 0, providerBound: undefined });

    h.setOpen(prs(105, 112));
    await runSweepLightPass(prs(105, 112), h.deps, fourLanes);
    const shadow = h.rows.filter((r) => r.step === "sweep.review_order_shadow").at(-1);
    const held = [109, 110, 111, 112].flatMap((n) => h.disposed(n)).map((r) => String(r.stand_down_reason ?? ""))
      .filter((reason) => reason.startsWith(BOUND_ZERO));
    assert.deepEqual(held, [], "the later pass read bound 0 behind refills that had not started");
    assert.ok(Number(shadow?.width) > 0, `the later pass's admission bound was ${String(shadow?.width)}`);
    await eventually(() => h.started.includes(109), "the later pass did not admit the next queued head");
  } finally {
    await h.finish();
  }
  await assertEveryChargeReturned();
});

test("W1-T17646: a start refused while a drain runs gives its head no turn in the run after it", { timeout: 60_000 }, async () => {
  for (const run of ["the drained run", "the run after it"]) {
    const h = harness();
    try {
      await h.holdFourRefills();
      h.setOpen(prs(105, 112));
      await runSweepLightPass(prs(105, 112), h.deps, fourLanes);
      await eventually(() => h.started.includes(112), `${run}: the later pass did not admit the queued heads`);
    } finally {
      // The four later reviews hold every slot, so the drain refuses the four held refills at their start.
      await h.finish();
    }
  }
});

test("W1-T16878 criterion 2: started reviews never exceed the width; each excess head stands down at its start and refills later", { timeout: 60_000 }, async () => {
  const h = harness();
  let pass: Promise<unknown> | undefined;
  try {
    await h.holdFourRefills();
    for (const n of [109, 110, 111, 112]) h.holdAtAct.add(n);
    h.setOpen(prs(105, 112));
    // The pass awaits its own heads' sweeps, which now wait before their reviews.
    pass = runSweepLightPass(prs(105, 112), h.deps, fourLanes);
    await eventually(() => [109, 110, 111, 112].every((n) => h.waitingAtAct.has(n)), "the later pass did not admit its four heads");
    await quiet();
    for (const n of [109, 110, 111, 112]) assert.equal(h.admitted(n), false, `${n} reached its review before release`);

    // Two refills and two of the pass's own heads start first and fill the width.
    for (const n of [105, 106, 109, 110]) {
      h.act(n).resolve();
      await eventually(() => h.started.includes(n), `${n} did not start with room left`);
    }
    // The rest reach their start with no room: the pass's own heads, then the refills.
    for (const n of [111, 112, 107, 108]) {
      h.act(n).resolve();
      await eventually(() => h.disposed(n).some((r) => String(r.stand_down_reason ?? "").startsWith(BOUND_ZERO)),
        `${n} was not stood down at its start`);
      assert.deepEqual(h.disposed(n).at(-1)?.stand_down_reason, `${BOUND_ZERO}, in-flight 4`);
      assert.equal(h.admitted(n), false, `${n} wrote sweep.review_admitted past the width`);
    }
    await pass;
    await quiet();
    assert.equal(h.peak(), WIDTH, "more reviews ran at once than the width");
    assert.deepEqual([...h.started].sort(), [101, 102, 103, 104, 105, 106, 109, 110]);
    // Each stood-down head's reservation was released: only the four started reviews hold the CPU width.
    assert.equal(reviewPhaseSplit(WIDTH).cpuPhaseInFlight, 4);
    assert.equal(reviewAdmissionBound(WIDTH).inFlight, 4);

    // Each later free lane admits one returned head, and the width still holds.
    for (const n of [105, 106, 109, 110]) {
      const before = h.started.length;
      h.review(n).resolve();
      await eventually(() => h.started.length === before + 1, `the lane ${n} freed admitted no returned head`);
      assert.ok(h.peak() <= WIDTH, "a refill of a returned head exceeded the width");
    }
    assert.deepEqual(h.started.slice(8).sort(), [107, 108, 111, 112]);
  } finally {
    await h.finish();
    await pass;
  }
  await assertEveryChargeReturned();
});

test("W1-T16878: one freed lane reserves no more heads than the room it read, never the whole refill tail", { timeout: 60_000 }, async () => {
  const h = harness();
  try {
    h.setOpen(prs(101, 108));
    await runSweepLightPass(prs(101, 108), h.deps, fourLanes);
    await eventually(() => h.started.length === 4, "the pass did not start four reviews");
    h.holdRefills();
    h.review(101).resolve();
    await eventually(() => h.refilled().length > 0, "the freed lane was not refilled");
    await quiet();
    assert.deepEqual(h.refilled().map((r) => r.pr_number), [105], "one freed lane reserved more than its one free slot");
  } finally {
    await h.finish();
  }
});

test("W1-T16878: a start check never runs the width selector again, even when the selection failed", { timeout: 60_000 }, async () => {
  let selections = 0;
  // The daemon's selector throws on an unreadable host reading; the pass then falls back to the bounded base width.
  const h = harness({ selectAdaptiveReviewWidth: () => { selections++; throw new Error("host reading unavailable"); } });
  let pass: Promise<unknown> | undefined;
  try {
    for (const n of [101, 102, 103, 104]) h.holdAtAct.add(n);
    h.setOpen(prs(101, 105));
    pass = runSweepLightPass(prs(101, 105), h.deps, fourLanes);
    await eventually(() => [101, 102, 103, 104].every((n) => h.waitingAtAct.has(n)), "the pass did not admit four heads");
    const atSelection = selections;
    assert.ok(atSelection > 0, "the pass read its width through the selector");
    for (const n of [101, 102, 103, 104]) h.act(n).resolve();
    await eventually(() => h.started.length === 4, "the admitted heads did not start");
    await pass;
    assert.equal(selections, atSelection, "a light-pass start re-ran the width selector");

    h.holdRefills();
    h.review(101).resolve();
    await eventually(() => h.waitingAtAct.has(105), "the freed lane did not refill the tail head");
    const atRefill = selections;
    h.act(105).resolve();
    await eventually(() => h.started.includes(105), "the refill did not start");
    assert.equal(selections, atRefill, "a refill start re-ran the width selector");
  } finally {
    await h.finish();
    await pass;
  }
});

function flowFixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "review-slot-at-start");
  const policyPath = join(dir, "policy.yaml");
  mkdirSync(join(dir, FLOW_SNAPSHOT_SUBDIR));
  writeFileSync(policyPath, "sweep: { flowAllocation: { mode: { value: enforce, origin: proposal } } }\n");
  const publish = (at: number): void => {
    for (const [instance, build, review, fix] of [["core", 2, 18, 1], ["peer", 6, 0, 0]] as const) {
      const snapshot: FlowSnapshot = {
        schema: 1, instance, instanceHostUnique: true, publishedAt: new Date(at).toISOString(),
        historySince: new Date(at - 24 * 60 * MINUTE).toISOString(),
        stages: {
          fleet: { checks_running: 0, awaiting_review: review, failing: fix, ready: 0 },
          operator: { checks_running: 0, awaiting_review: 0, failing: 0, ready: 0 },
        },
        open: { fleet: review + fix, operator: 0, total: review + fix },
        runnableTasks: build, runnableObservedAt: new Date(at).toISOString(),
        completions: { windowHours: 24, review: 24, build: 24, fix: 24 },
        merges: { windowHours: 48, count: 96, perHour: 2, p50LeadTimeMs: 12 * 60 * MINUTE, leadTimeSamples: 20 },
      };
      writeFileSync(join(dir, FLOW_SNAPSHOT_SUBDIR, `${instance}.json`), JSON.stringify(snapshot));
    }
  };
  const flowDeps: Partial<SweepDeps> = {
    flowAllocationPolicyPath: policyPath,
    flowSnapshot: { location: () => ({ dir, scope: "local" }), instance: () => ({ name: "core", hostUnique: true }), write: () => {} },
    reviewDemand: { location: () => ({ dir, scope: "local" }), instance: () => ({ name: "core", hostUnique: true }) },
  };
  return { publish, flowDeps, dir };
}

test("W1-T16878 criterion 3: under an enforced flow allocation, selection, refills and starts decide and write as before", { timeout: 60_000 }, async (t) => {
  const { publish, flowDeps, dir } = flowFixture(t);
  publish(NOW - MINUTE);
  const warm = harness(flowDeps);
  try {
    await runSweepLightPass([], warm.deps, fourLanes);
  } finally {
    await warm.finish();
  }
  publish(NOW);
  const h = harness(flowDeps);
  try {
    await h.holdFourRefills();
    // The allocation is live and gives this instance at least the width, so the flow plan, not the ordinary width, governs.
    const plan = readSweepFlowPlan({ now: NOW, snapshots: [], readOnly: true, location: { dir, scope: "local" },
      hostWorkerBudget: fourLanes.reviewCapacity.hostWorkerBudget, wipLimit: fourLanes.wipLimit });
    assert.ok((plan?.instances.find((row) => row.instance === "core")?.shares.review ?? 0) >= WIDTH);
    const decisions = (from: number) => h.rows.slice(from).filter((r) =>
      r.step === "sweep.review_refilled" || r.step === "sweep.review_refill.bound_zero" || r.step === "sweep.review_admitted" ||
      (r.step === "sweep.disposed" && typeof r.stand_down_reason === "string"))
      .map((r) => r.step === "sweep.disposed" ? `${String(r.pr_number)} ${String(r.stand_down_reason)}`
        : `${String(r.step)} ${String(r.pr_number ?? "")} width=${String(r.width ?? "")} in_flight=${String(r.in_flight ?? "")}`);
    const refills = decisions(0).filter((d) => d.startsWith("sweep.review_refill"));
    assert.deepEqual(refills, [
      "sweep.review_refilled 105 width=4 in_flight=3",
      "sweep.review_refill.bound_zero  width=4 in_flight=4",
      "sweep.review_refilled 106 width=4 in_flight=3",
      "sweep.review_refill.bound_zero  width=4 in_flight=4",
      "sweep.review_refilled 107 width=4 in_flight=3",
      "sweep.review_refill.bound_zero  width=4 in_flight=4",
      "sweep.review_refilled 108 width=4 in_flight=3",
    ]);

    const mark = h.rows.length;
    h.setOpen(prs(105, 112));
    await runSweepLightPass(prs(105, 112), h.deps, fourLanes);
    await quiet();
    assert.deepEqual(decisions(mark).filter((d) => /^1(09|1[0-2]) /.test(d)), [109, 110, 111, 112].map((n) =>
      `${n} ${BOUND_ZERO}, in-flight 4`), "the enforced pass's selection changed");

    const starts = h.rows.length;
    for (const n of [105, 106, 107, 108]) h.act(n).resolve();
    await eventually(() => [105, 106, 107, 108].every((n) => h.started.includes(n)), "the held refills did not all start");
    assert.deepEqual(decisions(starts).filter((d) => !d.startsWith("sweep.review_admitted")), [],
      "an enforced start stood a head down or refilled differently");
    assert.equal(h.peak(), WIDTH);
  } finally {
    await h.finish();
  }
});
