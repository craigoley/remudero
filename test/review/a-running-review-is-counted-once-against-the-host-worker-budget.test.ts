import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  initialReviewCapacityState, selectAdaptiveReviewWidth, selectRuntimeReviewWidth,
  type ReviewCapacityBounds, type ReviewCapacityObservation,
} from "#src/lib/review-capacity.js";
import {
  buildSweepEffects, DEFAULT_SWEEP_POLICY, registerChildWork, resetChildWork, resetReviewProviderBound,
} from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// W1-T17816 — active workers include the live review children, and the width is every CPU-phase review slot, taken ones
// included (reviewAdmissionBound subtracts the running reviews from it). Adding the two counted each running review twice.

const POLICY = DEFAULT_SWEEP_POLICY.reviewCapacity;
const BUDGET = POLICY.hostWorkerBudget;
const BOUNDS: ReviewCapacityBounds = {
  minWidth: DEFAULT_SWEEP_POLICY.reviewLaneMin, baseWidth: DEFAULT_SWEEP_POLICY.reviewLanes, maxWidth: DEFAULT_SWEEP_POLICY.reviewLaneMax,
};

/** A calm host with a long queue: only a count of workers can hold the width down. */
function calm(over: Partial<ReviewCapacityObservation>): ReviewCapacityObservation {
  return {
    nowMs: 1_000_000, queueDepth: 45, activeWorkers: 0, memAvailableMib: 20_000,
    cpuPsiSomeAvg10Pct: 1, cpuPsiFullAvg10Pct: 0, cpuWeightShare: 0.5, memoryPsiSomeAvg10Pct: 0, hostLoad1: 4, hostCpuCount: 8, reviewCpuChildren: 0,
    settlements: { failures: 0, timeouts: 0, successes: 5 },
    provider: { fresh: true, readable: true, refused: false, headroomPct: 80, reservePct: 5 },
    ...over,
  };
}

/** Starts reviews one by one while the width leaves room, sampling as the sweep does; returns how many end up running. */
function settle(others: number, over: Partial<ReviewCapacityObservation> = {}): number {
  let state = initialReviewCapacityState(BOUNDS.minWidth);
  let running = 0;
  for (let sample = 0; sample < 60; sample += 1) {
    const result = selectAdaptiveReviewWidth(state, POLICY,
      calm({ ...over, nowMs: 1_000_000 + sample * 61_000, activeWorkers: others + running, cpuPhaseReviewWorkers: running }), BOUNDS);
    state = result.state;
    if (result.decision.effectiveWidth > running) running += 1;
    assert.ok(others + running <= Math.max(BUDGET, others + BOUNDS.minWidth), `${others} others and ${running} reviews pass the budget`);
  }
  return running;
}

test("W1-T17816 criterion 1: reviews fill the slots other workers leave free, each counted once", () => {
  for (const others of [4, 5, 6, 7]) assert.equal(settle(others), BUDGET - others, `${others} other workers`);
});

test("W1-T17816 criterion 2: the learned cpu lane bound counts a running review once", () => {
  const pressed = { cpuPsiFullAvg10Pct: POLICY.cpuPsiLowPct + 1, laneCpuBound: 6 };
  const at = (over: Partial<ReviewCapacityObservation>) =>
    selectAdaptiveReviewWidth(initialReviewCapacityState(3), POLICY, calm({ ...pressed, ...over }), BOUNDS).decision;
  assert.notEqual(at({ activeWorkers: 6, cpuPhaseReviewWorkers: 3 }).reason, "cpu-pressure", "3 others and width 3 meet the bound of 6");
  assert.equal(at({ activeWorkers: 7, cpuPhaseReviewWorkers: 3 }).reason, "cpu-pressure", "4 others and width 3 pass it");
});

