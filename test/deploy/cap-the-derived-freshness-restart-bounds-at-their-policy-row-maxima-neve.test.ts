// W1-T15350: a derived restart bound stops at its policy-row maximum, and never under the fixed value it replaces.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_RESTART_BOUND_CAPS,
  deriveRestartBounds,
  measuredRestarts,
  type RestartBoundCaps,
  type RestartBoundsFallback,
} from "#src/lib/deploy-judge.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse("2026-11-24T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const FALLBACK: RestartBoundsFallback = {
  minLifetimeMs: 90 * MINUTE, threshold: { value: 18, reason: "fixed" }, stalenessHorizonMs: 60 * MINUTE, loopOnlyHorizonMs: 3 * HOUR,
};

type Cycle = { handedOff: boolean; pauseMs: number; gapMs: number; waitMs: number; staleMs: number };
function cycleRow(index: number, c: Cycle): Record<string, unknown> {
  const exitMs = T0 - (100 - index) * 6 * HOUR;
  const startedMs = c.handedOff ? exitMs + 1_000 : exitMs + c.pauseMs;
  return {
    ts: iso(startedMs + c.gapMs), step: "daemon.restart_cycle", handed_off: c.handedOff,
    first_material_change_at: iso(exitMs - c.staleMs), exit_at: iso(exitMs), started_at: iso(startedMs),
    first_verdict_at: iso(startedMs + c.gapMs), verdict_gap_ms: c.gapMs, waiting_cost_ms: c.waitMs,
    ...(c.handedOff ? { yield_to_first_tick_ms: c.pauseMs } : {}),
  };
}
const many = (count: number, c: Cycle) => Array.from({ length: count }, (_, i) => cycleRow(i, c));

const CHEAP: Cycle = { handedOff: true, pauseMs: 2 * MINUTE, gapMs: 3 * MINUTE, waitMs: 60 * MINUTE, staleMs: 4 * HOUR };
const COSTLY: Cycle = { handedOff: false, pauseMs: 20 * MINUTE, gapMs: 25 * MINUTE, waitMs: 30 * MINUTE, staleMs: 4 * HOUR };

const derive = (rows: Array<Record<string, unknown>>, handsOff: boolean, caps?: RestartBoundCaps, fallback = FALLBACK) =>
  deriveRestartBounds({ cycles: measuredRestarts(rows), handsOff, fallback, ...(caps === undefined ? {} : { caps }) });

test("W1-T15350 criterion 1: a derived restart bound stops at its policy cap and names the cap", () => {
  assert.deepEqual(DEFAULT_RESTART_BOUND_CAPS, { minLifetimeMs: 6 * HOUR, scoreLimit: 54, loopOnlyHorizonMs: 12 * HOUR });
  // A 1-minute waiting cost against a 45-minute restart: H = 45 * 240 / 1 minutes, 180 hours.
  const cheapWait = many(5, { ...COSTLY, waitMs: MINUTE });
  const bounds = derive(cheapWait, false, DEFAULT_RESTART_BOUND_CAPS);
  assert.equal(bounds.source, "measured");
  assert.equal(bounds.minLifetimeMs, 6 * HOUR);
  assert.equal(bounds.stalenessHorizonMs, 6 * HOUR);
  assert.equal(bounds.loopOnlyHorizonMs, 12 * HOUR);
  assert.match(String(bounds.evidence.capped_by), /minLifetimeMs/);
  assert.match(String(bounds.evidence.capped_by), /loopOnlyHorizonMs/);
  assert.equal(bounds.evidence.uncapped_min_lifetime_ms, 180 * HOUR);
  assert.equal(bounds.evidence.uncapped_loop_only_horizon_ms, 540 * HOUR);
  // Without caps the derivation is unchanged.
  assert.equal(derive(cheapWait, false).minLifetimeMs, 180 * HOUR);
  assert.equal("capped_by" in derive(cheapWait, false).evidence, false);

  // A costly restart's pinned 6 h is the cap itself: it stays 6 h and names no cap (no loop-only row, so one horizon).
  const { loopOnlyHorizonMs: _loop, ...oneHorizon } = FALLBACK;
  const pinned = derive(many(5, COSTLY), false, DEFAULT_RESTART_BOUND_CAPS, oneHorizon);
  assert.equal(pinned.minLifetimeMs, 6 * HOUR);
  assert.equal(pinned.stalenessHorizonMs, 6 * HOUR);
  assert.equal(pinned.threshold.value, 27);
  assert.equal("capped_by" in pinned.evidence, false);
});

test("W1-T15350 criterion 2: a tiny measured waiting cost cannot push the derived score limit above its cap", () => {
  // C = 5 min against W = 1 min: 18 * 5 / 1 = 90 uncapped.
  const rows = many(5, { ...CHEAP, waitMs: MINUTE });
  assert.equal(derive(rows, true).threshold.value, 90);
  const bounds = derive(rows, true, DEFAULT_RESTART_BOUND_CAPS);
  assert.equal(bounds.threshold.value, 54);
  assert.match(String(bounds.evidence.capped_by), /scoreLimit/);
  assert.equal(bounds.evidence.uncapped_score_limit, 90);
});

test("W1-T15350 criterion 3: a policy cap below the fixed value never pulls a costly derived bound under that fixed value", () => {
  const low: RestartBoundCaps = { minLifetimeMs: 30 * MINUTE, scoreLimit: 10, loopOnlyHorizonMs: 30 * MINUTE };
  // Costly: derived 6 h, limit 27, loop 18 h. Each is held at the fixed value, not at the lower cap.
  const costly = derive(many(5, COSTLY), false, low);
  assert.equal(costly.minLifetimeMs, FALLBACK.minLifetimeMs);
  assert.equal(costly.stalenessHorizonMs, FALLBACK.stalenessHorizonMs);
  assert.equal(costly.threshold.value, FALLBACK.threshold.value);
  assert.equal(costly.loopOnlyHorizonMs, FALLBACK.loopOnlyHorizonMs);
  assert.ok(costly.loopOnlyHorizonMs! >= costly.stalenessHorizonMs);
  // Cheap: the derived bounds sit under the fixed ones and still apply (20 min, limit 2, loop 60 min).
  const cheap = derive(many(5, CHEAP), true, low);
  assert.equal(cheap.minLifetimeMs, 20 * MINUTE);
  assert.equal(cheap.stalenessHorizonMs, 20 * MINUTE);
  assert.equal(cheap.threshold.value, 2);
  assert.equal(cheap.loopOnlyHorizonMs, 60 * MINUTE);
  assert.equal("capped_by" in cheap.evidence, false);
});
