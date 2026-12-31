import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import type { FixLearnedArms } from "#src/lib/fix-routing-learner.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { ROUTING_EXPERIMENTS } from "#src/lib/routing-experiments.js";
import {
  pipelineValueAdvantage, pipelineValueShadowSelection, readPipelineValueAdvantage, selectWorkerProvider,
  type PipelineValueShadow, type ProviderCapacity, type RoutingPipeline,
} from "#src/lib/worker-provider.js";
import {
  createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult, type WorkerSelectionAssignment,
} from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T12148. The tests run the real spawnWorker over a ledger on disk; only the capacity reads and provider calls are stubs.

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const TODAY = "2026-12-30";
/** Balanced at high effort, which is the cell the spawns below ask for. */
const EXPERIMENT = ROUTING_EXPERIMENTS.find((entry) => entry.id === "sol62-vs-sonnet55")!;
const ECONOMY = ROUTING_EXPERIMENTS.find((entry) => entry.id === "haiku55-vs-luna6-high")!;
const SOL = loadMounts(mountsPath(REPO_ROOT)).capabilities!.codex.balanced!.high![0]!;

const COMMITTED = readFileSync(mountsPath(REPO_ROOT), "utf8");
/** The committed table with no preferred provider for balanced work, so its spawns are settled by the headroom draw. */
const AUCTIONED = COMMITTED.replace("\n    balanced: codex\n", "\n");
assert.notEqual(AUCTIONED, COMMITTED, "the fixture lifts the committed preference");

type Row = Record<string, unknown>;
type Rates = Partial<Record<RoutingPipeline, { claude: number | null; codex: number | null }>>;

/** One daily result row, in the shape `recordRoutingExperimentResults` appends. */
function resultRow(rates: Rates, over: { day?: string; status?: string; experiment?: typeof EXPERIMENT } = {}): Row {
  const { day = TODAY, status = "concluded", experiment = EXPERIMENT } = over;
  const arms = (["claude", "codex"] as const).map((provider) => ({ arm: experiment.arms[provider], tasks: 400,
    pipelines: Object.fromEntries((["build", "fix", "review"] as const).map((pipeline) =>
      [pipeline, { rate: rates[pipeline]?.[provider] ?? null, tasks: rates[pipeline] ? 400 : 0 }])) }));
  return { ts: `${day}T03:00:00.000Z`, run_id: `ROUTING-RESULT-${experiment.id}-${day}`, task_id: experiment.id,
    step: "routing.experiment.result", experiment_id: experiment.id, day, result: { id: experiment.id, day, status, arms } };
}

function capacity(provider: "claude" | "codex", usedPercent: number): ProviderCapacity {
  return { provider, readable: true, windows: [{ name: `${provider} weekly`, usedPercent, resetsAt: NOW / 1000 + 90 * 3600 }],
    ...(provider === "codex" ? { model: SOL, effort: "high" } : {}) };
}

function install(t: TestContext, rows: Row[] = [], archived: Row[] = [], table = AUCTIONED): string {
  const root = ownedFixtureDir(t, "rmd-pipeline-value-").dir;
  const lines = (list: Row[]) => list.map((row) => `${JSON.stringify(row)}\n`).join("");
  mkdirSync(dirname(mountsPath(root)), { recursive: true });
  writeFileSync(mountsPath(root), table);
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "state", "ledger.ndjson"), lines(rows));
  if (archived.length > 0) writeFileSync(join(root, "state", "ledger.20261230T060000Z.ndjson.gz"), gzipSync(lines(archived)));
  return root;
}

interface Spawn { work?: "implement" | "fix" | "advisory"; draw?: number; codexUsed?: number; learnedArms?: FixLearnedArms }

