import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Mount } from "#src/lib/mounts.js";
import type { EffectiveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { providerEligibility, type ProviderCapacity } from "#src/lib/worker-provider.js";
import {
  createClaudeExecutableCache,
  selectWorkerProviderWithExclusions,
  spawnWorker,
  type SpawnWorkerArgs,
  type WorkerResult,
  type WorkerSelectionAssignment,
} from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runReview } from "#test/helpers/run-task-test.js";

// W1-T16623 (operator 2026-12-11): a cross-lab reviewer exclusion of a Claude-written PR is honoured by the Codex
// credits lane when Codex's plan is past its reserve and Claude's subscription still has headroom. Live, 99 such
// reviews from 2026-12-03 to 2026-12-11 fell back to a Claude reviewer as exclusion_unhonoured no-eligible-alternative.

const NOW = Date.parse("2026-12-11T17:00:00.000Z");
const policy: EffectiveProviderRoutingPolicy = {
  provenance: "default",
  committed: { enabledProviders: ["claude", "codex"], preference: "automatic", reservePercent: 5,
    parks: [], codexModelPreference: null },
  enabledProviders: ["claude", "codex"], routableProviders: ["claude", "codex"],
  preference: "automatic", reservePercent: 5, parks: [],
};

const claudeAt = (usedPercent: number): ProviderCapacity => ({ provider: "claude", readable: true,
  windows: [{ name: "claude weekly", usedPercent, resetsAt: NOW / 1000 + 86_400 }], model: "claude-sonnet-5-5", effort: "high" });
/** Codex at 96 percent used five days before its reset, with a positive prepaid balance: eligible only on the
 *  codex-credits lane (a reset inside the curve's final rung would relax the ceiling). */
const codexOnCredits = (balance: number | null = 120): ProviderCapacity => ({ provider: "codex", readable: true,
  windows: [{ name: "codex weekly", usedPercent: 96, resetsAt: NOW / 1000 + 5 * 86_400 }],
  credits: { hasCredits: balance !== 0, unlimited: false, balance }, model: "gpt-6.2-sol", effort: "high" });

function codexResult(): WorkerResult {
  return { provider: "codex", sessionId: "codex-session", costUsd: 0, numTurns: 1, text: "done", blocks: ["done"], stderr: "",
    subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "gpt-6.2-sol", effort: "high",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], compactionConfigured: false,
    compactionFailures: [], qualitySuspect: false, servedModel: null, servedModelReason: "Codex JSONL reports no served model" } as WorkerResult;
}

/** The real spawnWorker router with injected capacities, as a reviewer spawn (the committed role preference sends a
 *  reviewer to Claude first, W1-T12172); counts which provider was spawned. */
