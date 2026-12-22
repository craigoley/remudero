import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenCheckout } from "#src/lib/gardener.js";
import { SCOUT_WINDOW_MS, rowOverOwnTarget, scoutGardenSpec } from "#src/lib/scout-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 11, 22, 12);
const DAY = 24 * 3_600_000;
const ALARM = "ledger.rotation_core_over_target";
const HEALTHY = { core_share: 0.4, target_share: 0.9 };
const OVER = { core_bytes: 14322307, core_share: 3.4147, target_share: 0.9, heaviest_steps: [["review.reviewer", 2513696]] };

/** `perDay[i]` rows on day i of the window, oldest day first. */
const rows = (step: string, perDay: number[], extra: Record<string, unknown>): Record<string, unknown>[] =>
  perDay.flatMap((count, day) => Array.from({ length: count }, (_, i) => ({
    ts: new Date(NOW - SCOUT_WINDOW_MS + day * DAY + (i + 1) * 60_000).toISOString(), run_id: "r", step, ...extra })));

/** The scout over a ledger file, through its own row filter. */
function scout(t: TestContext, ledger: Record<string, unknown>[]) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scout-over-target-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeLedger(ledger, { dir });
  let next = 9000;
  const spec = scoutGardenSpec({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } }, {
    clock: fixedClock(NOW), plan: () => ({ open: [], all: [], shards: new Map() }), mergedTasks: () => new Map(), mergedLastDay: () => 5,
    pricedSteps: () => new Set(), fileExists: () => true, mintTaskId: () => `W1-T${++next}`,
  });
  return { dir, spec };
}

test("W1-T17991: an alarm over its own target every day is filed with what it measured", (t) => {
  // Fewer rows in the newer half, as the live alarm had: a steady alarm does not have to rise.
  const { dir, spec } = scout(t, rows(ALARM, [4, 4, 4, 3, 3, 3, 3], { ...OVER, file: "src/lib/ledger.ts" }));
  const inv = spec.inventory();
  assert.deepEqual(inv.selected.map((s) => [s.step, s.total]), [[ALARM, 24]]);
  const landed = spec.apply({ root: dir, branch: "scout-garden-1", dispose: () => {} } as unknown as GardenCheckout,
    { actions: spec.candidates(inv, () => 0), acting: ["file-uncovered-symptom"] }, {});
  const text = readFileSync(join(dir, landed!.paths[0]!), "utf8");
  assert.match(text, /core_share.{1,4}:3\.4147,.{1,2}target_share.{1,4}:0\.9,.*review\.reviewer/);
  assert.match(text, /a higher target or a dropped row is not a fix/);
  assert.match(text, /^  verify: human$/m);
});

test("W1-T17991: a row under its target, a passing alarm and a wait that ran out are not filed", (t) => {
  const { spec } = scout(t, [
    ...rows("ledger.rotation_measured", [3, 3, 3, 3, 3, 3, 3], HEALTHY),
    ...rows("cache.size_over_budget", [0, 0, 5, 5, 5, 5, 5], { size_mb: 9 }),
    ...rows("daemon.review_clock.stop_bound_exceeded", [9, 9, 9, 9, 9, 9, 9], { bound_ms: 1000 }),
    ...rows("widget.sync_failed", [3, 0, 0, 0, 0, 0, 4], {}),
    ...rows("widget.save_failed", [4, 0, 0, 0, 0, 0, 3], {}),
  ]);
  // The failure-shaped steps show the ledger was read, and that their own rule is unchanged.
  assert.deepEqual(spec.inventory().symptoms.map((s) => s.step), ["widget.sync_failed"]);
});

test("W1-T17991: a row is over its own target by its name or by its numbers", () => {
  assert.equal(rowOverOwnTarget({ step: "queue.depth_reading", depth_share: 2, target_share: 1 }), true);
  assert.equal(rowOverOwnTarget({ step: "queue.over_budget" }), true);
  for (const row of [
    { step: "queue.depth_reading", depth_share: 1, target_share: 1 },
    { step: "queue.depth_reading", depth_bytes: 2, target_share: 1 },
    { step: "queue.depth_reading", depth_share: 2, target_share: "1" },
    { step: "daemon.alive", heap_used_bytes: 5, limit_bytes: 4 },
    { step: "handover_target" }, { step: 7, target_share: 1 },
  ]) assert.equal(rowOverOwnTarget(row), false, JSON.stringify(row));
});