async function route(root: string, spawn: Spawn = {}): Promise<WorkerSelectionAssignment["routing"] & { provider: string }> {
  const assignments: WorkerSelectionAssignment[] = [];
  await spawnWorker({
    cwd: root, permissionMode: "bypassPermissions", settingsFile: `${REPO_ROOT}/settings/worker.json`, prompt: "work",
    model: "sonnet", effort: "high", taskId: "fix-lane", runId: "run-1", workerClass: spawn.work ?? "implement",
    config: { claudeBin: "/unused", root,
      workerProviders: { enabled: ["claude", "codex"], codexBin: "/unused/codex", reservePercent: 5, capacityCacheMs: 60_000 },
    } as NonNullable<SpawnWorkerArgs["config"]>,
    providerRouting: {
      modelTrials: () => [], codexModelTrials: () => [],
      readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }),
      readClaude: async () => capacity("claude", 50),
      readCodex: async () => capacity("codex", spawn.codexUsed ?? 50),
      spawnCodex: async () => ({
        provider: "codex", sessionId: "s", costUsd: 0, numTurns: 1, text: "done", blocks: ["done"], stderr: "", subtype: "success",
        isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: SOL, effort: "high",
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        compactionConfigured: false, compactionFailures: [], qualitySuspect: false, servedModel: null, servedModelReason: "none",
      }) as WorkerResult,
      writeStatus: () => undefined, now: () => NOW,
      ...(spawn.draw === undefined ? {} : { draw: spawn.draw }),
      ...(spawn.learnedArms ? { learnedArms: spawn.learnedArms } : {}),
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root,
      exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] } },
    keychain: { platform: "linux",
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
    queryFn: (() => (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
  });
  const assignment = assignments.at(-1);
  assert.ok(assignment, "the spawn recorded its assignment");
  return { ...assignment.routing, provider: assignment.selected.provider };
}

function shadowOf(routing: { pipeline_value_shadow?: PipelineValueShadow }): PipelineValueShadow {
  assert.ok(routing.pipeline_value_shadow, "an auction between two providers records its shadow choice");
  return routing.pipeline_value_shadow;
}
const share = (list: PipelineValueShadow["probabilities"]["auction"], provider: string) =>
  list.find((entry) => entry.provider === provider)!.probability;
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test("W1-T12148 criterion 1: the assignment records the choice the auction makes with each weight multiplied by the measured advantage", async (t) => {
  // Equal headroom, so the auction gives each provider half. Codex merges 0.9 and Claude 0.3: 1.5 and 0.5 times the mean.
  const root = install(t, [resultRow({ build: { claude: 0.3, codex: 0.9 }, fix: { claude: 0.8, codex: 0.2 } })]);
  const build = shadowOf(await route(root, { draw: 0.4 }));
  assert.equal(build.pipeline, "build");
  near(build.multipliers.claude!, 0.5);
  near(build.multipliers.codex!, 1.5);
  near(share(build.probabilities.shadow, "claude"), 0.25);
  assert.equal(build.provider, "codex", "0.4 is inside Claude's half and outside its weighted quarter");

  // The same draw for a fix goes the other way: the advantage belongs to the pipeline.
  const fix = shadowOf(await route(root, { work: "fix", draw: 0.6 }));
  near(share(fix.probabilities.shadow, "claude"), 0.8);
  assert.equal(fix.provider, "claude");

  // One eligible provider is no auction between two, so there is nothing to compare.
  assert.equal((await route(root, { codexUsed: 99 })).pipeline_value_shadow, undefined);
});

test("W1-T12148 criterion 1: a preferred provider is preferred in the shadow too, beside both measured advantages", async (t) => {
  const root = install(t, [resultRow({ build: { claude: 0.9, codex: 0.3 } })], [], COMMITTED);
  const routing = await route(root, { draw: 0.4 });
  const shadow = shadowOf(routing);
  assert.equal(routing.decision?.rule, "capability-preference");
  assert.deepEqual([routing.provider, shadow.provider, shadow.differs], ["codex", "codex", false]);
  near(shadow.multipliers.claude!, 1.5);
  near(shadow.multipliers.codex!, 0.5);
});