async function routeSpawn(codex: ProviderCapacity, request: Pick<SpawnWorkerArgs, "excludeProviders" | "crossLabExclusion">) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16623-`));
  const assignments: WorkerSelectionAssignment[] = [];
  let codexSpawns = 0, claudeSpawns = 0;
  try {
    await spawnWorker({
      ...request,
      sandboxIntent: "disposable-review",
      cwd: root, permissionMode: "bypassPermissions" as const, settingsFile: join(REPO_ROOT, "settings", "worker.json"),
      prompt: "review", env: {}, model: "sonnet", effort: "high", tools: ["Read", "Grep", "Glob"],
      config: { claudeBin: "/unused", root, dailyCapUsd: 20, workerProviders: { enabled: ["claude", "codex"],
        codexBin: "/unused/codex", reservePercent: 5, capacityCacheMs: 60_000 } } as never,
      providerRouting: {
        readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }),
        readClaude: async () => claudeAt(40),
        readCodex: async () => codex,
        spawnCodex: async () => { codexSpawns += 1; return codexResult(); },
        writeStatus: () => {},
        now: () => NOW,
      },
      onSelectionAssignment: (assignment) => assignments.push(assignment),
      claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root,
        exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] } },
      keychain: { platform: "linux" as const,
        readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
      queryFn: (() => {
        claudeSpawns += 1;
        return (async function* () {
          yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
        })();
      }) as never,
    } as SpawnWorkerArgs);
    return { assignment: assignments.at(-1), codexSpawns, claudeSpawns };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T16623 criterion 1: a cross-lab reviewer exclusion of claude is honoured by the codex-credits lane while claude has headroom", async () => {
  assert.equal(providerEligibility(codexOnCredits(), 5).lane, "codex-credits", "control: codex is eligible only on credits");
  assert.equal(providerEligibility(claudeAt(40), 5).lane, undefined, "control: claude has subscription headroom");

  const routed = selectWorkerProviderWithExclusions([claudeAt(40), codexOnCredits()], policy, 0.5, ["claude"], undefined, true);
  assert.equal(routed.selection.provider, "codex");
  assert.equal(routed.selection.lane, "codex-credits");
  assert.equal(routed.exclusion_unhonoured, undefined);

  // The live spawn path: the reviewer spawn is a Codex spawn on credits, with no unhonoured exclusion recorded.
  const spawned = await routeSpawn(codexOnCredits(), { excludeProviders: ["claude"], crossLabExclusion: true });
  assert.equal(spawned.codexSpawns, 1, JSON.stringify(spawned.assignment?.routing));
  assert.equal(spawned.claudeSpawns, 0);
  assert.equal(spawned.assignment?.selected.provider, "codex");
  assert.equal(spawned.assignment?.routing.decision?.rule, "codex-credits");
  assert.equal(spawned.assignment?.routing.exclusion_unhonoured, undefined);
});

test("W1-T16623 criterion 2: any other exclusion keeps subscriptions before credits, and no spendable credits keeps the fallback", async () => {
  // Control: the same capacities WITH the cross-lab mark go to codex credits, so each unmarked result below is the
  // subscriptions-first rule at work, not an input where codex was never an alternative.
  const withMark = selectWorkerProviderWithExclusions([claudeAt(40), codexOnCredits()], policy, 0.5, ["claude"], undefined, true);
  assert.equal(withMark.selection.provider, "codex");
  // A caller's exclusion (re-admission, sticky reviewer) is unchanged: claude's subscription wins and the exclusion is unhonoured.
  const caller = selectWorkerProviderWithExclusions([claudeAt(40), codexOnCredits()], policy, 0.5, ["claude"]);
  assert.equal(caller.selection.provider, "claude");
  assert.deepEqual(caller.exclusion_unhonoured, { reason: "no-eligible-alternative", excludedProviders: ["claude"] });
  const callerSpawn = await routeSpawn(codexOnCredits(), { excludeProviders: ["claude"] });
  assert.equal(callerSpawn.codexSpawns, 0);
  assert.equal(callerSpawn.assignment?.selected.provider, "claude");
  assert.deepEqual(callerSpawn.assignment?.routing.exclusion_unhonoured,
    { reason: "no-eligible-alternative", excludedProviders: ["claude"] });

  // No exclusion at all: the general draw still takes claude's subscription ahead of codex credits.
  const plain = selectWorkerProviderWithExclusions([claudeAt(40), codexOnCredits()], policy, 0.999, [], undefined, true);
  assert.equal(plain.selection.provider, "claude");

  // Codex with no spendable credits is not an alternative, so even a cross-lab exclusion falls back and says so.
  const dry = selectWorkerProviderWithExclusions([claudeAt(40), codexOnCredits(0)], policy, 0.5, ["claude"], undefined, true);
  assert.equal(dry.selection.provider, "claude");
  assert.deepEqual(dry.exclusion_unhonoured, { reason: "no-eligible-alternative", excludedProviders: ["claude"] });
});

/** The real runReview, its reviewer spawns captured, given `excludeProviders` and the cross-lab mark. */
async function reviewerSpawnArgs(request: Pick<SpawnWorkerArgs, "excludeProviders" | "crossLabExclusion">): Promise<SpawnWorkerArgs[]> {
  const repo = gitRepo({ kind: "w1-t16623-review" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src", "changed.ts"), "export const changed = true;\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "fixture");
  const headSha = repo.git("rev-parse", "HEAD");
  const prUrl = "https://github.com/acme/remudero/pull/16623";
  const diff = "diff --git a/src/changed.ts b/src/changed.ts\n+++ b/src/changed.ts\n@@ -0,0 +1 @@\n+export const changed = true;\n";
  const shim = ghShim([
    { when: "pulls/", stdout: JSON.stringify({ number: 16623, html_url: prUrl, updated_at: "t", body: "changed", state: "open",
      head: { ref: "b", sha: headSha } }) },
    { when: "pr diff", stdout: diff },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "/statuses?", stdout: "[[]]" },
    { when: "api ", stdout: "{}" },
  ], { kind: "w1-t16623-review-gh" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath}`;
  const mount: Mount = { model: "sonnet", effort: "high", maxTurns: 20, contextBudget: 120000 };
  const calls: SpawnWorkerArgs[] = [];
  try {
    await runReview({
      owner: "acme", repo: "remudero", prUrl, diff, report: "changed",
      task: { id: "W1-T99623", files: ["src/changed.ts"], acceptance: [{ claim: "changed", proof: "grep: changed in src/changed.ts" }] },
      settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, claudeBin: "/unused" } as never,
      log: () => {}, say: () => {}, account: (worker: WorkerResult) => worker,
      spawnReviewer: true, ...request,
      reviewerSpawnWorker: (async (args: SpawnWorkerArgs) => {
        calls.push(args);
        return { ...codexResult(), text: "REVIEW_VERDICT 1: PASS" };
      }) as typeof spawnWorker,
      reviewerMount: mount, headCheckoutDir: repo.dir, ledgerPath: join(repo.dir, "ledger.ndjson"), runId: "review-w1-t16623",
      disarm: () => "not-armed" as const, arm: () => ({ armed: false, reason: "test" }),
    } as never);
    return calls;
  } finally {
    process.env.PATH = oldPath;
    rmSync(shim.dir, { recursive: true, force: true });
    repo.cleanup();
  }
}

test("W1-T16623 criterion 4: the review gate hands the cross-lab mark to its reviewer spawn, and only when it was given", async () => {
  // The judge's own spawns carry its exclusion; a sampled shadow judge (W1-T12145) may also spawn, with neither.
  const judged = (calls: SpawnWorkerArgs[]) => calls.filter((args) => args.excludeProviders !== undefined);
  const marked = await reviewerSpawnArgs({ excludeProviders: ["claude"], crossLabExclusion: true });
  assert.ok(judged(marked).length > 0, "the review reached its reviewer spawn");
  assert.ok(judged(marked).every((args) => args.crossLabExclusion === true && args.excludeProviders?.includes("claude")));
  assert.ok(marked.every((args) => args.excludeProviders !== undefined || args.crossLabExclusion === undefined),
    "a spawn without the judge's exclusion never carries the mark");
  const unmarked = await reviewerSpawnArgs({ excludeProviders: ["claude"] });
  assert.ok(judged(unmarked).length > 0, "the review reached its reviewer spawn");
  assert.ok(unmarked.every((args) => args.crossLabExclusion === undefined));
});
