/**
 * W1-T18531: one implement run through `runTask` that stops where it would push its branch. No spawn is injected, so the run takes
 * the same path as one the daemon starts. A test calls it in its own process, or from a real run child (`runChildMain`).
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { PreopenGateOptions } from "#src/lib/preopen-gate.js";
import { runPreopenGate } from "#src/lib/preopen-gate.js";
import type { RunResult } from "#src/lib/run-result.js";
import { runTask } from "#test/helpers/run-task-test.js";

export const STOP_AT_PUSH = "the fixture stops the run before its branch is pushed";

export interface RunUntilPush {
  /** Holds `tasks.yaml`, `repos/` and `state/`, and gets the commit the gate judged in `gated-head`. */
  root: string;
  installRoot: string;
  claudeBin: string;
  /** Stands in for the pre-push checks; absent, the run asks its own. */
  runPushGate?: PreopenGateOptions["runPushGate"];
  /** Stands in for the light gate over the build's worktree; absent, it passes. */
  runGate?: PreopenGateOptions["runGate"];
}

export function runUntilPush(taskId: string, options: Record<string, unknown>, { root, installRoot, claudeBin, runPushGate, runGate = async () => ({ exitCode: 0 }) }: RunUntilPush): Promise<RunResult> {
  return runTask(taskId, {
    ...options,
    owner: "acme",
    config: { claudeBin, root, installRoot, workerProviders: { harnessCommitsImplement: true } },
    skipGitSync: true, planPath: join(root, "tasks.yaml"), handOffAtPrOpen: true,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "hosted-gate-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async (token) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    readHeadShaForProvenance: () => "c".repeat(40),
    coveragePrecheckPorts: { changedFiles: () => [] },
    implementPush: async () => { throw new Error(STOP_AT_PUSH); },
    preopenGateRunner: (path, deps) => {
      writeFileSync(join(root, "gated-head"), execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
      return runPreopenGate(path, { ...deps, runGate, ...(runPushGate ? { runPushGate } : {}) });
    },
  });
}
