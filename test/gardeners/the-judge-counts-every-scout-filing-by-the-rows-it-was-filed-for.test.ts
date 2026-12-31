// The scout names a filing after its step, and since 2026-12-30 after one cause of the step. The machine-filing judge read the
// whole name as a step, found no row under it and retired 48 filings as "cause stopped"; the scout then filed them again.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { mechanicalRuling, type SymptomReading } from "#src/lib/mechanical-rulings.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { SCOUT_WINDOW_MS, scoutFilings, scoutSymptoms } from "#src/lib/scout-gardener.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { productionMechanicalPort } from "#test/helpers/run-task-test.js";

const NOW = Date.parse("2026-12-31T02:00:00Z");
const row = (step: string, reason: string | undefined, age: number) =>
  ({ step, ts: fixedClock(NOW - age * SCOUT_WINDOW_MS).iso(), ...(reason === undefined ? {} : { reason }) });
const ROWS = [
  ...[0.9, 0.3, 0.1].map((age) => row("widget.sync_failed", `fetch timeout ${age * 10}`, age)),
  ...[0.8, 0.2].map((age) => row("widget.sync_failed", "permission denied", age)),
  ...[0.9, 0.4, 0.3, 0.1].map((age) => row("gadget.post_refused", undefined, age)),
];

function filings(): Array<{ task: Task; rows: number }> {
  let id = 99400;
  return scoutFilings(scoutSymptoms(ROWS, NOW, () => true), () => `W1-T${++id}`)
    .map((filing) => ({ task: loadPlanFromYaml(filing.text, `${filing.taskId}.yaml`).tasks[0]!, rows: filing.symptom.total }));
}

function read(t: TestContext, rows: Record<string, unknown>[], tasks: Task[]): SymptomReading[] {
  const { dir } = writeLedger(rows, { scope: t });
  const port = productionMechanicalPort({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), ciFrictionRecords: () => [] }).read(tasks);
  return tasks.map((task) => port.symptom(task)!);
}

const ruled = (task: Task, symptom: SymptomReading) =>
  mechanicalRuling(task, { operatorReleased: false, shipped: false, declined: false, symptom, familyCounts: [symptom.count] });

test("W1-T20252 the judge counts every scout filing by the rows it was filed for", (t) => {
  const filed = filings();
  assert.deepEqual(filed.map(({ task }) => task.origin).sort(),
    ["scout:gadget.post_refused", "scout:widget.sync_failed#fetch-timeout", "scout:widget.sync_failed#permission-denied"]);
  assert.deepEqual(read(t, ROWS, filed.map(({ task }) => task)).map(({ count }) => count), filed.map(({ rows }) => rows));
});

test("W1-T20252 a filing for one cause is not retired as stopped while that cause has rows", (t) => {
  const filed = filings();
  const readings = read(t, ROWS, filed.map(({ task }) => task));
  for (const [i, { task }] of filed.entries()) assert.doesNotMatch(JSON.stringify(ruled(task, readings[i]!) ?? {}), /"rule":2/, task.origin);
});

test("W1-T20252 a sibling's rows do not keep a stopped cause alive", (t) => {
  const denied = filings().find(({ task }) => task.origin!.endsWith("#permission-denied"))!.task;
  const [reading] = read(t, ROWS.filter((r) => r.reason !== "permission denied"), [denied]);
  assert.equal(reading!.count, 0);
});
