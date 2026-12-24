// W1-T17917 — a model trial that gets no tasks, or whose arm another model answers, stays "running" until its stop date. Nothing
// said so, and a person found each earlier case. The daily pass now writes each such fault as an incident the SRE lane can read.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { INVARIANT_INCIDENT_KIND, INVARIANT_INCIDENT_SOURCE, INVARIANT_INCIDENT_STEP } from "#src/lib/incident-invariants.js";
import { incidentTemplateFingerprint, resolveIncidentTemplate } from "#src/lib/incident-templates.js";
import { evaluateModelTrial, MODEL_TRIAL_BUILD_STEP, modelTrialPublication, type ModelTrial, type ModelTrialArm, type ModelTrialArmResult,
  type ModelTrialResult } from "#src/lib/model-trial.js";
import { MODEL_TRIAL_FAULT_RULE_ID, modelTrialFaults } from "#src/lib/model-trial-health.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildMeasurementCadenceDaemonHooks } from "#test/helpers/run-task-test.js";

const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "frontier", startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old-1" }, candidate: { modelId: "claude-new-2" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 40, horizonHours: 48, stopOn: "2026-03-28" },
};
type Row = Record<string, unknown>;
const HOUR = 3_600_000;
const noon = (day: string): number => Date.parse(`${day}T12:00:00.000Z`);
const iso = (ms: number): string => new Date(ms).toISOString();

/** One drawn task's assignment and attempt rows, as the worker writes them. */
function task(id: string, arm: ModelTrialArm, at: number, over: { served?: string | null; cost?: number | null } = {}): Row[] {
  const served = over.served === undefined ? TRIAL.arms[arm].modelId : over.served;
  const cost = over.cost === undefined ? 2 : over.cost;
  return [
    { ts: iso(at), step: "worker.assignment", task_id: id, worker_assignment: { id: `a-${id}`, routing: {
      model_trial: { id: TRIAL.id, arm, stage: "safety", probability: 0.5, assignedModel: TRIAL.arms[arm].modelId, drawn: true } } } },
    { ts: iso(at + HOUR), step: "worker.attempt", task_id: id, selection_assignment_id: `a-${id}`, worker_duration_ms: 600_000,
      ...(served === null ? {} : { served_model: served }), ...(cost === null ? {} : { notional_cost_usd: cost }) },
  ];
}
const tasks = (arm: ModelTrialArm, n: number, day: string, over?: Parameters<typeof task>[3]): Row[] =>
  Array.from({ length: n }, (_, i) => task(`W1-T${(arm === "baseline" ? 1000 : 2000) + Number(day.slice(-2)) * 100 + i}`, arm, noon(day), over)).flat();

/** The trial's result on `day`, from the rows the ledger held by then. */
const resultOn = (day: string, rows: readonly Row[]): ModelTrialResult => evaluateModelTrial(rows, TRIAL, noon(day));
const messages = (day: string, rows: readonly Row[], earlierDays: readonly string[] = [], trial = TRIAL): string[] =>
  modelTrialFaults(trial, resultOn(day, rows), earlierDays.map((d) => resultOn(d, rows))).map((fault) => fault.message);
const named = (fault: string): string => `model trial new-vs-old cannot decide: ${fault}`;

test("a trial that gets no tasks is named with its counts", () => {
  // Never a task.
  assert.deepEqual(messages("2026-03-04", []), [named("no new task since 2026-03-01, 0 in all")]);
  // Tasks at first, then none for three days: measured against the newest result at least three days old.
  const early = [...tasks("baseline", 2, "2026-03-02"), ...tasks("candidate", 3, "2026-03-02")];
  assert.deepEqual(messages("2026-03-08", early, ["2026-03-03", "2026-03-05", "2026-03-07"]), [named("no new task since 2026-03-05, 5 in all")]);
  // One arm none in the first three days, while the other gets them all.
  const oneArm = tasks("baseline", 4, "2026-03-02");
  assert.deepEqual(messages("2026-03-04", oneArm), [named("the candidate arm got none of 4 tasks since 2026-03-01; 0 drawn for it ran elsewhere")]);
});