test("W1-T12148 criterion 1: a review's advantage is the reviews that did not fail", () => {
  const { multipliers } = pipelineValueAdvantage([resultRow({ review: { claude: 0.1, codex: 0.7 } })], "review");
  near(multipliers.claude!, 1.5);
  near(multipliers.codex!, 0.5);
  // A provider that never succeeded is weighted to nothing, not to the other's multiplier.
  const none = pipelineValueAdvantage([resultRow({ build: { claude: 0, codex: 0.5 } })], "build");
  assert.equal(pipelineValueShadowSelection([capacity("claude", 50), capacity("codex", 50)], 5, 0, none).provider, "codex");
});

test("W1-T12148 criterion 1: the advantage multiplies the weights the fix learner already shaped", async (t) => {
  const root = install(t, [resultRow({ fix: { claude: 0.3, codex: 0.9 } })]);
  const learnedArms: FixLearnedArms = { evidence: { arms: [] } as never, weigh: () => ({
    arms: [], epsilon: 0, multipliers: { claude: 3, codex: 1 } }) as never };
  const routing = await route(root, { work: "fix", draw: 0.6, learnedArms });
  const shadow = shadowOf(routing);
  near(share(shadow.probabilities.auction, "claude"), 0.75);
  near(share(shadow.probabilities.shadow, "claude"), 0.5);
  assert.deepEqual([routing.provider, shadow.provider], ["claude", "codex"]);
});

test("W1-T12148 criterion 2: only the newest concluded result for the pipeline weighs, and without one the shadow is the real choice", async (t) => {
  const older = resultRow({ build: { claude: 0.9, codex: 0.3 } }, { day: "2026-12-28" });
  const newer = resultRow({ build: { claude: 0.3, codex: 0.9 } }, { day: "2026-12-29" });
  const running = resultRow({ build: { claude: 0.9, codex: 0.1 } }, { status: "running" });
  const fixOnly = resultRow({ fix: { claude: 0.9, codex: 0.1 } });
  const used = shadowOf(await route(install(t, [running, fixOnly, newer], [older]), { draw: 0.4 }));
  assert.equal(used.result?.day, "2026-12-29", "a running row and a row with no build result are passed over");
  near(used.multipliers.codex!, 1.5);
  assert.equal(shadowOf(await route(install(t, [], [older]), { draw: 0.4 })).result?.day, "2026-12-28", "an archived row is read");

  for (const [name, rows, reason, work] of [
    ["a running result", [running], "no-concluded-result", "implement"],
    ["an underpowered result", [resultRow({ build: { claude: 0.9, codex: 0.1 } }, { status: "underpowered" })], "no-concluded-result", "implement"],
    ["no result", [], "no-concluded-result", "implement"],
    ["work outside the measured pipelines", [newer], "no-pipeline", "advisory"],
  ] as const) {
    const root = install(t, [...rows]);
    for (const draw of [0.1, 0.49, 0.51, 0.9]) {
      const routing = await route(root, { draw, work });
      const shadow = shadowOf(routing);
      assert.deepEqual(shadow.multipliers, { claude: 1, codex: 1 }, name);
      assert.deepEqual([shadow.result, shadow.reason], [null, reason], name);
      assert.equal(shadow.provider, routing.provider, name);
      assert.equal(shadow.differs, false, name);
      assert.deepEqual(shadow.probabilities.shadow, shadow.probabilities.auction, name);
    }
  }
});

test("W1-T12148 criterion 2: experiments written on the same day are told apart by the spawn's capability and effort", () => {
  const economy = resultRow({ build: { claude: 0.9, codex: 0.1 } }, { experiment: ECONOMY });
  const balanced = resultRow({ build: { claude: 0.3, codex: 0.9 } });
  const cell = { capability: "balanced", effort: "high" };
  assert.equal(pipelineValueAdvantage([balanced, economy], "build", cell).result?.experiment_id, EXPERIMENT.id);
  assert.equal(pipelineValueAdvantage([economy], "build", cell).result?.experiment_id, ECONOMY.id, "the pipeline's only result still counts");
  const unknown = { ...balanced, experiment_id: "sol62-vs-sol61" };
  assert.equal(pipelineValueAdvantage([unknown], "build", cell).result, null, "a trial of one provider's models compares no providers");
});

