import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { modelTrialArm, type ModelTrial, type ModelTrialArm } from "#src/lib/model-trial.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { createClaudeExecutableCache, spawnWorker, workerLedgerFields, type SpawnWorkerArgs,
  type WorkerResult, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { FOUNDRY_CLAUDE_API_KEY_ENV, FOUNDRY_CLAUDE_ENDPOINT_ENV, selectCodexModel } from "#src/lib/worker-provider.js";
import { writeFixedClaudeTable } from "#test/helpers/claude-ladder.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const mount = { model: "sonnet", effort: "medium" } as const;
const trial: ModelTrial = {
  id: "sonnet-effort-trial", capability: "balanced", startedOn: "2020-01-01",
  arms: { baseline: { modelId: "claude-sonnet-5-5" }, candidate: { modelId: "claude-sonnet-5-6", effort: "low" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2999-01-01" },
};
const arms = ["baseline", "candidate"] as const;
const now = Date.parse("2026-12-29T12:00:00Z");

function adapterResult(provider: "codex" | "cash", model: string, effort: string): WorkerResult {
  return { provider, model, effort, sessionId: "session", costUsd: 0, numTurns: 1, text: "done", blocks: [], stderr: "",
    subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], modelUsage: {},
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, compactionEvents: [], compactionConfigured: false,
    compactionFailures: [], qualitySuspect: false };
}

async function runTrial(t: TestContext, arm: ModelTrialArm, provider: "codex" | "cash" | "claude", mountProvider?: "codex" | "cash") {
  const { dir: root } = ownedFixtureDir(t, "trial-mount-model");
  writeFixedClaudeTable(root);
  const capabilities = loadMounts(mountsPath(root)).capabilities!;
  const codexModel = capabilities.codex.balanced!.medium![0]!;
  const taskId = Array.from({ length: 60 }, (_, i) => `W1-T${100 + i}`).find((id) => modelTrialArm(trial.id, id) === arm);
  assert.ok(taskId, `a task draws the ${arm} arm`);
  const config: Config = { root, claudeBin: "/unused", dailyCapUsd: mountProvider === "cash" ? 0.0001 : 20,
    workerProviders: { enabled: ["claude", "codex", "cash"], reservePercent: 5, cashFallbackWhenBlocked: true,
      ...(mountProvider === "codex" ? { codexModel } : {}) } };
  const assignments: WorkerSelectionAssignment[] = [];
  type Request = { model?: string; effort?: string };
  const calls: Array<{ provider: string; request: Request; selection?: Request }> = [];
  const result = await spawnWorker({
    ...mount, cwd: root, taskId, runId: `run-${taskId}`, workerClass: "implement", permissionMode: "bypassPermissions",
    settingsFile: join(REPO_ROOT, "settings", "worker.json"), prompt: "work", config, cashTools: ["Read"],
    mountProvider,
    ...(mountProvider === "cash" ? { tools: ["Read"] } : {}),
    env: { [FOUNDRY_CLAUDE_API_KEY_ENV]: "fixture", [FOUNDRY_CLAUDE_ENDPOINT_ENV]: "https://fixture.invalid" },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
    providerRouting: {
      modelTrials: () => [trial], codexModelTrials: () => [], now: () => now, writeStatus: () => {},
      readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: now }),
      readClaude: async () => ({ provider: "claude", readable: true,
        windows: [{ name: "weekly", usedPercent: provider === "claude" ? 10 : 100, resetsAt: now / 1000 + 86_400 }] }),
      readCodex: async (config, request) => selectCodexModel(
        [{ id: codexModel, supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "low" }] }],
        { rateLimits: { primary: { usedPercent: provider === "codex" ? 10 : 100, windowDurationMins: 10080,
          resetsAt: now / 1000 + 86_400 } } },
        config, request.requestedModel, request.requestedEffort, request.capabilities, request),
      spawnCodex: async (args, config, selection) => {
        const model = selection?.model ?? config.workerProviders?.codexModel;
        const effort = selection?.effort ?? args.effort;
        assert.ok(model && effort);
        calls.push({ provider: "codex", request: { model: args.model, effort: args.effort },
          ...(selection && { selection: { model: selection.model, effort: selection.effort } }) });
        return adapterResult("codex", model, effort);
      },
      spawnOpenWeight: async (args, _config, { model, effort }) => {
        calls.push({ provider: "cash", request: { model: args.model, effort: args.effort }, selection: { model, effort } });
        return adapterResult("cash", model, effort);
      },
    },
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root,
      exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
    queryFn: (async function* ({ options }) {
      calls.push({ provider: "claude", request: { model: options?.model, effort: options?.effort } });
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "session", total_cost_usd: 0, num_turns: 1 };
    }) as SpawnWorkerArgs["queryFn"],
  });
  assert.equal(calls.length, 1);
  assert.equal(assignments.length, 1);
  const [assignment] = assignments;
  assert.ok(assignment);
  assert.equal(result.selectionAssignmentId, assignment.id);
  assert.equal(assignment.selected.provider, provider);
  assert.equal(result.provider, provider);
  const armRequest = { model: trial.arms[arm].modelId, effort: trial.arms[arm].effort ?? mount.effort };
  const marker = { id: trial.id, arm, stage: "safety", probability: 0.5, assignedModel: armRequest.model, drawn: true };
  return { assignment, call: calls[0], result, armRequest, marker, codexModel };
}

test("a trial task that Codex serves records the mount's model as requested for both arms", async (t) => {
  for (const arm of arms) for (const mountProvider of [undefined, "codex", "cash"] as const) {
    await t.test(`${arm}, ${mountProvider ?? "unpinned"} mount`, async (t) => {
      const { assignment, call, result, marker, codexModel } = await runTrial(t, arm, "codex", mountProvider);
      const selected = { model: codexModel, effort: mount.effort };
      if (mountProvider === "cash") assert.equal(assignment.routing.cash_deferred?.verdict, "defer");
      assert.deepEqual(assignment.requested, { ...mount, maxTurns: null });
      assert.deepEqual(assignment.selected, { provider: "codex", ...selected });
      assert.deepEqual(assignment.routing.model_trial_elsewhere, marker);
      assert.equal(assignment.routing.decision?.ab, undefined);
      assert.deepEqual(call, { provider: "codex", request: mount, ...(mountProvider === "codex" ? {} : { selection: selected }) });
      assert.deepEqual({ model: result.model, effort: result.effort, routedModel: result.routedModel },
        { ...mount, routedModel: codexModel });
      assert.equal(workerLedgerFields(result).model, mount.model);
    });
  }
});

test("a trial task that moves to cash still asks for its arm's exact model", async (t) => {
  for (const arm of arms) {
    const { assignment, call, armRequest, marker } = await runTrial(t, arm, "cash");
    assert.equal(assignment.routing.decision?.rule, "cash-sonnet-fallback");
    assert.deepEqual(assignment.routing.model_trial_elsewhere, marker);
    assert.deepEqual(assignment.requested, { ...armRequest, maxTurns: null });
    assert.deepEqual(call, { provider: "cash", request: armRequest, selection: armRequest });
  }
});

test("a trial task that Claude serves still asks for its arm's exact model", async (t) => {
  for (const arm of arms) {
    const { assignment, call, armRequest, marker } = await runTrial(t, arm, "claude");
    assert.deepEqual(assignment.routing.model_trial, marker);
    assert.deepEqual(assignment.requested, { ...armRequest, maxTurns: null });
    assert.deepEqual(call, { provider: "claude", request: armRequest });
  }
});
