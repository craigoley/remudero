import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { GardenCheckout } from "#src/lib/gardener.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { SCOUT_WINDOW_MS, scoutFilings, scoutGardenSpec, scoutOrigin, scoutSymptoms, type ScoutSources } from "#src/lib/scout-gardener.js";
import * as scout from "#src/lib/scout-gardener.js";
import { REPEATS_READ_STEP, repeatCause } from "#src/lib/scout-repeats.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 11, 30, 12);
const STEP = "widget.sync_failed";
const WRITER = "src/lib/widget.ts";
const at = (age: number): string => new Date(NOW - age * SCOUT_WINDOW_MS).toISOString();
const row = (reason: string, age: number, fields: Record<string, unknown> = {}) => ({ step: STEP, ts: at(age), reason, file: WRITER, ...fields });
const splitRows = () => [row("fetch timeout 17", 0.9), row("fetch timeout 29", 0.1), row("permission denied", 0.8), row("permission denied", 0.2)];

function fixture(t: TestContext, rows = splitRows(), tasks: Task[] = [], overrides: Partial<ScoutSources> = {}) {
  const { dir, append } = writeLedger(rows, { scope: t });
  mkdirSync(dirname(join(dir, WRITER)), { recursive: true });
  writeFileSync(join(dir, WRITER), "export const widget = 1;\n");
  const logs: unknown[] = [];
  let id = 99000;
  const spec = scoutGardenSpec({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), log: (step, fields) => logs.push({ step, fields }),
    openWorkspace: () => { throw new Error("unexpected workspace"); } }, {
    mintTaskId: () => `W1-T${++id}`, plan: () => ({ all: tasks, open: tasks.filter((task) => task.status === "queued"), shards: new Map() }),
    mergedTasks: () => new Map(), mergedLastDay: () => 10, pricedSteps: () => new Set(), ...overrides,
  });
  const ws: GardenCheckout = { root: dir, branch: "scout-causes", dispose: () => {}, land: () => { throw new Error("unexpected landing"); } };
  return { spec, dir, ws, tasks, append, logs };
}

function filings(rows = splitRows()): Task[] {
  let id = 99100;
  return scoutFilings(scoutSymptoms(rows, NOW, () => true), () => `W1-T${++id}`).map((filing) => {
    assert.equal(filing.refused, undefined);
    return loadPlanFromYaml(filing.text, `${filing.taskId}.yaml`).tasks[0]!;
  });
}

test("scout cause keys discard variable details and bound the reason class", () => {
  assert.equal(scout.scoutCauseKey(STEP, 'Fetch: timeout 17 deadbee "pull request 3"'), `${STEP}#fetch-timeout`);
  assert.equal(scout.scoutCauseKey(STEP, "FETCH timeout 29 ABCDEF123 'other' `path`"), `${STEP}#fetch-timeout`);
  assert.equal(scout.scoutCauseKey(STEP, "permission denied"), `${STEP}#permission-denied`);
  assert.equal(scout.scoutCauseKey(STEP, ""), STEP);
  assert.equal(scout.scoutCauseKey(STEP, ' 42 "only a detail" !!!'), STEP);
  assert.equal(scout.scoutCauseKey(STEP, "a".repeat(80)), `${STEP}#${"a".repeat(40)}`);
});

test("W1-T20029 criterion 2: a step with two reason classes yields one symptom per class, each with a cause key", (t) => {
  const f = fixture(t);
  const inventory = f.spec.inventory();
  assert.deepEqual(inventory.symptoms, [
    { step: STEP, cause: `${STEP}#fetch-timeout`, older: 1, newer: 1, total: 2, files: [WRITER], reasons: ["fetch timeout 17", "fetch timeout 29"] },
    { step: STEP, cause: `${STEP}#permission-denied`, older: 1, newer: 1, total: 2, files: [WRITER], reasons: ["permission denied"] },
  ]);
  const actions = f.spec.candidates(inventory, () => 0);
  assert.deepEqual(actions.map((action) => action.origin), [`scout:${STEP}#fetch-timeout`, `scout:${STEP}#permission-denied`]);
  const written = f.spec.apply(f.ws, { actions, acting: ["file-uncovered-symptom"] }, {})!;
  assert.equal(written.paths.length, 2);
  const records = written.paths.map((path) => loadPlanFromYaml(readFileSync(join(f.dir, path), "utf8"), path).tasks[0]!);
  assert.deepEqual(records.map((record) => record.origin), actions.map((action) => action.origin));
  assert.deepEqual(records.map((record) => record.files!.at(-1)), [
    "test/gardeners/scout-widget-sync-failed-fetch-timeout.test.ts", "test/gardeners/scout-widget-sync-failed-permission-denied.test.ts",
  ]);
  assert.ok(written.body.includes(`scout:${STEP}#fetch-timeout`));
  assert.ok(written.body.includes(`scout:${STEP}#permission-denied`));
  assert.ok(records.every((record) => record.ledger_evidence!.steps[0] === STEP));
  const repeat = scoutFilings([inventory.symptoms[0]!, inventory.symptoms[0]!], (() => { let id = 99200; return () => `W1-T${++id}`; })());
  assert.equal(loadPlanFromYaml(repeat[1]!.text, `${repeat[1]!.taskId}.yaml`).tasks[0]!.files!.at(-1), "test/gardeners/scout-widget-sync-failed-fetch-timeout-w1-t99202.test.ts");
});

