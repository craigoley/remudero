import assert from "node:assert/strict";
import { join } from "node:path";
import type { Config } from "#src/lib/config.js";
import * as sweep from "#src/lib/sweep.js";
import type { OpenPrView, RollupCheckEntry } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = { step: string } & Record<string, unknown>;
const RED: RollupCheckEntry[] = [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }];
export const REVIEW_FIX_CI_FAILURES = [{ name: "ci", logTail: "red at the head" }];

/** Run the production dispatcher with fixture reads and a branch-claim counter. */
export function reviewFixDispatchFixture(root: string, head: string, taskId: string, prUrl: string,
  reviewRunner = async (): Promise<number> => 0, headLookup?: () => unknown, over: Partial<sweep.BuildSweepEffectsDeps> = {}) {
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const rows: Row[] = [];
  const seen = { claimKeys: 0 };
  const branch = `run-${taskId}-1795800000000`;
  const task = { id: taskId, title: "repair", files: [], acceptance: [], verify: "auto", status: "queued", risk: "low" };
  const effects = sweep.buildSweepEffects({
    owner: "o", repo: "fixture", localRepoName: "remudero", repoRoot: REPO_ROOT, config: { root, claudeBin: "/bin/true" } as Config,
    ledgerPath, runId: "SWEEP-T15111", plan: { tasks: [task], byId: new Map([[task.id, task]]) }, policy: sweep.DEFAULT_SWEEP_POLICY,
    log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); },
    say: () => {}, reviewRunner, issuesImpl: { create: () => assert.fail("no issue") },
    stallNotice: () => {}, armImpl: () => "armed", armSessionPrsOverride: false, updateBranchImpl: async () => "updated",
    captureRepairFeedbackImpl: () => {}, ghRunImpl: () => {}, disarmImpl: () => undefined,
    readJsonImpl: async () => ({}), updatePrBodyImpl: async () => {},
    registeredWorktreeOwnerImpl: () => undefined,
    registeredOwnerRecovery: { capture: () => { throw new Error("no owner snapshot in this fixture"); }, remove: () => undefined },
    boundedWorktreeOwnerPathImpl: (path: string) => path,
    dispatchFixPreflightStandDownImpl: async () => undefined,
    fixBranchClaimKeyImpl: () => { seen.claimKeys++; return "t15111-claim"; },
    createFixRungWorktreeImpl: () => {},
    captureWorktreeSnapshotImpl: () => ({ headSha: head }),
    buildFixRungDispatchArgsImpl: () => ({}),
    openTaskIdsFromPlanImpl: () => new Set([task.id]), readPackageScriptsImpl: () => ({}), worktreeRemoveImpl: () => {},
    ghJsonImpl: (args: string[]) => args[0] === "pr" ? (headLookup ?? (() => ({ headRefName: branch, headRefOid: head, body: "", files: [] })))()
      : { state: "open", head: { sha: head }, mergeable_state: "clean" },
    restRollupForImpl: async () => RED,
    readRequiredContextsImpl: () => ["ci"],
    fetchCiFailuresImpl: () => REVIEW_FIX_CI_FAILURES,
    runFixRungImpl: async () => ({ outcome: "stood_down", strikes: 0, retriggers: 0 }),
    ...over,
  } as unknown as sweep.BuildSweepEffectsDeps);
  const pr = { prNumber: 15111, taskId, headSha: head, headRefName: branch, priorStrikes: 0, prUrl,
    checksState: "red", mergeState: "clean", reviewState: "pending", unmetCriteria: [] } as unknown as OpenPrView;
  return { rows, seen, effects, ledgerPath, pr, root };
}
