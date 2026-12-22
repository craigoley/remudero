/**
 * W1-T17761 — W1-T17747 made every shortage of host workers, CPU or memory hold new work while a green pull request waits
 * for review. A fix round repairs a pull request that is already in that queue, so the added shortages hold builds alone,
 * and a build's hold ends by 30 minutes however slow the sweep has been.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { DEFAULT_POLL_INTERVAL_MS } from "#src/lib/poll-interval.js";
import {
  fixChildPrecedenceHold, recordBuildDemandSince, recordChildAdmissionReading, resetPrecedenceReadings,
  reviewPrecedenceHold, yieldingFixClaim,
} from "#src/lib/review-precedence.js";

const CADENCE = DEFAULT_POLL_INTERVAL_MS;
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const WAITING = [{ prNumber: 7, headSha: "green-7", checksState: "green" }];
const RED = { prNumber: 9 };

/** The newest width decision, then #7 green and waiting, then #9 red for one minute. */
const rows = (widthReason: string): Record<string, unknown>[] => [
  { step: "review.capacity", reason: widthReason },
  { step: "sweep.disposed", pr_number: 7, blocker: "awaiting-review", blocker_since: new Date(NOW - 10 * CADENCE).toISOString(), head_sha: "green-7" },
  { step: "sweep.disposed", pr_number: 9, blocker: "ci-failing", blocker_since: new Date(NOW - CADENCE).toISOString(), head_sha: "red-9" },
];
const pass = (atMs: number, reason: string): void => recordChildAdmissionReading(atMs, rows(reason), WAITING, [], { reason });
const claimFix = (reason: string) =>
  yieldingFixClaim("light", () => ({ admitted: true } as const), rows(reason), NOW, undefined, WAITING)(RED);

beforeEach(() => {
  resetPrecedenceReadings();
  recordBuildDemandSince(undefined);
});

test("W1-T17761 criterion 1: a fix round for a queued pull request starts under memory-reserve, memory-pressure and cpu-pressure-not-review while a new build waits", () => {
  for (const reason of ["memory-reserve", "memory-pressure", "cpu-pressure-not-review"]) {
    resetPrecedenceReadings();
    pass(NOW, reason);
    assert.equal(reviewPrecedenceHold("dispatch", NOW, CADENCE)?.control, "REVIEW", `positive control: ${reason} holds the build`);
    assert.equal(claimFix(reason).admitted, true, `the sweep's own round under ${reason}`);
    assert.equal(fixChildPrecedenceHold(RED.prNumber, NOW, CADENCE), undefined, `the hosted fix child under ${reason}`);
    recordBuildDemandSince(NOW - 60 * CADENCE);
    assert.equal(claimFix(reason).admitted, true, `older build demand does not hold it under ${reason}`);
    recordBuildDemandSince(undefined);
  }
});

test("W1-T17761 criterion 2: a reading of the review queue holds a build for at most 30 minutes, however long the last gap between passes was", () => {
  pass(NOW - 40 * CADENCE, "host-worker-budget");
  pass(NOW, "host-worker-budget");
  assert.equal(reviewPrecedenceHold("dispatch", NOW + 30 * 60_000, CADENCE)?.control, "REVIEW");
  assert.equal(reviewPrecedenceHold("dispatch", NOW + 30 * 60_000 + 1, CADENCE), undefined, "a 40-minute gap holds for 30 minutes, not 80");
});

test("W1-T17761 criterion 3: invariant:same-fix-holds — host-worker-budget and cpu-pressure hold a new fix round as before", () => {
  for (const reason of ["host-worker-budget", "cpu-pressure"]) {
    resetPrecedenceReadings();
    pass(NOW, reason);
    const refused = claimFix(reason);
    assert.match(refused.admitted ? "" : refused.reason, new RegExp(`#7\\) and the review width is held by ${reason} `));
    assert.match(fixChildPrecedenceHold(RED.prNumber, NOW, CADENCE) ?? "", /#7/);
  }
});