test("a trial that waits for another is judged by its sealed builds until its first live task", () => {
  const waiting: ModelTrial = { ...TRIAL, after: "earlier", pairedBuilds: true };
  const pair = (day: string): Row => ({ ts: iso(noon(day) - HOUR), step: MODEL_TRIAL_BUILD_STEP, trial_id: TRIAL.id, task_id: `W1-T${Number(day.slice(-2))}`, prompt: "live",
    arms: { baseline: { outcome: "pass" }, candidate: { outcome: "pass" } } });
  const faults = (day: string, rows: readonly Row[], earlierDays: readonly string[]): string[] => modelTrialFaults(waiting, evaluateModelTrial(rows, waiting, noon(day)),
    earlierDays.map((d) => evaluateModelTrial(rows, waiting, noon(d)))).map((fault) => fault.message);
  const built = [pair("2026-03-02"), pair("2026-03-06")];
  assert.deepEqual(faults("2026-03-07", built, ["2026-03-04"]), [], "a pair since then");
  assert.deepEqual(faults("2026-03-10", built, ["2026-03-07"]), [named("no new task since 2026-03-07, 2 in all")]);
  assert.deepEqual(faults("2026-03-07", [...built, ...tasks("baseline", 1, "2026-03-06"), ...tasks("candidate", 1, "2026-03-06")], ["2026-03-04"]), [], "its first live tasks are new ones");
});

test("an arm served by another model is named", () => {
  const base = tasks("baseline", 20, "2026-03-03");
  // Eighteen calls by the arm's own model and two or three by another: a tenth is allowed, more is not.
  const split = (other: number): Row[] => [...base, ...tasks("candidate", 20 - other, "2026-03-03"), ...tasks("candidate", other, "2026-03-04", { served: "claude-old-1" })];
  assert.deepEqual(messages("2026-03-05", split(2)), []);
  assert.deepEqual(messages("2026-03-05", split(3)), [named("another model answered 3 of 20 calls of the candidate arm")]);
  // Most calls name no served model: that is its own fault, not proof that the assigned model answered.
  const unnamed = [...base, ...tasks("candidate", 4, "2026-03-03"), ...tasks("candidate", 8, "2026-03-04", { served: null })];
  assert.deepEqual(messages("2026-03-05", unnamed), [named("8 of 12 calls of the candidate arm name no served model")]);
  // Nine calls are too few to judge.
  assert.deepEqual(messages("2026-03-05", [...base, ...tasks("candidate", 9, "2026-03-03", { served: "claude-old-1" })]), []);
});

test("a trial whose settled tasks record no cost is named", () => {
  const rows = (costless: number): Row[] => [...tasks("baseline", 6, "2026-03-01"), ...tasks("candidate", 6 - costless, "2026-03-01"),
    ...tasks("candidate", costless, "2026-03-02", { cost: null })];
  assert.deepEqual(messages("2026-03-05", rows(3)), []);
  assert.deepEqual(messages("2026-03-05", rows(4)), [named("2 of 6 settled tasks of the candidate arm have a cost")]);
  // The same tasks a day after they entered have not settled, so their costs are not judged yet.
  assert.deepEqual(messages("2026-03-03", rows(6)), []);
});

