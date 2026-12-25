import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { flowPrs, flowSamples, flowStageStats } from "#src/lib/flow-gardener.js";

const NOW = Date.parse("2026-12-25T00:27:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const KEY = "code:ci_green_to_review_eligible:all";
const stamp = (ms: number) => fixedClock(ms).iso();
const sha = (n: number) => n.toString(16).padStart(40, "0");

/** One merged pull request whose head became eligible for review at these minutes after its checks went green. */
function merged(number: number, daysAgo: number, ...eligibleAfterGreen: number[]) {
  const mergedMs = NOW - daysAgo * DAY - MIN;
  const green = mergedMs - 60 * MIN;
  const row = (step: string, ms: number, extra: Record<string, unknown> = {}) =>
    ({ pr_number: number, head_sha: sha(number), run_id: "RUN-1", task_id: "W1-T1", ts: stamp(ms), step, ...extra });
  return {
    number, green,
    rows: [
      row("pr.opened", green - 30 * MIN),
      ...eligibleAfterGreen.map((minutes, i) => row("sweep.review_eligible", green + minutes * MIN, { review_key: `${number}-${i}` })),
      row("pr.terminal", mergedMs + MIN, { state: "merged", merged_at: stamp(mergedMs) }),
    ],
  };
}

const samplesOf = (prs: ReturnType<typeof merged>[]) => {
  const green = new Map(prs.map((pr) => [pr.number, pr.green]));
  return flowSamples(flowPrs(prs.flatMap((pr) => pr.rows)), () => undefined,
    (pr) => ({ headSha: sha(pr.number), completedMs: green.get(pr.number)! })).filter((sample) => sample.key === KEY);
};
const stageOf = (prs: ReturnType<typeof merged>[]) => flowStageStats(samplesOf(prs), NOW).find((stat) => stat.key === KEY);

/** A week in which two of ten reviews could start before green, and the others waited 4 minutes. */
const week = Array.from({ length: 10 }, (_, i) => merged(100 + i, 2 + (i % 5), i < 2 ? -10 : 4));

test("W1-T18883: a head that was eligible before its checks went green counts as 0 minutes", () => {
  assert.deepEqual(samplesOf([merged(1, 0, -12), merged(2, 0, 0), merged(3, 0, 7)]).map((sample) => sample.value), [0, 0, 7]);
  // Eligible again later, as after an edited description: the review could already start before green.
  assert.deepEqual(samplesOf([merged(4, 0, -12, 40)]).map((sample) => sample.value), [0]);
});

test("W1-T18883: a day on which more reviews could start early is not reported as a slowdown", () => {
  // Six of ten start early, and the four that are left waited longer than usual.
  const today = Array.from({ length: 10 }, (_, i) => merged(200 + i, 0, i < 6 ? -10 : 12));
  const stage = stageOf([...week, ...today]);
  assert.deepEqual(stage?.current, { n: 10, p50: 0, p90: 12 });
  assert.equal(stage?.regressed, false);
});

test("W1-T18883: a day on which reviews can start much later is still reported as a slowdown", () => {
  const today = Array.from({ length: 10 }, (_, i) => merged(300 + i, 0, i < 2 ? -10 : 12));
  const stage = stageOf([...week, ...today]);
  assert.equal(stage?.current?.p50, 12);
  assert.equal(stage?.baseline?.p50, 4);
  assert.equal(stage?.regressed, true);
});

test("W1-T18883: when most reviews can start early, slower late ones still show in the 9-in-10 figure of both windows", () => {
  const usual = Array.from({ length: 10 }, (_, i) => merged(400 + i, 2 + (i % 5), i < 6 ? -10 : 4));
  const today = Array.from({ length: 10 }, (_, i) => merged(500 + i, 0, i < 6 ? -10 : 40));
  const stage = stageOf([...usual, ...today]);
  // Both windows are measured the same way, from the same rows: no figure from the old way is compared with a new one.
  assert.deepEqual(stage?.baseline, { n: 10, p50: 0, p90: 4, source: "rolling" });
  assert.deepEqual(stage?.current, { n: 10, p50: 0, p90: 40 });
});
