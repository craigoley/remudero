/**
 * W1-T17747 — a green pull request that waits for review holds a new build and a new fix round while any shortage of host
 * workers, CPU or memory keeps the review width down, and the build dispatch reads the whole queue for as long as the
 * sweep's own pace says the reading stands. On 2026-12-21 builds kept starting past 10 to 17 waiting pull requests.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_POLL_INTERVAL_MS } from "#src/lib/poll-interval.js";
import type { ReviewCapacityReason } from "#src/lib/review-capacity.js";
import {
  recordChildAdmissionReading, reviewPrecedence, reviewPrecedenceHold, WIDTH_REASON_YIELDS, yieldingFixClaim,
} from "#src/lib/review-precedence.js";

const CADENCE = DEFAULT_POLL_INTERVAL_MS;
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const head = (prNumber: number) => ({ prNumber, headSha: `green-${prNumber}`, checksState: "green" });

// The module keeps one process's readings, so each test starts well after the one before it.
let clock = Date.UTC(2026, 11, 21, 0, 0, 0);
const start = () => (clock += 100 * HOUR);

function rows(widthReason: string, prNumber: number, sinceMs: number): Record<string, unknown>[] {
  return [
    { step: "review.capacity", reason: widthReason },
    { step: "sweep.disposed", pr_number: prNumber, blocker: "awaiting-review", blocker_since: iso(sinceMs), head_sha: `green-${prNumber}` },
  ];
}

/** One pass: the whole queue holds #7, under the pass's own width decision. */
function pass(atMs: number, reason: string, waiting = [head(7)]): void {
  recordChildAdmissionReading(atMs, rows(reason, 7, atMs - 10 * CADENCE), waiting, [], { reason });
}

/** Five passes `gapMs` apart, the last at the returned time, so only this pace is remembered. */
function paced(gapMs: number, reason = "host-worker-budget"): number {
  const first = start();
  for (let i = 0; i <= 5; i++) pass(first + i * gapMs, reason);
  return first + 5 * gapMs;
}

function yields(reason: string): void {
  const now = start();
  const waitingGreenHeads = [{ prNumber: 7, sinceMs: now - 2 * CADENCE }];
  assert.equal(reviewPrecedence({ waitingGreenHeads, cadenceMs: CADENCE, nowMs: now, widthReason: reason }), "yield");
  let claimed = 0;
  const claim = yieldingFixClaim("light", () => { claimed += 1; return { admitted: true } as const; },
    rows(reason, 7, now - 2 * CADENCE), now, undefined, [head(7)]);
  const refused = claim({ prNumber: 9 });
  assert.equal(refused.admitted, false);
  assert.match(refused.admitted ? "" : refused.reason, new RegExp(`#7\\) and the review width is held by ${reason} `));
  assert.equal(claimed, 0, "the held round never reaches the claim");
  pass(now, reason);
  for (const surface of ["dispatch", "lane-refill"]) {
    const hold = reviewPrecedenceHold(surface, now, CADENCE);
    assert.equal(hold?.control, "REVIEW", surface);
    assert.match(hold?.detail ?? "", new RegExp(`held by ${reason}$`));
  }
}

test("W1-T17747 a memory-held review width makes new work yield", () => {
  yields("memory-reserve");
  yields("memory-pressure");
});

test("W1-T17747 a width held by other work's CPU makes new work yield", () => {
  yields("cpu-pressure-not-review");
});

// Typed as total, as the source map is: a reason added to ReviewCapacityReason compiles in neither until someone decides it.
const YIELDS: Record<ReviewCapacityReason, boolean> = {
  "host-worker-budget": true, "cpu-pressure": true, "cpu-pressure-not-review": true, "memory-pressure": true, "memory-reserve": true,
  "flow-allocation": false, "provider-refused": false, "provider-headroom": false, "provider-telemetry-unavailable": false,
  "telemetry-unavailable": false, "review-unhealthy": false, "review-latency-expanded": false, "review-latency-uncorroborated": false,
  "review-history-insufficient": false, "backlog-not-sustained": false, "healthy-window": false,
};

test("W1-T17747 every width reason has a stated precedence", () => {
  assert.deepEqual(WIDTH_REASON_YIELDS, YIELDS);
  const waitingGreenHeads = [{ prNumber: 7, sinceMs: 0 }];
  for (const [widthReason, held] of Object.entries(YIELDS)) {
    assert.equal(reviewPrecedence({ waitingGreenHeads, cadenceMs: CADENCE, nowMs: 2 * CADENCE, widthReason }), held ? "yield" : "proceed", widthReason);
  }
});

test("W1-T17747 a batch of fixes alone does not hide the waiting queue from the build dispatch", () => {
  const now = start();
  pass(now, "host-worker-budget");
  // The fix-only batch's own list holds no waiting head, and its ledger row still names the pass before.
  yieldingFixClaim("light", () => ({ admitted: true } as const), rows("backlog-not-sustained", 7, now - 10 * CADENCE), now, undefined, []);
  assert.equal(reviewPrecedenceHold("dispatch", now, CADENCE)?.control, "REVIEW");
});

test("W1-T17747 a reading stands for twice the longest recent gap between passes, and a sweep that stops lets builds start", () => {
  const slow = 7 * CADENCE;
  const last = paced(slow);
  assert.equal(reviewPrecedenceHold("dispatch", last + 2 * CADENCE + 1, CADENCE)?.control, "REVIEW", "the next pass still runs");
  assert.equal(reviewPrecedenceHold("dispatch", last + 2 * slow, CADENCE)?.control, "REVIEW");
  assert.equal(reviewPrecedenceHold("dispatch", last + 2 * slow + 1, CADENCE), undefined, "no pass for longer than that: no evidence of a wait");
  const quick = paced(CADENCE / 4);
  assert.equal(reviewPrecedenceHold("dispatch", quick + 2 * CADENCE, CADENCE)?.control, "REVIEW", "never under two cadences");
  assert.equal(reviewPrecedenceHold("dispatch", quick + 2 * CADENCE + 1, CADENCE), undefined, "the slow gaps have left the window");
});

test("W1-T17747 new work starts when no capacity shortage holds a waiting head", () => {
  const starts = (reason: string, waiting = [head(7)]) => {
    const now = start();
    pass(now, reason, waiting);
    assert.equal(reviewPrecedenceHold("dispatch", now, CADENCE), undefined, reason);
    const grant = yieldingFixClaim("light", () => ({ admitted: true } as const), rows(reason, 7, now - 10 * CADENCE), now, undefined, waiting)({ prNumber: 9 });
    assert.equal(grant.admitted, true, reason);
  };
  for (const reason of ["backlog-not-sustained", "provider-refused", "provider-headroom", "telemetry-unavailable", "healthy-window", "toString"]) starts(reason);
  starts("host-worker-budget", []);
  // The hold ends with the first pass whose queue is empty.
  const now = start();
  pass(now, "host-worker-budget");
  assert.equal(reviewPrecedenceHold("dispatch", now, CADENCE)?.control, "REVIEW", "positive control");
  pass(now + CADENCE, "host-worker-budget", []);
  assert.equal(reviewPrecedenceHold("dispatch", now + CADENCE, CADENCE), undefined);
});
