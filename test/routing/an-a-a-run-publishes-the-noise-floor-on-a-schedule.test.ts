import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { aaArmFor, recordAaNoiseFloor } from "#src/lib/benchmark-aa.js";
import type { Config } from "#src/lib/config.js";
import { recordRoutingExperimentResults, withNoiseFloor, type ExperimentNoiseFloor, type RoutingAaResult,
  type RoutingExperimentResult } from "#src/lib/routing-experiment-result.js";
import { evaluateSolModelExperiment, experimentArmForTask, ROUTING_EXPERIMENTS, SOL_MODEL_TRIAL_ID, solModelExperiment,
  type RoutingExperiment } from "#src/lib/routing-experiments.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { buildMeasurementCadenceDaemonHooks } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;
const MONDAY = "2026-11-09", TODAY = "2026-11-13", TRIAL = `noise-floor-${MONDAY}`;
const LABELS = ["A1", "A2"] as const;
const experiment: RoutingExperiment = { ...ROUTING_EXPERIMENTS[0]!, id: "noise-floor-fixture", startedOn: "2026-11-01", minTasksPerArm: 2,
  decision: { minimumDifference: 0.5, power: 0.8, confidence: 0.95, stopOn: "2026-11-30" } };
const arms = Object.values(experiment.arms) as string[];
const at = (minute: number, day = TODAY): string => `${day}T10:${String(minute).padStart(2, "0")}:00.000Z`;
const taskIds = (from: number, keep: (task: string) => boolean, count: number): string[] =>
  Array.from({ length: 10_000 }, (_, i) => `W1-T${from + i}`).filter(keep).slice(0, count);
const inLabel = (label: string, count: number, from = 20_000): string[] => taskIds(from, (task) => aaArmFor(TRIAL, task, LABELS) === label, count);

const STACK = { provider: "codex", model: "model-a", effort: "high" };
/** One build attempt: its assignment and its verdict. */
function build(task: string, attempt: number, merged: boolean, selected: Row = STACK, ab?: string): Row[] {
  const id = `${task}-${attempt}`;
  return [{ ts: at(attempt * 2), task_id: task, step: "worker.assignment", worker_assignment: { id, selected, ...(ab && { routing: { decision: { ab } } }) } },
    { ts: at(attempt * 2 + 1), task_id: task, selection_assignment_id: id, step: "verdict", verdict: merged ? "merged" : "failed",
      total_cost_usd: 2, worker_duration_ms: 60_000 }];
}
/** The A/A population: `merged` of `each` tasks of each label merge. */
const population = (each: number, merged: Record<string, number>): Row[] =>
  LABELS.flatMap((label) => inLabel(label, each).flatMap((task, index) => build(task, 0, index < merged[label]!)));
/** An experiment of 30 tasks per arm, 0.6 apart, that the rule of W1-T12142 gives to the first arm. */
const contest = (): Row[] => arms.flatMap((arm, index) => taskIds(1, (task) => experimentArmForTask(experiment, task).arm === arm, 30)
  .flatMap((task, n) => build(task, 0, index === 0 || n >= 18, { provider: "codex", model: "model-b", effort: "high" }, experiment.id)));

function ledger(t: TestContext, rows: Row[]) {
  const { dir, path, append } = writeLedger(rows, { scope: t });
  const written = (step: string): Row[] => readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Row).filter((row) => row.step === step);
  return { stateDir: dir, path, append, written, opts: { stateDir: dir, today: TODAY, experiments: [experiment] } };
}
const floorOf = (row: Row): ExperimentNoiseFloor => row.noise_floor as ExperimentNoiseFloor;

