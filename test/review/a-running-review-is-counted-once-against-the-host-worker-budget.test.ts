import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  initialReviewCapacityState, selectAdaptiveReviewWidth,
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

test("W1-T17816 criterion 4: invariant:budget-never-passed — other workers and the width together fill the budget and never pass it", () => {
  for (let others = 0; others <= BUDGET - 1; others += 1) for (let reviews = 0; reviews <= 5; reviews += 1) {
    let state = initialReviewCapacityState(BOUNDS.maxWidth);
    let width = 0;
    for (let sample = 0; sample < 12; sample += 1) {
      const result = selectAdaptiveReviewWidth(state, POLICY,
        calm({ nowMs: 1_000_000 + sample * 61_000, activeWorkers: others + reviews, cpuPhaseReviewWorkers: reviews }), BOUNDS);
      state = result.state;
      width = result.decision.effectiveWidth;
    }
    assert.ok(others + width <= BUDGET, `${others} others and ${reviews} reviews give width ${width}`);
    if (others >= BUDGET - BOUNDS.baseWidth) assert.equal(others + width, BUDGET, `${others} others and ${reviews} reviews leave a slot unused`);
  }
});
