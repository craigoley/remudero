// W1-T15506 (2026-12-01): #21398 (W1-T15471) was stacked on #21397 (W1-T15462). #21398's own review passed and it
// squash-merged at 13:16Z; the squash carried #21397's earlier commits into main although #21397's review had FAILED.
// Before an arm or a direct merge, a head carrying another open PR's commits that are not on main, where that PR has
// no passing review at its head, is refused, recorded, and named as the blocker's cause.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { attemptArmAsync, readSharedCommitsAsync } from "#src/lib/arm-auto-merge.js";
import type { Config } from "#src/lib/config.js";
import { runStepsAsync } from "#src/lib/git-push.js";
import { planSafetyGitAsync } from "#src/lib/plan-pr-merge-safety.js";
import {
  SHARED_COMMITS_MAIN_REF, SHARED_COMMITS_REFUSED_STEP, sharedCommitsGuardSteps, sharedUnpassedCommitsSteps, type OpenHead,
} from "#src/lib/shared-commits-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runSweep, sweepOpenHeads, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const url = (n: number) => `https://github.com/acme/remudero/pull/${n}`;

/** A bare origin holding main and three PR heads, and the clone the guard reads at <root>/repos/remudero:
 *  #1 (parent) one commit off main, #2 (child) stacked on #1, #3 (solo) one commit off main. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15506-`));
  const origin = gitRepo({ bare: true, kind: "w1-t15506-origin" });
  const work = gitRepo({ kind: "w1-t15506-work" });
  const commit = (msg: string) => { work.git("commit", "--quiet", "--allow-empty", "-m", msg); return work.git("rev-parse", "HEAD"); };
  work.git("checkout", "--quiet", "-b", "parent");
  const p1 = commit("parent: W1-T15462");
  work.git("checkout", "--quiet", "-b", "child");
  const c1 = commit("child: W1-T15471");
  work.git("checkout", "--quiet", "-b", "solo", "main");
  const s1 = commit("solo");
  work.git("-c", "push.negotiate=false", "push", "--quiet", origin.dir, "main:refs/heads/main", "parent:refs/pull/1/head", "child:refs/pull/2/head", "solo:refs/pull/3/head");
  mkdirSync(join(root, "repos"), { recursive: true });
  execFileSync("git", ["clone", "--quiet", origin.dir, join(root, "repos", "remudero")]);
  const config = (() => ({ root })) as unknown as () => Config;
  const heads = (parentPassed = false): OpenHead[] => [
    { prNumber: 1, headSha: p1, reviewPassed: parentPassed },
    { prNumber: 2, headSha: c1, reviewPassed: true },
    { prNumber: 3, headSha: s1, reviewPassed: false },
  ];
  /** Main takes the parent's commits as they are (a fast-forward), so they are on main. */
  const landParentOnMain = () => work.git("-c", "push.negotiate=false", "push", "--quiet", origin.dir, "parent:refs/heads/main");
  return { root, config, heads, p1, c1, s1, landParentOnMain, ledger: join(root, "state", "ledger.ndjson") };
}

function armDeps(sharedCommits: (prUrl: string) => ReturnType<typeof readSharedCommitsAsync>) {
  const writes: string[] = [];
  const said: string[] = [];
  return {
    writes, said,
    deps: {
      armAuto: async (prUrl: string) => { writes.push(`arm ${prUrl}`); throw new Error("Pull request is in clean status"); },
      mergeDirect: async (prUrl: string) => { writes.push(`merge ${prUrl}`); },
      isMerged: async () => false,
      say: (msg: string) => { said.push(msg); },
      sharedCommits,
    },
  };
}

test("W1-T15506 criterion 1: a head carrying an open PR's commits with no passing review is refused before any arm or merge write", async () => {
  const f = fixture();
  const refused = armDeps((prUrl) => readSharedCommitsAsync(prUrl, f.config, f.heads(false), () => {}));
  const result = await attemptArmAsync(url(2), refused.deps, f.c1);
  assert.equal(result.outcome, "stack-parent-refused");
  assert.deepEqual(refused.writes, [], "neither the arm nor the clean-status direct merge was written");
  assert.match(String(result.error), new RegExp(`#1 \\(head ${f.p1.slice(0, 7)}: ${f.p1.slice(0, 7)}\\)`));
  assert.match(refused.said.join("\n"), /automerge\.shared_commits_refused \(W1-T15506\)/);
  // The same stack whose parent passed its review at its head arms (and here direct-merges on the clean status).
  const passed = armDeps((prUrl) => readSharedCommitsAsync(prUrl, f.config, f.heads(true), () => {}));
  assert.equal((await attemptArmAsync(url(2), passed.deps, f.c1)).outcome, "direct-merged");
  assert.deepEqual(passed.writes, [`arm ${url(2)}`, `merge ${url(2)}`]);
});

