/**
 * W1-T9554 — a loop block shorter than the tick interval still writes a lag row.
 *
 * `reportLoopLag` wrote `daemon.loop_lag` only past one whole interval (60 s on core), so the 20-60 s blocks of
 * 2026-10-14 left no row naming their phase or caller. The bound is now learned from the loop's own delay: an
 * upper quantile of the closed `daemon.alive` windows' `loop_delay_p99_ms`, and never above the interval.
 * Lags here are synthetic (due and observed stamps on a fake clock); the p99s are synthetic windows.
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";

import { reportLoopLag, reportTickLag } from "#src/lib/daemon.js";
import { learnedLagBoundMs, startReadPlaneTelemetry } from "#src/lib/read-plane.js";

type Row = { step: string } & Record<string, unknown>;

function collect(): { rows: Row[]; log: (step: string, extra?: Record<string, unknown>) => void } {
  const rows: Row[] = [];
  return { rows, log: (step, extra = {}) => { rows.push({ step, ...extra }); } };
}

/** A sampler whose learned bound is the one learned from `p99s`, as read-plane's sampler answers it. */
function telemetryLearning(p99s: readonly number[]) {
  return Object.assign(() => ({ loop_delay_max_ms: 0, loop_delay_p99_ms: 0, sync_spawn_ms: 0 }),
    { observeLoopLag: () => {}, learnedLagBoundMs: () => learnedLagBoundMs(p99s) });
}

/** The measured window's ordinary p99s: 20-607 ms, median about 150 ms. */
const ORDINARY_P99S = [20, 60, 90, 120, 140, 150, 155, 160, 180, 210, 260, 320, 400, 607];

test("W1-T9554: a lag under the interval but past the learned bound writes a row", async () => {
  const bound = learnedLagBoundMs(ORDINARY_P99S);
  assert.equal(bound, 400, "the 90th percentile of the p99s");
  const { rows, log } = collect();
  // A 30 s block against a 60 s interval: the old `lagMs > intervalMs` test wrote nothing.
  reportTickLag({ readLoopTelemetry: telemetryLearning(ORDINARY_P99S) },
    { phase: "interphase", dueAtMs: 1_000, observedAtMs: 31_000, intervalMs: 60_000, lastStepBeforeBlock: "sweep.pass" }, log);
  const lag = rows.filter((r) => r.step === "daemon.loop_lag");
  assert.equal(lag.length, 1, "a 30 s block past a 400 ms learned bound must write a row");
  assert.equal(lag[0]!.lag_ms, 30_000);
  assert.equal(lag[0]!.bound_ms, 400);
  assert.equal(lag[0]!.bound_basis, "learned");
  assert.equal(lag[0]!.phase, "interphase");
  assert.equal(lag[0]!.last_step_before_block, "sweep.pass");
  assert.equal(lag[0]!.missed_ticks, 0, "missed_ticks keeps its meaning: whole intervals missed");

  // The production producer: read-plane's sampler learns from the windows `daemon.alive` closes.
  const telemetry = startReadPlaneTelemetry({ stallProfiler: { spawn: () => { throw new Error("no threads"); } } });
  try {
    assert.equal(telemetry.sample.learnedLagBoundMs(), undefined, "nothing learned before any window closes");
    for (let i = 0; i < 12; i++) {
      await sleep(25);
      telemetry.sample();
    }
    const learned = telemetry.sample.learnedLagBoundMs();
    assert.ok(learned !== undefined && learned < 60_000, `twelve closed windows teach a bound (${learned})`);
    const live = collect();
    reportTickLag({ readLoopTelemetry: telemetry.sample },
      { phase: "pulse", dueAtMs: 1_000, observedAtMs: 31_000, intervalMs: 60_000 }, live.log);
    const row = live.rows.find((r) => r.step === "daemon.loop_lag");
    assert.equal(row?.bound_basis, "learned");
    assert.equal(row?.bound_ms, Math.round(learned));
  } finally {
    telemetry.stop();
  }
});

