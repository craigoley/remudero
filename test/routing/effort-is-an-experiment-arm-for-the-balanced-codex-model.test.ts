import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import test, { type TestContext } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import {
  effortExperimentArmForTask, experimentArmForTask, experimentDrawSeed, ROUTING_EXPERIMENTS, routingAbCommand,
  solEffortExperiment,
} from "#src/lib/routing-experiments.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import {
  createClaudeExecutableCache,
  spawnWorker,
  type SpawnWorkerArgs,
  type WorkerResult,
  type WorkerSelectionAssignment,
} from "#src/lib/worker.js";
import { gitWorkTreeAncestor } from "#src/lib/worker-home.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T12150. The current Sol at medium effort is compared with the same model at high effort on build work. Every test
// runs the real spawnWorker over a mounts table on disk; only the capacity reads and the provider calls are stubbed.

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const COMMITTED = readFileSync(mountsPath(REPO_ROOT), "utf8");
const BALANCED_HIGH = /(\n {2}codex:\n(?: {4,}.*\n)*? {4}balanced:\n(?: {6}.*\n)*? {6}high: *\[)([^\]]*)\]/;

/** The Sols of the committed Codex balanced high row, in its order: the first is the current Sol. */
const SOLS = (loadMounts(mountsPath(REPO_ROOT)).capabilities?.codex.balanced?.high ?? []).filter((model) => model.endsWith("-sol"));
const CURRENT = SOLS[0]!;
const OTHER = SOLS[1]!;

/** The committed table with its Codex balanced high row led by `sol`, every other row as committed. */
function ledBy(sol: string): string {
  const table = COMMITTED.replace(BALANCED_HIGH, (_, head: string, list: string) =>
    `${head}${[sol, ...list.split(",").map((id) => id.trim()).filter((id) => id !== sol)].join(", ")}]`);
  assert.notEqual(table, COMMITTED, "the fixture moves the row's lead");
  return table;
}

type Row = Record<string, unknown>;

interface Run {
  taskId: string;
  runId?: string;
  work?: "build" | "fix" | "review";
  model?: string;
  effort?: string;
  /** The model the Codex read serves. */
  served?: string;
  codex?: ProviderCapacity;
  draw?: number;
}

interface Routed {
  assignment: WorkerSelectionAssignment;
  /** The effort the provider call was given: the effort the worker ran at. */
  ranAt: string | undefined;
}

function capacity(provider: "claude" | "codex", usedPercent: number, model?: string, effort = "high"): ProviderCapacity {
  return {
    provider,
    readable: true,
    windows: [{ name: `${provider} weekly`, usedPercent, resetsAt: NOW / 1000 + 30 * 3600 }],
    ...(model ? { model, effort } : {}),
  };
}

function checkout(t: TestContext, raw = COMMITTED): string {
  const root = ownedFixtureDir(t, "rmd-effort-arm-").dir;
  assert.equal(gitWorkTreeAncestor(root), undefined, "the fixture checkout must sit outside every Git work tree");
  mkdirSync(dirname(mountsPath(root)), { recursive: true });
  writeFileSync(mountsPath(root), raw);
  return root;
}

function codexResult(): WorkerResult {
  return {
    provider: "codex", sessionId: "codex-session", costUsd: 0, numTurns: 1, text: "done", blocks: ["done"], stderr: "",
    subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: CURRENT,
    effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    compactionConfigured: false, compactionFailures: [], qualitySuspect: false, servedModel: null, servedModelReason: "none",
  };
}

/** Route one spawn as its lane does: a build carries the implement class the dispatch wrapper gives every build spawn. */
async function route(root: string, run: Run): Promise<Routed> {
  const assignments: WorkerSelectionAssignment[] = [];
  let ranAt: string | undefined;
  const work = run.work ?? "build";
  const effort = run.effort ?? "high";
  await spawnWorker({
    cwd: root,
    permissionMode: "bypassPermissions" as const,
    settingsFile: `${REPO_ROOT}/settings/worker.json`,
    prompt: `${work} work`,
    model: run.model ?? "sonnet",
    effort,
    taskId: run.taskId,
    runId: run.runId ?? `run-${run.taskId}-1`,
    ...(work === "build" ? { workerClass: "implement" as const } : {}),
    ...(work === "fix" ? { workerClass: "fix" as const } : {}),
    ...(work === "review" ? { tools: ["Read", "Grep", "Glob"], sandboxIntent: "disposable-review" as const } : {}),
    config: {
      claudeBin: "/unused",
      root,
      workerProviders: { enabled: ["claude", "codex"], codexBin: "/unused/codex", reservePercent: 5, capacityCacheMs: 60_000 },
    } as NonNullable<SpawnWorkerArgs["config"]>,
    providerRouting: {
      modelTrials: () => [],
      codexModelTrials: () => [],
      readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }),
      readClaude: async () => capacity("claude", 10),
      readCodex: async () => run.codex ?? capacity("codex", 50, run.served ?? CURRENT, effort),
      spawnCodex: async (_args, _config, selection) => {
        ranAt = selection?.effort;
        return codexResult();
      },
      writeStatus: () => undefined,
      now: () => NOW,
      ...(run.draw !== undefined ? { draw: run.draw } : {}),
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root, exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] },
    },
    keychain: {
      platform: "linux" as const,
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }),
    },
    queryFn: (() => (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
  });
  const assignment = assignments.at(-1);
  assert.ok(assignment, "every spawn records its assignment before the provider call");
  return { assignment, ranAt };
}

