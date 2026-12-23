/**
 * W1-T18455 — A REVIEW THAT WAITS FOR CPU IS NOT A SLOW REVIEW. MEASURED 2026-12-23, 17:26Z to 17:37Z: proofs stood in line
 * on a full host, the review width read that as slow reviews, and Console went from 4 reviews at once to 1 while five
 * green pull requests waited. Starting fewer reviews makes no proof in the line faster.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { selectAdaptiveReviewWidth, summarizeReviewSettlements, type ReviewCapacityPolicy } from "#src/lib/review-capacity.js";
import { asyncProofSpawnerWith, reviewLanePr, reviewProofWaits } from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MIN = 60_000;
/** plan/policy.yaml `sweep.reviewCapacity`, as the width suites use it. */
const POLICY: ReviewCapacityPolicy = {
  hostWorkerBudget: 8, workerMemoryReserveMib: 1536, healthyWindowSamples: 3, sampleCadenceMs: MIN, telemetryCadenceMs: 5 * MIN,
  cpuPsiLowPct: 5, memoryPsiLowPct: 5, memoryPsiHighPct: 15, providerAllowancePct: 2, settlementWindowMs: 30 * MIN,
  unhealthySettlementThreshold: 2, minHealthySettlements: 1, latencyExpansionRatio: 2,
};

/** The width after five 10-minute reviews that follow five of 3 minutes, each of the later ones `waitMs` of it in line. */
function widthAfter(waitMs: number | undefined): { width: number; reason: string } {
  const nowMs = Date.now();
  const lines = [180, 150, 120, 90, 60, 25, 20, 15, 10, 5].flatMap((ago, i) => {
    const end = nowMs - ago * MIN, late = ago < 30, sha = `sha${i}`, at = (ms: number) => new Date(ms).toISOString();
    return [
      { step: "sweep.post_review.attempt", pr_number: i, head_sha: sha, ts: at(end - (late ? 10 : 3) * MIN) },
      { step: "review.posted", head_sha: sha, proof_exec: ["executed_pass"], ...(late && waitMs !== undefined ? { proof_wait_ms: waitMs } : {}), ts: at(end - 1) },
      { step: "sweep.post_review.done", pr_number: i, head_sha: sha, ts: at(end) },
    ];
  });
  const { decision } = selectAdaptiveReviewWidth({ effectiveWidth: 4, healthySamples: 0 }, POLICY, {
    nowMs, queueDepth: 9, activeWorkers: 0, memAvailableMib: 9_000, cpuPsiSomeAvg10Pct: 80, cpuPsiFullAvg10Pct: 8, cpuWeightShare: 1,
    memoryPsiSomeAvg10Pct: 0, provider: { fresh: true, readable: true, headroomPct: 40, reservePct: 5, ageMs: 1_000 },
    settlements: summarizeReviewSettlements(lines, nowMs, POLICY.settlementWindowMs),
  }, { baseWidth: 4, minWidth: 1, maxWidth: 5 });
  return { width: decision.effectiveWidth, reason: decision.reason };
}

test("W1-T18455 criterion 1: reviews that took long because their proofs stood in line keep the review width", () => {
  const { width, reason } = widthAfter(7 * MIN);
  assert.equal(width, 4, reason);
  assert.notEqual(reason, "review-latency-expanded");
});

test("W1-T18455 criterion 2: invariant:slow-work-still-narrows — reviews whose own work took longer narrow the width", () => {
  for (const waitMs of [undefined, 0, MIN]) {
    const { width, reason } = widthAfter(waitMs);
    assert.equal(reason, "review-latency-expanded", String(waitMs));
    assert.ok(width < 4);
  }
});

test("W1-T18455 criterion 3: only time in which a proof waits and none runs counts, once for proofs that wait side by side", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { dir } = ownedFixtureDir(t, "proof-stood-still");
  const admissions: Array<() => void> = [];
  const spawn = asyncProofSpawnerWith(() => new Promise((resolve) => admissions.push(() => resolve({ release() {} }))));
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
  await reviewLanePr.admitted({}, Date.now(), async () => {
    const waits = reviewProofWaits()!, gate = join(dir, "gate");
    const first = spawn(process.execPath, ["-e", `while (!require("fs").existsSync(${JSON.stringify(gate)}));`], dir, 60_000);
    const second = spawn(process.execPath, ["-e", ""], dir, 60_000);
    await settled();
    t.mock.timers.tick(4 * MIN);
    assert.equal(waits.stoodStillMs(), 4 * MIN, "two proofs that wait together stand still once");
    admissions[0]!();
    await settled();
    t.mock.timers.tick(9 * MIN);
    assert.equal(waits.stoodStillMs(), 4 * MIN, "while one runs the review does not stand still");
    writeFileSync(gate, "");
    await first;
    t.mock.timers.tick(2 * MIN);
    assert.equal(waits.stoodStillMs(), 6 * MIN, "now the second only waits");
    admissions[1]!();
    await second;
    t.mock.timers.tick(5 * MIN);
    assert.equal(waits.stoodStillMs(), 6 * MIN);
  });
  assert.equal(reviewProofWaits(), undefined, "a proof outside a review has nothing to count");
});