test("W1-T17816 criterion 3: a judging review and a posted one keep the count they had", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}review-counted-once-`));
  const reset = (): void => { resetChildWork(); resetReviewProviderBound(); };
  reset();
  t.after(() => { reset(); rmSync(root, { recursive: true, force: true }); });
  const child = (runId: string, phase: string): void =>
    registerChildWork({ runId, taskId: "W1-T17816", kind: "review", headSha: runId, reviewKey: runId, readPhase: () => phase });
  child("judging", "review:judge");
  child("posted", "review:posted");
  child("proofs", "review:proofs");
  child("setup", "review:setup");
  const rows: Array<Record<string, unknown>> = [];
  const effects = buildSweepEffects({
    owner: "acme", repo: "review-counted-once", config: { root } as never, ledgerPath: join(root, "state", "ledger.ndjson"),
    runId: "W1-T17816", plan: { tasks: [] } as never, policy: DEFAULT_SWEEP_POLICY,
    log: (step, extra) => { if (step === "review.capacity") rows.push(extra ?? {}); },
  });
  effects.selectAdaptiveReviewWidth!({ queueDepth: 9, nowMs: Date.parse("2026-11-14T12:00:00Z"), ledgerLines: [], activeWorkers: 7 });
  assert.equal(rows[0]?.local_cpu_workers, 6, "only the judging review leaves the local count");
  assert.equal(rows[0]?.workers_beside_width, 4, "the two reviews in setup and proofs are the width's; the posted one is still a worker");
});

/** Every way a sample can decide the width: each branch that sheds, holds or widens it. */
const SAMPLES: Record<string, Partial<ReviewCapacityObservation>> = {
  calm: {},
  "provider telemetry expired": { provider: { fresh: false, readable: false } },
  "provider unreadable": { provider: { fresh: true, readable: false } },
  "provider refused": { provider: { fresh: true, readable: true, refused: true, headroomPct: 0, reservePct: 5 } },
  "provider short of headroom": { provider: { fresh: true, readable: true, refused: false, headroomPct: 6, reservePct: 5 } },
  "short queue": { queueDepth: 1 },
  "host unread": { cpuPsiFullAvg10Pct: undefined },
  "cpu pressed by reviews": { cpuPsiFullAvg10Pct: 90, cpuPsiSomeAvg10Pct: 95 },
  "cpu pressed by others": { cpuPsiFullAvg10Pct: 90, cpuPsiSomeAvg10Pct: 95, hostLoad1: 40 },
  "cpu easing": { cpuPsiFullAvg10Pct: POLICY.cpuPsiLowPct + 1 },
  "past the learned lane bound": { cpuPsiFullAvg10Pct: POLICY.cpuPsiLowPct + 1, laneCpuBound: 3 },
  "memory pressed": { memoryPsiSomeAvg10Pct: POLICY.memoryPsiHighPct },
  "memory short": { memAvailableMib: POLICY.workerMemoryReserveMib - 1 },
  "reviews failing": { settlements: { failures: POLICY.unhealthySettlementThreshold, timeouts: 0, successes: 5 } },
  "no review history": { settlements: { failures: 0, timeouts: 0, successes: 0 } },
};

test("W1-T17816 criterion 4: invariant:budget-never-passed — other workers and the width together fill the budget and never pass it", (t) => {
  // FILL: on a calm host every slot the other workers leave is used, whatever the width started at.
  for (let others = 0; others < BUDGET; others += 1) for (const start of [BOUNDS.minWidth, BOUNDS.maxWidth]) {
    let state = initialReviewCapacityState(start);
    let width = 0;
    for (let sample = 0; sample < 40; sample += 1) {
      const reviews = Math.min(3, width);
      const result = selectAdaptiveReviewWidth(state, POLICY,
        calm({ nowMs: 1_000_000 + sample * 61_000, activeWorkers: others + reviews, cpuPhaseReviewWorkers: reviews }), BOUNDS);
      state = result.state;
      width = result.decision.effectiveWidth;
      assert.ok(others + width <= BUDGET, `calm: ${others} others and width ${width} pass the budget`);
    }
    assert.equal(others + width, BUDGET, `calm: ${others} others and width ${width} leave a slot unused`);
  }

  // NEVER PASS: any two kinds of sample in turn, from any width, with the other workers changing between them. Reviews
  // keep their floor of one slot, so a budget the other workers fill alone is the only sum above it.
  const kinds = Object.entries(SAMPLES);
  for (const [first, a] of kinds) for (const [second, b] of kinds) for (let start = BOUNDS.minWidth; start <= BOUNDS.maxWidth; start += 1) {
    let state = initialReviewCapacityState(start);
    for (let sample = 0; sample < 12; sample += 1) {
      const others = (sample * 5 + start) % BUDGET, reviews = sample % 4;
      const result = selectAdaptiveReviewWidth(state, POLICY, calm({
        ...(sample % 4 < 2 ? a : b), nowMs: 1_000_000 + sample * 601_000, activeWorkers: others + reviews, cpuPhaseReviewWorkers: reviews,
      }), BOUNDS);
      state = result.state;
      const width = result.decision.effectiveWidth;
      assert.ok(others + width <= BUDGET, `${first} then ${second}, sample ${sample} (${result.decision.reason}): ${others} others and width ${width}`);
    }
  }

  // THE SWEEP'S OWN READER: the provider snapshot expired, 5 other workers and 3 reviews in proofs already fill the budget.
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}review-budget-held-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reasons: string[] = [];
  const widths = Array.from({ length: 6 }, (_, sample) => selectRuntimeReviewWidth({
    root, queueDepth: 20, activeWorkers: 8, cpuPhaseReviewWorkers: 3, nowMs: Date.parse("2026-11-14T12:00:00Z") + sample * 61_000,
    ledgerLines: [], policy: POLICY, ...BOUNDS, cpuWeightShare: 0.5, log: () => undefined, onDecision: (reason) => reasons.push(reason),
    readHostObservation: () => ({ memAvailableMib: 20_000, cpuPsiSomeAvg10Pct: 1, cpuPsiFullAvg10Pct: 0, memoryPsiSomeAvg10Pct: 0 }),
  }));
  assert.ok(reasons.includes("provider-telemetry-unavailable"), `the expired snapshot decides: ${reasons.join(", ")}`);
  assert.deepEqual(widths, widths.map(() => BUDGET - 5), "the width stays at the three slots the other workers leave");
});