function tasks(count: number, from = 12_150): string[] {
  return Array.from({ length: count }, (_, index) => `W1-T${from + index}`);
}

test("W1-T12150 criterion 1: the current Sol of the loaded table at medium and at high effort, fixed by the task alone", async (t) => {
  assert.ok(CURRENT && OTHER && CURRENT !== OTHER, "the committed balanced high row lists two Sols");
  const committed = checkout(t);
  const arms = new Map<string, string>();
  for (const taskId of tasks(24)) {
    const first = (await route(committed, { taskId, runId: `run-${taskId}-1` })).assignment;
    const effort = first.routing.effort_experiment;
    assert.ok(effort, `${taskId}: a Codex build on the current Sol at high effort joins`);
    assert.equal(effort.model, CURRENT, "the experiment's model is the first Sol of the loaded row");
    assert.equal(effort.id, `sol-effort-medium-vs-high:${CURRENT}`, "the epoch names the Sol it runs on");
    assert.equal(first.selected.model, CURRENT, "both arms run the same model");
    // A retry, under another run and another provider draw, reads the same arm: the task alone fixes it.
    const retry = (await route(committed, { taskId, runId: `run-${taskId}-2`, draw: 0.99 })).assignment.routing.effort_experiment;
    assert.deepEqual(retry, effort, `${taskId}: a retry never draws again`);
    assert.deepEqual(experimentDrawSeed(solEffortExperiment(CURRENT)!, taskId), {
      unit: "task", taskId, attempt: "every-attempt", point: `experiment:sol-effort-medium-vs-high:${CURRENT}`, order: ["codex"],
    });
    arms.set(taskId, effort.assignedArm);
  }
  assert.deepEqual(new Set(arms.values()), new Set(["medium", "high"]), "the tasks split across both efforts");

  // A table led by another Sol moves both arms to that Sol, and the Sol it displaced joins no arm.
  const moved = checkout(t, ledBy(OTHER));
  for (const taskId of tasks(8)) {
    const led = (await route(moved, { taskId, served: OTHER })).assignment;
    assert.equal(led.routing.effort_experiment?.model, OTHER, `${taskId}: the fixture's lead is the experiment's model`);
    assert.equal(led.routing.effort_experiment?.id, `sol-effort-medium-vs-high:${OTHER}`, "a new Sol is a new epoch");
    const displaced = await route(moved, { taskId, served: CURRENT });
    assert.equal(displaced.assignment.routing.effort_experiment, undefined, `${taskId}: a Sol that no longer leads is in no arm`);
    assert.equal(displaced.ranAt, "high");
  }
  // No Sol read, no experiment: an unreadable table assigns nothing.
  assert.equal(solEffortExperiment(undefined), undefined);
  assert.equal(effortExperimentArmForTask(solEffortExperiment(undefined), {
    taskId: "W1-T12150", provider: "codex", model: CURRENT, capability: "balanced", effort: "high", work: "build",
  }), undefined);
});

test("W1-T12150 criterion 2: a Codex build in the experiment runs at its assigned effort and records the arm", async (t) => {
  const committed = checkout(t);
  const ran = new Set<string>();
  for (const taskId of tasks(16)) {
    const { assignment, ranAt } = await route(committed, { taskId });
    const effort = assignment.routing.effort_experiment;
    assert.ok(effort, `${taskId} joins`);
    assert.equal(assignment.selected.provider, "codex");
    assert.equal(effort.unit, "task");
    assert.equal(effort.mountEffort, "high");
    assert.equal(effort.assignedEffort, effort.assignedArm, "each arm runs at the effort it names");
    assert.equal(effort.assignedProbability, 0.5);
    assert.equal(effort.assignedArm, experimentArmForTask(solEffortExperiment(CURRENT)!, taskId).arm);
    assert.equal(assignment.selected.effort, effort.assignedEffort, "the row records the effort assigned");
    assert.equal(ranAt, effort.assignedEffort, `${taskId}: the worker ran at the assigned effort`);
    assert.equal(assignment.requested.effort, "high", "the mount's effort stays the request");
    ran.add(ranAt!);
  }
  assert.ok(ran.has("medium"), "a build in the medium arm runs at medium, below its mount's high");
  assert.ok(ran.has("high"));
});

