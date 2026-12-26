import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEWER_DURATION_TAIL } from "#src/lib/reviewer-duration-tail.js";
import { reviewerTailWindowOutcome } from "#src/lib/reviewer-tail-outcome.js";

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const ANCHOR = Date.parse("2026-12-01T00:00:00.000Z");
const NOW = ANCHOR + WEEK;
const EMPTY = { attempts: 0, tailWithheld: 0, unreadable: 0 };
const row = (ms: number, verdict: unknown = "success", step = "review.reviewer") =>
  ({ ts: new Date(ms).toISOString(), step, verdict });

test("an unreadable ledger is unknown and never reports zero withholds", () => {
  for (const anchorMs of [ANCHOR, Number.NaN]) {
    assert.deepEqual(reviewerTailWindowOutcome({ rows: undefined, anchorMs, nowMs: NOW }),
      { state: "unknown", reason: "ledger-unavailable" });
  }
});

test("an after-window that has not filled reports PENDING with its hours filled and no verdict", () => {
  for (const [elapsed, hoursFilled] of [[-HOUR, 0], [0, 0], [2 * HOUR + 1, 2], [WEEK - 1, 167]]) {
    assert.deepEqual(reviewerTailWindowOutcome({
      rows: [row(ANCHOR, REVIEWER_DURATION_TAIL)], anchorMs: ANCHOR, nowMs: ANCHOR + elapsed,
    }), { state: "pending", hoursFilled });
  }
});

test("a filled comparison counts only reviewer attempts and only the duration-tail verdict as withheld", () => {
  const rows = [
    row(ANCHOR - WEEK - 1, REVIEWER_DURATION_TAIL),
    row(ANCHOR - WEEK, REVIEWER_DURATION_TAIL),
    row(ANCHOR - 1, "success"),
    row(ANCHOR - 1, "clock-bound"),
    row(ANCHOR - 1, REVIEWER_DURATION_TAIL, "review.semantic_incomplete"),
    row(ANCHOR + 1, "refused"),
    row(ANCHOR + 2, REVIEWER_DURATION_TAIL),
    row(NOW - 1, REVIEWER_DURATION_TAIL),
    row(ANCHOR + 1, REVIEWER_DURATION_TAIL, "review.reviewer.tail_stopped"),
    row(ANCHOR + 1, REVIEWER_DURATION_TAIL, "review.shadow.reviewer"),
    row(ANCHOR + 1, null),
    row(ANCHOR + 1, 42),
    { ts: new Date(ANCHOR + 1).toISOString(), step: "review.reviewer" },
    row(NOW, REVIEWER_DURATION_TAIL),
  ];
  assert.deepEqual(reviewerTailWindowOutcome({ rows, anchorMs: ANCHOR, nowMs: NOW }), {
    state: "verdict",
    before: { attempts: 3, tailWithheld: 1, unreadable: 0 },
    after: { attempts: 3, tailWithheld: 2, unreadable: 0 },
  });
});

test("a row stamped exactly at the change's anchor belongs to the after-window", () => {
  assert.deepEqual(reviewerTailWindowOutcome({
    rows: [row(ANCHOR, REVIEWER_DURATION_TAIL)], anchorMs: ANCHOR, nowMs: NOW,
  }), { state: "verdict", before: EMPTY, after: { attempts: 1, tailWithheld: 1, unreadable: 0 } });
});

test("a review row with an unparseable timestamp is unreadable, not an attempt", () => {
  for (const ts of [undefined, "not-a-date", "", null, 42]) {
    assert.deepEqual(reviewerTailWindowOutcome({
      rows: [{ ts, step: "review.reviewer", verdict: REVIEWER_DURATION_TAIL }], anchorMs: ANCHOR, nowMs: NOW,
    }), { state: "verdict", before: { ...EMPTY, unreadable: 1 }, after: { ...EMPTY, unreadable: 1 } });
  }
});

test("invalid anchors or clocks are unknown before any pending or window counts", () => {
  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    for (const [anchorMs, nowMs] of [[invalid, NOW], [ANCHOR, invalid]]) {
      assert.deepEqual(reviewerTailWindowOutcome({ rows: [], anchorMs, nowMs }),
        { state: "unknown", reason: "invalid-anchor" });
    }
  }
});

test("future timestamps and malformed ledger values are unreadable without throwing", () => {
  const rows = [row(NOW + 1, REVIEWER_DURATION_TAIL), null, undefined, false, 42, "bad", {}, []];
  assert.deepEqual(reviewerTailWindowOutcome({ rows, anchorMs: ANCHOR, nowMs: NOW }), {
    state: "verdict", before: { ...EMPTY, unreadable: rows.length }, after: { ...EMPTY, unreadable: rows.length },
  });
});

test("a readable empty ledger yields a filled comparison with zero attempts", () => {
  assert.deepEqual(reviewerTailWindowOutcome({ rows: [], anchorMs: ANCHOR, nowMs: NOW }),
    { state: "verdict", before: EMPTY, after: EMPTY });
});
