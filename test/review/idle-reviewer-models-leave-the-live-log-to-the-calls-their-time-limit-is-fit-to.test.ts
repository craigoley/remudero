/**
 * W1-T20050 — IDLE REVIEWER MODELS LEAVE THE LIVE LOG TO THE CALLS THEIR TIME LIMIT IS FIT TO.
 *
 * Since #21768 a rotation keeps the newest 200 `review.reviewer` rows of every model, for a time limit fit to at most 50
 * calls. MEASURED on core's log 2026-12-30: 637 rows, 1 MB, 436 of them from models last used on 12-27 to 12-29. The
 * highest number of calls at once, where the provider bound starts, was read from those old rows. It now has its own row,
 * and the smaller count starts only once that row exists.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { appendLedger, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { REVIEWER_TAIL_RECENT_CALLS, reviewerCommandLimitMs, reviewerDurationTail } from "#src/lib/reviewer-duration-tail.js";
import { readLedgerLines } from "#src/lib/status.js";
import { resetReviewProviderBound, reviewProviderBound, seedReviewProviderBound } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const SEED = "review.provider_bound_seed";
const CALL = "review.reviewer";
const START = Date.now() - 20 * 3_600_000;
const at = (ms: number) => new Date(START + ms).toISOString();
const MINUTE = 60_000;

/** `count` calls of `model`, one a minute; every ninth failed and every seventh was stopped by the time limit. */
const calls = (model: string, count: number, fromMinute: number): Row[] => Array.from({ length: count }, (_, i) => {
  const base = { ts: at((fromMinute + i) * MINUTE), run_id: `${model}-${i}`, routed_model: model };
  return i % 7 === 3 ? { ...base, step: "review.reviewer.tail_stopped", observed_duration_ms: 50_000 + i * 31 }
    : { ...base, step: CALL, subtype: i % 9 === 4 ? "error_max_turns" : "success", worker_duration_ms: 20_000 + (i * 7_919) % 30_000 };
});
/** Seven calls of an idle model that ran at once, before every other call. */
const PEAK: Row[] = Array.from({ length: 7 }, (_, i) =>
  ({ ts: at(MINUTE + i), step: CALL, run_id: `peak-${i}`, routed_model: "idle", subtype: "success", worker_duration_ms: 30_000 }));
const HISTORY: Row[] = [...PEAK, ...calls("idle", 200, 5), ...calls("rare", 30, 300), ...calls("current", 300, 400)];

function rotated(path: string): Row[] {
  appendLedger(path, { run_id: "x", task_id: "x", step: "ci.polling", pad: "x".repeat(400_000) });
  assert.equal(rotateLedger(path, { ceilingBytes: 300_000, smoothingWindowMs: 0 }).rotated, true);
  return readLedgerLines(path) as Row[];
}
const callsOf = (rows: readonly Row[], model: string) => rows.filter((row) => row.step === CALL && row.routed_model === model);
/** One start of the daemon: a fresh process seeds its bound from the live log. */
function daemonStart(t: TestContext, path: string): number {
  resetReviewProviderBound();
  t.after(resetReviewProviderBound);
  seedReviewProviderBound(readLedgerLines(path) as Row[], (step, fields) => appendLedger(path, { run_id: "D", task_id: "SWEEP", step, ...fields }));
  return reviewProviderBound(1);
}

test("W1-T20050: once the bound has its row a rotation keeps the newest calls and each model's fitted ones", (t) => {
  const { path } = writeLedger(HISTORY, { scope: t });
  daemonStart(t, path);
  const before = readLedgerLines(path) as Row[];
  const after = rotated(path);
  const newest = before.filter((row) => row.step === CALL).slice(-MAX_RETAINED_LINES_PER_STEP);
  assert.deepEqual(after.filter((row) => row.step === CALL).slice(-MAX_RETAINED_LINES_PER_STEP), newest);
  assert.equal(callsOf(after, "idle").length, REVIEWER_TAIL_RECENT_CALLS);
  assert.equal(callsOf(after, "current").length, MAX_RETAINED_LINES_PER_STEP);
  for (const model of ["idle", "rare", "current"]) {
    const bound = reviewerDurationTail(before, model);
    assert.ok(bound !== undefined, model);
    assert.equal(reviewerDurationTail(after, model), bound, model);
    assert.equal(reviewerCommandLimitMs(after, model, bound, 3_600_000), reviewerCommandLimitMs(before, model, bound, 3_600_000), model);
  }
});

test("W1-T20050: the bound's row survives a rotation and a restart, and only a higher value is written", (t) => {
  const { path } = writeLedger(HISTORY, { scope: t });
  assert.equal(daemonStart(t, path), 7);
  const after = rotated(path);
  assert.equal(after.some((row) => String(row.run_id).startsWith("peak-")), false, "control: the calls behind the value have left");
  assert.equal(daemonStart(t, path), 7);
  assert.deepEqual(rotated(path).filter((row) => row.step === SEED).map((row) => row.value), [7]);
  for (let i = 0; i < 9; i++) {
    appendLedger(path, { run_id: `new-${i}`, task_id: "x", step: CALL, routed_model: "current", subtype: "success", worker_duration_ms: 60_000 });
  }
  assert.equal(daemonStart(t, path), 9);
  assert.deepEqual(rotated(path).filter((row) => row.step === SEED).map((row) => row.value), [9]);
});

test("W1-T20050: without the bound's row a rotation keeps the newest calls of every model", (t) => {
  const { path } = writeLedger(HISTORY, { scope: t });
  const before = readLedgerLines(path) as Row[];
  const after = rotated(path);
  for (const model of ["idle", "rare", "current"]) {
    assert.deepEqual(callsOf(after, model), callsOf(before, model).slice(-MAX_RETAINED_LINES_PER_STEP), model);
  }
  assert.equal(daemonStart(t, path), 7);
});