test("W1-T12155 criterion 1: once a week the tasks of the largest model and effort are split by a hash of the task, never by attempt", async (t) => {
  const tasks = [...inLabel("A1", 12), ...inLabel("A2", 9)];
  const rows = tasks.flatMap((task, n) => [0, 1, 2, 3].flatMap((attempt) => build(task, attempt, (n + attempt) % 3 === 0)));
  // The other model has more attempts and fewer tasks, and another effort is another stack.
  const other = taskIds(40_000, () => true, 8).flatMap((task) => Array.from({ length: 20 }, (_, n) => build(task, n, true, { ...STACK, model: "model-b" })).flat());
  const low = taskIds(50_000, () => true, 15).flatMap((task) => build(task, 0, true, { ...STACK, effort: "low" }));
  const outside = taskIds(60_000, () => true, 50).flatMap((task) => build(task, 0, true)).map((row) => ({ ...row, ts: "2026-10-31T10:00:00.000Z" }));
  const { opts, written } = ledger(t, [...rows, ...other, ...low, ...outside]);

  const result = (await recordAaNoiseFloor(opts))!;
  assert.deepEqual([result.provider, result.model, result.effort], ["codex", "model-a", "high"]);
  assert.deepEqual(result.labels, { A1: 12, A2: 9 }, "each task has one label, whatever its number of attempts");
  assert.equal(result.measures["build.rate"]!.tasks, tasks.length);
  assert.equal(result.measures["build.medianCostUsd"]!.difference, 0, "a task's cost is the sum of its attempts");
  assert.deepEqual(result.window, { from: experiment.startedOn, to: TODAY }, "the window of the experiment results");
  assert.equal(result.trialId, TRIAL);

  // The measures are the ones that a result row compares.
  await recordRoutingExperimentResults(opts);
  const [recorded] = written("routing.experiment.result");
  for (const measure of Object.keys(floorOf(recorded!).measures)) assert.ok(measure in result.measures, measure);

  assert.equal(await recordAaNoiseFloor({ ...opts, today: "2026-11-15" }), undefined, "Sunday is in the same week");
  writeFileSync(join(opts.stateDir, "routing.aa.result.daily-pass.json"), "{");
  assert.equal(await recordAaNoiseFloor(opts), undefined, "without its note the week's row still stops a second one");
  assert.equal(written("routing.aa.result").length, 1);
  const next = (await recordAaNoiseFloor({ ...opts, today: "2026-11-16" }))!;
  assert.equal(next.week, "2026-11-16");
  assert.notDeepEqual(next.labels, result.labels, "a new week draws a new split");
  assert.equal(written("routing.aa.result").length, 2);
});

test("W1-T12155 criterion 2: one row holds each measure's difference between the labels, its interval and its number of tasks", async (t) => {
  const rows = population(20, { A1: 16, A2: 10 });
  const [merged, open] = [inLabel("A1", 1)[0]!, inLabel("A1", 21)[20]!];
  const url = "https://example.test/pull/1";
  rows.push({ ts: at(20), task_id: merged, step: "fix.dispatch", round_id: "round-1" },
    { ts: at(21), task_id: merged, step: "fix.dispatch", round_id: "round-2" },
    // One task with an open pull request: assigned, and not settled for the trial's measures.
    build(open, 0, true)[0]!, { ts: at(22), task_id: open, step: "pr.opened", pr_url: url },
    ...[inLabel("A1", 1)[0]!, inLabel("A2", 1)[0]!].flatMap((task, n) => [
      { ...build(task, 1, true)[0]! }, { ts: at(30), task_id: task, selection_assignment_id: `${task}-1`, step: "review.posted", state: n ? "success" : "failure" }]));
  const { opts, written } = ledger(t, rows);
  await recordAaNoiseFloor(opts);

  const [row, ...more] = written("routing.aa.result");
  assert.deepEqual(more, []);
  assert.deepEqual([row!.run_id, row!.week, row!.day], [`BENCHMARK-AA-${MONDAY}`, MONDAY, TODAY]);
  const { measures } = row!.result as RoutingAaResult;
  const difference = (name: string) => Math.round(measures[name]!.difference * 1000) / 1000;
  assert.equal(difference("build.rate"), -0.3);
  assert.equal(difference("merged"), -0.3);
  assert.equal(difference("first_pass_success"), -0.25, "the repaired task is merged and not a first pass");
  assert.equal(difference("repair_rounds_mean"), -0.1);
  assert.equal(difference("review.rate"), -1);
  assert.deepEqual(["build.rate", "merged", "review.rate", "review.medianCostUsd"].map((name) => measures[name]?.tasks), [40, 40, 2, undefined],
    "the open task is in no measure, and a review without a cost gives no cost difference");
  assert.equal(measures["fix.rate"], null);
  for (const measure of Object.values(measures)) {
    if (measure) assert.ok(measure.lower <= measure.difference && measure.difference <= measure.upper && measure.confidence === 0.95 && measure.method === "task-bootstrap");
  }
  const wide = measures["build.rate"]!;
  assert.ok(wide.lower < wide.upper);
});

