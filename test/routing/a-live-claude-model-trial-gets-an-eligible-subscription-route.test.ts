import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { systemClock } from "#src/lib/clock.js";
import { evaluateModelTrial, handoverTo, modelTrialArm, modelTrialResultPath, parseCodexModelTrials, parseModelTrials,
  readModelTrials, routeModelTrial, type ModelTrial, type ModelTrialArm, type ModelTrialResult } from "#src/lib/model-trial.js";
import { policyForCapability, resolveProviderRoutingPolicy, writeProviderRoutingPolicyOverride } from "#src/lib/provider-routing-policy.js";
import { ProviderCapacityBlockedError, type ProviderCapacity } from "#src/lib/worker-provider.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { fixedClaudeLadder, writeFixedClaudeTable } from "#test/helpers/claude-ladder.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const HOUR = 3_600_000;
const ARMS = ["baseline", "candidate"] as const;
const REGISTERED = readModelTrials(REPO_ROOT);
const LOW = REGISTERED.find(({ id }) => id === "sonnet-5-6-low-vs-5-5")!;
const PREVIOUS = REGISTERED.find(({ id }) => id === LOW.after)!;
const CAPABILITIES = fixedClaudeLadder();
const LIVE: ModelTrial = { ...LOW, id: "sonnet-subscription", after: undefined, afterSettled: undefined, liveClaudeSubscription: true };
const taskFor = (arm: ModelTrialArm, trial = LIVE): string => {
  const task = Array.from({ length: 100 }, (_, i) => `W1-T${100 + i}`).find((id) => modelTrialArm(trial.id, id) === arm);
  assert.ok(task);
  return task;
};
const capacity = (provider: "claude" | "codex", usedPercent = 40, over: Partial<ProviderCapacity> = {}): ProviderCapacity => ({
  provider, readable: true, windows: [{ name: "weekly", usedPercent, resetsAt: NOW / 1000 + 50 * 3600 }],
  ...(provider === "codex" ? { model: "gpt-6.2-sol", effort: "medium" } : {}), ...over,
});
const configFor = (root: string) => ({ root, claudeBin: "/unused", workerProviders: {
  enabled: ["claude", "codex"], codexBin: "/unused/codex", reservePercent: 5, capacityCacheMs: 60_000,
} }) as NonNullable<SpawnWorkerArgs["config"]>;

function fixture(t: TestContext): string {
  t.mock.method(systemClock, "iso", () => new Date(NOW).toISOString());
  t.mock.method(systemClock, "now", () => NOW);
  const root = ownedFixtureDir(t, "live-claude-trial-").dir;
  writeFixedClaudeTable(root);
  return root;
}

function saveResult(root: string, result: ModelTrialResult): void {
  const path = modelTrialResultPath(join(root, "state"), result.trial_id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(result));
}

