import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isMap, isScalar, parseDocument } from "yaml";
import { policyPath } from "#src/lib/policy.js";
import {
  initialReviewCapacityState,
  selectAdaptiveReviewWidth,
  type ReviewCapacityObservation,
} from "#src/lib/review-capacity.js";
import { DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const { reviewCapacity, reviewLanes, reviewLaneMin, reviewLaneMax } = DEFAULT_SWEEP_POLICY;
const bounds = { baseWidth: reviewLanes, minWidth: reviewLaneMin, maxWidth: reviewLaneMax };

function decide(priorWidth: number, fullPsi: number) {
  const observation: ReviewCapacityObservation = {
    nowMs: 0,
    queueDepth: 6,
    activeWorkers: 0,
    memAvailableMib: 20_000,
    cpuPsiFullAvg10Pct: fullPsi,
    cpuPsiSomeAvg10Pct: 80,
    cpuWeightShare: 13 / 16, // (1 - 13/16) * 80 predicts 15 full PSI.
    memoryPsiSomeAvg10Pct: 0,
    settlements: { successes: 3, failures: 0, timeouts: 0 },
    provider: { fresh: true, readable: true, headroomPct: 80, reservePct: 2 },
  };
  return selectAdaptiveReviewWidth(initialReviewCapacityState(priorWidth), reviewCapacity, observation, bounds).decision;
}

test("W1-T11274 criterion 1: shipped review width returns to base at or below full PSI 15", () => {
  assert.ok(reviewLaneMin < reviewLanes, "the starting width is below base");
  assert.equal(decide(reviewLaneMin, 14.99).effectiveWidth, reviewLanes);
  assert.equal(decide(reviewLaneMin, 15).effectiveWidth, reviewLanes);
  assert.equal(decide(reviewLaneMin, 15.01).effectiveWidth, reviewLaneMin);
});

test("W1-T11274 criterion 1: shipped review width sheds above full PSI 30 at a prediction of 15", () => {
  assert.equal(decide(reviewLanes, 30).effectiveWidth, reviewLanes);
  const shed = decide(reviewLanes, 30.01);
  assert.equal(shed.reason, "cpu-pressure");
  assert.equal(shed.effectiveWidth, reviewLanes - 1);
});

// @source-text-subject: plan/policy.yaml — the acceptance criterion requires the CPU row's comment.
test("W1-T11274 criterion 1: the policy row documents the recovery ruling and the resulting shed formula", () => {
  const document = parseDocument(readFileSync(policyPath(REPO_ROOT), "utf8"));
  const capacity = document.getIn(["sweep", "reviewCapacity"], true);
  assert.ok(isMap(capacity));
  const key = capacity.items.find(({ key }) => isScalar(key) && key.value === "cpuPsiLowPct")?.key;
  assert.ok(isScalar(key) && key.commentBefore, "the CPU policy row has a comment");
  assert.match(key.commentBefore, /2026-11-03 operator ruling/);
  assert.match(key.commentBefore, /full PSI <= 15/);
  assert.match(key.commentBefore, /full PSI > max\(15, predicted full PSI\) \+ 15/);
});