test("W1-T12155 criterion 3: each result row quotes the newest noise floor of each measure and names the row it came from", async (t) => {
  const { opts, written, append, stateDir } = ledger(t, [...contest(), ...population(40, { A1: 30, A2: 26 })]);
  const old = { build: { difference: 0.4, lower: -0.1, upper: 0.5, confidence: 0.95, method: "task-bootstrap", tasks: 9 } };
  append([{ ts: at(0, "2026-11-02"), run_id: "BENCHMARK-AA-2026-11-02", task_id: "BENCHMARK-AA", step: "routing.aa.result", week: "2026-11-02", day: "2026-11-02",
    result: { measures: { "build.rate": old.build, "fix.rate": { ...old.build, tasks: 7 } } } }]);
  const floor = (await recordAaNoiseFloor(opts))!;
  const [aaRow] = written("routing.aa.result").filter((row) => row.week === MONDAY);
  writeFileSync(join(stateDir, `${SOL_MODEL_TRIAL_ID}.registration.json`), JSON.stringify({ id: SOL_MODEL_TRIAL_ID, startedOn: "2026-11-01" }));
  await recordRoutingExperimentResults(opts);
  await recordRoutingExperimentResults({ stateDir, today: TODAY });

  const results = written("routing.experiment.result");
  assert.ok(results.length > 2, "the production experiments and the Sol trial have rows too");
  for (const result of results) {
    const sol = result.experiment_id === SOL_MODEL_TRIAL_ID;
    const quoted = floorOf(result).measures[sol ? "first_pass_success" : "build.rate"]!;
    const measured = floor.measures[sol ? "first_pass_success" : "build.rate"]!;
    assert.deepEqual(quoted, { noiseFloor: Math.abs(measured.difference), lower: measured.lower, upper: measured.upper, confidence: 0.95,
      tasks: measured.tasks, row: { run_id: `BENCHMARK-AA-${MONDAY}`, ts: aaRow!.ts } }, String(result.experiment_id));
    if (!sol) assert.equal(floorOf(result).measures["fix.rate"]!.row.run_id, "BENCHMARK-AA-2026-11-02", "a measure the newest row lacks keeps its last floor");
  }
  assert.ok(results.some((result) => result.experiment_id === SOL_MODEL_TRIAL_ID));
});

test("W1-T12155 criterion 4: a difference inside the noise floor names no winner, and with no floor the result says so and the rule applies alone", async (t) => {
  const run = async (rows: Row[], aa = true) => {
    const { opts, written } = ledger(t, [...contest(), ...rows]);
    if (aa) await recordAaNoiseFloor(opts);
    await recordRoutingExperimentResults(opts);
    const [row] = written("routing.experiment.result");
    return { ...row!.result as RoutingExperimentResult, noiseFloor: floorOf(row!), opts, written };
  };
  const inside = await run(population(40, { A1: 40, A2: 10 }));
  assert.equal(Math.abs(inside.differences.build.rate!.difference), 0.6);
  assert.deepEqual([inside.status, inside.conclusion, inside.winner], ["concluded", "no-difference", null]);
  assert.deepEqual([inside.noiseFloor.inside, inside.noiseFloor.withheldWinner, inside.noiseFloor.reason], [["build.rate"], arms[0], null]);

  const clear = await run(population(40, { A1: 30, A2: 26 }));
  assert.deepEqual([clear.conclusion, clear.winner, clear.noiseFloor.inside, clear.noiseFloor.withheldWinner], ["winner", arms[0], [], null]);

  const alone = await run([], false);
  assert.deepEqual([alone.conclusion, alone.winner, alone.noiseFloor.reason], ["winner", arms[0], "no-noise-floor-row"]);
  assert.ok(Object.values(alone.noiseFloor.measures).every((measure) => measure === null));

  // A later day repeats the concluded measurements and keeps the reason.
  const [later] = await recordRoutingExperimentResults({ ...inside.opts, today: "2026-11-14" });
  const repeated = floorOf(inside.written("routing.experiment.result").at(-1)!);
  assert.deepEqual([later!.winner, repeated.withheldWinner, repeated.inside], [null, arms[0], ["build.rate"]]);

  // The Sol trial decides on its first-pass share.
  const trial = solModelExperiment("2026-11-01");
  const sol = (["sol62", "sol61"] as const).flatMap((arm) => taskIds(1, (task) => experimentArmForTask(trial, task).arm === arm, 400).flatMap((task, n) => [
    { ts: at(0), task_id: task, step: "codex_experiment.assignment", assignment_id: task, experiment: { id: trial.id, assignedArm: arm, assignedProbability: 0.5 } },
    { ts: at(1), task_id: task, step: "verdict", verdict: n < (arm === "sol62" ? 240 : 160) ? "merged" : "failed" }]));
  const measured = evaluateSolModelExperiment(sol, trial, TODAY);
  assert.equal(measured.winner, "sol62");
  const floorRow = (difference: number): Row => ({ step: "routing.aa.result", run_id: "aa", ts: at(0), day: TODAY,
    result: { measures: { first_pass_success: { difference, lower: -1, upper: 1, confidence: 0.95, tasks: 10 } } } });
  assert.equal(withNoiseFloor(measured, [floorRow(0.3)]).result.winner, null);
  assert.equal(withNoiseFloor(measured, [floorRow(0.1)]).result.winner, "sol62");
  assert.equal(withNoiseFloor(measured, [{ ...floorRow(0.3), day: "2026-11-20" }]).result.winner, "sol62", "a floor of a later day is not read");
  const other = withNoiseFloor(measured, [{ ...floorRow(0), result: { measures: {} } }]);
  assert.deepEqual([other.result.winner, other.noiseFloor.reason], ["sol62", "deciding-measure-has-no-floor"]);
});

