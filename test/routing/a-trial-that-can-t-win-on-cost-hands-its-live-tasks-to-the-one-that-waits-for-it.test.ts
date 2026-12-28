/** A trial whose candidate costs too much to win gives its new tasks to the trial that waits for it, and ends once its own have settled. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { modelTrialFaults } from "#src/lib/model-trial-health.js";
import { evaluateModelTrial, handoverTo, MODEL_TRIAL_RESULT_STEP, modelTrialPublication, parseModelTrials, readModelTrialResult, readModelTrials,
  recordModelTrialResults, routeModelTrial, type ModelTrial, type ModelTrialArm } from "#src/lib/model-trial.js";
import { fixedClaudeLadder } from "#test/helpers/claude-ladder.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const CAPABILITIES = fixedClaudeLadder();
const [CANDIDATE, BASELINE] = CAPABILITIES.claudeCandidates!.balanced! as [string, string];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-03-01T00:00:00.000Z");
const decision = { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 5, horizonHours: 48, stopOn: "2026-05-01" };
const RUNNING: ModelTrial = { id: "new-vs-old", capability: "balanced", pairedBuilds: true, startedOn: "2026-03-01",
  arms: { baseline: { modelId: BASELINE }, candidate: { modelId: CANDIDATE } }, decision };
const WAITING: ModelTrial = { ...RUNNING, id: "new-low-vs-old", after: RUNNING.id, afterSettled: 10,
  arms: { baseline: { modelId: BASELINE }, candidate: { modelId: CANDIDATE, effort: "low" } } };
const TRIALS = [RUNNING, WAITING];
const iso = (ms: number): string => new Date(ms).toISOString();

/** `n` tasks of one arm that entered at `at` and merged first time, at `cost` each. */
const cohort = (arm: ModelTrialArm, n: number, cost: number, at = START, from = 0): Row[] => Array.from({ length: n }, (_, i) => {
  const id = `W1-T${(arm === "baseline" ? 1000 : 2000) + from + i}`;
  return [
    { ts: iso(at), step: "worker.assignment", task_id: id, worker_assignment: { id: `a-${id}`, routing: {
      model_trial: { id: RUNNING.id, arm, stage: "safety", probability: 0.5, assignedModel: RUNNING.arms[arm].modelId, drawn: true } } } },
    { ts: iso(at + HOUR), step: "worker.attempt", task_id: id, selection_assignment_id: `a-${id}`, worker_duration_ms: 600_000,
      served_model: RUNNING.arms[arm].modelId, notional_cost_usd: cost },
    { ts: iso(at + 5 * HOUR), step: "verdict.merged", task_id: id, pr_url: `https://x/${id}` },
  ];
}).flat();

function state(t: TestContext, rows: readonly Row[]): string {
  const stateDir = join(mkdtempSync(join(tmpdir(), "rmd-trial-handover-")), "state");
  t.after(() => rmSync(join(stateDir, ".."), { recursive: true, force: true }));
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, "ledger.ndjson"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return stateDir;
}
const route = (stateDir: string, taskId: string, today: string) => routeModelTrial({ taskId, model: "sonnet", workerClass: "implement",
  capabilities: CAPABILITIES, stateDir, today, trials: () => TRIALS })?.assignment;
const resultRows = (stateDir: string): Row[] => readFileSync(join(stateDir, "ledger.ndjson"), "utf8").trim().split("\n")
  .map((line) => JSON.parse(line) as Row).filter((row) => row.step === MODEL_TRIAL_RESULT_STEP);

test("a trial that can't win on cost hands its new tasks over, keeps the ones it entered, and ends when they have settled", async (t) => {
  const stateDir = state(t, [...cohort("baseline", 10, 1), ...cohort("candidate", 10, 2)]);
  const entered = route(stateDir, "W1-T1", "2026-03-02")!;
  assert.equal(entered.id, RUNNING.id);

  const third = START + 3 * DAY;
  await recordModelTrialResults({ stateDir, nowMs: third, trials: TRIALS });
  const handed = readModelTrialResult(stateDir, RUNNING.id)!;
  assert.deepEqual([handed.status, handed.default_arm], ["running", "baseline"]);
  assert.deepEqual(handed.handed_over, { to: WAITING.id, at: iso(third), reason: "candidate-costs-too-much-to-win", cost_ratio: 2, max_cost_ratio: 1.25,
    settled: { baseline: 10, candidate: 10 }, entered: { baseline: 10, candidate: 10 } });
  assert.deepEqual(route(stateDir, "W1-T1", "2026-03-04"), entered, "a task in flight keeps its trial and its model");
  assert.deepEqual([...new Set(Array.from({ length: 40 }, (_, i) => route(stateDir, `W1-T${100 + i}`, "2026-03-04")!.id))], [WAITING.id]);

  // The next day costs look equal; a handover is not taken back. A row that enters late is no task of this trial.
  writeFileSync(join(stateDir, "ledger.ndjson"), [...cohort("candidate", 10, 0.1, START + HOUR, 50), ...cohort("candidate", 1, 1, third + HOUR, 90)]
    .map((row) => `${JSON.stringify(row)}\n`).join(""), { flag: "a" });
  await recordModelTrialResults({ stateDir, nowMs: third + DAY, trials: TRIALS });
  const later = readModelTrialResult(stateDir, RUNNING.id)!;
  assert.deepEqual([later.status, later.handed_over, later.arms.candidate.assigned], ["running", handed.handed_over, 20]);

  await recordModelTrialResults({ stateDir, nowMs: third + 2 * DAY, trials: TRIALS });
  const ended = readModelTrialResult(stateDir, RUNNING.id)!;
  assert.deepEqual([ended.status, ended.winner, ended.handed_over], ["underpowered", null, handed.handed_over]);
  const page = modelTrialPublication(resultRows(stateDir), RUNNING, Date.parse("2999-01-01"));
  assert.equal(page.status, "stopped-inconclusive", "the public page shows a trial that ended, not one that went quiet");
  assert.ok(page.decidedAt);
});

