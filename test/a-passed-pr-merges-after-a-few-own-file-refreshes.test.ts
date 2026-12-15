// #22226 changed src/lib/sweep.ts, which main changes several times a day. Each time main changed it
// again, the passed PR had main merged in, and its ~45 min ci-gate and its review ran over; it took 6
// main-merges, twice with main changing sweep.ts 7 min after green, and every other PR on that file
// queued behind it. Past OWN_FILES_REFRESH_BOUND own-file refreshes a passed PR merges on the checks of
// its last refresh; a baseline change, a conflict or an unread file list still refreshes it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { attemptArm, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { OWN_FILES_REFRESH_BOUND, ownFilesRefreshCounts } from "#src/lib/plan-pr-merge-safety.js";
import { DEFAULT_SWEEP_POLICY, openPrsBehindMain, type OpenPrView, type SweepPolicy } from "#test/helpers/sweep-test.js";

const PR = "https://github.com/craigoley/remudero/pull/22226";
const HEAD = "5e3f00a1c5e3f00a1c5e3f00a1c5e3f00a1c5e3f";
const CLEAN = "Pull request is in clean status";
const OWN = ["src/lib/sweep.ts", "test/a-light-pass-refill.test.ts"];
const POLICY: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, reviewWaitingBranchRefreshEnabled: true, reviewWaitingBranchRefreshThreshold: 10 };

/** `n` earlier own-file refreshes of the PR: preflight updates and sweep refreshes alternating. */
function refreshes(n: number): Array<Record<string, unknown>> {
  return Array.from({ length: n }, (_, i) => i % 2 === 0
    ? { step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "overlap", pr_url: PR, prior_head_sha: `old${i}` }
    : { step: "sweep.update_branch.updated", update_reason: "ready-overlap", own_files_overlap: true, pr_url: PR, pr_number: 22226, head_sha: `old${i}` });
}

function arm(ledger: Array<Record<string, unknown>>, mainFiles: string[]) {
  const calls: string[] = [];
  const said: string[] = [];
  const deps = {
    headSha: () => HEAD,
    ledgerLines: () => ledger,
    armAuto: () => {
      calls.push("armAuto");
      throw Object.assign(new Error("boom"), { stderr: CLEAN });
    },
    mergeDirect: () => void calls.push("mergeDirect"),
    disableAuto: () => {},
    isMerged: () => false,
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 2, mergeableState: "clean" }),
    updateBranch: () => {
      calls.push("updateBranch");
      return { ok: true };
    },
    readPlanTouch: () => "untouched",
    readOwnFiles: () => ({ prFiles: OWN, mainFiles: { files: mainFiles, truncated: false } }),
    say: (text: string) => void said.push(text),
  } as unknown as ArmDeps;
  return { result: attemptArm(PR, deps, HEAD), calls, said };
}

test("own-file refreshes are counted once per replaced head, from both refresh writers", () => {
  const lines = [
    ...refreshes(3),
    { step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "overlap", pr_url: PR, prior_head_sha: "old0" },
    { step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "baseline", pr_url: PR, prior_head_sha: "base1" },
    { step: "sweep.update_branch.updated", update_reason: "distance-baseline", pr_url: PR, head_sha: "base2" },
    // A baseline-only ready refresh keeps the ready-overlap reason but carries no own_files_overlap.
    { step: "sweep.update_branch.updated", update_reason: "ready-overlap", matching_base_files: ["package-lock.json"], pr_url: PR, head_sha: "base5" },
    { step: "sweep.update_branch.conflict", update_reason: "ready-overlap", pr_url: PR, head_sha: "conflict3" },
    { step: "automerge.direct_merge_updated", reason: "plan_pr_behind", pr_url: PR, prior_head_sha: "plan4" },
  ];
  assert.equal(ownFilesRefreshCounts(lines).get(PR), 3);
});

