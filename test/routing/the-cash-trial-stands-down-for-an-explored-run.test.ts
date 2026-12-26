import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { cashTrialArmFor, cashTrialSpawnFields, decideCashTrial } from "#src/lib/cash-trial.js";
import { enabledWorkerProviders, type Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { configForMountExploration, exploreMount, loadMountHeadroomCells, type MountExplorationDispatch } from "#src/lib/mount-exploration.js";
import { loadMounts, resolveMountForClass } from "#src/lib/mounts.js";
import type { GitHub } from "#src/lib/status.js";
import { IMPLEMENT_CASH_TOOLS, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

// Exploration narrows the implement spawn's enabled providers to the one arm it measures. The cash trial decided from
// the host config, so a cash-arm task got mountProvider "cash" on a spawn whose config allowed only that other
// provider, and spawnWorker threw "mount provider 'cash' is not enabled by the committed host config".

const MODEL = "gpt-oss-120b";
const taskIn = (arm: "cash" | "control") => {
  const id = Array.from({ length: 200 }, (_, i) => `T-EXPLORED-${i}`).find((candidate) => cashTrialArmFor(candidate, 50) === arm);
  assert.ok(id, `one of 200 task ids draws the ${arm} arm`);
  return { id, type: "implement", risk: "low", files: ["docs/guide.md"] };
};

const config = {
  claudeBin: "/bin/true",
  root: tmpdir(),
  dailyCapUsd: 25,
  workerProviders: { enabled: ["claude", "codex", "cash"], harnessCommitsImplement: true, cashTrial: { sharePercent: 50 } },
} as Config;

/** The config that exploration hands the implement spawn when it chose `provider`. */
const exploredConfig = (provider: "claude" | "codex"): Config =>
  configForMountExploration(config, { exploredArm: { provider, servedModel: "explored-model" } } as MountExplorationDispatch);

const decide = (task: ReturnType<typeof taskIn>, implementConfig: Config) =>
  decideCashTrial({ task, taskClass: "docs", config, implementConfig, harnessCommits: true, stateDir: tmpdir(), readRows: () => [], models: [MODEL] })!;

test("W1-T17842: a cash-arm task keeps the provider that model exploration chose", () => {
  for (const provider of ["claude", "codex"] as const) {
    const explored = exploredConfig(provider);
    assert.deepEqual(enabledWorkerProviders(explored), [provider], "the spawn's config allows only the explored provider");
    const decision = decide(taskIn("cash"), explored);
    const spawn = cashTrialSpawnFields(decision, IMPLEMENT_CASH_TOOLS, [MODEL]);
    assert.equal(spawn.mountProvider, undefined, "the trial does not move the run to a provider its config refuses");
    assert.equal(spawn.tools, undefined, "nor does it take the worker's shell away");
    assert.equal(decision.arm, "held");
    assert.equal(decision.reason, `model exploration already chose ${provider} for this run`);
  }
});

test("W1-T17842: an explored run counts for neither trial arm, and a run that does not explore is unchanged", () => {
  assert.equal(decide(taskIn("control"), exploredConfig("codex")).arm, "held", "an explored run is not a control run");
  assert.equal(decide(taskIn("control"), config).arm, "control");
  const cash = decide(taskIn("cash"), config);
  assert.equal(cash.arm, "cash");
  assert.equal(cashTrialSpawnFields(cash, IMPLEMENT_CASH_TOOLS, [MODEL]).mountProvider, "cash");
});

/** Two settled runs per arm in the implement × low × docs cell: Claude on the mount this task gets, and a Codex runner-up. */
function headroomRows(claudeModel: string, codexModel: string): Array<Record<string, unknown>> {
  const arm = (provider: string, model: string, runs: number): Array<Record<string, unknown>> =>
    Array.from({ length: runs }, (_, i) => {
      const run = { run_id: `W1-T1-${provider}-${i}`, task_id: "W1-T1", ts: `2026-11-01T0${i}:00:00.000Z` };
      return [
        { ...run, step: "run.start", type: "implement", risk: "low", task_class: "docs" },
        { ...run, step: "implement.done", num_turns: 10, provider, served_model: model, effort: "low" },
        { ...run, step: "verdict", verdict: "merged", cost_usd: 1 },
      ];
    }).flat();
  return [...arm("claude", claudeModel, 3), ...arm("codex", codexModel, 2)];
}

const workerResult = (text: string): WorkerResult => ({
  sessionId: "s", costUsd: 0, numTurns: 0, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
  permissionDenials: [], childEnvKeys: [], model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
  modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

test("W1-T17842: the dispatch gives the trial the config its implement spawn will use", async (t) => {
  const mounts = loadMounts(join(REPO_ROOT, ".remudero", "mounts.yaml"));
  const currentMount = resolveMountForClass(mounts, "implement", "low", "docs").mount;
  const capability = mounts.capabilities!.claude[currentMount.model]!;
  const codexModel = mounts.capabilities!.codex[capability]![currentMount.effort]![0]!;
  const { dir: root } = ownedFixtureDir(t, "t17842-root");
  const ledger = writeLedger(headroomRows(currentMount.model, codexModel), { dir: join(root, "state") });
  const task = taskIn("cash");
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, [`- id: ${task.id}`, "  title: explored cash trial probe", "  repo: remudero", "  type: implement", "  verify: auto",
    "  risk: low", "  files: [docs/guide.md]", "  origin: architect", "  status: queued", ""].join("\n"));
  const origin = gitRepo({ bare: true, kind: "t17842-origin", scope: t });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "t17842-seed", scope: t });
  writeFileSync(join(seed.dir, "README.md"), "seed\n");
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"), { recursive: true });
  renameSync(gitRepo({ cloneFrom: origin.dir, kind: "t17842-repo" }).dir, join(root, "repos", "remudero"));

  // Exploration draws from the run id, which carries the clock. So the clock answers only times whose run id explores.
  const cells = await loadMountHeadroomCells(REPO_ROOT, join(root, "state"));
  const explores = (ms: number): boolean => exploreMount({ cells, mounts, taskType: "implement", risk: "low", taskClass: "docs", currentMount,
    runId: `${task.id}-${ms}`, taskId: task.id, enabledProviders: ["claude", "codex", "cash"] }).kind === "explore";
  const realNow = Date.now.bind(Date);
  let answered = 0;
  t.mock.method(Date, "now", () => {
    const now = realNow();
    if (now <= answered) return answered;
    answered = now;
    while (!explores(answered)) answered += 1;
    return answered;
  });

  const spawned: SpawnWorkerArgs[] = [];
  await withLiveWritesAllowed(() => runTask(task.id, {
    skipGitSync: true,
    planPath,
    config: { ...config, root, installRoot: process.cwd(), workerProviders: { ...config.workerProviders, cashTrial: { sharePercent: 100 } } } as Config,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined } as GitHub,
    spawn: async (args: SpawnWorkerArgs) => {
      spawned.push(args);
      return workerResult(spawned.length === 1
        ? "RECON REPORT\nOBSERVED: nothing\nINFERRED: nothing\nCOULDN'T-VERIFY: nothing\n" : "REPORT\nno PR opened yet\n");
    },
    containmentExec: async (token: string) =>
      ({ transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -",
      aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
  }));

  const rows = readFileSync(ledger.path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.ok(rows.some((row) => row.step === "mount.exploration"), "the run explored");
  const decided = rows.find((row) => row.step === "cash_trial.decided");
  assert.equal(decided?.arm, "held");
  assert.equal(decided?.reason, "model exploration already chose codex for this run");
  const implement = spawned[1]!;
  assert.deepEqual(enabledWorkerProviders(implement.config!), ["codex"], "the implement spawn allows only the explored provider");
  assert.notEqual(implement.mountProvider, "cash", "so the trial does not ask it for cash");
});