test("W1-T15506 criterion 2: the refusal writes one ledger row naming both PRs and the shared commits", async () => {
  const f = fixture();
  // No recorder handed in: the guard's own default writes the row to the host ledger.
  await attemptArmAsync(url(2), armDeps((prUrl) => readSharedCommitsAsync(prUrl, f.config, f.heads(false))).deps, f.c1);
  const rows = readLedgerLines(f.ledger).filter((row) => row.step === SHARED_COMMITS_REFUSED_STEP);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.pr_number, 2);
  assert.equal(rows[0]?.head_sha, f.c1);
  assert.equal(rows[0]?.outcome, "blocked");
  assert.deepEqual(rows[0]?.parent_pr_numbers, [1]);
  assert.deepEqual(rows[0]?.shared_commits, [f.p1], "the parent's commit, never the child's own");
  assert.deepEqual(rows[0]?.parents, [{ pr_number: 1, head_sha: f.p1, shared_commits: [f.p1] }]);
  // An arm outside the sweep reads the open list and the parent's review itself: one list, one status read.
  const reads: string[] = [];
  const rest = (args: string[]) => {
    reads.push(args[1]!);
    if (args[1]!.includes("/pulls?")) return [1, 2, 3].map((n) => ({ number: n, head: { sha: [f.p1, f.c1, f.s1][n - 1] } }));
    return { statuses: [{ context: "remudero-review", state: "failure" }] };
  };
  const recorded: Array<Record<string, unknown>> = [];
  const git = planSafetyGitAsync(join(f.root, "repos", "remudero"));
  const check = await runStepsAsync(sharedCommitsGuardSteps(url(2), { rest, git, record: (row) => recorded.push(row) }));
  assert.equal(check.state, "blocked");
  assert.deepEqual(reads, ["repos/acme/remudero/pulls?state=open&per_page=100", `repos/acme/remudero/commits/${f.p1}/status`]);
  assert.deepEqual(recorded.map((row) => row.parent_pr_numbers), [[1]]);
});

test("W1-T15506 criterion 3: the sweep's refused arm sets a blocker that names the parent PR, and its stall names it", async () => {
  const f = fixture();
  const at = Date.UTC(2026, 11, 1, 14, 0);
  const view = (n: number, sha: string, over: Partial<OpenPrView> = {}): OpenPrView => ({
    prNumber: n, prUrl: url(n), headSha: sha, headRefName: `run-unfiled-179613${n}000000`, checksState: "green",
    reviewState: "success", autoMergeArmed: false, priorStrikes: 0, unmetCriteria: [],
    lastActivityAt: new Date(at - 5 * 60_000).toISOString(), ...over,
  });
  const ledger = writeLedger([{ ts: new Date(at - 40 * 60_000).toISOString(), run_id: "old", task_id: "unfiled", step: "sweep.disposed",
    pr_number: 2, head_sha: f.c1, disposition: "mergeable", acted: false, blocker: "awaiting-arm",
    blocker_since: new Date(at - 40 * 60_000).toISOString() },
  // The child's own review passed at its head, as #21398's did: only its own task's criteria were judged.
  { ts: new Date(at - 30 * 60_000).toISOString(), run_id: "review", task_id: "PR-2", step: "review.posted", pr_url: url(2),
    head_sha: f.c1, state: "success", capped: false }]);
  const seen: Array<readonly OpenPrView[] | undefined> = [];
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "w1-t15506", now: () => at,
    arm: async (pr, _mode, openPrs) => {
      seen.push(openPrs);
      return attemptArmAsync(pr.prUrl, armDeps((prUrl) =>
        readSharedCommitsAsync(prUrl, f.config, sweepOpenHeads(openPrs ?? []), () => {})).deps, pr.headSha);
    },
    close: () => {}, dispatchFix: () => {}, postReview: () => {}, escalate: () => {},
  };
  const child = view(2, f.c1);
  await runSweep([child, view(1, f.p1, { reviewState: "failure" })], deps);
  assert.ok(seen.length > 0 && seen.every((list) => list?.some((pr) => pr.prNumber === 1)), "the arm read the pass's own open list");
  const rowsOf = (step: string) => readLedgerLines(ledger.path).filter((row) => row.step === step && row.pr_number === 2);
  const disposed = rowsOf("sweep.disposed").at(-1);
  assert.equal(disposed?.blocker, "awaiting-arm");
  assert.equal(disposed?.arm_outcome, "stack-parent-refused");
  assert.match(String(disposed?.blocker_cause), new RegExp(`open #1 \\(head ${f.p1.slice(0, 7)}`));
  assert.match(String(disposed?.shared_commits_hold), /^shared commits:/);
  const stuck = rowsOf("pr.stuck");
  assert.equal(stuck.length, 1, "the aged blocker takes the stage stall");
  assert.match(String(stuck[0]?.diagnosis), /open #1 \(head/);
});