test("W1-T20029 criterion 3: a fix whose origin names one cause covers that cause and not its sibling", (t) => {
  const [fix] = filings();
  fix!.status = "done";
  const f = fixture(t, splitRows(), [fix!], { mergedTasks: () => new Map([[fix!.id, NOW - SCOUT_WINDOW_MS / 2]]) });
  const inventory = f.spec.inventory();
  assert.deepEqual(inventory.covered, [`${STEP}#fetch-timeout`]);
  assert.deepEqual(inventory.uncovered.map((symptom) => symptom.cause), [`${STEP}#permission-denied`]);
  assert.deepEqual(inventory.selected.map((symptom) => symptom.cause), [`${STEP}#permission-denied`]);
});

test("W1-T20029 criterion 4: a step with one reason class is one symptom with no cause key", () => {
  const rows = [row('fetch timeout 17 "first"', 0.9), row('fetch timeout 29 "second"', 0.1)];
  assert.deepEqual(scoutSymptoms(rows, NOW, () => true), [{ step: STEP, older: 1, newer: 1, total: 2, files: [WRITER],
    reasons: ['fetch timeout 17 "first"', 'fetch timeout 29 "second"'] }]);
  const withoutReasons = rows.map(({ reason: _reason, ...rest }) => rest);
  assert.deepEqual(scoutSymptoms(withoutReasons, NOW, () => true), [{ step: STEP, older: 1, newer: 1, total: 2, files: [WRITER], reasons: [] }]);
});

test("W1-T20029 criterion 5: a plain step origin still covers a single-cause step", (t) => {
  const rows = [row("fetch timeout 17", 0.9), row("fetch timeout 29", 0.1)];
  const [fix] = filings(rows);
  assert.equal(fix!.origin, scoutOrigin(STEP));
  fix!.status = "done";
  for (const [age, covered] of [[1, true], [1.01, false]] as const) {
    const f = fixture(t, rows, [fix!], { mergedTasks: () => new Map([[fix!.id, NOW - age * SCOUT_WINDOW_MS]]) });
    assert.deepEqual(f.spec.inventory().covered, covered ? [STEP] : []);
  }
});

test("W1-T20029 criterion 6: survival still counts a plain step's rows", (t) => {
  const [fix] = filings([row("fetch timeout", 0.9), row("fetch timeout", 0.1)]);
  fix!.status = "done";
  const f = fixture(t, [row("fetch timeout", 1.9), row("permission denied", 1.8), row("permission denied", 0.1)], [fix!],
    { mergedTasks: () => new Map([[fix!.id, NOW - SCOUT_WINDOW_MS]]) });
  assert.deepEqual(f.spec.inventory().tracked, [{ step: STEP, task: fix!.id, verdict: "credit", before: 2, after: 1 }]);
});

test("W1-T20029 criterion 7: a repeat cause is still covered by the task that names it", (t) => {
  const cause = repeatCause("verdict", "build refused");
  const [fix] = filings();
  fix!.origin = scoutOrigin(cause);
  fix!.status = "done";
  const f = fixture(t, [], [fix!], { mergedTasks: () => new Map([[fix!.id, NOW - SCOUT_WINDOW_MS / 2]]) });
  f.append([{ step: REPEATS_READ_STEP, ts: at(0.1), instance: "core", day: at(0.1).slice(0, 10), through_hour: 24, answered: true,
    ends: { "verdict": 20 }, endings: [{ step: "verdict", ending: "build refused", rows: 20, subjects: 1, most: 20, subject: "W1-T4" }] }]);
  const inventory = f.spec.inventory();
  assert.deepEqual(inventory.repeats.map(({ cause, covered_by }) => ({ cause, covered_by })), [{ cause, covered_by: [fix!.id] }]);
  assert.deepEqual(inventory.uncovered, []);
});

