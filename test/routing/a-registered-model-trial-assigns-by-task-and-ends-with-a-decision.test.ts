/** One Claude model against another: the task's arm, the outcome each arm is scored on, and the decision that ends the trial. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { confidenceSequenceRadius, evaluateModelTrial, MODEL_TRIAL_RESULT_STEP, modelTrialArm, modelTrialPublication, modelTrialResultPath,
  MODEL_TRIALS_FILE, parseModelTrials, readModelTrials, recordModelTrialResults, routeModelTrial, type ModelTrial, type ModelTrialArm } from "#src/lib/model-trial.js";
import { fixArmEvidence, fixRoutingWeights } from "#src/lib/fix-routing-learner.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { ProviderCapacityBlockedError } from "#src/lib/worker-provider.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { gitWorkTreeAncestor } from "#src/lib/worker-home.js";
import { fixedClaudeLadder, fixedClaudeTable, writeFixedClaudeTable } from "#test/helpers/claude-ladder.js";
import { lineageSpawn } from "#src/lib/fix-lineage-replay.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CAPABILITIES = fixedClaudeLadder();
const [CANDIDATE, BASELINE] = CAPABILITIES.claudeCandidates!.frontier! as [string, string];
const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "frontier", startedOn: "2026-03-01",
  arms: { baseline: { modelId: BASELINE }, candidate: { modelId: CANDIDATE } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 40, horizonHours: 48, stopOn: "2026-03-28" },
};
const HOUR = 3_600_000;
const START = Date.parse("2026-03-01T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function scratch(t: TestContext): string {
  const parent = [tmpdir(), dirname(REPO_ROOT)].find((candidate) => gitWorkTreeAncestor(candidate) === undefined);
  assert.ok(parent, "the test host must provide a scratch parent outside every Git work tree");
  const root = mkdtempSync(join(parent, "rmd-model-trial-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  writeFixedClaudeTable(root);
  return root;
}

const spawnOf = (stateDir: string, over: Partial<Parameters<typeof routeModelTrial>[0]> = {}) => routeModelTrial({
  taskId: "W1-T1", model: "opus", workerClass: "implement", capabilities: CAPABILITIES, stateDir, today: "2026-03-05", trials: () => [TRIAL], ...over });

interface TaskShape { merged?: number; refixed?: number; cost?: number | null; served?: string | null; refused?: boolean; at?: number; stage?: "safety" | "holdout" }

/** One drawn task's rows: its assignment and attempt, then its merge and any later fix round, in hours after it entered. */
function taskRows(id: string, arm: ModelTrialArm, shape: TaskShape = {}): Array<Record<string, unknown>> {
  const at = shape.at ?? START;
  const cost = shape.cost === undefined ? 2 : shape.cost;
  const served = shape.served === undefined ? TRIAL.arms[arm].modelId : shape.served;
  return [
    { ts: iso(at - 1000), step: "fix.dispatch", task_id: id, round_id: `${id}-before` },
    { ts: iso(at), step: "worker.assignment", task_id: id, worker_assignment: { id: `a-${id}`, routing: {
      model_trial: { id: TRIAL.id, arm, stage: shape.stage ?? "safety", probability: 0.5, assignedModel: TRIAL.arms[arm].modelId, drawn: true } } } },
    { ts: iso(at + HOUR), step: "worker.attempt", task_id: id, selection_assignment_id: `a-${id}`, worker_duration_ms: 600_000,
      ...(served === null ? {} : { served_model: served }), ...(cost === null ? {} : { notional_cost_usd: cost }),
      ...(shape.refused ? { safeguard_refusal_category: null } : {}) },
    ...(shape.refixed === undefined ? [] : [{ ts: iso(at + shape.refixed * HOUR), step: "fix.dispatch", task_id: id, round_id: `${id}-after` }]),
    ...(shape.merged === undefined ? [] : [{ ts: iso(at + shape.merged * HOUR), step: "verdict.merged", task_id: id, pr_url: `https://x/${id}` }]),
  ];
}

/** `n` tasks an arm, `good` of them merged first time. */
function cohort(arm: ModelTrialArm, n: number, good: number, cost = 2, stage: "safety" | "holdout" = "safety"): Array<Record<string, unknown>> {
  const offset = (arm === "baseline" ? 0 : 10_000) + (stage === "safety" ? 0 : 50_000);
  return Array.from({ length: n }, (_, i) => taskRows(`W1-T${offset + i}`, arm, i < good ? { merged: 5, cost, stage } : { merged: 20, refixed: 6, cost, stage })).flat();
}

