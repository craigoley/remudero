import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { MODEL_TRIAL_RESULT_STEP, readModelTrials, recordModelTrialResults } from "#src/lib/model-trial.js";
import { recordRoutingExperimentResults } from "#src/lib/routing-experiment-result.js";
import { experimentArmForTask, ROUTING_EXPERIMENTS, type RoutingExperiment } from "#src/lib/routing-experiments.js";
import { recordRoutingPolicyEstimates, ROUTING_POLICY_ESTIMATE_STEP } from "#src/lib/routing-policy-estimate.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// OBSERVED on core 2026-12-25: the cadence run that began at 16:22Z spent 44 minutes in these three passes and wrote no result row,
// because the run at 09:42Z had written the day's rows already.

const day = "2026-11-13", nextDay = "2026-11-14";
const experiment: RoutingExperiment = { ...ROUTING_EXPERIMENTS[0]!, id: "daily-pass-fixture", startedOn: "2026-11-01" };
const another: RoutingExperiment = { ...experiment, id: "daily-pass-fixture-two" };
const trial = { ...readModelTrials()[0]!, id: "daily-pass-trial", startedOn: "2026-11-01" };
const anotherTrial = { ...trial, id: "daily-pass-trial-two" };
const noon = (date: string): number => Date.parse(`${date}T12:00:00.000Z`);
const ARCHIVE = "ledger.2026-11-13T01-00-00-000Z.ndjson.gz";
const task = Array.from({ length: 1000 }, (_, i) => `W1-T${i + 1}`).find((id) => experimentArmForTask(experiment, id))!;
const ROWS = [
  { ts: `${day}T00:00:00.000Z`, task_id: task, step: "worker.assignment", worker_assignment: { id: task,
    selected: { provider: "codex" }, routing: { decision: { ab: experiment.id } } } },
  { ts: `${day}T00:10:00.000Z`, task_id: task, selection_assignment_id: task, step: "verdict", verdict: "merged",
    total_cost_usd: 1, worker_duration_ms: 60_000 }];

const passes = [
  { name: "routing experiments", step: "routing.experiment.result",
    run: (stateDir: string, today: string, more = false) =>
      recordRoutingExperimentResults({ stateDir, today, experiments: more ? [experiment, another] : [experiment] }) },
  { name: "model trials", step: MODEL_TRIAL_RESULT_STEP,
    run: (stateDir: string, today: string, more = false) =>
      recordModelTrialResults({ stateDir, nowMs: noon(today), trials: more ? [trial, anotherTrial] : [trial] }) },
  { name: "routing policies", step: ROUTING_POLICY_ESTIMATE_STEP,
    run: (stateDir: string, today: string) => recordRoutingPolicyEstimates({ stateDir, today }) },
] as const;

function corpus(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}daily-pass-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const archive = join(stateDir, ARCHIVE);
  const whole = gzipSync(ROWS.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const restore = (): void => writeFileSync(archive, whole);
  restore();
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  const written = (step: string) => readFileSync(join(stateDir, "ledger.ndjson"), "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { step: string }).filter((row) => row.step === step).length;
  // Any pass that opens this archive refuses, so a pass that ends well did not open it.
  return { stateDir, restore, damage: () => writeFileSync(archive, "not a gzip file"), written };
}

async function secondPassOpensNoArchive(t: TestContext, pass: (typeof passes)[number]): Promise<void> {
  const { stateDir, damage, written } = corpus(t);
  await pass.run(stateDir, day);
  const rows = written(pass.step);
  damage();

  assert.deepEqual(await pass.run(stateDir, day), []);
  assert.equal(written(pass.step), rows, "no result is written twice");
}

test("W1-T18991 criterion 1: a second routing experiment pass on a written day opens no ledger archive", (t) =>
  secondPassOpensNoArchive(t, passes[0]));

test("W1-T18991 criterion 2: a second model trial pass on a written day opens no ledger archive", (t) =>
  secondPassOpensNoArchive(t, passes[1]));

test("W1-T18991 criterion 3: a second routing policy pass on a written day opens no ledger archive", (t) =>
  secondPassOpensNoArchive(t, passes[2]));

test("W1-T18991 criterion 4: a new day, a refused pass and a damaged note each still read the whole ledger", async (t) => {
  for (const pass of passes) {
    const { stateDir, restore, damage, written } = corpus(t);
    damage();
    await assert.rejects(pass.run(stateDir, day), /ledger unreadable/);
    await assert.rejects(pass.run(stateDir, day), /ledger unreadable/, `${pass.name}: a refused pass is not the day's pass`);
    restore();
    await pass.run(stateDir, day);
    const rows = written(pass.step);
    damage();
    await assert.rejects(pass.run(stateDir, nextDay), /ledger unreadable/, `${pass.name}: a new day reads the history again`);
    restore();
    for (const name of readdirSync(stateDir).filter((entry) => entry.endsWith(".daily-pass.json"))) writeFileSync(join(stateDir, name), "{");
    assert.deepEqual(await pass.run(stateDir, day), [], `${pass.name}: a damaged note costs a read, never a second row`);
    assert.equal(written(pass.step), rows);
  }
});

test("W1-T18991 criterion 5: an experiment or trial added after the day's pass is still written that day", async (t) => {
  const { stateDir } = corpus(t);
  for (const pass of [passes[0], passes[1]]) {
    assert.equal((await pass.run(stateDir, day)).length, 1);
    assert.equal((await pass.run(stateDir, day, true)).length, 1, `${pass.name}: only the added one is written`);
  }
});