async function build(root: string, over: Partial<SpawnWorkerArgs> = {}, trials: readonly ModelTrial[] | null = [LIVE],
  claude = capacity("claude"), codex = capacity("codex")) {
  const assignments: WorkerSelectionAssignment[] = [];
  let asked: { model?: string; effort?: string } | undefined;
  const result = await spawnWorker({
    cwd: root, permissionMode: "bypassPermissions", settingsFile: join(REPO_ROOT, "settings/worker.json"), prompt: "build it",
    model: "sonnet", effort: "medium", taskId: taskFor("candidate"), workerClass: "implement", reviewsWaiting: 0, config: configFor(root),
    providerRouting: {
      ...(trials === null ? {} : { modelTrials: () => trials }), codexModelTrials: () => [],
      readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }), now: () => NOW,
      readClaude: async () => claude, readCodex: async () => codex, writeStatus: () => {},
      spawnCodex: async () => ({ provider: "codex", sessionId: "s", costUsd: 0, numTurns: 1, text: "done", blocks: ["done"], stderr: "", subtype: "success", isError: false,
        apiError: false, permissionDenials: [], childEnvKeys: [], model: codex.model, effort: codex.effort,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], compactionConfigured: false,
        compactionFailures: [], qualitySuspect: false, servedModel: null, servedModelReason: "none" }) as WorkerResult,
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root,
      exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
    queryFn: ((input: { options?: { model?: string; effort?: string } }) => (async function* () {
      asked = input.options;
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
    ...over,
  });
  assert.equal(result.isError, false);
  assert.equal(assignments.length, 1);
  return { assignment: assignments[0]!, asked };
}

test("routes both opted-in Sonnet arms to eligible Claude over balanced Codex", async (t) => {
  const root = fixture(t);
  assert.equal(CAPABILITIES.providerPreference?.balanced, "codex");
  assert.equal(CAPABILITIES.preferenceCohort?.balanced?.share, 0);
  const rows: Record<string, unknown>[] = [];
  const draws = [];
  for (const arm of ARMS) {
    const taskId = taskFor(arm);
    draws.push({ arm, taskId, ...await build(root, { taskId }) });
  }
  assert.deepEqual(draws.map(({ assignment }) => assignment.selected.provider), ["claude", "claude"]);
  for (const { arm, taskId, assignment, asked } of draws) {
    const effort = LIVE.arms[arm].effort ?? "medium";
    assert.deepEqual(assignment.selected, { provider: "claude", model: LIVE.arms[arm].modelId, effort });
    assert.equal(asked?.model, LIVE.arms[arm].modelId);
    assert.equal(asked?.effort, effort);
    assert.equal(assignment.routing.decision?.rule, "model-trial-preference");
    assert.deepEqual(assignment.routing.decision?.modelTrialPreference, { id: LIVE.id, outcome: "preferred" });
    assert.equal(assignment.routing.model_trial?.arm, arm);
    assert.equal(assignment.routing.model_trial?.drawn, true);
    assert.equal(assignment.routing.model_trial_elsewhere, undefined);
    rows.push({ ts: new Date(NOW).toISOString(), step: "worker.assignment", task_id: taskId, worker_assignment: assignment });
  }
  const result = evaluateModelTrial(rows, LIVE, NOW);
  assert.deepEqual(ARMS.map((arm) => [result.arms[arm].assigned, result.arms[arm].elsewhere]), [[1, 0], [1, 0]]);
});

test("enables the Claude subscription route for the registered low-effort Sonnet trial after handover", async (t) => {
  const root = fixture(t);
  assert.deepEqual(REGISTERED.filter(({ liveClaudeSubscription }) => liveClaudeSubscription).map(({ id }) => id), [LOW.id]);
  const before = await build(root, { taskId: "W1-T900" }, null);
  assert.equal(before.assignment.routing.model_trial_elsewhere?.id, PREVIOUS.id);
  const previous = evaluateModelTrial([], PREVIOUS, NOW);
  for (const arm of ARMS) Object.assign(previous.arms[arm], { assigned: 200, settled: 100, pending: 100 });
  previous.cost_ratio = 2;
  const handover = handoverTo(LOW, previous, NOW);
  assert.ok(handover);
  saveResult(root, { ...previous, handed_over: handover });
  for (const arm of ARMS) {
    const { assignment } = await build(root, { taskId: taskFor(arm, LOW) }, null);
    assert.equal(assignment.selected.provider, "claude");
    assert.equal(assignment.selected.model, LOW.arms[arm].modelId);
    assert.equal(assignment.selected.effort, LOW.arms[arm].effort ?? "medium");
    assert.equal(assignment.routing.model_trial?.id, LOW.id);
    assert.equal(assignment.routing.decision?.rule, "model-trial-preference");
  }
});

test("preserves stable Sonnet arm draws and the registered trial lifecycle and decision rules", (t) => {
  const root = fixture(t);
  const route = (taskId: string, today = "2027-01-01", workerClass = "implement") => routeModelTrial({
    taskId, model: "sonnet", capabilities: CAPABILITIES, stateDir: join(root, "state"), today, workerClass, trials: () => [LIVE] });
  assert.deepEqual(LOW.decision, { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48,
    stopOn: "2027-03-15", clearlyBetterMaxCostRatio: 3 });
  assert.equal(LOW.after, PREVIOUS.id);
  assert.equal(LOW.afterSettled, 200);
  for (const arm of ARMS) {
    const taskId = taskFor(arm);
    const initial = route(taskId)!;
    assert.equal(initial.liveClaudeSubscription, true);
    assert.equal(initial.assignment.arm, arm);
    saveResult(root, { ...evaluateModelTrial([], LIVE, NOW), stage: "holdout" });
    assert.deepEqual(route(taskId, "2027-01-02", "fix"), initial);
    saveResult(root, evaluateModelTrial([], LIVE, NOW));
  }
  assert.equal(route("W1-T901", "2026-12-26"), undefined);
  assert.equal(route("W1-T901", "2027-03-16"), undefined);
  assert.equal(route("W1-T901", "2027-01-01", "review"), undefined);
  for (const [status, winner] of [["concluded", "candidate"], ["stopped-harm", "baseline"], ["underpowered", null]] as const) {
    saveResult(root, { ...evaluateModelTrial([], LIVE, NOW), status, winner });
    const decided = route(taskFor("candidate"));
    assert.equal(decided?.liveClaudeSubscription, undefined);
    assert.equal(decided?.assignment.drawn, winner === null ? undefined : false);
    if (winner) assert.equal(decided?.model, LIVE.arms[winner].modelId);
  }
  for (const value of ["true", 1, null, {}]) assert.throws(() => parseModelTrials(JSON.stringify({ trials: [{ ...LIVE, liveClaudeSubscription: value }] })), /liveClaudeSubscription/);
  for (const value of [true, false, undefined]) assert.equal(parseModelTrials(JSON.stringify({ trials: [{ ...LIVE, liveClaudeSubscription: value }] }))[0]?.liveClaudeSubscription, value);
  assert.throws(() => parseCodexModelTrials(JSON.stringify({ codex_trials: [{ ...LIVE, provider: "codex" }] })), /liveClaudeSubscription/);
});

test("preserves higher-priority routes and subscription safeguards for Claude trial draws", async (t) => {
  const root = fixture(t);
  assert.equal((await build(root)).assignment.routing.decision?.rule, "model-trial-preference");
  const cases: [Partial<SpawnWorkerArgs>, ProviderCapacity, string][] = [
    [{}, capacity("claude", 98), "other-provider-below-review-reserve"],
    [{}, capacity("claude", 70), "other-provider-below-review-reserve"],
    [{}, capacity("claude", 40, { windows: [{ name: "weekly", usedPercent: 20 }, { name: "five-hour", usedPercent: 71 }] }), "other-provider-below-review-reserve"],
    [{}, capacity("claude", 40, { readable: false }), "other-provider-unread"],
    [{}, capacity("claude", 40, { carriedForward: { readAt: NOW - 1, ageMs: 1, failure: "timeout" } }), "other-provider-stale"],
    [{}, capacity("claude", 40, { refusedUntilMs: NOW + HOUR }), "other-provider-below-review-reserve"],
    [{ reviewsWaiting: 1 }, capacity("claude"), "reviews-waiting"],
    [{ reviewsWaiting: undefined }, capacity("claude"), "review-queue-unread"],
    [{ excludeProviders: ["claude"] }, capacity("claude"), "other-provider-excluded"],
    [{ continuation: { provider: "codex", contextPrompt: "continue" } }, capacity("claude"), "continuation"],
  ];
  for (const [over, claude, outcome] of cases) {
    const { assignment } = await build(root, over, [LIVE], claude);
    assert.equal(assignment.selected.provider, "codex", outcome);
    assert.deepEqual(assignment.routing.decision?.modelTrialPreference, { id: LIVE.id, outcome });
  }
  for (const over of [{ mountProvider: "codex" }, { draftProvider: "codex" }, { workerClass: "fix" },
    { continuation: { provider: "claude", contextPrompt: "continue" } }] as Partial<SpawnWorkerArgs>[]) {
    const { assignment } = await build(root, over);
    assert.equal(assignment.selected.provider, "codex");
    assert.equal(assignment.routing.decision?.modelTrialPreference?.outcome, over.continuation ? "continuation" : undefined);
  }
  const ordinary = await build(root, {}, [{ ...LIVE, liveClaudeSubscription: undefined }]);
  assert.equal(ordinary.assignment.selected.provider, "codex");
  assert.equal(ordinary.assignment.routing.decision?.rule, "capability-preference");
  assert.equal((await build(root, {}, [])).assignment.routing.decision?.rule, "capability-preference");
  const policy = resolveProviderRoutingPolicy(root, configFor(root), { now: () => NOW });
  const budget = { capacities: [capacity("claude"), capacity("codex")], timing: { nowMs: NOW,
    policy: [{ maxHoursToReset: Infinity, limitPct: 95 }] } };
  const input = { cohorts: undefined, buildTaskId: "W1-T1", reviewsWaiting: 0, liveClaudeTrial: LIVE.id };
  const unconfigured = policyForCapability(policy, "balanced", CAPABILITIES.providerPreference, undefined, budget, input);
  assert.equal(unconfigured.policy.preference, "codex");
  assert.deepEqual(unconfigured.modelTrialPreference, { id: LIVE.id, outcome: "review-reserve-unconfigured" });
  const reviewer = policyForCapability(policy, "balanced", CAPABILITIES.providerPreference,
    { role: "reviewer", preferences: CAPABILITIES.rolePreference }, budget, { ...input, cohorts: CAPABILITIES.preferenceCohort });
  assert.equal(reviewer.policy.preference, "claude");
  assert.equal(reviewer.modelTrialPreference, undefined);
  const credits = capacity("codex", 98, { credits: { hasCredits: true, unlimited: false, balance: 100 } });
  assert.equal((await build(root, {}, [LIVE], capacity("claude"), credits)).assignment.selected.provider, "claude");
  assert.equal((await build(root, {}, [LIVE], capacity("claude", 98), credits)).assignment.routing.decision?.rule, "codex-credits");
  await assert.rejects(build(root, {}, [LIVE], capacity("claude", 98), capacity("codex", 98)), ProviderCapacityBlockedError);
  writeProviderRoutingPolicyOverride(root, { enabledProviders: ["claude", "codex"], preference: "codex", reservePercent: 5,
    parks: [], codexModelPreference: null, expiresAt: new Date(NOW + HOUR).toISOString() }, { config: configFor(root), now: () => NOW, writerFingerprint: "unknown" });
  const explicit = (await build(root)).assignment;
  assert.equal(explicit.selected.provider, "codex");
  assert.equal(explicit.routing.decision?.rule, "operator-preference");
});

test("records Claude trial crossovers as elsewhere and excludes them from live arm counts", async (t) => {
  const root = fixture(t);
  const rows: Record<string, unknown>[] = [];
  for (const arm of ARMS) {
    const taskId = taskFor(arm);
    const away = (await build(root, { taskId, reviewsWaiting: 1 })).assignment;
    assert.equal(away.selected.provider, "codex");
    assert.equal(away.routing.model_trial, undefined);
    assert.equal(away.routing.model_trial_elsewhere?.arm, arm);
    assert.deepEqual(away.routing.decision?.modelTrialPreference, { id: LIVE.id, outcome: "reviews-waiting" });
    rows.push({ ts: new Date(NOW).toISOString(), step: "worker.assignment", task_id: taskId, worker_assignment: away });
  }
  const awayResult = evaluateModelTrial(rows, LIVE, NOW + 49 * HOUR);
  assert.deepEqual(ARMS.map((arm) => [awayResult.arms[arm].assigned, awayResult.arms[arm].elsewhere]), [[0, 1], [0, 1]]);
  const taskId = taskFor("candidate");
  const live = (await build(root, { taskId })).assignment;
  assert.equal(live.routing.decision?.rule, "model-trial-preference");
  assert.equal(live.routing.model_trial?.arm, "candidate");
  rows.push({ ts: new Date(NOW + HOUR).toISOString(), step: "worker.assignment", task_id: taskId, worker_assignment: live });
  const mixed = evaluateModelTrial(rows, LIVE, NOW + 50 * HOUR);
  assert.deepEqual(ARMS.map((arm) => [mixed.arms[arm].assigned, mixed.arms[arm].elsewhere]), [[0, 1], [1, 0]]);
});