/** One real spawn, up to a stubbed SDK call: the model that call asked for, and the assignment recorded before it. */
async function spawnModel(root: string, trial: ModelTrial, over: Partial<SpawnWorkerArgs> = {}, degraded?: string[], spawn = spawnWorker) {
  const now = Date.parse("2026-03-05T12:00:00.000Z");
  const assignments: WorkerSelectionAssignment[] = [];
  let called: string | undefined, recorded: WorkerSelectionAssignment | undefined;
  const ended: unknown = await spawn({
    cwd: root, permissionMode: "bypassPermissions" as const, settingsFile: join(REPO_ROOT, "settings", "worker.json"), prompt: "work",
    model: "opus", effort: "high", taskId: "W1-T1", workerClass: "implement", config: { claudeBin: "/unused", root, dailyCapUsd: 20 } as never,
    providerRouting: {
      modelTrials: () => [trial],
      readClaudeHealth: async () => (degraded ? { degradedModels: degraded, source: "fresh" } : { degradedModels: [], source: "unknown", detail: "unreadable" }),
      readClaude: async () => ({ provider: "claude", readable: true, windows: [{ name: "claude weekly", usedPercent: 40, resetsAt: now / 1000 + 3600 }] }),
      writeStatus: () => {}, now: () => now,
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root, exists: () => true,
      which: () => "/fake/claude", canExecute: () => true, locations: [] } },
    keychain: { platform: "linux" as const, readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
    queryFn: ((input: { options?: { model?: string } }) => (async function* () {
      called = input.options?.model;
      recorded = assignments.at(-1);
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
    ...over,
  } as SpawnWorkerArgs).catch((error: unknown) => error);
  return { called, row: recorded, ended };
}

/** The trial as it runs today, which is the day a real spawn draws by. */
const openTrial = (): ModelTrial => ({ ...TRIAL, startedOn: new Date().toISOString().slice(0, 10), decision: { ...TRIAL.decision, stopOn: "2999-01-01" } });

test("a task keeps one model for its builds, fixes and resumes, and about half of all tasks draw each", async (t) => {
  const stateDir = join(scratch(t), "state");
  const arms = Array.from({ length: 2000 }, (_, i) => modelTrialArm(TRIAL.id, `W1-T${i}`));
  const share = arms.filter((arm) => arm === "candidate").length / arms.length;
  assert.ok(share > 0.45 && share < 0.55, `candidate share ${share}`);
  for (const taskId of ["W1-T1", "W1-T2", "W1-T3", "W1-T4"]) {
    const arm = modelTrialArm(TRIAL.id, taskId);
    for (const over of [{}, { workerClass: "fix" }, { model: BASELINE }, { model: CANDIDATE }]) {
      const route = spawnOf(stateDir, { taskId, ...over });
      assert.equal(route?.model, TRIAL.arms[arm].modelId);
      assert.deepEqual(route?.assignment, { id: TRIAL.id, arm, stage: "safety", probability: 0.5, assignedModel: TRIAL.arms[arm].modelId, drawn: true });
    }
  }
  const root = scratch(t);
  const [older, newer] = (["baseline", "candidate"] as const).map((arm) => ["W1-T1", "W1-T2", "W1-T3", "W1-T4"].find((id) => modelTrialArm(TRIAL.id, id) === arm)!);
  for (const [taskId, model] of [[older, BASELINE], [newer, CANDIDATE]] as const) {
    // An incident that opens or closes between a task's attempts must not move it to the other arm's model.
    for (const [over, degraded] of [[{}, []], [{ workerClass: "fix" }, [model]], [{ workerClass: "fix", resumeSessionId: "s", continuation: { provider: "claude", contextPrompt: "so far" } }, [model]],
      [{ resumeSessionId: "s", continuation: { provider: "claude", contextPrompt: "so far" } }, []]] as Array<[Partial<SpawnWorkerArgs>, string[]]>) {
      assert.equal((await spawnModel(root, openTrial(), { taskId, ...over }, degraded)).called, model, `${taskId} ${JSON.stringify(over)}`);
    }
  }
});

test("a trial leaves reviewers, judges, other capabilities, lane labels and days outside it alone", (t) => {
  const stateDir = join(scratch(t), "state");
  assert.ok(spawnOf(stateDir), "the positive control: a build inside the trial is routed");
  for (const over of [{ workerClass: "review" }, { workerClass: "unclassified" }, { model: "sonnet" }, { model: undefined }, { taskId: "INBOX-DRAFT" },
    { taskId: undefined }, { capabilities: undefined }, { today: "2026-02-28" }, { today: "2026-03-29" }]) {
    assert.equal(spawnOf(stateDir, over), undefined, JSON.stringify(Object.keys(over)));
  }
  const { [CANDIDATE]: _absent, ...claude } = CAPABILITIES.claude;
  assert.equal(spawnOf(stateDir, { capabilities: { ...CAPABILITIES, claude } }), undefined, "a checkout whose table lacks an arm's model");
});

test("a registration that cannot be read leaves the spawn on its mount", (t) => {
  const said = t.mock.method(console, "error", () => {});
  assert.equal(spawnOf(join(scratch(t), "state"), { trials: () => { throw new Error("torn file"); } }), undefined);
  assert.match(String(said.mock.calls[0]?.arguments[0]), /model_trial\.unreadable.*torn file/);
});

test("an arm that names an effort runs at it, and one that does not keeps the mount's", (t) => {
  const stateDir = join(scratch(t), "state");
  const trial = { ...TRIAL, arms: { baseline: { modelId: BASELINE }, candidate: { modelId: CANDIDATE, effort: "medium" } } };
  const tasks = Array.from({ length: 20 }, (_, i) => `W1-T${i}`);
  const effortOf = (arm: ModelTrialArm) => spawnOf(stateDir, { taskId: tasks.find((id) => modelTrialArm(TRIAL.id, id) === arm), effort: "high", trials: () => [trial] });
  assert.equal(effortOf("candidate")?.effort, "medium");
  assert.equal(effortOf("baseline")!.effort, undefined);
});

test("a task counts as a success only when it merged inside the horizon with no later fix round", () => {
  const rows = [
    ...taskRows("W1-T1", "baseline", { merged: 5 }),
    ...taskRows("W1-T2", "baseline", { merged: 20, refixed: 6 }),
    ...taskRows("W1-T3", "baseline", { merged: 60 }),
    ...taskRows("W1-T4", "baseline"),
    ...taskRows("W1-T5", "candidate", { merged: 5, served: BASELINE, refused: true }),
    ...taskRows("W1-T6", "candidate", { merged: 5, cost: 0 }),
    ...taskRows("W1-T7", "candidate", { merged: 5, cost: null, served: null }),
    ...taskRows("W1-T8", "candidate", { merged: 1, at: START + 100 * HOUR }),
  ];
  const { arms, status, difference } = evaluateModelTrial(rows, TRIAL, START + 120 * HOUR);
  assert.deepEqual([arms.baseline.assigned, arms.baseline.settled, arms.baseline.successes, arms.baseline.pending], [4, 4, 1, 0]);
  assert.deepEqual([arms.candidate.assigned, arms.candidate.settled, arms.candidate.successes, arms.candidate.pending], [4, 3, 3, 1],
    "a task inside its horizon is pending even when it already merged");
  assert.deepEqual([arms.candidate.servedOther, arms.candidate.servedUnknown, arms.candidate.refusals], [1, 1, 1]);
  assert.deepEqual([arms.candidate.costUsd, arms.candidate.costTasks], [2, 1], "a zero or missing cost is not a cost of zero");
  assert.equal(arms.baseline.medianMinutes, 10);
  assert.equal(status, "running");
  assert.equal(difference, null, "no comparison below the registered minimum");
});

/** A build or fix call for `id` that another provider took, `hours` after a task's usual entry; `recorded` is false for a row from before the field existed. */
const elsewhereRow = (id: string, arm: ModelTrialArm, hours: number, recorded = true, trialId = TRIAL.id): Record<string, unknown> => ({
  ts: iso(START + hours * HOUR), step: "worker.assignment", task_id: id, worker_assignment: { id: `away-${id}`, requested: { model: TRIAL.arms[arm].modelId },
    selected: { provider: "codex", model: "gpt-6.2-sol" }, routing: recorded
      ? { model_trial_elsewhere: { id: trialId, arm, stage: "safety", probability: 0.5, assignedModel: TRIAL.arms[arm].modelId, drawn: true } } : {} } });
const ARM_NAMES = ["baseline", "candidate"] as const;
/** The first task id that draws `arm`: a row without the field is known only by its model, so its task must draw that arm. */
const drawing = (arm: ModelTrialArm): string => Array.from({ length: 60 }, (_, i) => `W1-T${100 + i}`).find((id) => modelTrialArm(TRIAL.id, id) === arm)!;

test("a task that another provider then builds or fixes is not a success, in either arm", () => {
  for (const arm of ARM_NAMES) for (const recorded of [true, false]) {
    const id = drawing(arm);
    const after = (extra: Array<Record<string, unknown>>) => evaluateModelTrial([...taskRows(id, arm, { merged: 5 }), ...extra], TRIAL, START + 60 * HOUR).arms[arm];
    assert.equal(after([]).successes, 1, "the control: without that call it is a success");
    const result = after([elsewhereRow(id, arm, 2, recorded)]);
    assert.deepEqual([result.assigned, result.settled, result.successes, result.elsewhere], [1, 1, 0, 0], `${arm} ${recorded}`);
  }
});

test("each arm counts the drawn tasks that only another provider worked on, and they enter neither arm", () => {
  for (const arm of ARM_NAMES) {
    const result = evaluateModelTrial([...taskRows("W1-T1", arm, { merged: 5 }), elsewhereRow("W1-T6", arm, 1), elsewhereRow("W1-T6", arm, 3),
      elsewhereRow(drawing(arm), arm, 1, false)], TRIAL, START + 60 * HOUR).arms;
    const other = arm === "baseline" ? "candidate" : "baseline";
    assert.deepEqual([result[arm].assigned, result[arm].elsewhere], [1, 2], arm);
    assert.deepEqual([result[other].assigned, result[other].elsewhere], [0, 0], arm);
  }
});

test("another provider's call outside the trial, before a task entered or after it merged changes no count", () => {
  for (const arm of ARM_NAMES) {
    const own = taskRows("W1-T1", arm, { merged: 5 });
    const plain = evaluateModelTrial(own, TRIAL, START + 60 * HOUR).arms;
    const undrawn = drawing(arm === "baseline" ? "candidate" : "baseline");
    const retros = [1, 2, 3, 4, 5, 6].map((n) => elsewhereRow(`RETRO-${n}`, arm, 1, false));
    assert.ok(retros.some((row) => modelTrialArm(TRIAL.id, String(row.task_id)) === arm), "the control: a retro's id draws this arm");
    const rows = [...own, elsewhereRow("W1-T1", arm, 6), elsewhereRow("W1-T1", arm, -1), elsewhereRow("W1-T1", arm, 2, true, "another-trial"),
      elsewhereRow(undrawn, arm, 1, false), ...retros];
    assert.deepEqual(evaluateModelTrial(rows, TRIAL, START + 60 * HOUR).arms, plain, arm);
  }
});

test("W1-T20436 criterion 7: a task whose build held a handed draft enters neither arm, and one whose draft was left out counts", () => {
  const handed = (outcome: string) => ({ ts: iso(START + HOUR), task_id: "W1-T1", step: "implement.handed_start", outcome });
  for (const arm of ARM_NAMES) {
    const assigned = (extra: Array<Record<string, unknown>>) =>
      evaluateModelTrial([...taskRows("W1-T1", arm, { merged: 5 }), ...taskRows("W1-T2", arm, { merged: 5 }), ...extra], TRIAL, START + 60 * HOUR).arms[arm];
    assert.equal(assigned([]).assigned, 2, "the control");
    assert.equal(assigned([handed("used")]).assigned, 1, arm);
    assert.equal(assigned([handed("used")]).successes, 1, arm);
    assert.equal(assigned([handed("not_used")]).assigned, 2, arm);
  }
});

test("a merge named only by its pull request credits the task that opened it", () => {
  const rows = [...taskRows("W1-T1", "candidate"),
    { ts: iso(START + HOUR), step: "pr.opened", task_id: "W1-T1", pr_url: "https://x/9" },
    { ts: iso(START + 90 * HOUR), step: "pr.terminal", state: "merged", pr_url: "https://x/9", merged_at: iso(START + 4 * HOUR) }];
  assert.equal(evaluateModelTrial(rows, TRIAL, START + 100 * HOUR).arms.candidate.successes, 1);
});

test("the candidate wins when it is no worse at an acceptable cost, and never on a missing one", () => {
  const now = START + 10 * 24 * HOUR;
  const baseline = cohort("baseline", 300, 240);
  const won = evaluateModelTrial([...baseline, ...cohort("candidate", 300, 249)], TRIAL, now);
  assert.deepEqual([won.status, won.winner, won.no_worse], ["concluded", "candidate", true]);
  assert.equal(won.default_arm, "candidate");
  assert.ok(won.difference!.lower > -0.1 && won.difference!.lower < won.difference!.estimate);
  const dear = evaluateModelTrial([...baseline, ...cohort("candidate", 300, 249, 3)], TRIAL, now);
  assert.deepEqual([dear.status, dear.winner, dear.no_worse, dear.cost_ratio, dear.default_arm], ["running", null, true, 1.5, "baseline"]);
  const unpriced = evaluateModelTrial([...baseline, ...cohort("candidate", 300, 249, 0)], TRIAL, now);
  assert.deepEqual([unpriced.status, unpriced.winner, unpriced.cost_ratio], ["running", null, null]);
});

test("a candidate leads and wins only when its own model served its work", async (t) => {
  const servedBy = (share: number, model: string | null, good = 160) => [...cohort("baseline", 200, 160), ...cohort("candidate", 200, good)]
    .map((row) => (row.step === "worker.attempt" && Number(String(row.task_id).slice(4)) >= 10_000 && Number(String(row.task_id).slice(4)) < 10_000 + 200 * share
      ? { ...row, served_model: model ?? undefined } : row));
  const result = (rows: Array<Record<string, unknown>>) => { const r = evaluateModelTrial(rows, TRIAL, START + 50 * HOUR); return [r.stage, r.default_arm]; };
  assert.deepEqual(result(servedBy(0, null)), ["holdout", "candidate"]);
  assert.deepEqual(result(servedBy(0.05, BASELINE)), ["holdout", "candidate"], "a short outage does not hold a model back");
  assert.deepEqual(result(servedBy(0.5, BASELINE)), ["safety", "baseline"], "arms that ran the same model always look alike");
  assert.equal(evaluateModelTrial(servedBy(0.5, BASELINE, 40), TRIAL, START + 50 * HOUR).status, "stopped-harm", "harm stops the trial whatever served it");
  // The same evidence later: a candidate already leading in the holdout stops leading, and a large sample does not make it win.
  const later = (rows: Array<Record<string, unknown>>) => { const r = evaluateModelTrial(rows, TRIAL, START + 50 * HOUR, "holdout"); return [r.stage, r.default_arm, r.winner]; };
  assert.deepEqual(later(servedBy(0.05, BASELINE)), ["holdout", "candidate", null], "the control: its own model kept serving");
  assert.deepEqual(later(servedBy(0.5, BASELINE)), ["safety", "baseline", null]);
  const large = (model: string) => [...cohort("baseline", 2000, 1600), ...cohort("candidate", 2000, 1600)]
    .map((row) => (row.step === "worker.attempt" && Number(String(row.task_id).slice(4)) >= 11_000 ? { ...row, served_model: model } : row));
  assert.deepEqual(later(large(CANDIDATE)), ["holdout", "candidate", "candidate"]);
  assert.deepEqual(later(large(BASELINE)), ["safety", "baseline", null]);
  // Through the daily check: the holdout a past day reached does not carry the lead forward, and new tasks split evenly again.
  for (const [share, stage, lead] of [[0.05, "holdout", "candidate"], [0.5, "safety", "baseline"]] as const) {
    const stateDir = join(scratch(t), "state");
    mkdirSync(dirname(modelTrialResultPath(stateDir, TRIAL.id)), { recursive: true });
    writeFileSync(join(stateDir, "ledger.ndjson"), servedBy(share, BASELINE).map((row) => `${JSON.stringify(row)}\n`).join(""));
    writeFileSync(modelTrialResultPath(stateDir, TRIAL.id), JSON.stringify({ status: "running", stage: "holdout", winner: null }));
    const [recorded] = await recordModelTrialResults({ stateDir, nowMs: START + 50 * HOUR, trials: [TRIAL] });
    assert.deepEqual([recorded?.stage, recorded?.default_arm], [stage, lead]);
    assert.equal(spawnOf(stateDir, { taskId: "W1-T999999" })?.assignment.stage, stage);
  }
});

test("a trial with mostly unread served models promotes nothing", () => {
  const unread = (share: number) => [...cohort("baseline", 200, 160), ...cohort("candidate", 200, 160)]
    .map((row) => (row.step === "worker.attempt" && Number(String(row.task_id).slice(4)) % 10_000 < 200 * share ? { ...row, served_model: undefined } : row));
  assert.equal(evaluateModelTrial(unread(0.4), TRIAL, START + 50 * HOUR).default_arm, "candidate");
  assert.equal(evaluateModelTrial(unread(0.6), TRIAL, START + 50 * HOUR).default_arm, "baseline");
  // Unread is also a call that left no attempt row at all: a lost row must not raise the share that is known.
  const lost = (share: number, size = 200) => [...cohort("baseline", size, size * 0.8), ...cohort("candidate", size, size * 0.8)]
    .flatMap((row) => {
      if (row.step !== "worker.assignment" || Number(String(row.task_id).slice(4)) % 10_000 >= size * share) return [row];
      const { routing } = row.worker_assignment as { routing: unknown };
      return [row, ...["b", "c", "d"].map((n) => ({ ...row, worker_assignment: { id: `${n}-${String(row.task_id)}`, routing } }))];
    });
  const read = (rows: Array<Record<string, unknown>>, reached: "safety" | "holdout") => {
    const r = evaluateModelTrial(rows, TRIAL, START + 50 * HOUR, reached);
    return [r.default_arm, r.winner, r.arms.candidate.servedUnknown];
  };
  assert.deepEqual(read(lost(0.2, 2000), "safety"), ["candidate", "candidate", 1200], "the control: most calls are still known");
  for (const reached of ["safety", "holdout"] as const) assert.deepEqual(read(lost(0.5, 2000), reached), ["baseline", null, 3000], reached);
  assert.equal(evaluateModelTrial(unread(0.6), TRIAL, START + 50 * HOUR, "holdout").default_arm, "baseline", "nor keeps it leading in the holdout");
});

test("a trial whose models also review promotes nothing until their reviews are compared, and still stops on harm", () => {
  const reviewing = { ...TRIAL, reviews: true };
  const cohorts = (size: number, good: number) => [...cohort("baseline", size, size * 0.8), ...cohort("candidate", size, good)];
  const read = (rows: Array<Record<string, unknown>>, trial: ModelTrial) => { const r = evaluateModelTrial(rows, trial, START + 10 * 24 * HOUR); return [r.status, r.default_arm, r.winner]; };
  assert.deepEqual(read(cohorts(2000, 1600), TRIAL), ["concluded", "candidate", "candidate"]);
  assert.deepEqual(read(cohorts(2000, 1600), reviewing), ["running", "baseline", null]);
  assert.deepEqual(read(cohorts(300, 150), reviewing), ["stopped-harm", "baseline", "baseline"]);
});

test("a trial with the new cost rule lets a dearer candidate win only when it is clearly better, and never above its limit", () => {
  const ruled: ModelTrial = { ...TRIAL, decision: { ...TRIAL.decision, clearlyBetterMaxCostRatio: 3 } };
  const judge = (trial: ModelTrial, good: number, cost: number) => {
    const rows = [...cohort("baseline", 300, 180), ...cohort("candidate", 300, good, cost)];
    const { status, winner, stage, default_arm, difference } = evaluateModelTrial(rows, trial, START + 10 * 24 * HOUR);
    return { verdict: [status, winner, stage, default_arm], lower: difference!.lower };
  };
  const open = ["running", null, "safety", "baseline"];
  const better = judge(ruled, 246, 5);
  assert.ok(better.lower > 0, "the control: 82% against 60% is clearly better");
  assert.deepEqual(better.verdict, ["concluded", "candidate", "safety", "candidate"], "2.5 times the cost and clearly better");
  const equal = judge(ruled, 189, 5);
  assert.ok(equal.lower > -0.1 && equal.lower < 0, "the control: 63% against 60% is no worse, and not clearly better");
  assert.deepEqual(equal.verdict, open, "2.5 times the cost and only no worse: tasks stay split evenly");
  assert.equal(judge(ruled, 189, 2.4).verdict[1], "candidate", "1.2 times the cost and no worse still wins");
  assert.equal(judge(ruled, 246, 6).verdict[1], "candidate", "3 times is inside the limit");
  assert.deepEqual(judge(ruled, 246, 6.2).verdict, open, "above the limit it never wins by itself");
  assert.deepEqual(judge(TRIAL, 246, 5).verdict, open, "a trial registered without the rule keeps the one ceiling");
});

test("a trial whose cost limit is above the operator's 3 is refused when the file is read", () => {
  const read = (limit: unknown) => () => parseModelTrials(JSON.stringify({ trials: [{ ...TRIAL, decision: { ...TRIAL.decision, clearlyBetterMaxCostRatio: limit } }] }));
  for (const limit of [3.01, 1, 0, "3", null]) assert.throws(read(limit), /invalid decision\.clearlyBetterMaxCostRatio/, String(limit));
  for (const limit of [3, 1.5]) assert.equal(read(limit)()[0]!.decision.clearlyBetterMaxCostRatio, limit);
});

test("the sealed builds never put a candidate above the shared ceiling in the lead", () => {
  const ruled: ModelTrial = { ...TRIAL, pairedBuilds: true, decision: { ...TRIAL.decision, clearlyBetterMaxCostRatio: 3 } };
  const lead = (cost: number) => {
    const copy = (outcome: string, cost_usd: number) => ({ outcome, cost_usd, minutes: 10 });
    const pairs = Array.from({ length: 200 }, (_, i) => ({ ts: iso(START + i * 60_000), step: "model_trial.build_pair", trial_id: TRIAL.id, task_id: `W1-T${i}`,
      outcome: "paired", prompt: "live", arms: { baseline: copy(i < 100 ? "pass" : "fail", 1), candidate: copy(i < 160 ? "pass" : "fail", cost) } }));
    const result = evaluateModelTrial(pairs, ruled, START + 24 * HOUR);
    assert.ok(result.builds!.difference!.lower > 0, "the control: the candidate is clearly better in the pairs");
    return [result.stage, result.default_arm];
  };
  assert.deepEqual(lead(1.2), ["holdout", "candidate"]);
  assert.deepEqual(lead(2), ["safety", "baseline"]);
});

test("a candidate that is clearly worse stops early, and an undecided trial ends with no winner", () => {
  const baseline = cohort("baseline", 300, 240);
  const harmed = evaluateModelTrial([...baseline, ...cohort("candidate", 300, 150)], TRIAL, START + 10 * 24 * HOUR);
  assert.deepEqual([harmed.status, harmed.winner], ["stopped-harm", "baseline"]);
  const thin = [...cohort("baseline", 50, 40), ...cohort("candidate", 50, 38)];
  assert.equal(evaluateModelTrial(thin, TRIAL, Date.parse("2026-03-30T23:00:00Z")).status, "running", "the last tasks still have their horizon to run");
  const ended = evaluateModelTrial(thin, TRIAL, Date.parse("2026-03-31T00:00:00Z"));
  assert.deepEqual([ended.status, ended.winner], ["underpowered", null]);
});

test("a trial that waits for another gets live tasks only once that one has ended", (t) => {
  const stateDir = join(scratch(t), "state");
  const waiting: ModelTrial = { ...TRIAL, id: "newer-low", after: TRIAL.id, pairedBuilds: true, arms: { baseline: TRIAL.arms.baseline, candidate: { ...TRIAL.arms.candidate, effort: "low" } } };
  const drawn = () => Array.from({ length: 40 }, (_, i) => spawnOf(stateDir, { taskId: `W1-T${i}`, effort: "high", trials: () => [TRIAL, waiting] })!);
  assert.deepEqual([...new Set(drawn().map(({ assignment }) => assignment.id))], [TRIAL.id]);
  const end = (id: string, status: string, winner: string | null) => {
    mkdirSync(dirname(modelTrialResultPath(stateDir, id)), { recursive: true });
    writeFileSync(modelTrialResultPath(stateDir, id), JSON.stringify({ ...evaluateModelTrial([], TRIAL, START), status, winner }));
  };
  const served = () => [...new Set(drawn().map(({ assignment, effort }) => `${assignment.id}:${assignment.arm}:${effort ?? "the mount's"}`))].sort();
  for (const [status, winner] of [["underpowered", null], ["stopped-harm", "baseline"], ["concluded", "candidate"]] as const) {
    end(TRIAL.id, status, winner);
    assert.deepEqual(served(), ["newer-low:baseline:the mount's", "newer-low:candidate:low"], `the first trial ended ${status}`);
  }
  end("newer-low", "stopped-harm", "baseline");
  assert.deepEqual(served(), [`${TRIAL.id}:candidate:the mount's`], "when the second one loses, the first one's winner serves again");
  end(TRIAL.id, "stopped-harm", "baseline");
  end("newer-low", "concluded", "candidate");
  assert.deepEqual(served(), ["newer-low:candidate:low"], "the second one's winner serves, although the first one lost");
  for (const [trials, why] of [[[waiting, TRIAL], "listed first"], [[{ ...TRIAL, capability: "other" }, waiting], "another capability"], [[TRIAL, { ...waiting, pairedBuilds: false }], "nothing to do while it waits"]] as const) {
    assert.throws(() => parseModelTrials(JSON.stringify({ trials })), /invalid after/, why);
  }
  assert.equal(parseModelTrials(JSON.stringify({ trials: [TRIAL, waiting] })).length, 2);
});

test("the candidate becomes the default after the safety stage, and harm in the holdout rolls it back", () => {
  const now = START + 10 * 24 * HOUR;
  const early = [...cohort("baseline", 40, 30), ...cohort("candidate", 40, 29)];
  const safe = evaluateModelTrial(early, TRIAL, now);
  assert.deepEqual([safe.status, safe.stage, safe.default_arm, safe.winner], ["running", "holdout", "candidate", null]);
  const short = evaluateModelTrial([...cohort("baseline", 39, 30), ...cohort("candidate", 40, 29)], TRIAL, now);
  assert.deepEqual([short.stage, short.default_arm], ["safety", "baseline"], "one arm under the minimum");
  const doubtful = evaluateModelTrial([...cohort("baseline", 40, 30), ...cohort("candidate", 40, 26)], TRIAL, now);
  assert.deepEqual([doubtful.status, doubtful.stage, doubtful.default_arm], ["running", "safety", "baseline"], "more than half the margin below");
  const thinned = evaluateModelTrial([...cohort("baseline", 40, 30), ...cohort("candidate", 40, 26)], TRIAL, now, "holdout");
  assert.equal(thinned.stage, "holdout", "a stage reached is not left on a noisy day");
  const harmed = evaluateModelTrial([...early, ...cohort("baseline", 100, 80, 2, "holdout"), ...cohort("candidate", 300, 130, 2, "holdout")], TRIAL, now, "holdout");
  assert.deepEqual([harmed.status, harmed.winner, harmed.default_arm], ["stopped-harm", "baseline", "baseline"]);
  const ended = evaluateModelTrial(early, TRIAL, Date.parse("2026-04-20T00:00:00Z"), "holdout");
  assert.deepEqual([ended.status, ended.winner, ended.default_arm], ["underpowered", null, "candidate"], "an undecided end keeps a candidate that is still close");
  const fading = evaluateModelTrial([...early, ...cohort("baseline", 20, 16, 2, "holdout"), ...cohort("candidate", 60, 38, 2, "holdout")], TRIAL,
    Date.parse("2026-04-20T00:00:00Z"), "holdout");
  assert.deepEqual([fading.status, fading.winner, fading.default_arm], ["underpowered", null, "baseline"], "and gives the default back when it is not");
});

test("a rate that drifts between the stages is not read as a difference between the models", () => {
  // Both arms succeed at 90% in the even split and at 50% in the 1-to-3 holdout; pooling the counts would show 14 points.
  const rows = [...cohort("baseline", 200, 180), ...cohort("candidate", 200, 180),
    ...cohort("baseline", 100, 50, 2, "holdout"), ...cohort("candidate", 300, 150, 2, "holdout")];
  const { difference, arms } = evaluateModelTrial(rows, TRIAL, START + 10 * 24 * HOUR, "holdout");
  assert.ok(Math.abs(difference!.estimate) < 1e-9);
  assert.ok(Math.abs(arms.candidate.successes / arms.candidate.settled - arms.baseline.successes / arms.baseline.settled) > 0.1, "the positive control");
});

test("the holdout gives the baseline a quarter of new tasks, and a task in flight keeps its arm", (t) => {
  const stateDir = join(scratch(t), "state");
  const ids = Array.from({ length: 2000 }, (_, i) => `W1-T${i}`);
  const share = ids.filter((id) => modelTrialArm(TRIAL.id, id, "holdout") === "baseline").length / ids.length;
  assert.ok(share > 0.21 && share < 0.29, `baseline share ${share}`);
  const moves = ids.filter((id) => modelTrialArm(TRIAL.id, id) !== modelTrialArm(TRIAL.id, id, "holdout"));
  const [inFlight, fresh] = moves as [string, string];
  assert.equal(spawnOf(stateDir, { taskId: inFlight })?.model, BASELINE);
  writeFileSync(modelTrialResultPath(stateDir, TRIAL.id), JSON.stringify({ status: "running", stage: "holdout", winner: null }));
  assert.deepEqual(spawnOf(stateDir, { taskId: inFlight, workerClass: "fix" })?.assignment,
    { id: TRIAL.id, arm: "baseline", stage: "safety", probability: 0.5, assignedModel: BASELINE, drawn: true });
  assert.deepEqual(spawnOf(stateDir, { taskId: fresh })?.assignment,
    { id: TRIAL.id, arm: "candidate", stage: "holdout", probability: 0.75, assignedModel: CANDIDATE, drawn: true });
  writeFileSync(modelTrialResultPath(stateDir, TRIAL.id), JSON.stringify({ status: "stopped-harm", stage: "holdout", winner: "baseline" }));
  assert.equal(spawnOf(stateDir, { taskId: fresh, workerClass: "fix" })?.model, BASELINE, "a harm stop takes tasks in flight off the candidate too");
});

test("the sequence's width shrinks with the sample and is wider than a single look's", () => {
  const at = (n: number): number => confidenceSequenceRadius(0.5 / n, n, 0.1, 400);
  assert.ok(at(100) > at(400) && at(400) > at(1600));
  assert.ok(at(400) > 1.645 * Math.sqrt(0.5 / 400));
});

test("a decided trial is kept, repeated each day, and routes every later spawn to its winner", async (t) => {
  const stateDir = join(scratch(t), "state");
  const ledger = join(stateDir, "ledger.ndjson");
  const rows = [...cohort("baseline", 300, 240), ...cohort("candidate", 300, 249)].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const day = (n: number): number => START + n * 24 * HOUR;
  assert.equal((await recordModelTrialResults({ stateDir, nowMs: day(1), trials: [TRIAL] }))[0]?.status, "running");
  assert.equal(spawnOf(stateDir)?.assignment.drawn, true, "a running result decides nothing");
  assert.equal((await recordModelTrialResults({ stateDir, nowMs: day(10), trials: [TRIAL] }))[0]?.status, "concluded");
  assert.deepEqual(await recordModelTrialResults({ stateDir, nowMs: day(10), trials: [TRIAL] }), [], "one row a day");
  assert.equal((await recordModelTrialResults({ stateDir, nowMs: day(11), trials: [TRIAL] }))[0]?.winner, "candidate");
  const written = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.step === MODEL_TRIAL_RESULT_STEP);
  assert.deepEqual(written.map((row) => [row.day, row.status]), [["2026-03-02", "running"], ["2026-03-11", "concluded"], ["2026-03-12", "concluded"]]);
  for (const taskId of ["W1-T1", "W1-T2", "W1-T3", "W1-T4"]) {
    const route = spawnOf(stateDir, { taskId, today: "2026-06-01" });
    assert.deepEqual([route?.model, route?.assignment.drawn], [CANDIDATE, false]);
  }
  for (const [workerClass, degraded] of [["implement", []], ["fix", []], ["implement", [CANDIDATE]], ["fix", [CANDIDATE]]] as const) {
    for (const taskId of ["W1-T1", "W1-T2", "W1-T3", "W1-T4"]) {
      const { called, row } = await spawnModel(dirname(stateDir), TRIAL, { taskId, workerClass }, [...degraded]);
      assert.deepEqual([called, row?.routing.model_trial?.drawn], [CANDIDATE, false], `${workerClass} ${taskId} ${degraded.join()}`);
    }
  }
  assert.equal(spawnOf(stateDir, { trials: () => [{ ...TRIAL, closed: true }] }), undefined, "a closed record routes nothing");
  writeFileSync(modelTrialResultPath(stateDir, TRIAL.id), JSON.stringify({ status: "underpowered", stage: "safety", winner: null }));
  assert.equal(spawnOf(stateDir), undefined, "an undecided end returns every spawn to its mount");
});

test("a trial that has not started, or a ledger that cannot be read whole, records nothing", async (t) => {
  const stateDir = join(scratch(t), "state");
  assert.deepEqual(await recordModelTrialResults({ stateDir, nowMs: START - HOUR, trials: [TRIAL] }), []);
  assert.deepEqual(await recordModelTrialResults({ stateDir, nowMs: START - HOUR, trials: [] }), []);
  mkdirSync(join(stateDir, "ledger.ndjson"));
  await assert.rejects(recordModelTrialResults({ stateDir, nowMs: START + HOUR, trials: [TRIAL] }), /model trial ledger unreadable/);
});

test("a registration that could not decide anything is refused by name", (t) => {
  const registered = (over: object) => () => parseModelTrials(JSON.stringify({ trials: [{ ...TRIAL, ...over }] }));
  assert.deepEqual(registered({})(), [TRIAL]);
  const decision = (over: object) => ({ decision: { ...TRIAL.decision, ...over } });
  for (const [over, reason] of [[{ id: "A B" }, /invalid id/], [{ capability: "" }, /capability/], [{ arms: { baseline: { modelId: "x" } } }, /arms/],
    [{ arms: { baseline: { modelId: "x" }, candidate: { modelId: "x" } } }, /identical/], [{ startedOn: "soon" }, /startedOn/], [{ closed: "yes" }, /closed/], [{ reviews: "yes" }, /reviews/],
    [decision({ nonInferiorityMargin: 0 }), /nonInferiorityMargin/], [decision({ confidence: 1 }), /confidence/], [decision({ minPerArm: 0 }), /minPerArm/],
    [decision({ horizonHours: 0 }), /horizonHours/], [decision({ stopOn: "2026-02-01" }), /stopOn/]] as const) assert.throws(registered(over), reason);
  assert.throws(() => parseModelTrials(JSON.stringify({ trials: [TRIAL, TRIAL] })), /already registered/);
  assert.throws(() => parseModelTrials("{}"), /not a list/);
  const root = scratch(t);
  assert.deepEqual(readModelTrials(root), [], "a checkout with no registration has no trial");
  writeFileSync(join(root, ".remudero", MODEL_TRIALS_FILE), JSON.stringify({ trials: [TRIAL] }));
  assert.deepEqual(readModelTrials(root), [TRIAL]);
});

test("the published trial carries counts and the decision's own interval, and zeros before any result", () => {
  const empty = modelTrialPublication([], TRIAL, START + HOUR);
  assert.deepEqual([empty.status, empty.startedAt, empty.decidedAt, empty.comparisons[0]!.arms.candidate.assigned, empty.comparisons[0]!.decision],
    ["collecting", null, null, 0, null]);
  const now = START + 10 * 24 * HOUR;
  const result = evaluateModelTrial([...cohort("baseline", 300, 240), ...cohort("candidate", 300, 249)], TRIAL, now);
  const row = { ts: iso(now), step: MODEL_TRIAL_RESULT_STEP, ...result };
  const shown = modelTrialPublication([row, { ...row, ts: iso(now + 24 * HOUR) }], TRIAL, now + 48 * HOUR);
  assert.deepEqual([shown.status, shown.stage, shown.defaultArm, shown.decidedAt, shown.comparisons[0]!.arms.candidate.successes], ["promoted", "holdout", "candidate", iso(now), 249]);
  assert.deepEqual(shown.comparisons[0]!.decision, { difference: result.difference!.estimate, lower: result.difference!.lower, upper: result.difference!.upper, noWorse: true });
  assert.doesNotMatch(JSON.stringify(shown), /W1-T\d/);
  assert.ok(shown.rule.primaryMetric.length <= 200 && shown.rule.intervalMethod.length <= 200);
});

test("a published trial states the cost limits it is decided by", () => {
  const limits = (trial: ModelTrial) => modelTrialPublication([], trial, START + HOUR).rule.costLimits;
  assert.deepEqual(limits({ ...TRIAL, decision: { ...TRIAL.decision, clearlyBetterMaxCostRatio: 3 } }), { noWorse: 1.25, clearlyBetter: 3 });
  assert.deepEqual(limits(TRIAL), { noWorse: 1.25, clearlyBetter: null }, "a trial from before the rule has the one limit");
});

test("a build spawn runs its arm's exact model and records the draw before the call", async (t) => {
  const root = scratch(t);
  for (const taskId of ["W1-T1", "W1-T2", "W1-T3", "W1-T4"]) for (const workerClass of ["implement", "fix"] as const) {
    const arm = modelTrialArm(TRIAL.id, taskId);
    const model = TRIAL.arms[arm].modelId;
    for (const degraded of [undefined, [], [BASELINE], [CANDIDATE]]) {
      const { called, row } = await spawnModel(root, openTrial(), { taskId, workerClass }, degraded);
      assert.deepEqual([called, row?.selected.model], [model, model], `${workerClass} ${taskId} with ${degraded} in an incident`);
      assert.deepEqual(row?.routing.model_trial, { id: TRIAL.id, arm, stage: "safety", probability: 0.5, assignedModel: model, drawn: true });
    }
  }
  const outage = await spawnModel(root, openTrial(), {}, [...CAPABILITIES.claudeCandidates!.frontier!]);
  assert.deepEqual([outage.called, outage.ended instanceof ProviderCapacityBlockedError], [undefined, true], "an incident on every model still holds the spawn");
  const untried = await spawnModel(root, { ...openTrial(), startedOn: "2999-01-01" }, { model: CANDIDATE }, [CANDIDATE]);
  assert.equal(untried.called, BASELINE, "outside a trial an incident still moves the spawn to the next model");
  const { row: reviewed } = await spawnModel(root, openTrial(), { workerClass: "review" });
  assert.ok(reviewed, "the review spawned");
  assert.equal(reviewed.routing.model_trial, undefined);
  assert.equal(reviewed.requested.model, "opus");
});

test("both arms of a trial choose their provider by the same draw, on every attempt of a task", async (t) => {
  const root = scratch(t);
  // Without a balanced preference, or while it stands aside, a balanced spawn is auctioned between the two subscriptions.
  writeFileSync(mountsPath(root), fixedClaudeTable().replace("    balanced: codex\n", ""));
  const capabilities = loadMounts(mountsPath(root)).capabilities!;
  assert.equal(capabilities.providerPreference?.balanced, undefined, "the fixture's balanced work is auctioned");
  const [newer, older] = capabilities.claudeCandidates!.balanced! as [string, string];
  const now = Date.parse("2026-03-05T12:00:00.000Z");
  // Only the older model has a record on fixes, so a learner that weighed the two models would treat the arms differently.
  const evidence = fixArmEvidence(Array.from({ length: 1000 }, (_, i) => ({ ts: iso(now), task_id: "W1-T1", step: "fix.done",
    subtype: i < 900 ? "success" : "commit_refused", provider: "claude", selected_model: older })), now);
  const seen = new Set<string>();
  for (let i = 0; i < 12; i++) {
    const taskId = `W1-T${i}`;
    const drawn: unknown[] = [];
    // The same task with the trial's two models exchanged: everything but the model must stay the same.
    for (const [baseline, candidate] of [[older, newer], [newer, older]] as const) for (const attempt of [1, 2]) {
      const trial = { ...openTrial(), capability: "balanced" as const, arms: { baseline: { modelId: baseline }, candidate: { modelId: candidate } } };
      const rows: WorkerSelectionAssignment[] = [];
      const decisions: unknown[] = [];
      const window = (name: string) => [{ name, usedPercent: 40, resetsAt: now / 1000 + 30 * 3600 }];
      await spawnModel(root, trial, { taskId, runId: `run-${taskId}-${attempt}`, model: "sonnet", workerClass: "fix",
        config: { claudeBin: "/unused", root, workerProviders: { enabled: ["claude", "codex"], codexBin: "/unused/codex", reservePercent: 5 } } as never,
        onSelectionAssignment: (assignment) => rows.push(assignment),
        providerRouting: {
          modelTrials: () => [trial], now: () => now, writeStatus: () => {},
          readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: now }),
          readClaude: async () => ({ provider: "claude", readable: true, windows: window("claude weekly") }),
          readCodex: async () => ({ provider: "codex", readable: true, windows: window("codex weekly"), model: "gpt-6.1-sol", effort: "high" }),
          spawnCodex: async () => { throw new Error("the row is recorded before the call"); },
          learnedArms: { evidence, weigh: (arms, seed) => fixRoutingWeights(evidence, arms, seed), onDecision: (fields) => decisions.push(fields.applied) },
        } });
      const routing = rows[0]!.routing;
      assert.equal(routing.decision?.ab, undefined, "a trial task joins no provider experiment");
      drawn.push({ provider: rows[0]!.selected.provider, propensity: routing.propensity, learned: decisions });
    }
    for (const other of drawn.slice(1)) assert.deepEqual(other, drawn[0], taskId);
    seen.add((drawn[0] as { provider: string }).provider);
  }
  assert.deepEqual([...seen].sort(), ["claude", "codex"], "the control: the auction serves both providers");
});

