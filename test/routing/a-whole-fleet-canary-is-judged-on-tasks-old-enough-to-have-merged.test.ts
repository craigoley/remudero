import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  CANARY_DENOMINATOR_FLOOR, cohortOutcome, configPromotion, splitCohort, tendConfigCanaries,
  writeConfigCanaries, type ConfigCohort, type ConfigGardenAction,
} from "#src/lib/config-gardener.js";
import { CANARY_MERGE_RATE_DROP, cohortGuardObservations } from "#src/lib/experiment-promotion.js";
import { gatherRuns, type LedgerRecord } from "#src/lib/retro.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HOUR = 3_600_000;
const EXPOSED = Date.parse("2026-12-15T16:00:00Z");
const iso = (hours: number) => new Date(EXPOSED + hours * HOUR).toISOString();
const FLEET = { kind: "all" } as const;
const N = CANARY_DENOMINATOR_FLOOR;
let prNumber = 100;

function fleet(prefix: string, count: number, start: number, mergeAfter?: number): LedgerRecord[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `${prefix}-${index}`;
    const pr_number = prNumber++;
    const pr_url = `https://github.com/acme/remudero/pull/${pr_number}`;
    const rows: LedgerRecord[] = [
      { step: "run.start", run_id: id, task_id: id, type: "implement", task_class: "src", risk: "low", ts: iso(start) },
      { step: "verdict", run_id: id, task_id: id, verdict: "handed_off", pr_url, cost_usd: 1, ts: iso(start + 0.25) },
    ];
    if (mergeAfter !== undefined) {
      rows.push({ step: "verdict.merged", run_id: "sweep", task_id: id, verdict: "merged", pr_number, pr_url, ts: iso(start + mergeAfter) });
    }
    return rows;
  }).flat();
}

function judge(t: TestContext, rows: LedgerRecord[], hours: number) {
  const { dir } = ownedFixtureDir(t, "fleet-canary");
  const edit = { path: "config.yaml", from: "cap: 100", to: "cap: 80" };
  const file = join(dir, edit.path);
  writeFileSync(file, `${edit.to}\n`);
  const action: ConfigGardenAction = {
    class: "re-derive-cap", target: "knowledge-budget", scope: "cap:knowledge-budget", cohort: FLEET, edits: [edit],
    baseline: edit.from, candidate: edit.to, exposure: 1, reason: "measured cap", shadowMetrics: [], shadowObservations: [],
  };
  writeConfigCanaries(dir, [{
    promotion: { ...configPromotion(action, iso(0)), state: "canary" },
    actionClass: action.class, cohort: action.cohort, edits: action.edits, exposedAt: iso(0),
    prUrl: "https://github.com/acme/remudero/pull/1", shadowMetrics: [], shadowObservations: [],
  }]);
  const logs = new Map<string, Record<string, unknown> | undefined>();
  const rollbackPrUrl = "https://github.com/acme/remudero/pull/2";
  const deps = {
    repoRoot: dir, stateDir: dir, clock: fixedClock(EXPOSED + hours * HOUR),
    openWorkspace: () => ({ root: dir, land: () => rollbackPrUrl, dispose: () => {} }),
    log: (event: string, details?: Record<string, unknown>) => { logs.set(event, details); },
  };
  return { logs, rollbackPrUrl, current: () => readFileSync(file, "utf8"), tend: () => tendConfigCanaries(deps, async () => gatherRuns(rows)) };
}

test("two identical fleets, one exposed late, read no merge-rate drop when the exposed side is only younger", async (t) => {
  const rows = [
    ...fleet("rest", N, -4, 4), ...fleet("canary", N, 4, 4),
    ...fleet("rest-young", N, -1, 4), ...fleet("canary-young", N, 7),
  ];
  const split = splitCohort(FLEET, gatherRuns(rows), iso(0), iso(8));
  const guards = cohortGuardObservations(cohortOutcome(split.canary), cohortOutcome(split.rest), "implement runs", iso(8));
  assert.equal(guards.find((guard) => guard.metricName === CANARY_MERGE_RATE_DROP)?.value, 0);
  assert.deepEqual([split.canary.length, split.rest.length], [N, N]);
  const h = judge(t, rows, 8);
  assert.equal((await h.tend())[0]?.step.verdict, "advanced");
});

test("a merge that lands after the horizon counts for neither window", () => {
  const rows = gatherRuns([
    ...fleet("history", 10 * N, -30, 4),
    ...fleet("rest-fast", N, -12, 4), ...fleet("rest-slow", N, -12, 10),
    ...fleet("canary-fast", 10 * N, 2, 4), ...fleet("canary-slow", N, 2, 10),
  ]);
  const cell = { type: "implement", risk: "low", taskClass: "src" };
  const cohorts: ConfigCohort[] = [FLEET, { kind: "cell", ...cell }, { kind: "cells", cells: [cell] }];
  for (const cohort of cohorts) {
    const split = splitCohort(cohort, rows, iso(0), iso(16));
    assert.deepEqual(cohortOutcome(split.rest), { tasks: 2 * N, merged: N, costUsd: 2 * N }, cohort.kind);
    assert.deepEqual(cohortOutcome(split.canary), { tasks: 11 * N, merged: 10 * N, costUsd: 11 * N }, cohort.kind);
  }
});

test("a mature canary whose tasks merge less often still breaches and rolls back", async (t) => {
  const rows = [...fleet("rest", N, -8, 4), ...fleet("canary", N, 1)];
  const h = judge(t, rows, 8);
  const [result] = await h.tend();
  assert.equal(result?.step.verdict, "rolled_back");
  assert.match(result?.step.reason ?? "", /merge_rate_drop/);
  assert.equal(result?.canary.rollbackPrUrl, h.rollbackPrUrl);
  assert.equal(h.current(), "cap: 100\n");
  const receipt = h.logs.get("config.canary_rolled_back");
  assert.equal(receipt?.merge_horizon_ms, 4 * HOUR);
  assert.deepEqual([receipt?.canary_tasks, receipt?.canary_merged, receipt?.rest_tasks, receipt?.rest_merged], [N, 0, N, N]);

  const concurrent = gatherRuns([...fleet("named", 1, 7, 0.5), ...fleet("other", 1, 6, 1)]);
  const split = splitCohort({ kind: "tasks", taskClass: "src", taskIds: ["named-0"] }, concurrent, iso(0), iso(8));
  assert.deepEqual(split, { canary: [concurrent[1]], rest: [concurrent[0]] });
});

test("the existing floor waits for mature tasks and the ledger records what the gardener measured", async (t) => {
  const pending = fleet("pending", N, 7);
  for (const { rows, horizon, restTasks } of [
    { rows: [...fleet("rest", N, -7, 4), ...pending], horizon: 4 * HOUR, restTasks: N },
    { rows: [...fleet("rest", N, -7), ...pending], horizon: null, restTasks: 0 },
  ]) {
    const h = judge(t, rows, 8);
    const [result] = await h.tend();
    assert.equal(result?.step.verdict, "waiting");
    assert.match(result?.step.reason ?? "", /below the floor/);
    const receipt = h.logs.get("config.canary_waiting");
    assert.equal(receipt?.merge_horizon_ms, horizon);
    assert.deepEqual([receipt?.canary_tasks, receipt?.canary_merged, receipt?.rest_tasks, receipt?.rest_merged], [0, 0, restTasks, restTasks]);
  }
});
