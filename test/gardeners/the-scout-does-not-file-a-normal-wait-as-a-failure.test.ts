import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { scoutGardenSpec } from "#src/lib/scout-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 11, 23, 12);
const HOUR = 3_600_000;
const STEP = "automerge.direct_merge_preflight_refused";
const HELD = { remedy: "retry-later", reason: "own_files_held" };

/** One refused merge `hoursAgo`, as the merge step records it. */
const refused = (hoursAgo: number, pr: number, extra: Record<string, unknown>, head = `head-${pr}`): Record<string, unknown> =>
  ({ ts: new Date(NOW - hoursAgo * HOUR).toISOString(), run_id: "r", step: STEP, pr_number: pr, prior_head_sha: head, ...extra });
/** A row in the older half of the window and two in the newer, each for its own pull request. */
const spread = (extra: Record<string, unknown>): Record<string, unknown>[] => [refused(120, 1, extra), refused(30, 2, extra), refused(5, 3, extra)];

function ledgerDir(t: TestContext, rows: Record<string, unknown>[]): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scout-waits-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeLedger(rows, { dir });
  return dir;
}

/** What the scout reports over a ledger file: each symptom with its row count. */
function symptoms(t: TestContext, rows: Record<string, unknown>[]): Array<[string, number]> {
  const dir = ledgerDir(t, rows);
  const spec = scoutGardenSpec({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } }, {
    clock: fixedClock(NOW), plan: () => ({ open: [], all: [], shards: new Map() }), mergedTasks: () => new Map(), mergedLastDay: () => 5,
    pricedSteps: () => new Set(), fileExists: () => true, mintTaskId: () => "W1-T9001",
  });
  return spec.inventory().symptoms.map((s) => [s.step, s.total]);
}

test("the scout files no task for a merge that waits its turn", (t) => {
  // The second step shows that the ledger was read.
  const control = [100, 20, 3].map((hours) => ({ ...refused(hours, 9, {}), step: "widget.sync_failed" }));
  assert.deepEqual(symptoms(t, [...spread(HELD), ...spread({ remedy: "retry-later", reason: "merged_head_check_running" }), ...control]),
    [["widget.sync_failed", 3]]);
});

test("a refused merge with another remedy, or whose retry follows a failed read, is still a failure", (t) => {
  assert.deepEqual(symptoms(t, [...spread(HELD), ...spread({ remedy: "fix-lane", reason: "ratchet_collision" })]), [[STEP, 3]]);
  assert.deepEqual(symptoms(t, [...spread(HELD), ...spread({ remedy: "retry-later", remedy_error: "HTTP 502", reason: "own_files_held" })]), [[STEP, 3]]);
  // A read that failed without an error text, a bound left to a person, and a row that gives no reason say "retry-later" too.
  for (const reason of ["plan_merge_unread", "fleet_ledger_missing", "plan_pr_refresh_bound", undefined]) {
    assert.deepEqual(symptoms(t, [...spread(HELD), ...spread({ remedy: "retry-later", ...(reason === undefined ? {} : { reason }) })]), [[STEP, 3]], String(reason));
  }
  assert.deepEqual(symptoms(t, spread(HELD).map(({ pr_number: _, ...row }) => row)), [[STEP, 3]], "a wait that names no pull request can't be shown to end");
});

test("a head that gives the same wait for a day is a failure, and a new head or reason starts again", (t) => {
  const from = (hours: number[], heads: string[], reasons = hours.map(() => "own_files_held")) =>
    hours.map((h, i) => refused(h, 7, { ...HELD, reason: reasons[i] }, heads[i] ?? heads[0]));
  assert.deepEqual(symptoms(t, from([96, 84, 72], ["a"])), [[STEP, 3]]);
  assert.deepEqual(symptoms(t, from([96, 84, 73], ["a"])), [], "a wait under a day");
  assert.deepEqual(symptoms(t, from([96, 84, 72], ["a", "a", "b"])), [], "a push moved the head");
  assert.deepEqual(symptoms(t, from([96, 84, 72], ["a"], ["own_files_held", "own_files_held", "freshness_latch"])), [], "the wait changed");
  const steady = Array.from({ length: 7 }, (_, i) => 96 - i * 4);
  assert.deepEqual(symptoms(t, from(steady, ["a"])), [[STEP, 7]], "a day of the same wait");
  assert.deepEqual(symptoms(t, from([...steady].reverse(), ["a"])), [[STEP, 7]], "the ledger's row order doesn't matter");
  const cut = (change: Record<string, unknown>) => from(steady, ["a"]).map((row, i) => i === 3 ? { ...row, ...change } : row);
  assert.deepEqual(symptoms(t, cut({ reason: "freshness_latch" })), [], "another wait came between, so the first one started again");
  assert.deepEqual(symptoms(t, cut({ prior_head_sha: "b" })), [], "another head came between");
  const back = from([130, 120, 110, 80, 60, 40], ["a"]).map((row, i) => i === 1 ? { ...row, reason: "freshness_latch" } : row);
  assert.deepEqual(symptoms(t, back), [[STEP, 4]], "a wait that came back and then lasted a day counts from its return");
});
