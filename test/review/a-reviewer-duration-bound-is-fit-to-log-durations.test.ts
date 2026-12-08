import assert from "node:assert/strict";
import { test } from "node:test";
import { median, MIN_POINTS } from "#src/lib/host-resource-gardener.js";
import { escalatedReviewerTailBound, REVIEWER_TAIL_RECENT_CALLS, REVIEWER_TAIL_STOPPED_STEP, reviewerDurationTail } from "#src/lib/reviewer-duration-tail.js";

const MODEL = "heavy-tailed-route";
/** The reviewer's own clock bound in plan/policy.yaml (workerAbandon). */
const CLOCK_BOUND_MS = 7_200_000;

function call(worker_duration_ms: number, routed_model = MODEL): Record<string, unknown> {
  return { step: "review.reviewer", subtype: "success", verdict: "success", routed_model, worker_duration_ms,
    tokens: { input: 10, output: 10 }, served_model: routed_model };
}

function stop(observed_duration_ms: number, routed_model = MODEL): Record<string, unknown> {
  return { step: REVIEWER_TAIL_STOPPED_STEP, routed_model, observed_duration_ms };
}

function cycle(values: readonly number[], length: number): number[] {
  return Array.from({ length }, (_, i) => values[i % values.length]!);
}

/** origin/main's rule: the median plus three sigmas of the raw durations' MAD. */
function linearBound(ms: readonly number[]): number {
  const center = median(ms);
  return center + 3 * (1.4826 * median(ms.map((x) => Math.abs(x - center))));
}

/** The log-space rule: the median duration times exp(three sigmas of the MAD of the logs from their median). */
function logBound(ms: readonly number[]): number {
  const logs = ms.map((x) => Math.log(x));
  const center = median(logs);
  const d = median(logs.map((ln) => Math.abs(ln - center)));
  return median(ms) * Math.exp(3 * (1.4826 * d));
}

const close = (actual: number | undefined, expected: number) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= 1e-9 * expected, `${actual} != ${expected}`);

const SKEWED = [60_000, 90_000, 120_000, 150_000, 180_000, 240_000, 300_000, 600_000, 1_200_000, 2_400_000];
const NARROW = [300_000, 330_000, 360_000, 390_000, 420_000];
/** Every duration window this suite fits, for criterion 3. */
const FIXTURES: number[][] = [cycle(SKEWED, 50), cycle(NARROW, 50), [100, 100, 100, 100],
  [80, 90, 110, 120, 5000], [900, 1000, 1000, 1100], [100, 100, 100, 100, 150, 160, 170, 180]];

test("W1-T16321 criterion 1: a right-skewed model's bound is its median times exp of three log-MAD sigmas, so a 30 minute review finishes", () => {
  const durations = cycle(SKEWED, 50);
  const bound = reviewerDurationTail(durations.map((ms) => call(ms)), MODEL);
  const logs = durations.map((ms) => Math.log(ms));
  const d = median(logs.map((ln) => Math.abs(ln - median(logs))));
  close(bound, median(durations) * Math.exp(3 * 1.4826 * d));
  assert.equal(median(durations), 210_000);
  assert.ok(bound! > 4_500_000 && bound! < 4_650_000, `about 4.58 million ms, got ${bound}`);
  const mainBound = linearBound(durations);
  assert.ok(mainBound > 670_000 && mainBound < 685_000, `origin/main's value is about 677,000 ms, got ${mainBound}`);
  assert.ok(mainBound < bound!);
  // The stop timer arms at the escalated bound (no prior stop): a run at 1,800,000 ms finishes under it.
  const armed = escalatedReviewerTailBound(bound, 0, CLOCK_BOUND_MS);
  assert.ok(armed !== undefined && 1_800_000 < armed);
});