test("cause survival reads the ledger step and counts only the origin's reason class", (t) => {
  const [fix] = filings();
  fix!.status = "done";
  const f = fixture(t, [row("fetch timeout 11", 1.9), row("fetch timeout 12", 1.8), row("fetch timeout 13", 0.1),
    ...Array.from({ length: 5 }, () => row("permission denied", 0.2))], [fix!], { mergedTasks: () => new Map([[fix!.id, NOW - SCOUT_WINDOW_MS]]) });
  assert.deepEqual(f.spec.inventory().tracked, [{ step: `${STEP}#fetch-timeout`, task: fix!.id, verdict: "credit", before: 2, after: 1 }]);
});

test("a claimed cause filename is disambiguated without renaming its sibling", (t) => {
  const [old] = filings();
  old!.status = "done";
  const f = fixture(t, splitRows(), [old!]);
  assert.deepEqual(f.spec.inventory().selected.map((symptom) => [symptom.cause, symptom.nameTaken]), [
    [`${STEP}#fetch-timeout`, true], [`${STEP}#permission-denied`, undefined],
  ]);
});

test("error and last_error supply a class when the row carries no reason", () => {
  assert.deepEqual(scoutSymptoms([
    row("", 0.9, { error: "fetch timeout 12" }), row("", 0.1, { last_error: "fetch timeout 13" }),
    row("permission denied", 0.9), row("permission denied", 0.1),
  ], NOW, () => true).map((symptom) => symptom.cause), [`${STEP}#fetch-timeout`, `${STEP}#permission-denied`]);
});

test("each reason class must recur in both halves of the window", () => {
  const symptoms = scoutSymptoms([row("fetch timeout", 0.9), row("fetch timeout", 0.8), row("fetch timeout", 0.1),
    row("permission denied", 0.9), row("permission denied", 0.2), row("permission denied", 0.1)], NOW, () => true);
  assert.deepEqual(symptoms, [{ step: STEP, cause: `${STEP}#permission-denied`, older: 1, newer: 2, total: 3, files: [WRITER], reasons: ["permission denied"] }]);
});

test("a returned cause names its own earlier fix without attributing it to a sibling", async (t) => {
  const [fix] = filings();
  fix!.status = "done";
  const f = fixture(t, splitRows(), [fix!], { mergedTasks: () => new Map([[fix!.id, NOW - 2 * SCOUT_WINDOW_MS]]),
    mergedCommits: async () => new Map([[fix!.id, { commit: "abc1234", merged: at(2).slice(0, 10) }]]) });
  const inventory = await f.spec.inventoryAsync!();
  assert.deepEqual(inventory.selected[0]!.earlier!.map((earlier) => earlier.task), [fix!.id]);
  assert.equal(inventory.selected[1]!.earlier, undefined);
});

test("a quiet cause is retired while its sibling keeps recording rows", async (t) => {
  for (const returned of [false, true]) await t.test(`cause returned before preparation: ${returned}`, (t) => {
    const tasks = filings();
    const shards = new Map(tasks.map((task) => [task.id, `plan/tasks.d/${task.id}-${task.origin!.replace(/[^a-z0-9]+/g, "-")}.yaml`]));
    const f = fixture(t, splitRows().slice(2), tasks, { plan: () => ({ all: tasks, open: tasks, shards }),
      settledRecords: (paths) => new Set(paths), openRunTasks: () => new Set() });
    const symptoms = scoutSymptoms(splitRows(), NOW, () => true);
    for (const [i, task] of tasks.entries()) {
      const path = join(f.dir, shards.get(task.id)!);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, scout.scoutShard(symptoms[i]!, task.id, [2, 2]).text);
    }
    const inventory = f.spec.inventory();
    assert.deepEqual(inventory.rederive.map((action) => [action.origin, action.retire]), [[`scout:${STEP}#fetch-timeout`, true]]);
    const actions = f.spec.candidates({ ...inventory, selected: [] }, () => 0);
    const plan = { actions, acting: ["file-uncovered-symptom" as const] };
    f.append([row(returned ? "fetch timeout 37" : "permission denied", 0.05)]);
    const ids = f.spec.prepare!(f.ws, plan, false) as string[];
    const written = f.spec.apply(f.ws, plan, {}, ids);
    if (returned) assert.equal(written, undefined);
    else {
      assert.ok(written, JSON.stringify(f.logs));
      assert.deepEqual(written.paths, [shards.get(tasks[0]!.id)!]);
      assert.equal(loadPlanFromYaml(readFileSync(join(f.dir, written!.paths[0]!), "utf8"), written!.paths[0]!).tasks[0]!.retirement, "retired");
    }
    assert.equal(loadPlanFromYaml(readFileSync(join(f.dir, shards.get(tasks[1]!.id)!), "utf8"), shards.get(tasks[1]!.id)!).tasks[0]!.retirement, undefined);
  });
});