test("a trial keeps its tasks until both arms have enough, its candidate costs too much to win, and a trial waits for them", () => {
  const now = START + 3 * DAY;
  const result = (candidates: number, cost: number, over: Partial<ModelTrial["decision"]> = {}) =>
    evaluateModelTrial([...cohort("baseline", 10, 1), ...cohort("candidate", candidates, cost)], { ...RUNNING, decision: { ...decision, ...over } }, now);
  assert.equal(handoverTo(WAITING, result(10, 1.26), now)?.to, WAITING.id, "the positive control");
  assert.equal(handoverTo(WAITING, result(9, 2), now), undefined, "one arm short of the number");
  assert.equal(handoverTo(WAITING, result(10, 1.25), now), undefined, "a cost at which it can still win");
  assert.equal(handoverTo(WAITING, result(10, 2, { clearlyBetterMaxCostRatio: 3 }), now), undefined, "it may win at this cost when clearly better");
  assert.equal(handoverTo(undefined, result(10, 2), now), undefined, "nothing waits");
  const { afterSettled: _number, ...patient } = WAITING;
  assert.equal(handoverTo(patient, result(10, 2), now), undefined, "the waiting trial names no number");
  assert.equal(handoverTo(WAITING, { ...result(10, 2), default_arm: "candidate" }, now), undefined, "its candidate is the default");
  assert.equal(handoverTo(WAITING, { ...result(10, 2), cost_ratio: null }, now), undefined, "no cost is known");
});

test("a trial hands over once enough tasks have entered it and half have settled, and still ends with that many", async (t) => {
  const now = START + 3 * DAY;
  const late = now - HOUR;
  // Tasks per arm that have settled, and that entered an hour ago.
  const rows = (settled: number, inFlight: number): Row[] => (["baseline", "candidate"] as const).flatMap((arm) =>
    [...cohort(arm, settled, arm === "baseline" ? 1 : 2), ...cohort(arm, inFlight, 1, late, 50)]);
  const over = (settled: number, inFlight: number) => handoverTo(WAITING, evaluateModelTrial(rows(settled, inFlight), RUNNING, now), now);
  assert.deepEqual(over(5, 5), { to: WAITING.id, at: iso(now), reason: "candidate-costs-too-much-to-win", cost_ratio: 2, max_cost_ratio: 1.25,
    settled: { baseline: 5, candidate: 5 }, entered: { baseline: 10, candidate: 10 } });
  assert.equal(over(5, 4), undefined, "it would end one short of the number");
  assert.equal(over(4, 20), undefined, "too few have settled to know the cost");

  const stateDir = state(t, rows(5, 5));
  await recordModelTrialResults({ stateDir, nowMs: now, trials: TRIALS });
  assert.equal(readModelTrialResult(stateDir, RUNNING.id)!.handed_over?.to, WAITING.id);
  await recordModelTrialResults({ stateDir, nowMs: now + 2 * DAY, trials: TRIALS });
  const ended = readModelTrialResult(stateDir, RUNNING.id)!;
  assert.deepEqual([ended.status, ended.arms.baseline.settled, ended.arms.candidate.settled], ["underpowered", 10, 10]);
});

test("a waiting trial that is over takes no tasks, so the running one keeps them", async (t) => {
  const stateDir = state(t, [...cohort("baseline", 10, 1), ...cohort("candidate", 10, 2)]);
  await recordModelTrialResults({ stateDir, nowMs: START + 3 * DAY, trials: [RUNNING, { ...WAITING, closed: true }] });
  assert.equal(readModelTrialResult(stateDir, RUNNING.id)?.handed_over, undefined);
});

test("a trial that handed its tasks over is not reported as starved", () => {
  const rows = [...cohort("baseline", 10, 1), ...cohort("candidate", 10, 2)];
  const day = (n: number) => evaluateModelTrial(rows, RUNNING, START + n * DAY);
  const today = day(7);
  assert.equal(modelTrialFaults(RUNNING, today, [day(3)]).length, 1, "the positive control: no new task for days is a fault");
  const handed_over = handoverTo(WAITING, today, START + 7 * DAY)!;
  assert.deepEqual(modelTrialFaults(RUNNING, { ...today, handed_over }, [day(3)]), []);
});

test("the number of settled tasks needs a trial to wait for, and the committed low-effort trial names it", () => {
  const { after: _after, ...alone } = WAITING;
  for (const bad of [alone, { ...WAITING, afterSettled: 0 }, { ...WAITING, afterSettled: 1.5 }, { ...WAITING, afterSettled: "10" }]) {
    assert.throws(() => parseModelTrials(JSON.stringify({ trials: [RUNNING, bad] })), /invalid afterSettled/);
  }
  assert.equal(parseModelTrials(JSON.stringify({ trials: TRIALS }))[1]!.afterSettled, 10);
  const committed = readModelTrials(REPO_ROOT).find(({ id }) => id === "sonnet-5-6-low-vs-5-5");
  assert.deepEqual([committed?.after, committed?.afterSettled], ["sonnet-5-6-vs-5-5", 200]);
});

test("the low-effort Sonnet trial takes over at 200 tasks per model and keeps the rules it was registered with", () => {
  const low = readModelTrials(REPO_ROOT).find(({ id }) => id === "sonnet-5-6-low-vs-5-5")!;
  assert.equal(low.afterSettled, 200);
  assert.deepEqual(low.decision, { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2027-03-15",
    clearlyBetterMaxCostRatio: 3 });
});
