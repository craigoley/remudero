import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { SCOUT_WINDOW_MS, scoutFilings, scoutGardenSpec, scoutOrigin, scoutSymptoms, type ScoutSources } from "#src/lib/scout-gardener.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 11, 31, 2);
const STEP = "widget.sync_failed";
const TIMEOUT = `${STEP}#fetch-timeout`;
const DENIED = `${STEP}#permission-denied`;
const row = (reason: string, age: number) => ({ step: STEP, ts: new Date(NOW - age * SCOUT_WINDOW_MS).toISOString(), reason });
const ROWS = [row("fetch timeout 17", 0.9), row("fetch timeout 29", 0.1), row("permission denied", 0.8), row("permission denied", 0.2)];

/** The task the scout itself files for each cause of the step, so its text cites the step as a real record does. */
function filed(): Task[] {
  let id = 99300;
  return scoutFilings(scoutSymptoms(ROWS, NOW, () => true), () => `W1-T${++id}`).map((filing) => loadPlanFromYaml(filing.text, `${filing.taskId}.yaml`).tasks[0]!);
}

function wholeStep(status: "queued" | "done"): Task {
  const task = filed()[0]!;
  return Object.assign(task, { origin: scoutOrigin(STEP), status });
}

function inventory(t: TestContext, tasks: Task[], overrides: Partial<ScoutSources> = {}) {
  const { dir } = writeLedger(ROWS, { scope: t });
  return scoutGardenSpec({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } }, {
    mintTaskId: () => { throw new Error("an inventory reserves no id"); },
    plan: () => ({ all: tasks, open: tasks.filter((task) => task.status === "queued"), shards: new Map() }),
    mergedTasks: () => new Map(), mergedLastDay: () => 10, pricedSteps: () => new Set(), ...overrides,
  }).inventory();
}

test("W1-T20252 an open task for a whole step covers every cause of it", (t) => {
  const found = inventory(t, [wholeStep("queued")]);
  assert.deepEqual(found.covered, [TIMEOUT, DENIED]);
  assert.deepEqual(found.selected, []);
});

test("W1-T20252 a merged task for a whole step covers its causes until its window ends", (t) => {
  const task = wholeStep("done");
  const after = (age: number) => inventory(t, [task], { mergedTasks: () => new Map([[task.id, NOW - age * SCOUT_WINDOW_MS]]) });
  assert.deepEqual(after(1).selected, []);
  assert.deepEqual(after(1.01).selected.map((symptom) => symptom.cause), [TIMEOUT, DENIED]);
});

test("W1-T20252 a step a gardener prices covers every cause of it", (t) => {
  assert.deepEqual(inventory(t, [], { pricedSteps: () => new Set([STEP]) }).selected, []);
});

test("W1-T20252 an open task for one cause leaves the step's other causes to be filed", (t) => {
  const [timeout] = filed();
  assert.equal(timeout!.origin, scoutOrigin(TIMEOUT));
  assert.deepEqual(inventory(t, [timeout!]).selected.map((symptom) => symptom.cause), [DENIED]);
});

test("W1-T20252 with no task for the step each cause is filed", (t) => {
  assert.deepEqual(inventory(t, []).selected.map((symptom) => symptom.cause), [TIMEOUT, DENIED]);
});
