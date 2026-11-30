// W1-T15410: a restart cycle's waiting cost also prices the merged daemon change that waited to load, from its first
// stale reading to the successor's boot, so a loop-only advance that stopped no review is no longer a zero cost.
import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveRestartBounds, measuredRestarts, type RestartBoundsFallback } from "#src/lib/deploy-judge.js";
import { restartCycleRow } from "#src/lib/restart-cycle.js";

const MINUTE = 60_000;
const T0 = Date.parse("2026-11-24T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
type Row = Record<string, unknown>;
const row = (ms: number, step: string, fields: Row = {}): Row => ({ ts: iso(T0 + ms), step, ...fields });

/** One cold lifetime that read a loop-only advance at `staleAt`, restarted at `exitAt` and booted at `bootAt`.
 *  No review is withheld or refused for stale reviewer code, so the reviewer terms are zero. */
function loopOnlyCycle(offset: number, staleAt: number, exitAt: number, bootAt: number): Row[] {
  const at = (ms: number) => offset + ms;
  return [
    row(at(0), "daemon.boot", { run_id: `old-${offset}` }),
    row(at(staleAt - MINUTE), "review.posted", { pr: 7 }),
    row(at(staleAt + MINUTE), "daemon.freshness_decision", { action: "defer", stale_since_ms: T0 + at(staleAt) }),
    row(at(exitAt - MINUTE), "daemon.freshness_decision", { action: "restart", reason: "upper_age", old_sha: "old", new_sha: "new",
      stale_since_ms: T0 + at(staleAt) }),
    row(at(exitAt - 10), "daemon.freshness_drain.completed", { abandoned_in_flight_reviews: 0, waited_on: [] }),
    row(at(exitAt), "daemon.freshness_exit", { phases_ms: { total: 10 } }),
    row(at(exitAt + 1), "daemon_selfrestart_for_freshness", { old_sha: "old", new_sha: "new", stale_since_ms: T0 + at(staleAt) }),
    row(at(bootAt), "daemon.boot", { run_id: `new-${offset}`, head_sha: "new" }),
    row(at(bootAt + 5 * MINUTE), "review.posted", { pr: 8 }),
  ];
}

const FALLBACK: RestartBoundsFallback = {
  minLifetimeMs: 180 * MINUTE, threshold: { value: 18, reason: "fixed" }, stalenessHorizonMs: 240 * MINUTE,
};

test("W1-T15410 criterion 1: a restart that loaded a waiting merged fix records its wait as cost", () => {
  const rows = loopOnlyCycle(0, 10 * MINUTE, 130 * MINUTE, 132 * MINUTE);
  const cycle = restartCycleRow(rows, T0 + 132 * MINUTE);
  assert.ok(cycle);
  assert.equal(cycle.refused_review_ms, 0, "no review was refused for stale reviewer code");
  assert.equal(cycle.review_wait_ms, 0, "no review was withheld for stale reviewer code");
  assert.equal(cycle.load_wait_ms, 122 * MINUTE, "the first stale reading to the boot that loaded it");
  assert.equal(cycle.waiting_cost_ms, 122 * MINUTE);
  assert.ok(!cycle.missing_parts.includes("load_wait_ms"));
});

test("W1-T15410 criterion 2: restart bounds measure once cycles carry a positive cost", () => {
  const ledger: Row[] = [];
  const boots: number[] = [];
  for (let i = 0; i < 6; i++) {
    const offset = i * 600 * MINUTE;
    ledger.push(...loopOnlyCycle(offset, 10 * MINUTE, (130 + i) * MINUTE, (132 + i) * MINUTE));
    boots.push(T0 + offset + (132 + i) * MINUTE);
  }
  const cycles = boots.map((startedAt) => ({ step: "daemon.restart_cycle", ...restartCycleRow(ledger, startedAt) }));
  assert.ok(cycles.every((c) => typeof c.waiting_cost_ms === "number" && c.waiting_cost_ms > 0));
  const bounds = deriveRestartBounds({ cycles: measuredRestarts(cycles), handsOff: false, fallback: FALLBACK });
  assert.equal(bounds.source, "measured", JSON.stringify(bounds.evidence));
  assert.equal(bounds.evidence.kind, "cold");
  assert.ok(typeof bounds.evidence.waiting_cost_ms === "number" && bounds.evidence.waiting_cost_ms > 0);
  // H = C * S / W with W the load wait (first read to boot) and S the first read to the exit, so H stays below C.
  assert.ok(bounds.minLifetimeMs > 0 && bounds.minLifetimeMs < (bounds.evidence.restart_cost_ms as number));
});

test("W1-T15410 criterion 3: a cycle with no daemon change waiting keeps its reviewer cost unchanged", () => {
  // An exit with no stale reading on record (no freshness decision carried stale_since_ms): nothing waited to load.
  const rows: Row[] = [
    row(0, "daemon.boot", { run_id: "old" }),
    row(50, "review.posted", { pr: 9 }),
    row(110, "review.skipped_stale_reviewer_code", { pr: "1" }),
    row(140, "review.reviewer", { run_id: "review-2", worker_duration_ms: 30 }),
    row(150, "review.post_refused", { run_id: "review-2", pr: 2, reviewer_code_freshness: "stale" }),
    row(300, "daemon.freshness_exit", { restart_request: { origin: "operator" } }),
    row(400, "daemon.boot", { run_id: "new" }),
    row(500, "review.posted", { pr: 1 }),
    row(550, "review.posted", { pr: 2 }),
  ];
  const cycle = restartCycleRow(rows, T0 + 400);
  assert.ok(cycle);
  assert.equal(cycle.first_material_change_at, null);
  assert.equal(cycle.refused_review_ms, 30);
  assert.equal(cycle.review_wait_ms, 390 + 400);
  assert.equal(cycle.waiting_cost_ms, 30 + 390 + 400, "the reviewer terms alone");
});
