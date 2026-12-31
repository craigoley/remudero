// W1-T20385 — OBSERVED 2026-12-31: the mounts table prefers Codex for balanced work, so a balanced build went there also while Claude had
// room to spare. A fixed sample of builds can now enter the headroom auction then. The shipped share is zero.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runDaemon } from "#src/lib/daemon.js";
import { loadMounts, mountsPath, MountsError } from "#src/lib/mounts.js";
import { loadPlan } from "#src/lib/plan.js";
import { policyForCapability, type EffectiveProviderRoutingPolicy, type PreferenceCohortInput } from "#src/lib/provider-routing-policy.js";
import { recordChildAdmissionReading, resetPrecedenceReadings } from "#src/lib/review-precedence.js";
import { parseSpec } from "#src/lib/run-child-contract.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-31T14:00:00.000Z");
const COMMITTED = readFileSync(mountsPath(REPO_ROOT), "utf8");
const SHIPPED = "balanced: { id: balanced-canary-1, share: 0, review_reserve_percent: 30 }";
const cohortTable = (share: number): string => {
  assert.ok(COMMITTED.includes(SHIPPED));
  return COMMITTED.replace(SHIPPED, SHIPPED.replace("share: 0", `share: ${share}`));
};
const capacity = (provider: "claude" | "codex", usedPercent: number, over: Partial<ProviderCapacity> = {}): ProviderCapacity => ({ provider, readable: true,
  windows: [{ name: `${provider} weekly`, usedPercent, resetsAt: NOW / 1000 + 50 * 3600 }], ...(provider === "codex" ? { model: "gpt-6.2-sol", effort: "high" } : {}), ...over });
const POLICY: EffectiveProviderRoutingPolicy = { provenance: "default", committed: { enabledProviders: ["claude", "codex"], preference: "automatic", reservePercent: 5, parks: [], codexModelPreference: null },
  enabledProviders: ["claude", "codex"], routableProviders: ["claude", "codex"], preference: "automatic", reservePercent: 5, parks: [] };

/** One capability decision for a balanced build with everything in place for the cohort, less what `over` changes. */
function decide(over: { policy?: Partial<EffectiveProviderRoutingPolicy>; capability?: string; claude?: ProviderCapacity | null; codex?: ProviderCapacity;
  exclude?: ["claude"]; role?: string; share?: number; cohort?: Partial<PreferenceCohortInput> } = {}) {
  const claude = over.claude === undefined ? capacity("claude", 40) : over.claude;
  return policyForCapability({ ...POLICY, ...over.policy }, over.capability ?? "balanced", { balanced: "codex", frontier: "claude" },
    { role: over.role, preferences: { reviewer: "claude" } },
    { capacities: [...(claude ? [claude] : []), over.codex ?? capacity("codex", 50)], ...(over.exclude ? { excludeProviders: over.exclude } : {}) },
    { cohorts: { balanced: { id: "c", share: over.share ?? 1, reviewReservePercent: 30 } }, buildTaskId: "W1-T7", reviewsWaiting: 0, ...over.cohort });
}