test("W1-T9554: a lag within the learned ordinary delay writes no row", () => {
  const { rows, log } = collect();
  const deps = { readLoopTelemetry: telemetryLearning(ORDINARY_P99S) };
  reportTickLag(deps, { phase: "pulse", dueAtMs: 1_000, observedAtMs: 1_000 + 150, intervalMs: 60_000 }, log);
  reportTickLag(deps, { phase: "pulse", dueAtMs: 1_000, observedAtMs: 1_000 + 400, intervalMs: 60_000 }, log);
  assert.deepEqual(rows.filter((r) => r.step === "daemon.loop_lag"), [],
    "a lag at or under the learned bound is the loop's ordinary delay");
  reportTickLag(deps, { phase: "pulse", dueAtMs: 1_000, observedAtMs: 1_000 + 401, intervalMs: 60_000 }, log);
  assert.equal(rows.filter((r) => r.step === "daemon.loop_lag").length, 1, "one ms past the bound writes");
});

test("W1-T9554: with nothing learned the bound is the interval and never above it", () => {
  // Nine windows: the 90th percentile would be the largest of them, so nothing is learned yet.
  assert.equal(learnedLagBoundMs(ORDINARY_P99S.slice(0, 9)), undefined);
  assert.equal(learnedLagBoundMs([]), undefined);
  const { rows, log } = collect();
  const unlearned = { readLoopTelemetry: telemetryLearning(ORDINARY_P99S.slice(0, 9)) };
  reportTickLag(unlearned, { phase: "pulse", dueAtMs: 0, observedAtMs: 59_000, intervalMs: 60_000 }, log);
  reportTickLag(unlearned, { phase: "pulse", dueAtMs: 0, observedAtMs: 60_000, intervalMs: 60_000 }, log);
  reportTickLag({}, { phase: "pulse", dueAtMs: 0, observedAtMs: 59_000, intervalMs: 60_000 }, log);
  assert.deepEqual(rows.filter((r) => r.step === "daemon.loop_lag"), [], "unlearned, the interval is the bound");
  reportTickLag(unlearned, { phase: "pulse", dueAtMs: 0, observedAtMs: 61_000, intervalMs: 60_000 }, log);
  assert.deepEqual(rows.map((r) => [r.bound_ms, r.bound_basis]), [[60_000, "interval"]]);

  // A learned bound above the interval never raises it: every row written before W1-T9554 is still written.
  rows.length = 0;
  reportLoopLag({ phase: "pulse", dueAtMs: 0, observedAtMs: 61_000, intervalMs: 60_000, learnedBoundMs: 90_000 }, log);
  assert.deepEqual(rows.map((r) => [r.bound_ms, r.bound_basis]), [[60_000, "interval"]]);
  rows.length = 0;
  const throwing = Object.assign(() => ({ loop_delay_max_ms: 0, loop_delay_p99_ms: 0, sync_spawn_ms: 0 }),
    { learnedLagBoundMs: (): number | undefined => { throw new Error("digest gone"); } });
  reportTickLag({ readLoopTelemetry: throwing }, { phase: "pulse", dueAtMs: 0, observedAtMs: 61_000, intervalMs: 60_000 }, log);
  assert.deepEqual(rows.map((r) => [r.step, r.bound_basis]), [["daemon.loop_lag", "interval"]]);
});

test("W1-T9554: one bad interval does not raise the learned bound", () => {
  const ten = ORDINARY_P99S.slice(0, 10);
  const before = learnedLagBoundMs(ten);
  // The 16:13Z window of a two-minute interval read a 61 s p99.
  const withBad = [...ten.slice(0, 9), 61_000];
  const after = learnedLagBoundMs(withBad);
  assert.equal(before, 180);
  assert.equal(after, 180, "one 61 s window in place of the largest ordinary one must not set the bound");
  const { rows, log } = collect();
  reportTickLag({ readLoopTelemetry: telemetryLearning(withBad) },
    { phase: "pulse", dueAtMs: 0, observedAtMs: 30_000, intervalMs: 60_000 }, log);
  assert.equal(rows.filter((r) => r.step === "daemon.loop_lag").length, 1, "the 30 s block is still past the bound");
  assert.ok(learnedLagBoundMs([...ORDINARY_P99S, 61_000])! < 1_000, "nor among a fuller window");
});
