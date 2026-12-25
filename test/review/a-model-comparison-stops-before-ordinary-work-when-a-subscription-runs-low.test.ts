/** A subscription that runs low serves ordinary work first: every kind of comparison stops at more headroom, and its row says how much was left. */
import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { runTrialBuildPair } from "#src/lib/model-trial-builds.js";
import type { ModelTrial } from "#src/lib/model-trial.js";
import { shadowPairAdmission } from "#src/lib/review-shadow-pairs.js";
import { pairTrialReviews, trialReviewsHead } from "#src/lib/review-trial-pairs.js";
import { workerHeadroomTiming } from "#src/lib/worker.js";
import { providerEligibility, type ProviderCapacity } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const RESERVE = 5;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-03-05T00:00:00.000Z");
const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "balanced", pairedBuilds: true, reviews: true, startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old" }, candidate: { modelId: "claude-new" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2026-04-11" },
};
const used = (usedPercent: number, hoursToReset = 72): ProviderCapacity => ({ provider: "claude", readable: true,
  windows: [{ name: "weekly", usedPercent, resetsAt: new Date(NOW + hoursToReset * HOUR).toISOString() }] });
const ordinary = (capacity: ProviderCapacity): boolean => providerEligibility(capacity, RESERVE, workerHeadroomTiming(NOW)).eligible;

/** A sealed build pair of one task: how many copies started, and its row. */
async function buildPair(t: TestContext, capacity: ProviderCapacity): Promise<{ started: number; row: Row }> {
  const rows: Row[] = [];
  let started = 0;
  await withLiveWritesAllowed(() => runTrialBuildPair({
    task: { id: "W1-T7", type: "implement", acceptance: [{ claim: "it ships", proof: "grep: BUILT in notes.txt" }] },
    stateDir: join(ownedFixtureDir(t, "comparison-reserve").dir, "state"), capacity: async () => capacity,
    settings: () => ({ effort: "high", reservePercent: RESERVE, memoryFloorMib: 1000 }), availableMib: () => 2000,
    clock: fixedClock(NOW), trials: () => [TRIAL], log: (step, fields) => { rows.push({ step, ...fields }); },
    grade: async () => ({ verdict: "pass", reasons: [] }) as never,
    dispatchAttempt: async (request) => {
      started += 1;
      return { headDir: "/head", headSha: "a".repeat(40), servedModel: request.pin.model, billingMode: "subscription", costUsd: 1,
        pushedRef: null, prUrl: null, breach: null, cleanup: () => {} } as never;
    },
  }));
  assert.equal(rows.length, 1);
  return { started, row: rows[0]! };
}

/** Both models' reviews of one failed head: how many started, and the row. Each call takes a head of its own, since a head is paired once. */
let nextHead = 1;
async function reviewPair(capacity: ProviderCapacity): Promise<{ started: number; row: Row }> {
  const head = (n: number) => ({ prUrl: `https://github.com/acme/remudero/pull/${n}`, headSha: n.toString(16).padStart(40, "0") });
  while (!trialReviewsHead(TRIAL.id, { verdict: "FAIL", ...head(nextHead) })) nextHead += 1;
  const target = head(nextHead++);
  const rows: Row[] = [];
  let started = 0;
  await pairTrialReviews(target, {
    postedReviews: async () => [{ ts: new Date(NOW).toISOString(), step: "review.posted", pr_url: target.prUrl, head_sha: target.headSha, state: "failure",
      evaluator_provenance: { provider: "codex", requestedModel: "gpt-live" }, decision_verdict: { criteria: [{ claim: "it ships", met: false }] } }],
    capacity: async () => capacity, reservePercent: RESERVE, trials: () => [TRIAL], clock: fixedClock(NOW), log: (row) => rows.push(row),
    runShadow: async () => { started += 1; return { verdict: "FAIL", criteria: [{ claim: "it ships", met: false }], costUsd: 0.1 }; },
  });
  assert.equal(rows.length, 1);
  return { started, row: rows[0]! };
}
const shadow = (capacity: ProviderCapacity) => shadowPairAdmission({ provider: "codex" }, "claude-old", capacity, RESERVE);

test("with 8% of the subscription left ordinary work starts and no comparison does", async (t) => {
  assert.equal(ordinary(used(92)), true, "the control: a build or a fix still starts");
  assert.equal((await buildPair(t, used(92))).started, 0);
  assert.equal((await reviewPair(used(92))).started, 0);
  assert.equal(shadow(used(92)).admitted, false);
  // In a window's last day ordinary work may use the whole of it, and a comparison still stops at the same point.
  assert.equal(ordinary(used(99, 2)), true);
  assert.equal((await buildPair(t, used(92, 2))).started, 0);
  assert.equal((await reviewPair(used(92, 2))).started, 0);
  assert.equal(shadow(used(92, 2)).admitted, false);
});

test("with 11% left every kind of comparison still starts", async (t) => {
  assert.equal((await buildPair(t, used(89))).started, 2);
  assert.equal((await reviewPair(used(89))).started, 2);
  assert.equal(shadow(used(89)).admitted, true);
});

test("a comparison that gave way to ordinary work is recorded as skipped for headroom, with what was left", async (t) => {
  const { row: build } = await buildPair(t, used(92));
  assert.deepEqual([build.outcome, build.kind, build.headroom_percent], ["skipped", "quota", 8]);
  assert.match(String(build.reason), /no room for a comparison beside ordinary work/);
  const { row: review } = await reviewPair(used(92));
  assert.deepEqual([review.outcome, review.headroom_percent], ["skipped", 8]);
  assert.match(String(review.reason), /no Claude subscription headroom for a comparison/);
  const second = shadow(used(92));
  assert.ok(!second.admitted);
  assert.deepEqual([second.short, second.headroomPercent], ["headroom", 8]);
  assert.match(second.reason, /8% remaining, reserve 10%/);
});
