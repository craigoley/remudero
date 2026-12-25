import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  initialReviewCapacityState, selectAdaptiveReviewWidth, selectRuntimeReviewWidth,
  type ReviewCapacityBounds, type ReviewCapacityObservation, type RuntimeReviewCapacityInput,
} from "#src/lib/review-capacity.js";
import { cpuLaneBound } from "#src/lib/lane-governor.js";
import { DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// OBSERVED on the Azure host 2026-12-23..25: with more than eight workers running, most of them waiting on a model, the
// review width fell to 1 while green pull requests queued. The same rows carried a learned CPU bound of 39 to 67 lanes.

type HostReviewObservation = ReturnType<NonNullable<RuntimeReviewCapacityInput["readHostObservation"]>>;
const POLICY = DEFAULT_SWEEP_POLICY.reviewCapacity;
const ROW = POLICY.hostWorkerBudget;
const BOUNDS: ReviewCapacityBounds = {
  minWidth: DEFAULT_SWEEP_POLICY.reviewLaneMin, baseWidth: DEFAULT_SWEEP_POLICY.reviewLanes, maxWidth: DEFAULT_SWEEP_POLICY.reviewLaneMax,
};
/** The bound the lane governor learns on 8 cores from a build lane that uses 0.13 of one. */
const LEARNED = cpuLaneBound(8, { baselineCpus: 0.4, perLaneCpus: 0.13 })!;
/** The host half of the 2026-12-25T02:26:58Z review.capacity row; its memory is that of a sample above the reserve. */
const HOST: HostReviewObservation = { memAvailableMib: 6750, cpuPsiSomeAvg10Pct: 70.17, cpuPsiFullAvg10Pct: 21.61, memoryPsiSomeAvg10Pct: 0.85, hostLoad1: 45.69, hostCpuCount: 8 };

/** The width of six samples in a row through the reader the sweep calls, and the last review.capacity row it wrote. */
function widths(t: TestContext, over: { host?: Partial<HostReviewObservation>; laneCpuBound?: number; workers?: number }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}review-worker-budget-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rows: Array<Record<string, unknown>> = [];
  const seen = Array.from({ length: 6 }, (_, sample) => selectRuntimeReviewWidth({
    root, queueDepth: 9, activeWorkers: over.workers ?? 12, cpuPhaseReviewWorkers: 1, nowMs: Date.parse("2026-12-25T02:00:00Z") + sample * 301_000,
    ledgerLines: [], policy: POLICY, ...BOUNDS, cpuWeightShare: 0.285, ...(over.laneCpuBound === undefined ? {} : { laneCpuBound: over.laneCpuBound }),
    log: (step, extra) => { if (step === "review.capacity") rows.push(extra ?? {}); }, readHostObservation: () => ({ ...HOST, ...over.host }),
  }));
  return { seen, row: rows.at(-1)! };
}

test("W1-T18839 criterion 1: more workers than cores leave reviews their base lanes when the learned CPU bound has room", (t) => {
  assert.ok(LEARNED > 12, `fixture: the learned bound ${LEARNED} has room for twelve workers`);
  const { seen, row } = widths(t, { laneCpuBound: LEARNED });
  assert.deepEqual(seen, seen.map(() => BOUNDS.baseWidth), "eleven other workers cost no review lane");
  assert.equal(row.worker_budget, LEARNED, "the row names the budget it was held to");
  assert.equal(row.lane_cpu_bound, LEARNED);
});

test("W1-T18839 criterion 2: invariant:no-learned-bound-keeps-the-policy-count", (t) => {
  assert.equal(widths(t, {}).seen.at(-1), BOUNDS.minWidth, "no bound learned: the policy count sheds as before");
  assert.equal(widths(t, { laneCpuBound: ROW - 2, workers: 5, host: { cpuPsiSomeAvg10Pct: 1, cpuPsiFullAvg10Pct: 0 } }).seen.at(-1), BOUNDS.baseWidth,
    "a bound below the policy count does not lower it on a calm host");
});

test("W1-T18839 criterion 3: invariant:pressure-still-sheds", () => {
  const at = (over: Partial<ReviewCapacityObservation>) => selectAdaptiveReviewWidth(initialReviewCapacityState(BOUNDS.baseWidth), POLICY, {
    ...HOST, nowMs: 1_000_000, queueDepth: 9, activeWorkers: 12, cpuPhaseReviewWorkers: 1, cpuWeightShare: 0.285, laneCpuBound: LEARNED, reviewCpuChildren: 1,
    settlements: { failures: 0, timeouts: 0, successes: 5 }, provider: { fresh: true, readable: true, refused: false, headroomPct: 38, reservePct: 5 }, ...over,
  }, BOUNDS).decision;
  const sheds: Array<[string, Partial<ReviewCapacityObservation>]> = [
    ["memory-reserve", { memAvailableMib: POLICY.workerMemoryReserveMib - 1 }],
    ["memory-pressure", { memoryPsiSomeAvg10Pct: POLICY.memoryPsiHighPct }],
    ["cpu-pressure", { cpuPsiFullAvg10Pct: 90, cpuPsiSomeAvg10Pct: 91 }],
    ["cpu-pressure", { activeWorkers: LEARNED }],
    ["provider-refused", { provider: { fresh: true, readable: true, refused: true, headroomPct: 0, reservePct: 5 } }],
  ];
  for (const [reason, over] of sheds) {
    const decision = at(over);
    assert.equal(decision.reason, reason);
    assert.ok(decision.effectiveWidth < BOUNDS.baseWidth, `${reason} sheds a lane`);
  }
});