test("the row of a drawn task names the trial and arm in its own field when another provider takes the call", async (t) => {
  const root = scratch(t), now = Date.parse("2026-03-05T12:00:00.000Z");
  const [newer, older] = CAPABILITIES.claudeCandidates!.balanced! as [string, string];
  const trial = { ...openTrial(), capability: "balanced" as const, arms: { baseline: { modelId: older }, candidate: { modelId: newer } } };
  // The provider at its limit leaves the call to the other one.
  const window = (usedPercent: number) => [{ name: "weekly", usedPercent, resetsAt: now / 1000 + 30 * 3600 }];
  const routed = async (provider: "claude" | "codex", taskId: string) => {
    const rows: WorkerSelectionAssignment[] = [];
    await spawnModel(root, trial, { taskId, runId: `run-${taskId}`, model: "sonnet", workerClass: "fix",
      config: { claudeBin: "/unused", root, workerProviders: { enabled: ["claude", "codex"], codexBin: "/unused/codex", reservePercent: 5 } } as never,
      onSelectionAssignment: (assignment) => rows.push(assignment),
      providerRouting: {
        modelTrials: () => [trial], now: () => now, writeStatus: () => {},
        readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: now }),
        readClaude: async () => ({ provider: "claude", readable: true, windows: window(provider === "claude" ? 10 : 99) }),
        readCodex: async () => ({ provider: "codex", readable: true, windows: window(provider === "codex" ? 10 : 99), model: "gpt-6.1-sol", effort: "high" }),
        spawnCodex: async () => { throw new Error("the row is recorded before the call"); },
      } });
    assert.equal(rows[0]!.selected.provider, provider, "setup: this provider takes the call");
    return rows[0]!.routing;
  };
  for (const arm of ARM_NAMES) {
    const taskId = drawing(arm);
    const away = await routed("codex", taskId), own = await routed("claude", taskId);
    assert.deepEqual([away.model_trial_elsewhere?.id, away.model_trial_elsewhere?.arm, away.model_trial], [trial.id, arm, undefined]);
    assert.deepEqual([own.model_trial?.id, own.model_trial?.arm, own.model_trial_elsewhere], [trial.id, arm, undefined]);
  }
});

test("a repair comparison's worker keeps its pinned model while a trial is open for the case's task", async (t) => {
  const root = scratch(t);
  const pinned = lineageSpawn(spawnWorker, () => ({ claudeBin: "/unused", root }) as never);
  for (const taskId of ["W1-T1", "W1-T2", "W1-T3", "W1-T4"]) for (const model of [BASELINE, CANDIDATE]) {
    const { called, row } = await spawnModel(root, openTrial(), { taskId, model, mountProvider: "claude", workerClass: undefined }, undefined, pinned);
    assert.deepEqual([called, row?.selected.model, row?.routing.model_trial], [model, model, undefined], `${taskId} pinned to ${model}`);
  }
});
