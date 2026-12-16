/**
 * W1-T17142 — a green head waiting for review holds a new build or fix round while CPU pressure holds the review
 * width (operator 2026-12-16 18:47Z, "Reviews first, same bound"). The CPU bound is unchanged; only who starts next is.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_POLL_INTERVAL_MS } from "#src/lib/poll-interval.js";
import { reviewPrecedence, reviewPrecedenceHold, yieldingFixClaim } from "#src/lib/review-precedence.js";

const T0 = Date.UTC(2026, 11, 16, 18, 0, 0);
const CADENCE = DEFAULT_POLL_INTERVAL_MS;
const iso = (ms: number) => new Date(ms).toISOString();

/** The ledger rows a light pass reads: the newest width decision and one green head waiting since `sinceMs`. */
function rows(widthReason: string, prNumber: number, sinceMs: number): Record<string, unknown>[] {
  return [
    { step: "review.capacity", reason: widthReason },
    { step: "sweep.disposed", pr_number: prNumber, disposition: "post-review", blocker: "awaiting-review",
      blocker_since: iso(sinceMs), head_sha: `green-${prNumber}` },
  ];
}
const head = (prNumber: number) => ({ prNumber, headSha: `green-${prNumber}`, checksState: "green" });

test("W1-T17142 criterion 1 reviewPrecedence yields for a green head past one cadence under cpu-pressure", () => {
  const waitingGreenHeads = [{ prNumber: 7, sinceMs: T0 - 2 * CADENCE }];
  assert.equal(reviewPrecedence({ waitingGreenHeads, cadenceMs: CADENCE, nowMs: T0, widthReason: "cpu-pressure" }), "yield");
  assert.equal(reviewPrecedence({ waitingGreenHeads: [{ prNumber: 7, sinceMs: T0 - CADENCE }], cadenceMs: CADENCE, nowMs: T0,
    widthReason: "cpu-pressure" }), "proceed", "a head not yet past one cadence holds nothing");
  assert.equal(reviewPrecedence({ waitingGreenHeads: [], cadenceMs: CADENCE, nowMs: T0, widthReason: "cpu-pressure" }), "proceed");
  for (const widthReason of ["memory-reserve", "cpu-pressure-not-review", "backlog-not-sustained", undefined]) {
    assert.equal(reviewPrecedence({ waitingGreenHeads, cadenceMs: CADENCE, nowMs: T0, widthReason }), "proceed", String(widthReason));
  }
});

test("W1-T17142 criterion 2 under cpu-pressure the build dispatch holds a new batch and the fix claim refuses a new round", () => {
  const logged: Array<[string, Record<string, unknown>]> = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => { logged.push([step, extra]); };
  let claimed = 0;
  const claim = yieldingFixClaim("light", () => { claimed += 1; return { admitted: true } as const; },
    rows("cpu-pressure", 7, T0 - 2 * CADENCE), T0, log, [head(7)]);
  const refused = claim({ prNumber: 9 });
  assert.equal(refused.admitted, false);
  assert.match(refused.admitted ? "" : refused.reason, /#7\) and the review width is held by cpu-pressure/);
  assert.equal(claimed, 0, "the held round never reaches the claim");
  const hold = reviewPrecedenceHold("dispatch", T0, CADENCE, log);
  assert.equal(hold?.control, "REVIEW");
  assert.match(hold?.detail ?? "", /held by cpu-pressure/);
  assert.deepEqual(logged.filter(([step]) => step === "sweep.budget_yield").map(([, row]) => [row.lane, row.width_reason]),
    [["fix", "cpu-pressure"], ["build", "cpu-pressure"]]);
});

test("W1-T17142 criterion 3 under cpu-pressure the held build and fix round start on the first pass with no head past one cadence", () => {
  let claimed = 0;
  const admit = () => { claimed += 1; return { admitted: true } as const; };
  const held = yieldingFixClaim("light", admit, rows("cpu-pressure", 7, T0 - 2 * CADENCE), T0, undefined, [head(7)]);
  assert.equal(held({ prNumber: 9 }).admitted, false, "while #7 waits past one cadence the round is held");
  assert.equal(reviewPrecedenceHold("dispatch", T0, CADENCE)?.control, "REVIEW", "and so is a new build");
  assert.equal(claimed, 0);
  // The next pass: #7 got its review lane, and the only waiter has not yet waited one cadence. Nothing is held.
  const next = T0 + CADENCE;
  const freed = yieldingFixClaim("light", admit, rows("cpu-pressure", 8, next - CADENCE), next, undefined, [head(8)]);
  assert.equal(freed({ prNumber: 9 }).admitted, true);
  assert.equal(claimed, 1);
  assert.equal(reviewPrecedenceHold("dispatch", next, CADENCE), undefined);
});