test("W1-T16321 criterion 2: the log fit keeps the window, the counted stops, the oldest-completion cut, the served-no-model rule and the floor", () => {
  // Only the latest REVIEWER_TAIL_RECENT_CALLS calls count: older calls at either extreme leave the bound alone.
  const recent = cycle(SKEWED, REVIEWER_TAIL_RECENT_CALLS);
  for (const olderMs of [1_000, 50_000_000]) {
    const rows = [...Array.from({ length: 200 }, () => call(olderMs)), ...recent.map((ms) => call(ms))];
    close(reviewerDurationTail(rows, MODEL), logBound(recent));
  }
  // A duration-tail stop counts at its observed_duration_ms; a stop older than the oldest completion is left out.
  const completions = [100_000, 110_000, 120_000, 130_000];
  const rows = [stop(9_000_000), ...completions.map((ms) => call(ms)), stop(400_000), stop(500_000)];
  const counted = [...completions, 400_000, 500_000];
  close(reviewerDurationTail(rows, MODEL), logBound(counted));
  assert.ok(logBound(counted) > linearBound(counted), "the fixture separates the log fit from origin/main's");
  // A call that served no model (W1-T15942) is left out.
  const noModel = { ...call(5_000_000), tokens: { input: 0, output: 0 }, served_model: null };
  close(reviewerDurationTail([...rows, noModel], MODEL), logBound(counted));
  // Fewer than MIN_POINTS calls return undefined.
  assert.equal(MIN_POINTS, 4);
  assert.equal(reviewerDurationTail(completions.slice(0, MIN_POINTS - 1).map((ms) => call(ms)), MODEL), undefined);
  close(reviewerDurationTail(completions.map((ms) => call(ms)), MODEL), Math.max(linearBound(completions), logBound(completions)));
});

/** mulberry32: a small seeded generator, so the windows are the same on every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("W1-T16321 criterion 3: invariant:never-below-main — the bound is never below origin/main's value for the same rows", () => {
  const random = seeded(16321);
  const windows: number[][] = [];
  for (let w = 0; w < 200; w++) {
    const size = 5 + Math.floor(random() * 46);
    const sigma = 0.05 + random() * 1.6;
    const scale = 10_000 + random() * 600_000;
    windows.push(Array.from({ length: size }, () => {
      const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
      // Every fifth window rounds to whole seconds, so ties and repeated values are drawn too.
      const ms = scale * Math.exp(sigma * normal);
      return w % 5 === 0 ? Math.max(1000, Math.round(ms / 1000) * 1000) : ms;
    }));
  }
  assert.ok(windows.some((ms) => ms.length % 2 === 0) && windows.some((ms) => ms.length % 2 === 1));
  let raised = 0;
  for (const ms of [...windows, ...FIXTURES]) {
    const bound = reviewerDurationTail(ms.map((x) => call(x)), MODEL)!;
    const main = linearBound(ms);
    assert.ok(bound >= main, `bound ${bound} is below origin/main's ${main} for ${ms.length} durations`);
    if (bound > main * (1 + 1e-9)) raised++;
  }
  assert.ok(raised > 100, `the log fit raises the bound on most right-skewed windows, raised ${raised}`);
});

test("W1-T16321 criterion 4: invariant:tight-window-still-stops — no spread keeps its median and a narrow window still stops far past it", () => {
  assert.equal(reviewerDurationTail([100, 100, 100, 100].map((ms) => call(ms)), MODEL), 100);
  const narrow = cycle(NARROW, 50);
  const bound = reviewerDurationTail(narrow.map((ms) => call(ms)), MODEL)!;
  close(bound, Math.max(linearBound(narrow), logBound(narrow)));
  assert.ok(logBound(narrow) > linearBound(narrow), "the narrow window is fit in log space");
  assert.ok(bound < 2 * 420_000, `a run far past every recent call is still stopped, bound ${bound}`);
  // The stop the runReview cases exercise: a 100 ms window still stops at 100, and a repeat stop doubles it.
  assert.equal(escalatedReviewerTailBound(100, 0, 55_000), 100);
  assert.equal(escalatedReviewerTailBound(100, 1, 55_000), 200);
});
