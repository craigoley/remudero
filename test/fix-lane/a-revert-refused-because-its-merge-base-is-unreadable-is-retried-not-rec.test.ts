/**
 * W1-T19293 — a revert whose merge base git could not read was recorded as refused, and a recorded refusal is final. One
 * passing git failure then left main red until a person acted. Such a refusal is now tried again, a bounded number of times.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import {
  buildMainHealthRung,
  MAIN_REPAIR_REVERT_UNREADABLE_LIMIT,
  type MainRepairRevertOutcome,
  type MainRepairRevertRequest,
} from "#src/lib/main-health-rung.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { worktreesDir } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { openMainRepairRevertPr, revertMergeBaseOf } from "#test/helpers/run-task-test.js";

const HEAD = "a52dd276".padEnd(40, "0");
const RED = "769d8053".padEnd(40, "0");
const GREEN = "5e1f0a00".padEnd(40, "0");
const FIX_PR = "https://github.com/o/r/pull/1";
const REVERT_PR = "https://github.com/o/r/pull/2";
const UNREADABLE: MainRepairRevertOutcome = { refused: "the merge base could not be read", retryable: true };
const ORDINARY: MainRepairRevertOutcome = { refused: "git revert did not apply cleanly", conflictPaths: ["census.txt"] };

/** A real origin and clone whose main ends in the merge to revert, and the production opener over them. */
function revertFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19293-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = gitRepo({ bare: true, kind: "t19293-origin", scope: t });
  const clone = gitRepo({ seedCommit: false, kind: "t19293-clone", scope: t });
  const repoDir = join(root, "repos", "fixture-repo");
  mkdirSync(join(root, "repos"), { recursive: true });
  renameSync(clone.dir, repoDir);
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  const git = (...args: string[]): string => execFileSync("git", ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "-C", repoDir, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
  git("config", "user.name", name);
  git("config", "user.email", email);
  git("remote", "add", "origin", origin.dir);
  for (const [text, message] of [["recorded 33/53\n", "green"], ["recorded 32/52\n", "the offending merge"]] as const) {
    writeFileSync(join(repoDir, "census.txt"), text);
    git("add", "census.txt");
    git("commit", "--quiet", "-m", message);
  }
  git("push", "--quiet", "origin", "main");
  git("fetch", "--quiet", "origin");
  const offendingSha = git("rev-parse", "HEAD");
  const config = { root } as Config;
  const prs: string[][] = [];
  const request: MainRepairRevertRequest = { branch: "main", headSha: offendingSha, offendingSha, failingChecks: ["ci"], whyFixInsufficient: "no progress" };
  return {
    prs,
    repoDir,
    branchesOnOrigin: () => origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n").filter(Boolean),
    worktrees: () => [git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, readdirSync(worktreesDir(config))] as const,
    open: (readMergeBase?: Parameters<typeof openMainRepairRevertPr>[9], grade?: Parameters<typeof openMainRepairRevertPr>[8]) =>
      withLiveWritesAllowed(() => openMainRepairRevertPr("o", "fixture-repo", config, request, join(root, "ledger.ndjson"), "R",
        ((args: string[]) => { prs.push(args); return { html_url: REVERT_PR }; }) as GhApiFetcher, [], grade ?? (() => undefined), readMergeBase)),
  };
}

