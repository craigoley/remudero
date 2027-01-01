// W1-T20461: a usage reading is not a hold. The daemon writes `daemon.headroom` on every poll, enforced or not, and each
// one used to charge the idle lanes to spare capacity: about 37 lane hours over 2026-12-30 and 12-31, with no hold named.

import assert from "node:assert/strict";
import { test } from "node:test";

import { idleLaneCauseForStep } from "#src/lib/idle-lane-accounting.js";

const READING = { window: "weekly (all models)", percent_used: 64, limit_pct: 95 };

test("W1-T20461: a usage reading that holds nothing names no idle cause", () => {
  for (const [enforced, over_ceiling] of [[false, false], [false, true], [true, false]]) {
    assert.equal(idleLaneCauseForStep("daemon.headroom", { ...READING, enforced, over_ceiling } as never), undefined,
      `enforced=${enforced} over_ceiling=${over_ceiling}`);
  }
  assert.equal(idleLaneCauseForStep("daemon.headroom"), undefined, "a row that states neither holds nothing");
});

test("W1-T20461: a step that only mentions headroom names no idle cause", () => {
  for (const step of ["daemon.headroom.unavailable", "dispatch.host_headroom.escalated", "dispatch.host_headroom.recovered",
    "sweep.headroom_recovery.summary", "ledger.rotation_headroom", "gate_garden.headroom_held", "daemon.headroom_reserve.escalated"]) {
    assert.equal(idleLaneCauseForStep(step), undefined, step);
  }
});

test("W1-T20461: an enforced limit that is exceeded, or usage unreadable for too long, still names spare capacity", () => {
  assert.equal(idleLaneCauseForStep("daemon.headroom", { ...READING, enforced: true, over_ceiling: true } as never), "capacity_headroom");
  assert.equal(idleLaneCauseForStep("daemon.headroom.degraded", { consecutive_unreadable: 4 } as never), "capacity_headroom");
});
