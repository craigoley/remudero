// The local origin, plan and fake workers that drive the REAL runTask up to its pull request open, shared by the suites
// for a refused open and for what a build reports before one (W1-T18704 split them into two files).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "#src/lib/config.js";
import type { ProbeExecResult } from "#src/lib/containment.js";
import type { ProbeExecResult as IsolationProbeExecResult } from "#src/lib/isolation.js";
import type { GitHub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";

/** The entry both suites drive, imported here once. */
export { reclaimRunWorktree, runTask, runTaskBody, type RunTaskContext } from "#src/run-task.js";

export const TASK_ID = "W1-T990071";
export const FIXTURE_OWNER = "acme";

type FixtureTaskType = "implement" | "manual";

export interface RunFixtureOptions {
  taskType?: FixtureTaskType;
  repo?: string;
  files?: string[];
  baseTool?: string;
  installRoot?: string;
  beforeReport?: (cwd: string) => void;
}

export function planFor(proof: string, { taskType = "implement", repo = "remudero", files = ["README.md"] }: RunFixtureOptions = {}): string {
  return [
    `- id: ${TASK_ID}`,
    "  title: a refused pr open names its branch",
    `  repo: ${repo}`,
    `  type: ${taskType}`,
    "  verify: auto",
    "  risk: medium",
    `  files: ${JSON.stringify(files)}`,
    "  origin: test",
    "  status: queued",
    "  acceptance:",
    "    - claim: the readme carries the mark",
    `      proof: "${proof}"`,
    "",
  ].join("\n");
}

export const OFFLINE_GITHUB: GitHub = {
  prByRef: () => null,
  findMergedByTrailer: () => null,
  headRefName: () => undefined,
  prBody: () => undefined,
};

export const holdingContainmentExec = (token: string): Promise<ProbeExecResult> =>
  Promise.resolve({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 });

export const cleanIsolationExec = (): Promise<IsolationProbeExecResult> =>
  Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 });

export function workerResult(over: Partial<WorkerResult>): WorkerResult {
  return {
    sessionId: "test-session",
    costUsd: 0.02,
    numTurns: 1,
    text: "",
    blocks: [],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    permissionDenials: [],
    childEnvKeys: [],
    model: "test",
    effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {},
    compactionEvents: [],
    qualitySuspect: false,
    ...over,
  };
}

/** A bare origin seeded with the plan, and the clone runTask works from. */
export function buildRun(proof: string, options: RunFixtureOptions = {}): { root: string; planPath: string; config: Config; origin: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refused-open-root-`));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, planFor(proof, options));
  const origin = gitRepo({ bare: true, kind: "refused-open-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "refused-open-seed" });
  writeFileSync(join(seed.dir, "README.md"), "seed\n");
  if (options.baseTool) {
    mkdirSync(dirname(join(seed.dir, options.baseTool)), { recursive: true });
    writeFileSync(join(seed.dir, options.baseTool), "// Seeded main tool\n");
  }
  mkdirSync(join(seed.dir, "plan"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), planFor(proof, options));
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"), { recursive: true });
  const repoDir = join(root, "repos", options.repo ?? "remudero");
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "fixture@remudero.invalid"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "remudero test fixture"]);
  return {
    root,
    planPath,
    origin: origin.dir,
    config: { claudeBin: "/bin/true", root, installRoot: options.installRoot ?? process.cwd() },
    cleanup: () => {
      origin.cleanup();
      seed.cleanup();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function readLedger(root: string): Array<Record<string, unknown>> {
  return readFileSync(join(root, "state", "ledger.ndjson"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
