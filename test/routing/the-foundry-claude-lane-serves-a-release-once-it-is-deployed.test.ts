/** The Foundry Claude cash lane follows the alias lead or the exact model asked for, and walks to 5.5 on a 404. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import type { Config } from "#src/lib/config.js";
import type { CapabilityLadder } from "#src/lib/mounts.js";
import {
  clearOpenWeightAbsence, FOUNDRY_CLAUDE_PRICES, foundryClaudeLadder, markOpenWeightDeploymentAbsent, type OpenWeightModelSelection,
} from "#src/lib/worker-provider.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import { gitWorkTreeAncestor } from "#src/lib/worker-home.js";
import { fixedClaudeLadder, writeFixedClaudeTable } from "#test/helpers/claude-ladder.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-21T21:00:00.000Z");
const TABLE = fixedClaudeLadder();
const withLead = (balanced: string, frontier: string): CapabilityLadder => ({ ...TABLE, claudeAliasLead: { balanced, frontier } });

test("the Foundry Claude ladder starts at the exact model asked for, or at the alias lead", () => {
  clearOpenWeightAbsence();
  const held = withLead("claude-sonnet-5-5", "claude-opus-5-5");
  const promoted = withLead("claude-sonnet-5-6", "claude-opus-5-6");
  assert.deepEqual(foundryClaudeLadder("opus", "frontier", held), ["claude-opus-5-5"]);
  assert.deepEqual(foundryClaudeLadder("sonnet", "balanced", held), ["claude-sonnet-5-5"]);
  assert.deepEqual(foundryClaudeLadder("opus", "frontier", promoted), ["claude-opus-5-6", "claude-opus-5-5"]);
  assert.deepEqual(foundryClaudeLadder("claude-sonnet-5-6", "balanced", held), ["claude-sonnet-5-6", "claude-sonnet-5-5"]);
  assert.deepEqual(foundryClaudeLadder("claude-opus-5-5", "frontier", promoted), ["claude-opus-5-5"], "a 5.5 pin never moves up");
  assert.deepEqual(foundryClaudeLadder("claude-opus-4-8", "frontier", held), ["claude-opus-5-5"], "a model with no deployment uses the lead");
  assert.deepEqual(foundryClaudeLadder("gpt-5.6-luna", "balanced", undefined), ["claude-sonnet-5-5"], "no table keeps the 5.5 deployment");
  assert.deepEqual(FOUNDRY_CLAUDE_PRICES["claude-opus-5-6"], FOUNDRY_CLAUDE_PRICES["claude-opus-5-5"]);
  assert.deepEqual(FOUNDRY_CLAUDE_PRICES["claude-sonnet-5-6"], FOUNDRY_CLAUDE_PRICES["claude-sonnet-5-5"]);
});

test("a Foundry Claude deployment that answered 404 is passed over while another can serve", () => {
  clearOpenWeightAbsence();
  try {
    const promoted = withLead("claude-sonnet-5-6", "claude-opus-5-6");
    markOpenWeightDeploymentAbsent("claude-opus-5-6");
    assert.deepEqual(foundryClaudeLadder("opus", "frontier", promoted), ["claude-opus-5-5"]);
    markOpenWeightDeploymentAbsent("claude-opus-5-5");
    assert.deepEqual(foundryClaudeLadder("opus", "frontier", promoted), ["claude-opus-5-6", "claude-opus-5-5"], "with none present it still asks");
  } finally {
    clearOpenWeightAbsence();
  }
});

async function squeezed(model: string, absent: readonly string[]): Promise<{ asked: string[]; result: WorkerResult }> {
  const parent = [tmpdir(), dirname(REPO_ROOT)].find((candidate) => gitWorkTreeAncestor(candidate) === undefined);
  assert.ok(parent, "the test host must provide a scratch parent outside every Git work tree");
  const root = mkdtempSync(join(parent, "rmd-foundry-release-"));
  writeFixedClaudeTable(root);
  const asked: string[] = [];
  try {
    const result = await spawnWorker({
      cwd: root, permissionMode: "bypassPermissions" as const, settingsFile: join(REPO_ROOT, "settings", "worker.json"),
      prompt: "work", model, effort: "high", tools: ["Read", "Grep", "Glob", "RunCheck"],
      env: { RMD_FOUNDRY_CLAUDE_API_KEY: "test-only-key", RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.test/anthropic", RMD_OPENWEIGHT_API_KEY: "test-only-cash-key" },
      config: { root, claudeBin: "/unused", dailyCapUsd: { normal: 10, squeezed: 25 },
        workerProviders: { enabled: ["claude", "codex", "cash"], codexBin: "/unused/codex", reservePercent: 5,
          capacityCacheMs: 60_000, cashFallbackWhenBlocked: true, cashEndpoint: "https://openai.example.test/" } } as unknown as Config,
      providerRouting: {
        readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }),
        readClaude: async () => ({ provider: "claude", readable: false, windows: [], detail: "exhausted" }),
        readCodex: async () => ({ provider: "codex", readable: false, windows: [], detail: "exhausted" }),
        spawnOpenWeight: (async (_args: SpawnWorkerArgs, _config: Config, selection: OpenWeightModelSelection) => {
          asked.push(selection.model);
          return (absent.includes(selection.model)
            ? { provider: "cash", text: "", isError: true, subtype: "error", budgetReservedUsd: 0.1, budgetSettledUsd: 0, openWeightDeploymentAbsent: selection.model }
            : { provider: "cash", text: "done", isError: false, subtype: "success", budgetReservedUsd: 0.1, budgetSettledUsd: 0.01, servedModel: selection.model });
        }) as never,
        writeStatus: () => {}, now: () => NOW,
      },
      claudeExecutable: { cache: createClaudeExecutableCache(),
        deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root, exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] } },
      keychain: { platform: "linux" as const, readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
      queryFn: (() => { throw new Error("no subscription turn may run"); }) as never,
    } as SpawnWorkerArgs);
    return { asked, result };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a squeezed 5.6 request runs on its Foundry deployment, and on 5.5 while that deployment is absent", async () => {
  for (const [release, previous] of [["claude-sonnet-5-6", "claude-sonnet-5-5"], ["claude-opus-5-6", "claude-opus-5-5"]] as const) {
    clearOpenWeightAbsence();
    try {
      const deployed = await squeezed(release, []);
      assert.deepEqual(deployed.asked, [release]);
      assert.equal(deployed.result.servedModel, release);
      const missing = await squeezed(release, [release]);
      assert.deepEqual(missing.asked, [release, previous]);
      assert.equal(missing.result.isError, false);
      assert.equal(missing.result.servedModel, previous, "the row names the model that answered");
      assert.deepEqual((await squeezed(release, [release])).asked, [previous], "the 404 is remembered, so the next request goes straight to 5.5");
    } finally {
      clearOpenWeightAbsence();
    }
  }
});