/** The real spawn of one build on the table `raw`; only the capacity reads and the provider calls are stubbed. */
async function build(t: TestContext, raw: string, over: Partial<SpawnWorkerArgs> = {}, claudeUsed = 40, codex = capacity("codex", 50)): Promise<WorkerSelectionAssignment> {
  const root = ownedFixtureDir(t, "preference-cohort-").dir;
  mkdirSync(dirname(mountsPath(root)), { recursive: true });
  writeFileSync(mountsPath(root), raw);
  const assignments: WorkerSelectionAssignment[] = [];
  await spawnWorker({
    cwd: root, permissionMode: "bypassPermissions", settingsFile: join(REPO_ROOT, "settings/worker.json"), prompt: "build it", model: "sonnet", effort: "medium",
    taskId: "W1-T7", runId: "run-W1-T7-1", workerClass: "implement", reviewsWaiting: 0,
    config: { claudeBin: "/unused", root, workerProviders: { enabled: ["claude", "codex"], codexBin: "/unused/codex", reservePercent: 5, capacityCacheMs: 60_000 } } as never,
    providerRouting: {
      modelTrials: () => [], readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }), now: () => NOW,
      readClaude: async () => capacity("claude", claudeUsed), readCodex: async () => codex, writeStatus: () => undefined,
      spawnCodex: async () => ({ provider: "codex", sessionId: "s", costUsd: 0, numTurns: 1, text: "done", blocks: ["done"], stderr: "", subtype: "success", isError: false,
        apiError: false, permissionDenials: [], childEnvKeys: [], model: "gpt-6.2-sol", effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], compactionConfigured: false, compactionFailures: [], qualitySuspect: false, servedModel: null, servedModelReason: "none" }) as WorkerResult,
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
    claudeExecutable: { cache: createClaudeExecutableCache(),
      deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root, exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
    queryFn: (() => (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
    ...over,
  });
  return assignments.at(-1)!;
}

test("a sampled balanced build enters the headroom auction while Claude has room above the review reserve", async (t) => {
  assert.deepEqual(decide(), { policy: POLICY,
    capabilityPreference: { capability: "balanced", provider: "codex", cohort: { id: "c", outcome: "stood-aside" }, stoodAside: "cohort-headroom" } });
  const providers = new Set<string>();
  for (let n = 0; n < 12; n++) {
    const { selected, routing } = await build(t, cohortTable(1), { taskId: `W1-T${100 + n}`, runId: `run-${n}` });
    providers.add(selected.provider);
    assert.equal(routing.decision?.rule, "headroom-auction");
    assert.equal(routing.capabilityPreference?.stoodAside, "cohort-headroom");
    assert.equal(routing.capabilityPreference?.cohort?.id, "balanced-canary-1");
  }
  assert.deepEqual(providers, new Set(["claude", "codex"]), "the auction draws between both");
});

test("a sampled balanced build keeps its Codex preference when Claude is constrained or a review waits", async (t) => {
  const kept: [Parameters<typeof decide>[0], string][] = [
    [{ claude: capacity("claude", 70) }, "other-provider-below-review-reserve"],
    [{ claude: { ...capacity("claude", 10), windows: [{ name: "weekly", usedPercent: 10 }, { name: "five hours", usedPercent: 71 }] } }, "other-provider-below-review-reserve"],
    [{ claude: capacity("claude", 40, { refusedUntilMs: Date.now() + 60_000 }) }, "other-provider-below-review-reserve"],
    [{ claude: capacity("claude", 40, { readable: false }) }, "other-provider-unread"],
    [{ claude: null }, "other-provider-unread"],
    [{ claude: capacity("claude", 40, { carriedForward: { readAt: 0, ageMs: 1, failure: "timeout" } }) }, "other-provider-stale"],
    [{ exclude: ["claude"] }, "other-provider-excluded"],
    [{ policy: { routableProviders: ["codex"] } }, "other-provider-excluded"],
    [{ cohort: { reviewsWaiting: 1 } }, "reviews-waiting"],
    [{ cohort: { reviewsWaiting: undefined } }, "review-queue-unread"],
  ];
  for (const [over, outcome] of kept) {
    const { policy, capabilityPreference } = decide(over);
    assert.equal(policy.preference, "codex", outcome);
    assert.deepEqual(capabilityPreference, { capability: "balanced", provider: "codex", cohort: { id: "c", outcome } });
  }
  const short = await build(t, cohortTable(1), {}, 75);
  assert.equal(short.selected.provider, "codex");
  assert.equal(short.routing.decision?.rule, "capability-preference");
  assert.equal(short.routing.capabilityPreference?.cohort?.outcome, "other-provider-below-review-reserve");
});

test("only a sampled balanced build is ever taken from its preference", async (t) => {
  assert.deepEqual(decide({ policy: { preference: "codex" } }), { policy: { ...POLICY, preference: "codex" } }, "the operator's own choice stands");
  assert.deepEqual(decide({ role: "reviewer" }).rolePreference, { role: "reviewer", provider: "claude" });
  assert.deepEqual(decide({ capability: "frontier" }).capabilityPreference, { capability: "frontier", provider: "claude" });
  assert.deepEqual(decide({ cohort: { buildTaskId: undefined } }).capabilityPreference, { capability: "balanced", provider: "codex" });
  const sampled = Array.from({ length: 4_000 }, (_, n) => decide({ share: 0.25, cohort: { buildTaskId: `W1-T${n}` } }).capabilityPreference?.cohort?.outcome);
  assert.deepEqual(new Set(sampled), new Set(["stood-aside", "not-sampled"]));
  assert.ok(Math.abs(sampled.filter((outcome) => outcome === "stood-aside").length / 4_000 - 0.25) < 0.03);
  const later = (provider: "claude" | "codex") => build(t, cohortTable(1), { continuation: { provider, contextPrompt: "what is done so far" } });
  assert.equal((await later("codex")).routing.capabilityPreference?.cohort?.outcome, "continues-preferred", "a later turn stays where its build began");
  assert.equal((await later("claude")).routing.capabilityPreference?.stoodAside, "cohort-headroom");
  assert.equal(decide({ share: Number.MIN_VALUE, cohort: { reviewsWaiting: 1 } }).capabilityPreference?.cohort?.outcome, "reviews-waiting",
    "a build outside the sample that could not have moved is not in the group to compare with");
  const fix = await build(t, cohortTable(1), { workerClass: "fix" });
  assert.equal(fix.selected.provider, "codex");
  assert.deepEqual(fix.routing.capabilityPreference, { capability: "balanced", provider: "codex" });
});

test("the balanced cohort never opens a credits or a paid route", async (t) => {
  const onCredits = capacity("codex", 98, { credits: { hasCredits: true, unlimited: false, balance: 100 } });
  for (let n = 0; n < 6; n++) {
    const { selected, routing } = await build(t, cohortTable(1), { taskId: `W1-T${200 + n}` }, 40, onCredits);
    assert.equal(selected.provider, "claude");
    assert.equal(routing.decision?.rule, "headroom-auction");
  }
});

test("the shipped balanced cohort takes no build", async (t) => {
  assert.deepEqual(loadMounts(mountsPath(REPO_ROOT)).capabilities?.preferenceCohort, { balanced: { id: "balanced-canary-1", share: 0, reviewReservePercent: 30 } });
  const { selected, routing } = await build(t, COMMITTED);
  assert.equal(selected.provider, "codex");
  assert.deepEqual(routing.capabilityPreference, { capability: "balanced", provider: "codex" });
});

test("a balanced cohort that is not written in full is refused by name", (t) => {
  const root = ownedFixtureDir(t, "preference-cohort-").dir;
  const path = join(root, "mounts.yaml");
  const bad: [string, RegExp][] = [["balanced: { id: a, share: 2, review_reserve_percent: 30 }", /needs a share/], ["balanced: { share: 0, review_reserve_percent: 30 }", /needs an id/],
    ["balanced: { id: a, share: 0, review_reserve_percent: 100 }", /needs a review_reserve_percent/], ["tiny: { id: a, share: 0, review_reserve_percent: 30 }", /the ladder does not declare/]];
  for (const [row, reason] of bad) {
    writeFileSync(path, COMMITTED.replace(SHIPPED, row));
    assert.throws(() => loadMounts(path), (error) => error instanceof MountsError && reason.test(error.message));
  }
  writeFileSync(path, COMMITTED.replace(`preference_cohort:\n    ${SHIPPED}`, "preference_cohort: none"));
  assert.throws(() => loadMounts(path), /must be a mapping/);
  // A roll-back of the preference alone must still load: the cohort then has nothing to stand aside.
  writeFileSync(path, COMMITTED.replace(/^    balanced: codex$/m, ""));
  assert.equal(loadMounts(path).capabilities?.providerPreference?.balanced, undefined);
});

test("a build is told how many reviews waited when the daemon let it in, also in a process of its own", async (t) => {
  resetPrecedenceReadings();
  t.after(resetPrecedenceReadings);
  recordChildAdmissionReading(NOW, [], []);
  const path = join(ownedFixtureDir(t, "preference-cohort-").dir, "tasks.yaml");
  writeFileSync(path, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/A.ts]\n");
  const told: (number | undefined)[] = [];
  let sleeps = 0;
  await runDaemon(loadPlan(path), { ...hostIndependentDaemonDeps(), refreshMerged: () => () => told.length > 0,
    runOne: async (taskId, options) => { told.push(options?.reviewsWaiting); return { taskId, runId: "r", merged: true, costUsd: 0, verdict: "merged" }; },
    now: () => new Date(NOW), sleep: async () => { sleeps++; }, sweep: async () => ({}), checkStop: () => (told.length > 0 || sleeps > 60 ? "done" : undefined),
    readLedgerLines: () => [], log: () => {} }, { laneCount: 1, pollIntervalMs: 60_000 });
  assert.deepEqual(told, [0]);
  const spec = (options: unknown) => parseSpec({ schema: { major: 1, minor: 3 }, taskId: "A", runId: "r", instance: "core", engine: { sourceHash: "h", sha: "s" },
    planSnapshotPath: "/p", reservationId: "r", options });
  const read = spec({ reviewsWaiting: 2 });
  assert.equal(read.ok && read.value.options.reviewsWaiting, 2);
  assert.equal(spec({ reviewsWaiting: "2" }).ok, false);
});