/** A red main whose fix PR closed unmerged, so every pass is at its revert step. */
function redMain(t: TestContext, ledgerPath: string, revert: () => MainRepairRevertOutcome) {
  const reverts: MainRepairRevertRequest[] = [];
  let clock = Date.parse("2026-12-27T12:00:00Z");
  const run = (id: number, head_sha: string, conclusion: string) => ({ id, name: "ci", head_sha, status: "completed", conclusion });
  const conclusions: Record<string, string> = { 1: "success", 2: "failure", 3: "failure" };
  const fetch = ((args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path === "repos/o/r") return { default_branch: "main" };
    if (path === "repos/o/r/commits/main") return { sha: HEAD };
    if (path === `repos/o/r/commits/${RED}`) return { parents: [{ sha: GREEN }], files: [] };
    if (path.includes("/check-runs?")) return { check_runs: [{ name: "ci", status: "completed", conclusion: "failure" }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/actions/runs?")) return { workflow_runs: [run(3, HEAD, "failure"), run(2, RED, "failure"), run(1, GREEN, "success")] };
    const jobsOf = /actions\/runs\/(\d+)\/jobs\?/.exec(path)?.[1];
    if (jobsOf) return { jobs: [{ id: Number(jobsOf) * 100, name: "ci", status: "completed", conclusion: conclusions[jobsOf] }] };
    throw new Error(`unrouted: ${args.join(" ")}`);
  }) as GhApiFetcher;
  const rung = buildMainHealthRung("o", "r", {
    fetch,
    issues: { create: () => "https://github.com/o/r/issues/9", listOpen: () => [], closeWithComment: () => {} },
    ledgerPath,
    runId: "DAEMON-T19293",
    log: () => {},
    now: () => clock,
    readRequiredChecks: () => ["ci"],
    readCiFailures: () => [{ name: "ci", conclusion: "FAILURE", logTail: "not ok 7 - a census" }],
    mergeReader: { prMerge: () => undefined, mergeBase: () => GREEN, prsMergedBetween: () => [] },
    repair: {
      openFixPr: () => FIX_PR,
      openRevertPr: (request) => {
        reverts.push(request);
        return revert();
      },
      readPr: (url) => ({ state: url === FIX_PR ? "closed" : "open" }),
      closePr: () => {},
    },
  });
  return {
    reverts,
    observe: async () => {
      clock += 60_000;
      await rung();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const rowsOf = (ledgerPath: string, step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step); // ledger-read-intent: live
const unreadableRows = (ledgerPath: string) => rowsOf(ledgerPath, "main.repair.revert_unreadable");
const refusedRows = (ledgerPath: string) => rowsOf(ledgerPath, "main.repair.revert_refused");
const emptyLedger = (t: TestContext): string => writeLedger([], { scope: t }).path;

test("W1-T19293 criterion 1: an unreadable merge base is refused as retryable", async (t) => {
  const fixture = revertFixture(t);
  const graded: string[] = [];
  const outcome = await fixture.open(() => undefined, (worktree) => { graded.push(worktree); return undefined; });
  assert.ok("refused" in outcome && outcome.retryable === true, JSON.stringify(outcome));
  assert.match(outcome.refused, /merge base .* could not be read/);
  assert.deepEqual([graded, fixture.prs, fixture.branchesOnOrigin()], [[], [], ["main"]], "nothing is graded, pushed or opened");
});

test("W1-T19293 criterion 1: the default reader names the merge base, and answers undefined when git cannot", async (t) => {
  const { repoDir } = revertFixture(t);
  assert.match((await revertMergeBaseOf(repoDir)) ?? "", /^[0-9a-f]{40}$/);
  execFileSync("git", ["-C", repoDir, "update-ref", "-d", "refs/remotes/origin/main"]);
  assert.equal(await revertMergeBaseOf(repoDir), undefined);
});

test("W1-T19293 criterion 2: a retryable revert refusal removes the worktree it cut", async (t) => {
  const fixture = revertFixture(t);
  const during: number[] = [];
  const outcome = await fixture.open(() => { during.push(fixture.worktrees()[0]!); return undefined; });
  assert.ok("refused" in outcome && outcome.retryable);
  assert.deepEqual([during, fixture.worktrees()], [[2], [1, []]], "the worktree existed at the read and is gone after the refusal");
});

test("W1-T19293 criterion 3: a retryable refusal is re-attempted on the next pass, not recorded as refused", async (t) => {
  const ledgerPath = emptyLedger(t);
  const answers = [UNREADABLE, { prUrl: REVERT_PR }];
  const main = redMain(t, ledgerPath, () => answers.shift()!);
  await main.observe();
  await main.observe();
  assert.equal(main.reverts.length, 1);
  assert.deepEqual(unreadableRows(ledgerPath).map((row) => [row.offending_sha, row.attempt, row.limit]), [[RED, 1, MAIN_REPAIR_REVERT_UNREADABLE_LIMIT]]);
  assert.equal(refusedRows(ledgerPath).length, 0);

  await main.observe();
  assert.equal(main.reverts.length, 2, "the next pass tries again");
  assert.equal(rowsOf(ledgerPath, "main.repair.revert_opened")[0]?.pr_url, REVERT_PR);
});

test("W1-T19293 criterion 4: the third unreadable attempt is recorded as the sticky refusal", async (t) => {
  const ledgerPath = emptyLedger(t);
  const main = redMain(t, ledgerPath, () => UNREADABLE);
  for (let pass = 0; pass < 6; pass += 1) await main.observe();
  assert.equal(MAIN_REPAIR_REVERT_UNREADABLE_LIMIT, 3);
  assert.equal(main.reverts.length, 3, "the limit ends the attempts");
  assert.deepEqual(unreadableRows(ledgerPath).map((row) => row.attempt), [1, 2]);
  assert.deepEqual(refusedRows(ledgerPath).map((row) => row.reason), ["the merge base could not be read (attempt 3 of 3)"]);
});

test("W1-T19293 criterion 5: the unreadable-attempt count survives a restart", async (t) => {
  const ledgerPath = emptyLedger(t);
  const first = redMain(t, ledgerPath, () => UNREADABLE);
  for (let pass = 0; pass < 3; pass += 1) await first.observe();
  assert.equal(first.reverts.length, 2);

  const restarted = redMain(t, ledgerPath, () => UNREADABLE);
  for (let pass = 0; pass < 3; pass += 1) await restarted.observe();
  assert.equal(restarted.reverts.length, 1, "the restarted daemon has one attempt left, not three");
  assert.equal(refusedRows(ledgerPath).length, 1);
});

test("W1-T19293 criterion 6: an ordinary refusal is still recorded and never retried across a restart", async (t) => {
  const ledgerPath = emptyLedger(t);
  const main = redMain(t, ledgerPath, () => ORDINARY);
  for (let pass = 0; pass < 4; pass += 1) await main.observe();
  const restarted = redMain(t, ledgerPath, () => ORDINARY);
  await restarted.observe();
  assert.deepEqual([main.reverts.length, restarted.reverts.length], [1, 0]);
  assert.deepEqual(refusedRows(ledgerPath).map((row) => [row.reason, row.conflict_paths]), [["git revert did not apply cleanly", ["census.txt"]]]);
  assert.equal(unreadableRows(ledgerPath).length, 0);
});

test("W1-T19293 criterion 7: a revert on a readable merge base still opens its PR", async (t) => {
  const fixture = revertFixture(t);
  assert.deepEqual(await fixture.open(), { prUrl: REVERT_PR });
  assert.equal(fixture.prs.length, 1);
  assert.equal(fixture.branchesOnOrigin().filter((branch) => branch.startsWith("run-main-repair-revert-")).length, 1);
});

test("W1-T19293 criterion 8: a readable merge base never yields a retryable refusal", async (t) => {
  const fixture = revertFixture(t);
  assert.deepEqual(await fixture.open(undefined, () => async () => "stale"), { refused: "no-discriminating-proof" });
});
