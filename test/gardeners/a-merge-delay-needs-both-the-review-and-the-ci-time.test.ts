import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { flowPrs, flowSamples } from "#src/lib/flow-gardener.js";

const MERGED = Date.parse("2026-12-25T09:14:38Z");
const MIN = 60_000;
const KEY = "gardener:ready_to_merged:full";

/** One merged gardener pull request, reviewed this many minutes before its merge, or with no review row. */
function rowsOf(number: number, reviewedBefore?: number) {
  const row = (step: string, ms: number, extra: Record<string, unknown>) =>
    ({ pr_number: number, head_sha: `head${number}`, run_id: "GARDEN-1", ts: fixedClock(ms).iso(), step, ...extra });
  return [
    row("plan.miss_filed", MERGED - 25 * MIN, {}),
    ...(reviewedBefore === undefined ? [] : [
      row("review.posted", MERGED - reviewedBefore * MIN, { state: "success" }),
      row("automerge.armed", MERGED - reviewedBefore * MIN + 30_000, {}),
    ]),
    row("pr.terminal", MERGED + MIN, { state: "merged", merged_at: fixedClock(MERGED).iso() }),
  ];
}

/** The merge delay reported for one pull request, by when CI ended before the merge; undefined is a pull request whose CI was not read. */
const delayOf = (reviewedBefore: number | undefined, ciDoneBefore: number | undefined) =>
  flowSamples(flowPrs(rowsOf(1, reviewedBefore)), () => ciDoneBefore === undefined ? undefined : { minutes: 20, doneMs: MERGED - ciDoneBefore * MIN })
    .filter((sample) => sample.key === KEY).map((sample) => sample.value);

test("a pull request whose CI was not read reports no merge delay", () => {
  // #23955: its review passed 14.9 minutes before the merge, and CI ran until 3 seconds before it.
  assert.deepEqual(delayOf(14.9, undefined), []);
  assert.deepEqual(delayOf(14.9, 0.05), [0.1]);
});

test("a pull request with no review time reports no merge delay", () => {
  assert.deepEqual(delayOf(undefined, 19.4), []);
  assert.deepEqual(delayOf(undefined, undefined), []);
});

test("a merge delay still runs from the later of the review and green CI", () => {
  assert.deepEqual(delayOf(10.7, 19.4), [10.7]);
  assert.deepEqual(delayOf(19.4, 10.7), [10.7]);
  assert.deepEqual(delayOf(5, -1), [0], "a CI run stamped after the merge is no delay");
});
