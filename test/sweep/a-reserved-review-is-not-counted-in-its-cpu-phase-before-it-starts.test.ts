import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  buildSweepEffects, DEFAULT_SWEEP_POLICY, drainInFlightReviews, registerChildWork, resetChildWork, resetReviewProviderBound,
  reviewAdmissionBound, reviewPhaseSplit, runSweepLightPass, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// The review.capacity row records the admission gate's phase split. Since W1-T16878 a light-pass reservation made with no
// flow plan charges no CPU slot until its start check admits it, so the row must not count it in its CPU phase either.
// Observed 2026-12-14 01:00-02:59Z on the core host ledger: 19 of 22 review.capacity rows read cpu_phase_in_flight 4,
// judge_phase_in_flight 0, review_cpu_children 0 while four refills were reserved and had not reached their review.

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

/** A `review.reviewer` row as the reviewer writes it: one judge call that ran `durationMs` and ended at `endMs`. */
function judgeCall(n: number, endMs: number, durationMs: number): Record<string, unknown> {
  return {
    ts: new Date(endMs).toISOString(), run_id: `REV-${n}`, task_id: `W1-T${n}`, step: "review.reviewer",
    provider: "codex", model: "gpt-5.5", subtype: "success", worker_duration_ms: durationMs,
  };
}

/**
 * One daemon's light passes over a shared open-PR list, with no flow plan (core runs flow allocation in shadow). A head's
 * sweep reads its live head before it acts; a held refill waits there, reserved but not started. A started review reports
 * its proofs phase as the reviewer does, then runs until released.
 */
function harness() {
  const rows: Record<string, unknown>[] = [];
  const reviews = new Map<number, Gate>();
  const acts = new Map<number, Gate>();
  let holdRefillsAtAct = false;
  let closing = false;
  const started: number[] = [];
  let running = 0;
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
      if (holdRefillsAtAct && refilled(p.prNumber).length > 0) await act(p.prNumber).promise;
      return p.headSha;
    },
    readOpenPrsForRefill: async () => [...open],
    postReview: async (p, _mode, _attempt, onPhase) => {
      started.push(p.prNumber);
      running++;
      onPhase?.("setup");
      onPhase?.("proofs");
      try {
        await review(p.prNumber).promise;
      } finally {
        running--;
        // The verdict posted and the PR merged: it leaves the open list.
        open = open.filter((o) => o.prNumber !== p.prNumber);
      }
    },
  };
  /** Four reviews run and post; each freed lane refills a tail head whose sweep then waits before its review. */
  const holdFourRefills = async (): Promise<void> => {
    open = prs(101, 108);
    await runSweepLightPass([...open], deps, fourLanes);
    await eventually(() => started.length === 4, "the first pass did not start four reviews");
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
    holdRefillsAtAct = false;
    for (const g of [...acts.values(), ...reviews.values()]) g.resolve();
    await drainInFlightReviews({ boundMs: 2000 });
    await eventually(() => reviewAdmissionBound(WIDTH).inFlight === 0 && running === 0,
      "a reservation outlived its review: the review count did not return to 0");
  };
  return { deps, rows, started, review, act, refilled, holdFourRefills, finish, setOpen: (next: OpenPrView[]) => { open = next; } };
}