test("W1-T15506 criterion 4: once the parent merges, or its commits are on main, the child arms normally", async () => {
  const f = fixture();
  // The parent squash-merged: it is no longer an open PR, though its original commit stays off main.
  const merged = armDeps((prUrl) => readSharedCommitsAsync(prUrl, f.config, f.heads(false).filter((h) => h.prNumber !== 1), () => {}));
  assert.equal((await attemptArmAsync(url(2), merged.deps, f.c1)).outcome, "direct-merged");
  // The parent is still open and unreviewed, but main now holds its commits: nothing is shared off main.
  f.landParentOnMain();
  const rows: unknown[] = [];
  const onMain = armDeps((prUrl) => readSharedCommitsAsync(prUrl, f.config, f.heads(false), (row) => rows.push(row)));
  assert.equal((await attemptArmAsync(url(2), onMain.deps, f.c1)).outcome, "direct-merged");
  assert.deepEqual(rows, []);
});

test("W1-T15506 criterion 5: a PR with no shared commits is untouched", async () => {
  const f = fixture();
  const rows: unknown[] = [];
  const solo = armDeps((prUrl) => readSharedCommitsAsync(prUrl, f.config, f.heads(false), (row) => rows.push(row)));
  const result = await attemptArmAsync(url(3), solo.deps, f.s1);
  assert.equal(result.outcome, "direct-merged");
  assert.deepEqual(solo.writes, [`arm ${url(3)}`, `merge ${url(3)}`]);
  assert.deepEqual(rows, [], "no refusal row");
  assert.equal(solo.said.some((line) => line.includes("shared_commits")), false);
  // With every other open head already reviewed, git is not even asked.
  const noGit = () => { throw new Error("git must not run"); };
  const check = await runStepsAsync(sharedUnpassedCommitsSteps({ prNumber: 3, headSha: f.s1 },
    [{ prNumber: 1, headSha: f.p1, reviewPassed: true }], noGit, SHARED_COMMITS_MAIN_REF, () => false));
  assert.deepEqual(check, { state: "clear", parents: [] });
});

test("W1-T15506: every read that fails while an unpassed open PR is in view refuses, and says why", async () => {
  const f = fixture();
  const git = planSafetyGitAsync(join(f.root, "repos", "remudero"));
  const guard = (prUrl: string, opts: Partial<Parameters<typeof sharedCommitsGuardSteps>[1]>) =>
    runStepsAsync(sharedCommitsGuardSteps(prUrl, { rest: () => { throw new Error("no rest"); }, git, record: () => {}, ...opts }));
  assert.match(String((await guard("not a url", {})).detail), /cannot resolve/);
  assert.match(String((await guard(url(2), {})).detail), /open-PR list unread \(no rest\)/);
  assert.match(String((await guard(url(2), { rest: () => ({}) })).detail), /was not an array/);
  assert.match(String((await guard(url(9), { openHeads: f.heads(false) })).detail), /#9 is not in the open-PR list/);
  // A head the clone cannot resolve: the comparison is unreadable, and the failed fetch of a missing PR ref is named.
  const ghost = [...f.heads(false), { prNumber: 7, headSha: "0".repeat(40), reviewPassed: false }];
  const unreadable = await guard(url(2), { openHeads: ghost });
  assert.equal(unreadable.state, "unreadable");
  assert.match(String(unreadable.detail), /could not list open #7's commits.*the fetch failed/);
  assert.match(String((await runStepsAsync(sharedUnpassedCommitsSteps({ prNumber: 2, headSha: "f".repeat(40) },
    f.heads(false), git, SHARED_COMMITS_MAIN_REF, () => false))).detail), /could not list this head's commits/);
  // An unread review at the parent's head is no passing review.
  const status = await guard(url(2), { openHeads: f.heads(false).map((h) => h.prNumber === 1 ? { ...h, reviewPassed: undefined } : h),
    rest: () => ({}) });
  assert.equal(status.state, "unreadable");
  assert.deepEqual(status.parents.map((p) => p.prNumber), [1]);
  assert.match(String(status.detail), /whose review at head .* could not be read \(no combined status/);
  // A recorder that throws loses only the row; the refusal stands.
  assert.equal((await guard(url(2), { openHeads: f.heads(false), record: () => { throw new Error("disk full"); } })).state, "blocked");
  // A reader that throws refuses the arm, and the same head as the child's own is shared whole.
  const thrown = armDeps(() => { throw new Error("boom"); });
  const result = await attemptArmAsync(url(2), thrown.deps, f.c1);
  assert.equal(result.outcome, "stack-parent-refused");
  assert.match(String(result.error), /the read threw: boom/);
  assert.deepEqual(thrown.writes, []);
  const twin = await runStepsAsync(sharedUnpassedCommitsSteps({ prNumber: 2, headSha: f.c1 },
    [{ prNumber: 5, headSha: f.c1 }], git, SHARED_COMMITS_MAIN_REF, () => false));
  assert.deepEqual(twin.parents.map((p) => p.sharedCommits), [[f.c1, f.p1]]);
});