test("a passed PR below the bound is still refreshed when main changed its own file", () => {
  const { calls } = arm(refreshes(OWN_FILES_REFRESH_BOUND - 1), ["src/lib/sweep.ts"]);
  assert.ok(calls.includes("updateBranch"));
  assert.ok(!calls.includes("mergeDirect"));
  // Baseline-only ready refreshes beside them do not bring it to the bound.
  const baselineOnly = { step: "sweep.update_branch.updated", update_reason: "ready-overlap", pr_url: PR, head_sha: "lock9" };
  const mixed = arm([...refreshes(OWN_FILES_REFRESH_BOUND - 1), baselineOnly], ["src/lib/sweep.ts"]);
  assert.ok(mixed.calls.includes("updateBranch"));
  assert.ok(!mixed.calls.includes("mergeDirect"));
});

test("a passed PR past the bound merges as-is past main's change to its own file", () => {
  const { calls, said, result } = arm(refreshes(OWN_FILES_REFRESH_BOUND), ["src/lib/sweep.ts"]);
  assert.ok(!calls.includes("updateBranch"), `past the bound the own file must not refresh it: ${JSON.stringify(result)}`);
  assert.ok(calls.includes("mergeDirect"), `the passed PR lands: ${JSON.stringify(result)}`);
  assert.ok(said.some((s) => s.startsWith("automerge.own_files_refresh_bound_reached")));
  assert.deepEqual(result.directMergePreflight?.ownFilesRefreshBound, { refreshes: OWN_FILES_REFRESH_BOUND, files: ["src/lib/sweep.ts"] });
});

test("a passed PR past the bound is still refreshed for a baseline change main made beside its own file", () => {
  const { calls } = arm(refreshes(OWN_FILES_REFRESH_BOUND), ["src/lib/sweep.ts", "scripts/write-only-ledger-step-baseline.json"]);
  assert.ok(calls.includes("updateBranch"));
  assert.ok(!calls.includes("mergeDirect"));
});

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 22226, prUrl: PR, taskId: "W1-T22226", reviewState: "success", checksState: "green", unmetCriteria: [],
    priorStrikes: 0, lastActivityAt: "2026-12-14T20:00:00.000Z", headSha: HEAD, autoMergeArmed: true, mergeState: "clean",
    changedFiles: OWN, ...over,
  };
}
const behind = new Map([[22226, 2]]);
const sweepTs = new Map([[22226, { files: ["src/lib/sweep.ts"], truncated: false }]]);
const ready = (n: number) => ({ ownFilesRefreshes: ownFilesRefreshCounts(refreshes(n)) });

test("the sweep's ready refresh stands down for a passed PR past the bound", () => {
  const below = openPrsBehindMain([view()], behind, POLICY, new Set(), sweepTs, ready(OWN_FILES_REFRESH_BOUND - 1))[0];
  assert.equal(below?.updateReason, "ready-overlap");
  assert.equal(below?.ownFilesOverlap, true, "an own-file ready refresh is marked as one");
  assert.deepEqual(openPrsBehindMain([view()], behind, POLICY, new Set(), sweepTs, ready(OWN_FILES_REFRESH_BOUND)), []);
  const baseline = new Map([[22226, { files: ["src/lib/sweep.ts", "package.json"], truncated: false }]]);
  const past = openPrsBehindMain([view()], behind, POLICY, new Set(), baseline, ready(OWN_FILES_REFRESH_BOUND))[0];
  assert.equal(past?.updateReason, "ready-overlap");
  assert.equal(past?.ownFilesOverlap, undefined, "a baseline-only ready refresh is not an own-file one");
});

test("the distance refresh stands down for a passed PR past the bound, not for one still in review", () => {
  const far = new Map([[22226, 12]]);
  assert.deepEqual(openPrsBehindMain([view()], far, POLICY, new Set(), sweepTs, ready(OWN_FILES_REFRESH_BOUND)), []);
  assert.equal(openPrsBehindMain([view({ reviewState: "pending" })], far, POLICY, new Set(), sweepTs, ready(OWN_FILES_REFRESH_BOUND))[0]?.updateReason,
    "distance-overlap");
});