/** The review.capacity row the daemon's own width adapter writes for one sample, read through a capturing log. */
function capacityRow(t: TestContext, ledgerLines: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> {
  const { dir: root } = ownedFixtureDir(t, "reserved-review-cpu-phase");
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const effects = buildSweepEffects({
    owner: "craigoley", repo: "remudero", config: { root } as never,
    ledgerPath: join(root, "state", "ledger.ndjson"), runId: "DAEMON-1797188199051-7", plan: { tasks: [] } as never,
    log: (step, extra) => logs.push({ step, extra }), policy: fourLanes,
  });
  effects.selectAdaptiveReviewWidth!({ queueDepth: 21, nowMs: NOW, ledgerLines, activeWorkers: 0 });
  const row = logs.find((entry) => entry.step === "review.capacity")?.extra;
  assert.ok(row, "the sample writes its review.capacity row");
  return row;
}
const phases = (row: Record<string, unknown>) => ({
  cpuPhaseInFlight: row.cpu_phase_in_flight, judgePhaseInFlight: row.judge_phase_in_flight, providerBound: row.provider_bound,
});

function fresh(t: TestContext): void {
  resetChildWork();
  resetReviewProviderBound();
  t.after(() => {
    resetChildWork();
    resetReviewProviderBound();
  });
}

test("W1-T16912 criterion 1: four reserved refills that have not reached their review leave the row's CPU and judge phases at 0", { timeout: 60_000 }, async (t) => {
  fresh(t);
  const h = harness();
  try {
    await h.holdFourRefills();
    const refills = h.refilled();
    assert.deepEqual(refills.map((r) => r.pr_number), [105, 106, 107, 108]);
    for (const row of refills) assert.equal(row.width, WIDTH);
    assert.deepEqual([...h.started].sort(), [101, 102, 103, 104], "no refill reached its review");

    const row = capacityRow(t, h.rows);
    assert.equal(row.cpu_phase_in_flight, 0, "a reserved review that has not started was counted in its CPU phase");
    assert.equal(row.judge_phase_in_flight, 0);
    assert.equal(row.review_cpu_children, 0, "no review child is running");
  } finally {
    await h.finish();
  }
});

test("W1-T16912 criterion 2: two started refills read as two CPU-phase reviews; with none unstarted the row equals reviewPhaseSplit", { timeout: 60_000 }, async (t) => {
  fresh(t);
  const h = harness();
  try {
    await h.holdFourRefills();
    for (const n of [105, 106]) {
      h.act(n).resolve();
      await eventually(() => h.started.includes(n), `refill ${n} did not pass its start check`);
    }
    await quiet();
    assert.deepEqual([...h.started].sort(), [101, 102, 103, 104, 105, 106], "107 and 108 stay unstarted");
    // The reviews reviewAdmissionBound charges against the width: every review in flight less W1-T16878's unstarted count.
    const charged = reviewAdmissionBound(WIDTH, undefined, 2).inFlight;
    assert.equal(charged, 2);
    const partly = capacityRow(t, h.rows);
    assert.equal(partly.cpu_phase_in_flight, charged, "the row counted the two unstarted refills in their CPU phase");
    assert.equal(partly.judge_phase_in_flight, 0);

    for (const n of [107, 108]) {
      h.act(n).resolve();
      await eventually(() => h.started.includes(n), `refill ${n} did not pass its start check`);
    }
    await quiet();
    // A review child in its judge phase beside them, as the daemon registers one: the split moves it to the provider bound.
    registerChildWork({ runId: "REV-22311", taskId: "W1-T22311", kind: "review", headSha: "c".repeat(40), reviewKey: "judge",
      readPhase: () => "review:judge" });
    const all = capacityRow(t, h.rows);
    assert.deepEqual(phases(all), reviewPhaseSplit(Number(all.effective_width)),
      "with no unstarted reservation the row is reviewPhaseSplit at its width");
    assert.deepEqual(phases(all), { cpuPhaseInFlight: 4, judgePhaseInFlight: 1, providerBound: all.effective_width });
  } finally {
    resetChildWork();
    await h.finish();
  }
});

test("W1-T16912 criterion 3: invariant:admission-unchanged — the split, the bound and the next pass's rows read as before for the held refills", { timeout: 60_000 }, async (t) => {
  fresh(t);
  const h = harness();
  try {
    await h.holdFourRefills();
    // Seven judge calls once ran together with no refusal: the adapter seeds the provider bound above the CPU width.
    const ledger = [...[0, 1, 2, 3, 4, 5, 6].map((i) => judgeCall(22300 + i, NOW - 30 * MINUTE + i * 1000, 10 * MINUTE)), ...h.rows];
    const row = capacityRow(t, ledger);
    assert.equal(row.provider_bound, 7);

    // What origin/main returns for these four reserved, unstarted refills.
    assert.deepEqual(reviewPhaseSplit(WIDTH), { cpuPhaseInFlight: 4, judgePhaseInFlight: 0, providerBound: 7 });
    assert.deepEqual(reviewAdmissionBound(WIDTH), { bound: 0, inFlight: 4 });
    assert.deepEqual(reviewAdmissionBound(WIDTH, undefined, 2), { bound: 2, inFlight: 2 });
    assert.deepEqual(reviewAdmissionBound(WIDTH, undefined, 4), { bound: 4, inFlight: 0 });

    // The next light pass admits and stands down exactly as before, and every row it writes reads as before.
    const mark = h.rows.length;
    h.setOpen(prs(105, 112));
    await runSweepLightPass(prs(105, 112), h.deps, fourLanes);
    await eventually(() => h.started.includes(109), "the later pass did not admit the next queued head");
    await quiet();
    const written = h.rows.slice(mark).filter((r) => r.step !== "review.capacity").map((r) =>
      [r.step, r.pr_number, r.width, r.in_flight, r.disposition, r.stand_down_reason].map((v) => String(v ?? "")).join(" ").trim());
    assert.ok(written.length > 0, "the later pass wrote rows");
    assert.equal(written.filter((w) => w.includes(BOUND_ZERO)).length, 0, "the later pass stood a head down at bound 0");
    assert.deepEqual(written, PINNED_NEXT_PASS_ROWS);
  } finally {
    await h.finish();
  }
});

/** The rows origin/main's next light pass writes over these held refills (step, PR, width, in-flight, disposition, reason). */
const OVERLAPPING = "post-review review already in flight for this head (admitted by an overlapping light pass)";
const PINNED_NEXT_PASS_ROWS: string[] = [
  "sweep.review_eligible 109", "sweep.review_eligible 110", "sweep.review_eligible 111", "sweep.review_eligible 112",
  "sweep.review_order_shadow  4",
  `sweep.disposed 105   ${OVERLAPPING}`, `sweep.disposed 106   ${OVERLAPPING}`,
  `sweep.disposed 107   ${OVERLAPPING}`, `sweep.disposed 108   ${OVERLAPPING}`,
  "sweep.review_admitted 109", "sweep.review_admitted 110", "sweep.review_admitted 111", "sweep.review_admitted 112",
  "sweep.disposed 109   post-review", "sweep.disposed 110   post-review", "sweep.disposed 111   post-review",
  "sweep.disposed 112   post-review",
];