test("W1-T12155 criterion 5: the pass starts no process, sends no request and appends only its own row", async (t) => {
  const { opts, path } = ledger(t, population(20, { A1: 16, A2: 10 }));
  const before = readFileSync(path, "utf8");
  const calls: string[] = [];
  const refuse = (name: string) => (): never => { calls.push(name); throw new Error(`the noise floor pass called ${name}`); };
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
    t.mock.method(childProcess, name, refuse(name) as never);
  }
  t.mock.method(globalThis, "fetch", refuse("fetch"));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.throws(() => spawn("true"), /called spawn/, "control: an import of spawn reaches the refusal");
  calls.length = 0;

  assert.ok(await recordAaNoiseFloor(opts));
  assert.deepEqual(calls, []);
  const after = readFileSync(path, "utf8");
  assert.ok(after.startsWith(before));
  assert.deepEqual(after.slice(before.length).trim().split("\n").map((line) => (JSON.parse(line) as Row).step), ["routing.aa.result"]);
});

test("W1-T12155 criterion 6: the measurement cadence writes the noise floor before the results that quote it", async (t) => {
  const { stateDir } = ledger(t, []);
  const root = join(stateDir, "root"), path = join(root, "state", "ledger.ndjson");
  mkdirSync(dirname(path), { recursive: true });
  writeLedger(population(20, { A1: 16, A2: 10 }), { dir: dirname(path) });
  const hooks = buildMeasurementCadenceDaemonHooks({ config: { root } as Config, now: () => new Date(at(40)),
    verifyHumanCadenceResult: async () => { throw new Error("fixture stops sibling work"); } });
  await assert.rejects(hooks.runMeasurementCadence(), /fixture stops sibling work/);
  const rows = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row);
  const results = rows.filter((row) => row.step === "routing.experiment.result");
  assert.equal(rows.filter((row) => row.step === "routing.aa.result").length, 1);
  assert.ok(results.length > 0);
  for (const result of results) assert.equal(floorOf(result).measures["build.rate"]!.row.run_id, `BENCHMARK-AA-${MONDAY}`);
});

test("the noise floor pass refuses an unreadable ledger or day, and writes no row when there is nothing to compare", async (t) => {
  const { opts, path, written } = ledger(t, inLabel("A1", 3).flatMap((task) => build(task, 0, true)));
  assert.equal(await recordAaNoiseFloor({ ...opts, experiments: [{ ...experiment, startedOn: "2026-11-20" }] }), undefined, "no experiment has started");
  assert.equal(await recordAaNoiseFloor(opts), undefined, "one label holds every task");
  writeFileSync(path, "");
  assert.equal(await recordAaNoiseFloor(opts), undefined, "no task has a model");
  assert.deepEqual(written("routing.aa.result"), []);
  writeFileSync(join(opts.stateDir, "ledger.2026-11-13T12-00-00-000Z.ndjson.gz"), "corrupt gzip");
  await assert.rejects(recordAaNoiseFloor(opts), /noise floor ledger unreadable/);
  await assert.rejects(recordAaNoiseFloor({ ...opts, today: "2026-02-30" }), /invalid noise floor day/);
});
