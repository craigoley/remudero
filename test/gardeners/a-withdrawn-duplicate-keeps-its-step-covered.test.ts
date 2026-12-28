import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Task } from "#src/lib/plan.js";
import { SCOUT_MERGED_COVERAGE_MS, scoutGardenSpec } from "#src/lib/scout-gardener.js";

const NOW = Date.UTC(2026, 11, 25, 12);
const HOUR = 3_600_000;
const STEP = "delta.sync_failed";
const CONTROL = "widget.sync_failed";
const REFILED = [STEP, CONTROL];
const RECENT = { "W1-T201": NOW - 48 * HOUR };

const task = (id: string, over: Partial<Task>): Task =>
  ({ id, title: id, repo: "remudero", status: "queued", priority: 1, files: [`src/${id}.ts`], depends_on: [], acceptance: [], ...over }) as unknown as Task;

/** The steps the scout would file, given a duplicate withdrawn for W1-T201 and what became of W1-T201. */
function uncovered(successor: Partial<Task> | undefined, open: boolean, merged: Record<string, number> = {}, filing: Partial<Task> = { superseded_by: "W1-T201" }): string[] {
  const withdrawn = task("W1-T200", { origin: `scout:${STEP}`, status: "blocked", retirement: "withdrawn", ...filing });
  const next = successor === undefined ? [] : [task("W1-T201", successor)];
  const rows = [STEP, STEP, CONTROL].flatMap((step) => [120, 5].map((hours) => ({ step, ts: new Date(NOW - hours * HOUR).toISOString() })));
  const clock = fixedClock(NOW);
  const spec = scoutGardenSpec({ repoRoot: "/unused", stateDir: "/unused", clock, log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } }, {
    clock, plan: () => ({ open: open ? next : [], all: [withdrawn, ...next], shards: new Map() }), mergedTasks: () => new Map(Object.entries(merged)),
    mergedLastDay: () => 5, pricedSteps: () => new Set(), mergedCommits: async () => new Map(), fileExists: () => true, mintTaskId: () => "W1-T9001",
    ledger: (since, steps) => rows.filter((row) => row.ts >= since && (steps === undefined || steps.includes(row.step))),
  });
  return spec.inventory().uncovered.map((s) => s.step);
}

test("a withdrawn duplicate covers its step while its successor is open or freshly merged", () => {
  assert.deepEqual(uncovered({}, true), [CONTROL], "the successor is open");
  assert.deepEqual(uncovered({}, false, RECENT), [CONTROL], "the successor merged inside the window");
});

test("a withdrawn duplicate whose successor can't end the failure covers nothing", () => {
  assert.deepEqual(uncovered({}, false, { "W1-T201": NOW - SCOUT_MERGED_COVERAGE_MS - HOUR }), REFILED, "it merged long ago and the rows came back");
  assert.deepEqual(uncovered({ status: "blocked", retirement: "withdrawn" }, false), REFILED, "the successor was withdrawn too");
  assert.deepEqual(uncovered({ retirement: "withdrawn" }, false, RECENT), REFILED, "a withdrawn successor never covers");
  assert.deepEqual(uncovered(undefined, false), REFILED, "the successor is in no plan");
});

test("a scout filing withdrawn without a successor keeps its step covered for a week", () => {
  const judged = (hoursAgo: number): Partial<Task> => ({ risk_ruling: { verdict: "low", action: "proceed", judged_at: new Date(NOW - hoursAgo * HOUR).toISOString() } as unknown as Task["risk_ruling"] });
  assert.deepEqual(uncovered(undefined, false, {}, judged(5)), [CONTROL], "a person withdrew it since its ruling");
  assert.deepEqual(uncovered(undefined, false, {}, judged(SCOUT_MERGED_COVERAGE_MS / HOUR + 1)), REFILED, "the rows still come a week later");
  assert.deepEqual(uncovered(undefined, false, {}, {}), REFILED, "an undated withdrawal covers nothing");
  assert.deepEqual(uncovered(undefined, false, {}, { ...judged(5), retirement: "retired" }), REFILED, "the judge's own retirement of a stopped symptom does not");
});