test("W1-T12150 criterion 3: a task outside the experiment keeps its mount effort, and the effort draw is its own", async (t) => {
  const committed = checkout(t);
  const unreadable: ProviderCapacity = { provider: "codex", readable: false, windows: [], detail: "usage read failed" };
  for (const taskId of tasks(8)) {
    const cases: Array<{ name: string; run: Run; effort: string }> = [
      { name: "served by Claude", run: { taskId, codex: unreadable }, effort: "high" },
      { name: "fix work", run: { taskId, work: "fix" }, effort: "high" },
      { name: "a mount at medium effort", run: { taskId, effort: "medium" }, effort: "medium" },
      { name: "another Sol", run: { taskId, served: OTHER }, effort: "high" },
      { name: "a generic unit", run: { taskId: "implement" }, effort: "high" },
    ];
    for (const { name, run, effort } of cases) {
      const { assignment, ranAt } = await route(committed, run);
      assert.equal(assignment.routing.effort_experiment, undefined, `${taskId} ${name}: in no effort arm`);
      assert.equal(assignment.selected.effort, effort, `${taskId} ${name}: runs at its mount's effort`);
      if (assignment.selected.provider === "codex") assert.equal(ranAt, effort, `${taskId} ${name}`);
    }
    const claude = (await route(committed, { taskId, codex: unreadable })).assignment;
    assert.equal(claude.selected.provider, "claude", "an assignment Claude serves");
  }
  // The pure arm function refuses Claude even on every other matching field.
  assert.equal(effortExperimentArmForTask(solEffortExperiment(CURRENT), {
    taskId: "W1-T12150", provider: "claude", model: CURRENT, capability: "balanced", effort: "high", work: "build",
  }), undefined);
  // Independence: the effort draw has its own point, and its arm crosses every provider arm of a live provider experiment.
  const effortExperiment = solEffortExperiment(CURRENT)!;
  const provider = ROUTING_EXPERIMENTS[0]!;
  const cells = new Set<string>();
  for (const taskId of tasks(64)) {
    assert.notEqual(experimentDrawSeed(effortExperiment, taskId).point, experimentDrawSeed(provider, taskId).point);
    cells.add(`${experimentArmForTask(provider, taskId).arm}/${experimentArmForTask(effortExperiment, taskId).arm}`);
  }
  assert.equal(cells.size, 4, "every provider arm holds tasks of both effort arms");
});

test("W1-T12150 criterion 4: rmd routing-ab reports each effort arm with its number of tasks", async (t) => {
  const committed = checkout(t);
  const rows: Row[] = [];
  const counts = { medium: 0, high: 0 };
  let minute = 0;
  for (const taskId of tasks(12)) {
    for (const attempt of [1, 2]) { // a retry is one task, never two
      const { assignment } = await route(committed, { taskId, runId: `run-${taskId}-${attempt}` });
      rows.push({ ts: new Date(NOW + minute++ * 60_000).toISOString(), task_id: taskId, step: "worker.assignment", worker_assignment: assignment });
      if (attempt === 1) counts[assignment.routing.effort_experiment!.assignedArm] += 1;
    }
  }
  const outside = (await route(committed, { taskId: "W1-T99999", work: "fix" })).assignment;
  rows.push({ ts: new Date(NOW).toISOString(), task_id: "W1-T99999", step: "worker.assignment", worker_assignment: outside });
  const merged = rows.find((row) => (row.worker_assignment as WorkerSelectionAssignment).routing.effort_experiment?.assignedArm === "medium")!;
  rows.push({ ts: new Date(NOW + 3_600_000).toISOString(), task_id: merged.task_id, step: "verdict.merged" });
  const run = async (args: string[]) => {
    const lines: string[] = [];
    const code = await routingAbCommand(args, { classifyAttempt: () => ({ outcome: "worker", signal: "none" }),
      stateDir: ownedFixtureDir(t, "rmd-effort-ab-").dir, readRows: async () => rows, today: "2026-12-30", print: (line) => lines.push(line) });
    assert.equal(code, 0);
    return lines;
  };
  const text = await run([]);
  const id = `sol-effort-medium-vs-high:${CURRENT}`;
  assert.ok(text.includes(`${id}: 24 assignments on ${CURRENT}`), text.join("\n"));
  assert.ok(text.includes(`  medium effort: ${counts.medium} tasks, 1 merged`), text.join("\n"));
  assert.ok(text.includes(`  high effort: ${counts.high} tasks, 0 merged`), text.join("\n"));
  assert.equal(counts.medium + counts.high, 12);
  const json = JSON.parse((await run(["--json"])).at(-1)!) as { effortReports: unknown };
  assert.deepEqual(json.effortReports, [{ id, model: CURRENT, assignments: 24, arms: [
    { arm: "medium", tasks: counts.medium, merged: 1 }, { arm: "high", tasks: counts.high, merged: 0 },
  ] }]);
});