test("W1-T12148 criterion 2: a ledger that cannot be read leaves every multiplier at 1 and says so", async (t) => {
  const root = install(t);
  // A directory where the archive should be: it exists and no read of it succeeds.
  mkdirSync(join(root, "state", "ledger.20261230T070000Z.ndjson"));
  const shadow = shadowOf(await route(root, { draw: 0.4 }));
  assert.deepEqual([shadow.reason, shadow.multipliers, shadow.differs], ["ledger-unread", { claude: 1, codex: 1 }, false]);
});

test("W1-T12148 criterion 2: the result rows are read once an hour, and a failed read is tried again", async (t) => {
  const state = join(install(t, [resultRow({ build: { claude: 0.3, codex: 0.9 } }, { day: "2026-12-29" })]), "state");
  const day = async (nowMs: number) => (await readPipelineValueAdvantage(state, "build", {}, nowMs)).result?.day;
  // A clock with no time makes the read itself throw; the spawn still gets an answer, and the next one reads afresh.
  assert.equal((await readPipelineValueAdvantage(state, "build", {}, NaN)).reason, "ledger-unread");
  assert.equal(await day(NOW), "2026-12-29");
  writeFileSync(join(state, "ledger.ndjson"), `${JSON.stringify(resultRow({ build: { claude: 0.3, codex: 0.9 } }))}\n`);
  assert.equal(await day(NOW + 59 * 60_000), "2026-12-29");
  assert.equal(await day(NOW + 60 * 60_000), TODAY);
});

test("W1-T12148 criterion 3: the shadow record names its result row, both sets of probabilities and whether the choices differ", async (t) => {
  const row = resultRow({ build: { claude: 0.3, codex: 0.9 } });
  const root = install(t, [row]);
  const routing = await route(root, { draw: 0.4 });
  const shadow = shadowOf(routing);
  assert.deepEqual(shadow.result, { run_id: row.run_id, experiment_id: EXPERIMENT.id, day: TODAY, ts: row.ts, capability: "balanced", effort: "high" });
  assert.deepEqual(shadow.probabilities.auction, routing.propensity?.candidates);
  near(share(shadow.probabilities.shadow, "claude"), 0.25);
  near(share(shadow.probabilities.shadow, "codex"), 0.75);
  assert.deepEqual([routing.provider, shadow.provider, shadow.differs], ["claude", "codex", true]);
  const agreed = await route(root, { draw: 0.9 });
  assert.deepEqual([agreed.provider, shadowOf(agreed).provider, shadowOf(agreed).differs], ["codex", "codex", false]);
});

test("W1-T12148 criterion 4: the provider the auction selects, its draw and its probabilities do not move with the result", async (t) => {
  const weighted = install(t, [resultRow({ build: { claude: 0.1, codex: 0.9 } })]);
  const bare = install(t);
  let differed = 0;
  for (const codexUsed of [20, 50, 80]) {
    for (const draw of [undefined, 0.05, 0.3, 0.45, 0.7, 0.95]) {
      const routing = await route(weighted, { codexUsed, draw });
      const plain = await route(bare, { codexUsed, draw });
      // The auction's own arithmetic, with no shadow in reach: squared headroom above the five-point reserve.
      const [claude, codex] = [45 ** 2, (95 - codexUsed) ** 2];
      const value = routing.propensity!.draw!.value;
      const candidates = [{ provider: "claude", probability: claude / (claude + codex) }, { provider: "codex", probability: codex / (claude + codex) }];
      const direct = selectWorkerProvider([capacity("claude", 50), capacity("codex", codexUsed)], 5, value, undefined, undefined, NOW);
      assert.equal(routing.provider, direct.provider);
      assert.deepEqual(routing.propensity, plain.propensity);
      assert.equal(routing.provider, plain.provider);
      for (const { provider, probability } of candidates) near(share(routing.propensity!.candidates as never, provider), probability);
      if (draw !== undefined) assert.equal(value, draw);
      differed += Number(shadowOf(routing).differs);
    }
  }
  assert.ok(differed > 0, "the result was strong enough to move the shadow, so an auction that used it would have moved too");
});
