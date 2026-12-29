/**
 * W1-T19708 — a rotation leaves a row in its archive alone when every reader of it takes the archives too.
 *
 * MEASURED 2026-12-28 on core: the carried rows filled 15.4 of the 16.8 MB a live file may hold, so it rotated every two to
 * three minutes. selector-shadow.observation (902 KiB) was the largest, though its readers go through the archives;
 * so do the readers of a comparison shadow's review.reviewer row.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { DECISION_RELEVANT_LEDGER_STEPS, RETIRED_LEDGER_STEPS, rotateLedger } from "#src/lib/ledger.js";
import { reviewerDurationTail } from "#src/lib/reviewer-duration-tail.js";
import { readCalibrationAttemptRows } from "#src/lib/reviewer-calibration.js";
import { readSelectorShadowObservations } from "#src/lib/selector-shadow-gardener.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const SELECTOR_SHADOW_STEP = "selector-shadow.observation";
const SHADOW = "shadow.review.reviewer";
const RECORD_ONLY = { shadowStep: (step: string) => `shadow.${step}`, receiptStep: "review.recorded" };

const many = (step: string, count: number, minutesAgo: number, extra: Row = {}): Row[] => Array.from({ length: count }, (_, i) =>
  ({ ts: new Date(NOW - minutesAgo * 60_000 + i * 1_000).toISOString(), run_id: `${step}-${minutesAgo}-${i}`, task_id: "W1-T1", step, ...extra }));
const noise = many("cli.invoked", 400, 30, { pad: "n".repeat(200) });

function rotated(t: TestContext, rows: Row[]): { dir: string; live: Row[] } {
  const { path, dir } = writeLedger([...rows, ...noise], { scope: t });
  assert.equal(rotateLedger(path, { ceilingBytes: 60_000, smoothingWindowMs: 0, now: () => new Date(NOW) }).rotated, true);
  return { dir, live: readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row) };
}
const count = (rows: Row[], step: string): number => rows.filter((row) => row.step === step).length;

test("a rotation carries no selector observation and the archives still give every one", async (t) => {
  const seen = many(SELECTOR_SHADOW_STEP, 30, 80, { source: "live", full_run: true, floor_size: 3, recovered: 0, failures: [] })
    .map((row, i) => ({ ...row, ci_run_id: i + 1, head_sha: `head-${i}` }));
  const { dir, live } = rotated(t, [...seen, ...many("implement.preopen_gate", 1, 70, { result: "pass" })]);
  assert.equal(count(live, SELECTOR_SHADOW_STEP), 0);
  assert.equal(count(live, "implement.preopen_gate"), 1, "control: a step on the carried list is carried");
  const { observations, unreadable } = await readSelectorShadowObservations(dir);
  assert.equal(unreadable, 0);
  assert.deepEqual(observations.map((o) => o.runId).sort((a, b) => a - b), seen.map((row) => row.ci_run_id));
});

test("a rotation carries no row of a comparison shadow reviewer and its attempt is still read whole", async (t) => {
  const shadows = many(SHADOW, 20, 60, { routed_model: "m-1", review_attempt_id: "attempt-1" });
  const { dir, live } = rotated(t, shadows);
  assert.equal(count(live, SHADOW), 0);
  const read = await readCalibrationAttemptRows(dir, "attempt-1", new Date(NOW - 7_200_000).toISOString());
  assert.deepEqual(read.map((row) => row.run_id).sort(), shadows.map((row) => row.run_id).sort());
});

test("a judge that only records keeps its rows so the learned review bound is the same after a rotation", (t) => {
  const call = (i: number): Row => ({ routed_model: "m-1", subtype: "success", worker_duration_ms: 60_000 + i * 900 });
  const marked = many(SHADOW, 10, 60).map((row, i) => ({ ...row, ...call(i), record_only: true }));
  const byReceipt = many(SHADOW, 10, 50).map((row, i) => ({ ...row, ...call(i), run_id: "judge" }));
  const receipt = many("review.recorded", 1, 49, { run_id: "judge" });
  const rows = [...marked, ...byReceipt, ...receipt, ...many(SHADOW, 20, 40).map((row, i) => ({ ...row, ...call(500 + i) }))];
  const { live } = rotated(t, rows);
  const before = reviewerDurationTail(rows, "m-1", RECORD_ONLY);
  assert.equal(typeof before, "number", "control: twenty judged calls are enough for a bound");
  assert.equal(reviewerDurationTail(live, "m-1", RECORD_ONLY), before);
});

test("the selector observation is named as retired from the carried set so older code lets go of it", () => {
  assert.equal(DECISION_RELEVANT_LEDGER_STEPS.has(SELECTOR_SHADOW_STEP), false);
  assert.equal(RETIRED_LEDGER_STEPS.has(SELECTOR_SHADOW_STEP), true);
});