test("the measurement cadence writes a trial fault as an incident with its own template", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17917-`));
  const ledger = join(root, "state", "ledger.ndjson");
  mkdirSync(join(root, "state"));
  try {
    writeFileSync(ledger, tasks("baseline", 4, "2026-03-02").map((row) => `${JSON.stringify(row)}\n`).join(""));
    const pass = async (at: number, trials: readonly ModelTrial[]): Promise<void> => {
      const hooks = buildMeasurementCadenceDaemonHooks({ config: { root } as Config, now: () => new Date(at), modelTrials: trials,
        verifyHumanCadenceResult: async () => { throw new Error("fixture stops sibling work"); } });
      await assert.rejects(hooks.runMeasurementCadence(), /fixture stops sibling work/);
    };
    const incidents = (): Row[] => readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row)
      .filter((row) => row.step === INVARIANT_INCIDENT_STEP);
    await pass(noon("2026-03-04"), [TRIAL]);
    assert.equal(incidents().length, 1);
    const [row] = incidents();
    assert.equal(row!.name, MODEL_TRIAL_FAULT_RULE_ID);
    assert.equal(row!.message, named("the candidate arm got none of 4 tasks since 2026-03-01; 0 drawn for it ran elsewhere"));
    // The incident lane reads only a row whose template resolves for its kind and source, under that template's fingerprint.
    const resolved = resolveIncidentTemplate({ templateId: row!.template_id, kind: INVARIANT_INCIDENT_KIND, source: INVARIANT_INCIDENT_SOURCE });
    assert.ok(resolved.ok, String(row!.template_id));
    assert.equal(resolved.template.id, "invariant.model-trial-fault");
    assert.equal(row!.fingerprint, incidentTemplateFingerprint(resolved.template, INVARIANT_INCIDENT_KIND));
    // A second pass on the same day writes nothing more.
    await pass(noon("2026-03-04") + HOUR, [TRIAL]);
    assert.equal(incidents().length, 1);
    // Three days later the check is handed the result already in the ledger, and measures the missing tasks against it.
    await pass(noon("2026-03-07"), [TRIAL]);
    assert.deepEqual(incidents().slice(1).map((entry) => entry.message), [named("no new task since 2026-03-04, 4 in all")]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a healthy trial, a trial in its first days and a decided trial write no incident", () => {
  const steady = ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06"]
    .flatMap((day) => [...tasks("baseline", 3, day), ...tasks("candidate", 3, day)]);
  const days = ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05"];
  assert.deepEqual(messages("2026-03-06", steady, days), [], "healthy");
  assert.deepEqual(messages("2026-03-03", []), [], "its first days");
  // Each of these has the faults of a starved, unpriced trial whose arm another model answers.
  const broken = [...tasks("baseline", 12, "2026-03-01", { cost: null }), ...tasks("candidate", 12, "2026-03-01", { served: "claude-old-1", cost: null })];
  assert.equal(messages("2026-03-08", broken, ["2026-03-05"]).length, 4, "control: the same rows are four faults while the trial runs");
  const today = resultOn("2026-03-08", broken);
  for (const status of ["concluded", "stopped-harm", "underpowered"] as const) {
    assert.deepEqual(modelTrialFaults(TRIAL, { ...today, status }, []), [], status);
  }
  assert.deepEqual(messages("2026-03-08", broken, ["2026-03-05"], { ...TRIAL, closed: true }), [], "a closed trial routes nothing by design");
  // The day after its stop date a trial takes no new task, and only waits for the last ones to settle.
  const last = ["2026-03-24", "2026-03-25"].flatMap((day) => [...tasks("baseline", 3, day), ...tasks("candidate", 3, day)]);
  assert.deepEqual(messages("2026-03-28", last, ["2026-03-25"]), [named("no new task since 2026-03-25, 12 in all")], "control: still open on its stop date");
  assert.deepEqual(messages("2026-03-29", last, ["2026-03-26"]), [], "past its stop date");
});

test("the count of calls stays off the public trial page", () => {
  const published = modelTrialPublication([], TRIAL, noon("2026-03-04"));
  const arm: Partial<ModelTrialArmResult> = published.comparisons[0]!.arms.baseline;
  assert.equal(resultOn("2026-03-04", []).arms.baseline.calls, 0);
  assert.ok(!("calls" in arm), JSON.stringify(arm));
});
