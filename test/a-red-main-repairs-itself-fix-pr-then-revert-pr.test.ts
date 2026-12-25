/**
 * W1-T6403 — A RED MAIN REPAIRS ITSELF: A FIX PR FIRST, THEN A REVERT PR.
 *
 * 2026-10-08: #10092 (769d8053) merged at 12:14:49Z and turned main red — the wall-clock census
 * measured 32 files/52 sites against a recorded 33/53. Core logged `main.health.observed` red 12
 * times and repaired nothing; every open PR's CI failed the same census until a human merged #10102
 * at 12:54Z. These fixtures replay that red against the real rung: the first red merge is located
 * from main's push run history, ONE priority fix PR is opened for it, and if that PR stalls ONE
 * revert PR of the merge follows — through a fresh branch and a PR, never a push to main.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { parseAcceptanceBlock, parseWhitelistedProof } from "#src/lib/review.js";
import type { AsyncIssueGateway } from "../src/lib/escalate.js";
import type { Config } from "../src/lib/config.js";
import {
  buildMainHealthRung,
  MAIN_REPAIR_STALL_MS,
  type MainHealthRungDeps,
  type MainRepairFixRequest,
  type MainRepairLane,
  type MainRepairRevertOutcome,
  type MainRepairRevertRequest,
} from "../src/lib/main-health-rung.js";
import type { Mount } from "../src/lib/mounts.js";
import type { GhApiFetcher } from "../src/lib/open-prs-rest.js";
import { withLiveWritesAllowed } from "../src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";
import { readLedgerLines } from "../src/lib/status.js";
import type { WorkerResult } from "../src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "./helpers/git-repo.js";
import { identityGateVerdicts } from "./helpers/identity-gates.js";
import { writeLedger } from "./helpers/ledger-fixture.js";
import {
  dispatchMainRepairFixRun,
  mainRepairRevertTaskId,
  mainRepairTaskId,
  openMainRepairRevertPr,
  repairProofGraderFor,
  type AlertFixDispatchDeps,
} from "../src/run-task.js";

const OWNER = "craigoley";
const REPO = "remudero";
const HEAD = "a52dd276".padEnd(40, "0"); // main's red head, two merges after the red one
const RED_MERGE = "769d8053".padEnd(40, "0"); // #10092's merge — the first red push run
const GREEN = "5e1f0a00".padEnd(40, "0"); // main just before #10092, green
const NEXT_HEAD = "b6870e6a".padEnd(40, "0"); // a later red head of the same streak
const FIX_PR = `https://github.com/${OWNER}/${REPO}/pull/10102`;
const REVERT_PR = `https://github.com/${OWNER}/${REPO}/pull/10103`;
const CENSUS_TITLE = "a wall-clock bound declares itself";
const CENSUS_LOG = [
  "# Subtest: test/a-wall-clock-bound-declares-itself.test.ts",
  `not ok 7 - ${CENSUS_TITLE}`,
  "  error: 'measured 32 files/52 sites; recorded 33/53'",
  "  location: '/home/runner/work/remudero/test/a-wall-clock-bound-declares-itself.test.ts:88:3'",
].join("\n");

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface FakeLane extends MainRepairLane {
  fixes: MainRepairFixRequest[];
  reverts: MainRepairRevertRequest[];
}

function fakeLane(revert: () => MainRepairRevertOutcome = () => ({ prUrl: REVERT_PR })): FakeLane {
  const fixes: MainRepairFixRequest[] = [];
  const reverts: MainRepairRevertRequest[] = [];
  return {
    fixes,
    reverts,
    openFixPr: async (request) => {
      fixes.push(request);
      return FIX_PR;
    },
    openRevertPr: async (request) => {
      reverts.push(request);
      return revert();
    },
  };
}

/** Main's state as GitHub would answer it: its head, the head's `ci` verdict, and the repair PRs. */
interface World {
  head: string;
  ci: "failure" | "success";
  prs: Map<string, { state: "open" | "closed"; merged: boolean; head: string; mergeCommit?: string }>;
  mutations: string[][];
  /** GitHub's read of the offending commit fails, so its diff stat cannot be named. */
  commitUnreadable?: boolean;
}

function world(): World {
  return {
    head: HEAD,
    ci: "failure",
    prs: new Map([
      ["10102", { state: "open", merged: false, head: "f1x0".padEnd(40, "0") }],
      ["10103", { state: "open", merged: false, head: "7e7e".padEnd(40, "0") }],
    ]),
    mutations: [],
  };
}

function rig(w: World, lane: MainRepairLane | undefined, ledgerPath: string, overrides: Partial<MainHealthRungDeps> = {}) {
  let clock = Date.parse("2026-10-08T12:20:00Z");
  const fetch = ((args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (args.includes("--method")) {
      w.mutations.push(args);
      const pr = /pulls\/(\d+)$/.exec(path)?.[1];
      if (pr && args.includes("state=closed")) w.prs.get(pr)!.state = "closed";
      return {};
    }
    if (path === `repos/${OWNER}/${REPO}`) return { default_branch: "main" };
    if (path === `repos/${OWNER}/${REPO}/commits/main`) return { sha: w.head };
    if (path === `repos/${OWNER}/${REPO}/commits/${w.head}/check-runs?per_page=100`) {
      return { check_runs: [{ name: "ci", status: "completed", conclusion: w.ci }] };
    }
    if (path === `repos/${OWNER}/${REPO}/commits/${w.head}/status`) return { statuses: [] };
    if (path.startsWith(`repos/${OWNER}/${REPO}/actions/runs?`)) {
      return {
        workflow_runs: [
          { id: 3, name: "ci", head_sha: w.head, status: "completed", conclusion: w.ci },
          {
            id: 2,
            name: "ci",
            head_sha: RED_MERGE,
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/craigoley/remudero/actions/runs/2",
            pull_requests: [{ number: 10092, html_url: "https://github.com/craigoley/remudero/pull/10092" }],
          },
          { id: 1, name: "ci", head_sha: GREEN, status: "completed", conclusion: "success" },
        ],
      };
    }
    if (path === `repos/${OWNER}/${REPO}/commits/${RED_MERGE}`) {
      if (w.commitUnreadable) throw new Error("HTTP 502");
      return {
        parents: [{ sha: GREEN }],
        files: [{ filename: "test/a-wall-clock-bound-declares-itself.test.ts", additions: 1, deletions: 1 }],
      };
    }
    // A revert needs a PROVEN culprit: the red merge's own run is red and its first parent's is green.
    const runJobs = /^repos\/craigoley\/remudero\/actions\/runs\/(\d+)\/jobs\?per_page=100$/.exec(path)?.[1];
    if (runJobs) {
      const conclusion = runJobs === "1" ? "success" : runJobs === "2" ? "failure" : w.ci;
      return { jobs: [{ id: Number(runJobs) * 100, name: "ci", status: "completed", conclusion }] };
    }
    const pull = /^repos\/craigoley\/remudero\/pulls\/(\d+)$/.exec(path)?.[1];
    if (pull && w.prs.has(pull)) {
      const pr = w.prs.get(pull)!;
      return { state: pr.state, merged: pr.merged, head: { sha: pr.head }, ...(pr.mergeCommit ? { merge_commit_sha: pr.mergeCommit } : {}) };
    }
    throw new Error(`unrouted gh api call: ${args.join(" ")}`);
  }) as GhApiFetcher;
  const created: Array<{ title: string; body: string }> = [];
  const issues: AsyncIssueGateway = {
    create: async (title, body) => {
      created.push({ title, body });
      return `https://github.com/${OWNER}/${REPO}/issues/${10200 + created.length}`;
    },
    listOpen: async () => [],
    comment: async () => {},
    closeWithComment: async () => {},
  };
  const rung = buildMainHealthRung(OWNER, REPO, {
    fetch,
    issues,
    ledgerPath,
    runId: "DAEMON-T6403",
    log: () => {},
    now: () => clock,
    readRequiredChecks: () => ["ci"],
    readCiFailures: () => [{ name: "ci", conclusion: "FAILURE", logTail: CENSUS_LOG }],
    mergeReader: { prMerge: () => undefined, mergeBase: () => GREEN, prsMergedBetween: () => [] },
    ...(lane ? { repair: lane } : {}),
    ...overrides,
  });
  return {
    created,
    observe: async (advanceMs = 60_000) => {
      clock += advanceMs;
      await rung();
      await flush();
    },
  };
}

const rowsOf = (ledgerPath: string, step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step); // ledger-read-intent: live

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t6403-`));
}

test("W1-T6403: a located red merge opens one fix PR with its failing check and offending merge", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    const lane = fakeLane();
    const daemon = rig(w, lane, ledgerPath);
    await daemon.observe();

    assert.equal(lane.fixes.length, 1, "one priority fix PR is opened for the located red");
    const [fix] = lane.fixes;
    assert.equal(fix!.offendingSha, RED_MERGE, "the offending merge is the first red push run after a green one");
    assert.equal(fix!.offendingPr, 10092);
    assert.equal(fix!.headSha, HEAD);
    assert.equal(fix!.branch, "main");
    assert.deepEqual(fix!.failingChecks, ["ci"], "the failing check rides the fix request");
    assert.deepEqual(fix!.failingTestTitles, [CENSUS_TITLE]);
    assert.deepEqual(fix!.testFiles, ["test/a-wall-clock-bound-declares-itself.test.ts"]);
    assert.match(fix!.logExcerpt, /measured 32 files\/52 sites; recorded 33\/53/);
    assert.equal(fix!.diffStat, " test/a-wall-clock-bound-declares-itself.test.ts | +1 -1", "the offending merge's diff stat");
    assert.equal(daemon.created.length, 0, "a red the lane repairs raises no MAIN-HEALTH escalation");

    const [located] = rowsOf(ledgerPath, "main.repair.located");
    assert.equal(located?.offending_sha, RED_MERGE);
    assert.equal(located?.offending_pr, 10092);
    assert.equal(located?.head_sha, HEAD);
    assert.deepEqual(located?.failing_checks, ["ci"]);
    assert.deepEqual(located?.test_files, ["test/a-wall-clock-bound-declares-itself.test.ts"]);
    assert.equal(located?.method, "first-red-run");
    const opened = rowsOf(ledgerPath, "main.repair.fix_opened");
    assert.deepEqual(
      opened.map((row) => [row.offending_sha, row.pr_url]),
      [[RED_MERGE, FIX_PR]],
    );

    // The same red observed again, then on a later head of the same streak, then by a restarted
    // daemon reading the same ledger: still exactly one fix PR for this offending merge.
    await daemon.observe();
    w.head = NEXT_HEAD;
    await daemon.observe();
    const restarted = rig(w, lane, ledgerPath);
    await restarted.observe();
    assert.equal(lane.fixes.length, 1, "a second observation of the same red opens no second fix PR");
    assert.equal(rowsOf(ledgerPath, "main.repair.fix_dispatched").length, 1);
    assert.equal(rowsOf(ledgerPath, "main.repair.located").length, 1);
    assert.equal(daemon.created.length + restarted.created.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T6403: a fix PR that stalls is followed by one revert PR of the offending merge", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    const lane = fakeLane();
    const daemon = rig(w, lane, ledgerPath);
    await daemon.observe(); // locate + fix PR #10102
    await daemon.observe(); // the fix PR's head is recorded as its progress marker
    await daemon.observe(); // one tick without progress
    await daemon.observe(); // a second tick, but well inside the quiet window: the fix PR's CI may still run
    assert.equal(lane.reverts.length, 0, "a fix PR still inside its window is not reverted over");

    await daemon.observe(MAIN_REPAIR_STALL_MS); // two ticks AND the quiet window with no new head, no merge
    assert.equal(lane.reverts.length, 1, "the stalled fix PR is followed by one revert PR");
    const [revert] = lane.reverts;
    assert.equal(revert!.offendingSha, RED_MERGE);
    assert.equal(revert!.offendingPr, 10092);
    assert.equal(revert!.branch, "main");
    assert.equal(revert!.fixPrUrl, FIX_PR);
    assert.deepEqual(revert!.failingChecks, ["ci"]);
    assert.match(revert!.whyFixInsufficient, /no progress \(no new head, no merge\)/);
    const [opened] = rowsOf(ledgerPath, "main.repair.revert_opened");
    assert.equal(opened?.pr_url, REVERT_PR);
    assert.equal(opened?.offending_sha, RED_MERGE);
    assert.equal(opened?.fix_pr_url, FIX_PR);

    await daemon.observe(MAIN_REPAIR_STALL_MS);
    await rig(w, lane, ledgerPath).observe(MAIN_REPAIR_STALL_MS);
    assert.equal(lane.reverts.length, 1, "one revert PR per offending merge, across ticks and restarts");
    assert.equal(lane.fixes.length, 1);
    assert.equal(daemon.created.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // The production revert: a fresh branch off origin/main carries the revert and the PR targets main;
  // origin's main itself is never written.
  const git = gitFixture();
  try {
    const outcome = await git.revert({ ...revertRequest(git.offending), fixPrUrl: FIX_PR });
    assert.deepEqual(outcome, { prUrl: REVERT_PR });
    assert.equal(git.originMain(), git.mainBefore, "origin/main is untouched: nothing is pushed to main");
    const pushed = git.originBranches().filter((branch) => branch !== "main");
    assert.equal(pushed.length, 1);
    assert.match(pushed[0]!, /^run-main-repair-revert-[0-9a-f]{12}-\d+$/, "the push sends the lane's own new branch");
    const prs = git.prs;
    assert.equal(prs.length, 1);
    assert.equal(prs[0]!.base, "main");
    assert.equal(prs[0]!.head, pushed[0]);
    assert.notEqual(prs[0]!.head, "main");
    assert.match(prs[0]!.title, /^revert\(main\): revert #10092/);
    assert.match(prs[0]!.body, new RegExp(`Reverts \`${git.offending}\``));
    assert.match(prs[0]!.body, /failing check\(s\): ci/);
    assert.match(prs[0]!.body, new RegExp(FIX_PR));
    assert.ok(prs[0]!.body.trimEnd().endsWith(`Remudero-Task: ${mainRepairRevertTaskId(git.offending)}`));
    assert.equal(git.fileOnBranch(pushed[0]!, "census.txt"), "recorded 33/53\n", "the branch carries the revert");
  } finally {
    git.cleanup();
  }
});

test("W1-T6403: a fix PR closed unmerged is followed by the revert on the next red observation", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    const lane = fakeLane();
    const daemon = rig(w, lane, ledgerPath);
    await daemon.observe();
    w.prs.get("10102")!.state = "closed";
    await daemon.observe();
    assert.equal(lane.reverts.length, 1);
    assert.match(lane.reverts[0]!.whyFixInsufficient, /closed unmerged/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T6403: a revert that does not apply is refused with its conflicting paths and escalated", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    const lane = fakeLane(() => ({ refused: "git revert did not apply cleanly", conflictPaths: ["census.txt"] }));
    const daemon = rig(w, lane, ledgerPath);
    await daemon.observe();
    w.prs.get("10102")!.state = "closed";
    await daemon.observe();
    const [refused] = rowsOf(ledgerPath, "main.repair.revert_refused");
    assert.equal(refused?.offending_sha, RED_MERGE);
    assert.deepEqual(refused?.conflict_paths, ["census.txt"]);
    assert.equal(daemon.created.length, 1, "locate, fix and revert all refused: MAIN-HEALTH is raised");
    assert.match(daemon.created[0]!.body, /could not locate,\s+fix or revert/);
    await daemon.observe(MAIN_REPAIR_STALL_MS);
    assert.equal(lane.reverts.length, 1, "a refused revert is not retried");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const git = gitFixture({ conflict: true });
  try {
    const outcome = await git.revert(revertRequest(git.offending));
    assert.ok("refused" in outcome, JSON.stringify(outcome));
    assert.deepEqual(outcome.conflictPaths, ["census.txt"]);
    assert.match(outcome.refused, /did not apply cleanly/);
    assert.deepEqual(git.originBranches(), ["main"], "a conflicting revert pushes nothing");
    assert.equal(git.prs.length, 0, "and opens nothing");
    assert.equal(git.originMain(), git.mainBefore);
  } finally {
    git.cleanup();
  }
});

test("the revert grader reads the real executor's stale exit", async (t) => {
  const repo = gitRepo({ scope: t });
  writeFileSync(join(repo.dir, "marker.txt"), "stable marker\n");
  repo.git("add", "marker.txt");
  repo.git("commit", "-qm", "add the marker");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const grade = repairProofGraderFor(repo.dir, REPO_ROOT);
  assert.ok(grade);
  assert.equal(await grade("grep: stable marker in marker.txt"), "stale");
  assert.equal(await grade("grep: missing marker in marker.txt"), "head-failed");
  const unavailableGrade = repairProofGraderFor(repo.dir, join(repo.dir, "uninstalled"));
  assert.ok(unavailableGrade);
  assert.equal(await unavailableGrade("grep: stable marker in marker.txt"), "unknown");
});

test("W1-T15040 criterion 2: a stale revert proof reaches MAIN-HEALTH without pushing a branch or opening a PR", async () => {
  const git = gitFixture({ addition: "file" });
  try {
    const ledgerPath = join(git.root, "ledger.ndjson");
    const w = world();
    const lane = fakeLane();
    const graded: string[] = [];
    lane.openRevertPr = async (request) => {
      lane.reverts.push(request);
      return git.revert({ ...request, offendingSha: git.offending }, lane.fixes[0]!.testFiles, () => async (proof) => {
        graded.push(proof);
        return "stale";
      });
    };
    const daemon = rig(w, lane, ledgerPath);
    await daemon.observe();
    w.prs.get("10102")!.state = "closed";
    await daemon.observe();

    assert.deepEqual(graded, ["unit test: test/a-wall-clock-bound-declares-itself.test.ts", "file state: absent in added.txt"]);
    assert.deepEqual(git.originBranches(), ["main"]);
    assert.equal(git.prs.length, 0);
    assert.deepEqual(rowsOf(ledgerPath, "main-repair.revert_refused")[0]?.stale_proofs, graded);
    assert.equal(rowsOf(ledgerPath, "main.repair.revert_refused")[0]?.reason, "no-discriminating-proof");
    assert.equal(daemon.created.length, 1);
    assert.match(daemon.created[0]!.body, /no-discriminating-proof/);

    await rig(w, lane, ledgerPath).observe();
    assert.equal(lane.reverts.length, 1, "the recorded refusal survives a restart");
  } finally {
    git.cleanup();
  }
});

test("W1-T15040 criterion 2: an unreadable merge base leaves revert proofs ungraded and the PR can open", async () => {
  const git = gitFixture({ addition: "file" });
  try {
    const request = revertRequest(git.offending);
    const testFiles = ["test/repair.test.ts", "test/recovery.test.ts"];
    assert.deepEqual(await git.revert(request, testFiles, () => undefined), { prUrl: REVERT_PR });
    assert.deepEqual(parseAcceptanceBlock(git.prs[0]!.body!).map(({ proof }) => proof), testFiles.map((path) => `unit test: ${path}`));
    assert.equal(rowsOf(join(git.root, "ledger.ndjson"), "main-repair.revert_pr_opened")[0]?.proofs_ungraded, true);

    assert.deepEqual(await git.revert(request, [], () => undefined), { prUrl: REVERT_PR });
    assert.deepEqual(parseAcceptanceBlock(git.prs[1]!.body!).map(({ proof }) => proof), [
      "file state: absent in added.txt",
    ]);
  } finally {
    git.cleanup();
  }
});

/** An unreadable merge base as git reports it: with origin/main gone from the revert worktree there is no grader, no
 *  revert diff and no tree check, so a revert with no reported suite has nothing left to prove itself with. */
function loseTheMergeBase(worktree: string): undefined {
  execFileSync("git", ["-C", worktree, "update-ref", "-d", "refs/remotes/origin/main"]);
  return undefined;
}

test("a revert with no anchor and no test file refuses before the push and opens no PR", async () => {
  const git = gitFixture({ addition: "file" });
  try {
    assert.deepEqual(await git.revert(revertRequest(git.offending), [], loseTheMergeBase), { refused: "no-discriminating-proof" });
    assert.deepEqual(git.originBranches(), ["main"], "no branch is pushed");
    assert.equal(git.originMain(), git.mainBefore);
    assert.equal(git.prs.length, 0, "and no PR is opened");
    assert.equal(rowsOf(join(git.root, "ledger.ndjson"), "main-repair.revert_refused")[0]?.anchor_reason, "no-diff");
  } finally {
    git.cleanup();
  }
});

test("a refused revert ledgers main-repair.revert_refused with reason no-discriminating-proof", async () => {
  const git = gitFixture({ addition: "file" });
  try {
    // The revert only removes a file, so its diff has no line to anchor on, and its one absence check is stale.
    await git.revert(revertRequest(git.offending), [], () => async () => "stale");
    const [row] = rowsOf(join(git.root, "ledger.ndjson"), "main-repair.revert_refused");
    assert.equal(row?.reason, "no-discriminating-proof");
    assert.equal(row?.anchor_reason, "no-safe-candidate");
    assert.equal(row?.offending_sha, git.offending);
    assert.deepEqual(row?.stale_proofs, ["file state: absent in added.txt"]);
  } finally {
    git.cleanup();
  }
});

test("an ungradeable revert with no anchor refuses rather than shipping the fallback unmeasured", async () => {
  const git = gitFixture({ addition: "file" });
  try {
    const ledgerPath = join(git.root, "ledger.ndjson");
    await git.revert(revertRequest(git.offending), [], loseTheMergeBase);
    const [row] = rowsOf(ledgerPath, "main-repair.revert_refused");
    assert.deepEqual([row?.reason, row?.anchor_reason], ["no-discriminating-proof", "no-diff"]);
    assert.deepEqual(rowsOf(ledgerPath, "main-repair.revert_pr_opened"), []);
    assert.equal(git.prs.length, 0, "no body carrying the fallback grep is published");
  } finally {
    git.cleanup();
  }
});

test("W1-T15040 criterion 1: a source-only addition opens with an executable absence check", async (t) => {
  const checks = [
    { addition: "file", pattern: /^file state: absent in added\.txt$/ },
    { addition: "empty-file", pattern: /^file state: absent in added\.txt$/ },
    { addition: "line", pattern: /^file state: line-count 0 b[A-Za-z0-9_-]+ in census\.txt$/ },
    { addition: "blank-line", pattern: /^file state: line-count 0 b in census\.txt$/ },
    { addition: "long-line", pattern: /^file state: line-count 0 h[a-f0-9]{64} in census\.txt$/ },
    { addition: "large-file-line", pattern: /^file state: entry 100644 [a-f0-9]{40} in census\.txt$/ },
  ] as const;
  for (const { addition, pattern } of checks) {
    await t.test(addition, async () => {
      const git = gitFixture({ addition });
      try {
        assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
        const proof = parseAcceptanceBlock(git.prs[0]!.body!)[0]?.proof;
        assert.match(proof ?? "", pattern);
        assert.equal(git.originBranches().length, 2);
      } finally {
        git.cleanup();
      }
    });
  }
});

test("W1-T15040 criterion 2: restoring a duplicate keeps the executable grep and requires the changed count", async (t) => {
  const cases = [
    { name: "small tracked file", paddingBytes: 0, stateProof: /^file state: line-count 2 b[A-Za-z0-9_-]+$/ },
    { name: "tracked file above 4 MiB", paddingBytes: 5 << 20, stateProof: /^file state: line-count 2 b[A-Za-z0-9_-]+$/ },
    { name: "tracked file above the blob read limit", paddingBytes: 9 << 20, stateProof: /^file state: entry 100644 [a-f0-9]{40}$/ },
  ];
  for (const { name, paddingBytes, stateProof } of cases) {
    await t.test(name, async () => {
      const git = gitFixture({ duplicate: true, paddingBytes });
      try {
        assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
        const criteria = parseAcceptanceBlock(git.prs[0]!.body!);
        assert.equal(criteria.length, 1);
        const [state, grep] = criteria[0]!.proof.split(" in census.txt and ");
        assert.match(state, stateProof);
        assert.equal(grep, "grep: recorded 33/53 in census.txt");
        const [opened] = rowsOf(join(git.root, "ledger.ndjson"), "main-repair.revert_pr_opened");
        assert.deepEqual(opened?.stale_proofs, ["grep: recorded 33/53 in census.txt"]);
      } finally {
        git.cleanup();
      }
    });
  }
});

test("W1-T15040 criterion 2: restoring a symlink retains the grep for its tracked target", { skip: process.platform === "win32" }, async () => {
  const git = gitFixture({ linkTarget: "actual-config.txt" });
  try {
    assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
    const [criterion] = parseAcceptanceBlock(git.prs[0]!.body!);
    assert.match(criterion?.proof ?? "", /^file state: entry 120000 [a-f0-9]{40} in config-link\.txt and grep: actual-config\\.txt in config-link\.txt$/);
  } finally {
    git.cleanup();
  }
});

test("W1-T15040 criterion 2: restoring a UTF-16 checkout keeps the grep for the committed line", async () => {
  const git = gitFixture({ checkoutEncoding: true });
  try {
    assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
    const [criterion] = parseAcceptanceBlock(git.prs[0]!.body!);
    assert.match(criterion?.proof ?? "", /^file state: line-count 1 b[A-Za-z0-9_-]+ in census\.txt and grep: recorded 33\/53 in census\.txt$/);
  } finally {
    git.cleanup();
  }
});

test("W1-T15040 criterion 2: a regex opener does not hide restored code from diff grep", async () => {
  const declaration = "const slashOrStar = /[/*]/;\n";
  const git = gitFixture({
    source: {
      path: "revert-source.ts",
      green: declaration + "export const ready = true;\n",
      red: declaration + "export const ready = false;\n",
    },
  });
  try {
    assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
    const [criterion] = parseAcceptanceBlock(git.prs[0]!.body!);
    assert.ok(criterion?.proof.endsWith("grep: export const ready = true; in revert-source.ts"), criterion?.proof);
  } finally {
    git.cleanup();
  }
});

test("W1-T15040 criterion 2: a restored non-UTF-8 line retains a byte grep", async (t) => {
  const cases = [
    { name: "one exact match", duplicate: false, paddingBytes: 0, state: undefined },
    { name: "restored duplicate", duplicate: true, paddingBytes: 0, state: /^file state: line-count 2 h[a-f0-9]{64} in census\.txt$/ },
    { name: "restored duplicate above the count limit", duplicate: true, paddingBytes: 9 << 20, state: /^file state: entry 100644 [a-f0-9]{40} in census\.txt$/ },
  ];
  for (const { name, duplicate, paddingBytes, state } of cases) {
    await t.test(name, async () => {
      const git = gitFixture({ byteLine: true, duplicate, paddingBytes });
      try {
        assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
        const [criterion] = parseAcceptanceBlock(git.prs[0]!.body!);
        const grep = `byte grep: ${Buffer.from("recorded café", "latin1").toString("base64url")} in census.txt`;
        if (state === undefined) assert.equal(criterion?.proof, grep);
        else {
          const [fileState, requiredGrep] = criterion!.proof.split(" and ");
          assert.match(fileState, state);
          assert.equal(requiredGrep, grep);
        }
        const [opened] = rowsOf(join(git.root, "ledger.ndjson"), "main-repair.revert_pr_opened");
        assert.deepEqual(opened?.stale_proofs, duplicate ? [grep] : undefined);
      } finally {
        git.cleanup();
      }
    });
  }
});

test("W1-T15040 criterion 2: byte encoding syntax remains literal when it appears in ordinary source", async () => {
  const marker = "bytes-base64url:YWJj";
  const git = gitFixture({ marker });
  try {
    assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
    const [criterion] = parseAcceptanceBlock(git.prs[0]!.body!);
    assert.equal(criterion?.proof, `grep: ${marker} in census.txt`);
    assert.equal(parseWhitelistedProof(criterion!.proof)?.fileState, undefined);
  } finally {
    git.cleanup();
  }
});

test("W1-T15040 criterion 1: paths with spaces can prove a removed line or file", async (t) => {
  const path = "build scripts/check.sh";
  for (const addition of ["line", "file"] as const) {
    await t.test(addition, async () => {
      const git = gitFixture({ addition, path });
      try {
        assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
        const proof = parseAcceptanceBlock(git.prs[0]!.body!)[0]?.proof;
        assert.match(proof ?? "", / in encoded:[A-Za-z0-9_-]+$/);
        const check = parseWhitelistedProof(proof!)?.fileState;
        assert.equal(check?.path, path);
        assert.equal(check?.kind, addition === "line" ? "line-count" : "absent");
      } finally {
        git.cleanup();
      }
    });
  }
});

test("W1-T15040 criterion 1: a revert proves the restored blob for a literal backslash path", { skip: process.platform === "win32" }, async () => {
  const path = "scripts/check\\local.sh";
  const git = gitFixture({ addition: "line", path });
  try {
    assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
    const proof = parseAcceptanceBlock(git.prs[0]!.body!)[0]?.proof;
    assert.match(proof ?? "", /^file state: entry 100644 [a-f0-9]{40} in encoded:[A-Za-z0-9_-]+$/);
    assert.equal(parseWhitelistedProof(proof!)?.fileState?.path, path);
  } finally {
    git.cleanup();
  }
});

test("W1-T15040 criterion 1: a revert's acceptance claim safely renders Unicode line separators in its path", async () => {
  const path = "build\u2028and\u2029test.sh";
  const git = gitFixture({ addition: "file", path });
  try {
    assert.deepEqual(await git.revert(revertRequest(git.offending)), { prUrl: REVERT_PR });
    const [criterion] = parseAcceptanceBlock(git.prs[0]!.body!);
    assert.match(criterion?.claim ?? "", /build\\u2028and\\u2029test\.sh/);
    assert.equal(parseWhitelistedProof(criterion!.proof)?.fileState?.path, path);
  } finally {
    git.cleanup();
  }
});

test("W1-T15040 criterion 2: a mode-only revert keeps the reported suite and verifies the restored mode", async () => {
  const git = gitFixture({ modeOnly: true });
  const suite = "test/repair.test.ts";
  const suiteProof = `unit test: ${suite}`;
  try {
    const opened = await git.revert(revertRequest(git.offending), [suite], (worktree) => {
      const grade = repairProofGraderFor(worktree, REPO_ROOT);
      assert.ok(grade);
      return async (proof) => proof === suiteProof ? "head-failed" : grade(proof);
    });
    assert.deepEqual(opened, { prUrl: REVERT_PR });
    const proofs = parseAcceptanceBlock(git.prs[0]!.body!).map(({ proof }) => proof);
    assert.equal(proofs.length, 2);
    assert.equal(proofs[0], suiteProof);
    assert.match(proofs[1]!, /^file state: entry 100644 [a-f0-9]{40} in census\.txt$/);
  } finally {
    git.cleanup();
  }
});

test("W1-T15040 criterion 2: the opened revert keeps the surviving suite and replaces the stale suite with an anchor", async () => {
  const git = gitFixture();
  try {
    const staleProof = "unit test: test/repair.test.ts";
    const outcome = await git.revert(revertRequest(git.offending), ["test/repair.test.ts", "test/recovery.test.ts"], () =>
      async (proof) => proof === staleProof ? "stale" : "discriminates");
    assert.deepEqual(outcome, { prUrl: REVERT_PR });
    assert.deepEqual(parseAcceptanceBlock(git.prs[0]!.body!).map(({ proof }) => proof), [
      "unit test: test/recovery.test.ts", "grep: recorded 33/53 in census.txt",
    ]);
    assert.deepEqual(rowsOf(join(git.root, "ledger.ndjson"), "main-repair.revert_pr_opened")[0]?.stale_proofs, [staleProof]);
  } finally {
    git.cleanup();
  }
});

test("W1-T6403: a red with no first red merge is ledgered unlocated and escalates as before", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const lane = fakeLane();
    const daemon = rig(world(), lane, ledgerPath, { readMainRunHistory: () => [] });
    await daemon.observe();
    assert.equal(lane.fixes.length, 0);
    const [unlocated] = rowsOf(ledgerPath, "main.repair.unlocated");
    assert.equal(unlocated?.head_sha, HEAD);
    assert.match(String(unlocated?.reason), /names no first red merge/);
    assert.equal(daemon.created.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T6403: main green on its own head resolves the repair and closes its redundant PRs", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    const lane = fakeLane();
    const daemon = rig(w, lane, ledgerPath);
    await daemon.observe();
    await daemon.observe();
    await daemon.observe();
    await daemon.observe(MAIN_REPAIR_STALL_MS); // the revert PR is opened beside the fix PR
    assert.equal(lane.reverts.length, 1);

    w.prs.get("10103")!.merged = true;
    w.prs.get("10103")!.state = "closed";
    w.head = NEXT_HEAD;
    w.ci = "success";
    await daemon.observe();
    const [resolved] = rowsOf(ledgerPath, "main.repair.resolved");
    assert.equal(resolved?.offending_sha, RED_MERGE);
    assert.equal(resolved?.by, "revert");
    assert.deepEqual(resolved?.closed_prs, [FIX_PR], "the now-redundant fix PR is closed");
    assert.equal(w.prs.get("10102")!.state, "closed");
    assert.ok(
      w.mutations.some((args) => args.includes("repos/craigoley/remudero/issues/10102/comments")),
      "the close carries a comment",
    );

    await daemon.observe();
    assert.equal(rowsOf(ledgerPath, "main.repair.resolved").length, 1, "a resolved repair is resolved once");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T6403: an unreadable fix PR decides nothing and a refused fix run goes straight to the revert", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    w.prs.delete("10102");
    const lane = fakeLane();
    const daemon = rig(w, lane, ledgerPath);
    await daemon.observe();
    await daemon.observe(MAIN_REPAIR_STALL_MS);
    await daemon.observe(MAIN_REPAIR_STALL_MS);
    assert.equal(lane.reverts.length, 0, "an unreadable fix PR is never reverted over on a guess");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const root2 = tmpRoot();
  const ledgerPath2 = join(root2, "ledger.ndjson");
  try {
    const lane = fakeLane();
    lane.openFixPr = async (request) => {
      lane.fixes.push(request);
      return undefined;
    };
    const daemon = rig(world(), lane, ledgerPath2);
    await daemon.observe();
    assert.equal(rowsOf(ledgerPath2, "main.repair.fix_refused")[0]?.reason, "the fix run opened no pull request");
    await daemon.observe();
    assert.equal(lane.reverts.length, 1);
    assert.equal(lane.reverts[0]!.fixPrUrl, undefined);
    assert.match(lane.reverts[0]!.whyFixInsufficient, /opened no fix PR/);
  } finally {
    rmSync(root2, { recursive: true, force: true });
  }
});

test("W1-T6403: a fix run lost to a daemon restart is dispatched again, and lost again it stalls into the revert; a throwing revert opener is refused", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    // The previous daemon process located the red and dispatched its fix run, then died with it.
    const row = (step: string, extra: Record<string, unknown>) =>
      ({ run_id: "DAEMON-OLD", task_id: "MAIN-HEALTH", step, offending_sha: RED_MERGE, ...extra });
    writeLedger(
      [row("main.repair.located", { offending_pr: 10092, failing_checks: ["ci"] }), row("main.repair.fix_dispatched", {})],
      { dir: root },
    );
    const lane = fakeLane(() => {
      throw new Error("push refused by the remote");
    });
    // W1-T13134: the run this daemon dispatches again dies with it too: its openFixPr never settles.
    lane.openFixPr = (request) => {
      lane.fixes.push(request);
      return new Promise<string>(() => {});
    };
    await rig(world(), lane, ledgerPath).observe();
    assert.equal(lane.fixes.length, 1, "the first lost fix run is dispatched again");
    assert.equal(lane.reverts.length, 0);

    // A second restart loses that run too: the limit is reached, so the next stall goes to the revert.
    const daemon = rig(world(), lane, ledgerPath, { runId: "DAEMON-T6403-RESTARTED" });
    await daemon.observe();
    await daemon.observe();
    await daemon.observe(MAIN_REPAIR_STALL_MS);
    assert.equal(lane.fixes.length, 1, "a fix run lost again is not dispatched a third time");
    assert.equal(lane.reverts.length, 1);
    assert.match(lane.reverts[0]!.whyFixInsufficient, /lost at restarts \(daemon runs DAEMON-OLD, DAEMON-T6403 ended before they reported/);
    const [refused] = rowsOf(ledgerPath, "main.repair.revert_refused");
    assert.equal(refused?.reason, "push refused by the remote");
    assert.deepEqual(refused?.conflict_paths, []);
    assert.equal(daemon.created.length, 1, "the refused revert raises MAIN-HEALTH");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T6403: green while the fix run is still in flight waits for its PR, then closes it", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    let release!: (url: string) => void;
    const lane = fakeLane();
    lane.openFixPr = (request) => {
      lane.fixes.push(request);
      return new Promise<string>((resolve) => {
        release = resolve;
      });
    };
    w.commitUnreadable = true;
    const daemon = rig(w, lane, ledgerPath);
    await daemon.observe();
    assert.equal(lane.fixes.length, 1);
    assert.equal(lane.fixes[0]!.diffStat, "(diff stat unreadable: HTTP 502)", "an unread diff stat says why");

    w.head = NEXT_HEAD;
    w.ci = "success";
    await daemon.observe();
    assert.equal(rowsOf(ledgerPath, "main.repair.resolved").length, 0, "a fix run still in flight is not resolved over");

    release(FIX_PR);
    await flush();
    await daemon.observe();
    const [resolved] = rowsOf(ledgerPath, "main.repair.resolved");
    assert.equal(resolved?.by, "other", "main turned green without this lane's PRs merging");
    assert.deepEqual(resolved?.closed_prs, [FIX_PR]);
    assert.equal(w.prs.get("10102")!.state, "closed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const MOUNT: Mount = { model: "fake-model", effort: "low", maxTurns: 5, contextBudget: 1000 };

function workerResult(text: string): WorkerResult {
  return {
    sessionId: "s-t6403",
    costUsd: 0.01,
    numTurns: 1,
    text,
    blocks: [],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    permissionDenials: [],
    childEnvKeys: [],
    model: "default",
    effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {},
    compactionEvents: [],
    qualitySuspect: false,
  } as unknown as WorkerResult;
}

test("W1-T6403: the fix worker is told the failing check, its log and the offending merge, and returns its PR", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const prompts: string[] = [];
    const trailers: Array<[string, string]> = [];
    const starts: string[] = [];
    let report = `REPORT\nPR_URL: ${FIX_PR}\n`;
    const deps: AlertFixDispatchDeps = {
      worktreeAdd: (_repoDir, _path, _branch, startPoint) => {
        starts.push(startPoint);
      },
      worktreeRemove: () => {
        throw new Error("worktree already gone");
      },
      renderWorkerSettings: () => "/tmp/fake-settings.json",
      loadMounts: () => ({}) as never,
      resolveMount: () => MOUNT,
      spawn: async (args) => {
        prompts.push(args.prompt);
        return workerResult(report);
      },
      ensureTaskTrailer: (prUrl, taskId) => {
        trailers.push([prUrl, taskId]);
      },
      checkAcceptance: () => ({ ok: true }) as never,
    };
    const request: MainRepairFixRequest = {
      branch: "main",
      headSha: HEAD,
      offendingSha: RED_MERGE,
      offendingPr: 10092,
      diffStat: " test/a-wall-clock-bound-declares-itself.test.ts | +1 -1",
      failingChecks: ["ci"],
      failingTestTitles: [CENSUS_TITLE],
      testFiles: ["test/a-wall-clock-bound-declares-itself.test.ts"],
      logExcerpt: CENSUS_LOG,
      reason: "required check ci failed",
    };
    const prUrl = await dispatchMainRepairFixRun(OWNER, "fixture-repo", { root } as Config, request, ledgerPath, "R", deps);
    assert.equal(prUrl, FIX_PR);
    assert.deepEqual(starts, ["origin/main"], "a fresh branch off origin/main");
    assert.deepEqual(trailers, [[FIX_PR, mainRepairTaskId(RED_MERGE)]]);
    const [prompt] = prompts;
    assert.match(prompt!, /Failing check\(s\): ci/);
    assert.match(prompt!, new RegExp(`first red merge is \`${RED_MERGE}\` \\(PR #10092\\)`));
    assert.match(prompt!, /a-wall-clock-bound-declares-itself\.test\.ts \| \+1 -1/, "the offending merge's diff stat");
    assert.match(prompt!, /measured 32 files\/52 sites/);
    assert.match(prompt!, /Do NOT revert that merge/);
    assert.match(prompt!, new RegExp(`Remudero-Task: ${mainRepairTaskId(RED_MERGE)}`));
    assert.equal(rowsOf(ledgerPath, "main-repair.worktree_remove_failed").length, 1);

    report = "REPORT\nno pull request\n";
    assert.equal(await dispatchMainRepairFixRun(OWNER, "fixture-repo", { root } as Config, request, ledgerPath, "R", deps), undefined);
    assert.equal(rowsOf(ledgerPath, "main-repair.no_pr").length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function revertRequest(offendingSha: string): MainRepairRevertRequest {
  return {
    branch: "main",
    headSha: HEAD,
    offendingSha,
    offendingPr: 10092,
    failingChecks: ["ci"],
    whyFixInsufficient: "fix PR made no progress",
  };
}

/** A real origin + clone: a green commit, the offending merge, and (for a conflict) a later edit. */
function gitFixture(opts: { conflict?: boolean; addition?: "file" | "empty-file" | "line" | "blank-line" | "long-line" | "large-file-line"; duplicate?: boolean; marker?: string; byteLine?: boolean; paddingBytes?: number; path?: string; modeOnly?: boolean; linkTarget?: string; checkoutEncoding?: boolean; source?: { path: string; green: string; red: string } } = {}) {
  const root = tmpRoot();
  const originFixture = gitRepo({ bare: true, kind: "t6403-origin" });
  const origin = originFixture.dir;
  const checkout = gitRepo({ seedCommit: false, kind: "t6403-checkout" });
  const repoDir = join(root, "repos", "fixture-repo");
  const identity: Record<string, string> = {
    GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
    GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
    GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
    GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
  };
  const env = { ...process.env, ...identity, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const run = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
  mkdirSync(join(root, "repos"), { recursive: true });
  renameSync(checkout.dir, repoDir);
  run(repoDir, "remote", "add", "origin", origin);
  const marker = `${opts.marker ?? (opts.byteLine ? "recorded café" : "recorded 33/53")}\n`;
  const encoding = opts.checkoutEncoding ? "utf16le" : opts.byteLine ? "latin1" : "utf8";
  if (opts.checkoutEncoding) writeFileSync(join(repoDir, ".gitattributes"), "census.txt working-tree-encoding=UTF-16LE\n");
  const padding = ("unrelated line of padding ".repeat(40) + "\n").repeat(Math.ceil((opts.paddingBytes ?? 0) / 1024));
  const clean = opts.addition === "large-file-line" ? marker.repeat(640_000) : padding + marker.repeat(opts.duplicate ? 2 : 1);
  const censusFile = join(repoDir, opts.source?.path ?? (opts.addition === "line" ? opts.path ?? "census.txt" : "census.txt"));
  if (opts.path) mkdirSync(dirname(join(repoDir, opts.path)), { recursive: true });
  writeFileSync(censusFile, opts.source?.green ?? clean, encoding);
  if (opts.linkTarget) {
    writeFileSync(join(repoDir, opts.linkTarget), "the actual configuration\n");
    symlinkSync(opts.linkTarget, join(repoDir, "config-link.txt"));
  }
  run(repoDir, "add", ".");
  run(repoDir, "commit", "--quiet", "-m", "green");
  if (opts.source) writeFileSync(censusFile, opts.source.red);
  else if (opts.linkTarget) run(repoDir, "rm", "config-link.txt");
  else if (opts.modeOnly) chmodSync(censusFile, 0o755);
  else if (opts.addition === "file" || opts.addition === "empty-file") {
    writeFileSync(join(repoDir, opts.path ?? "added.txt"), opts.addition === "file" ? "introduced by #10092\n" : "");
  } else if (opts.addition === "line") writeFileSync(censusFile, "recorded 33/53\nintroduced by #10092\n");
  else if (opts.addition === "blank-line") writeFileSync(join(repoDir, "census.txt"), `${clean}\n`);
  else if (opts.addition === "long-line") writeFileSync(join(repoDir, "census.txt"), `${clean}${"x".repeat(4097)}\n`);
  else if (opts.addition === "large-file-line") writeFileSync(join(repoDir, "census.txt"), `${clean}extra line in a large file\n`);
  else {
    const replacement = opts.byteLine ? "recorded cafê\n" : "recorded 32/52 by #10092\n";
    writeFileSync(join(repoDir, "census.txt"), opts.duplicate ? padding + marker : replacement, encoding);
  }
  run(repoDir, "add", ".");
  run(repoDir, "commit", "--quiet", "-am", "test(review): witness timer progress (#10092)");
  const offending = run(repoDir, "rev-parse", "HEAD");
  if (opts.conflict) {
    writeFileSync(join(repoDir, "census.txt"), "recorded 31/51 by a later merge\n");
    run(repoDir, "commit", "--quiet", "-am", "a later merge on the same line");
  }
  run(repoDir, "push", "--quiet", "origin", "main");
  run(repoDir, "fetch", "--quiet", "origin");
  const mainBefore = run(origin, "rev-parse", "refs/heads/main");
  const prs: Array<Record<string, string>> = [];
  /** GitHub's PR create, as the REST argv `ratifyPrCreateRestArgs` builds: `-f key=value` pairs. */
  const fetch = ((args: string[]) => {
    assert.ok(args.includes("POST") && args.includes(`repos/${OWNER}/fixture-repo/pulls`), args.join(" "));
    const fields: Record<string, string> = {};
    args.forEach((arg, i) => {
      if (args[i - 1] !== "-f") return;
      const eq = arg.indexOf("=");
      fields[arg.slice(0, eq)] = arg.slice(eq + 1);
    });
    prs.push(fields);
    return { html_url: REVERT_PR };
  }) as GhApiFetcher;
  return {
    root,
    offending,
    mainBefore,
    prs,
    /** The production opener, with this fixture's identity and live writes allowed for its local origin. */
    revert: async (
      request: MainRepairRevertRequest,
      testFiles?: Parameters<typeof openMainRepairRevertPr>[7],
      grade?: Parameters<typeof openMainRepairRevertPr>[8],
    ) => {
      const saved = { ...process.env };
      Object.assign(process.env, identity);
      try {
        return await withLiveWritesAllowed(() =>
          openMainRepairRevertPr(OWNER, "fixture-repo", { root } as Config, request, join(root, "ledger.ndjson"), "DAEMON-T6403", fetch, testFiles, grade),
        );
      } finally {
        for (const key of Object.keys(identity)) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    },
    originDir: origin,
    originMain: () => run(origin, "rev-parse", "refs/heads/main"),
    originBranches: () => run(origin, "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n").filter(Boolean).sort(),
    fileOnBranch: (branch: string, file: string) => `${run(origin, "show", `refs/heads/${branch}:${file}`)}\n`,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
      originFixture.cleanup();
    },
  };
}

test("W1-T9583: a revert PR head passes head-identity-gate and worker-branch-shape", async () => {
  const git = gitFixture();
  try {
    assert.deepEqual(await git.revert({ ...revertRequest(git.offending), fixPrUrl: FIX_PR }), { prUrl: REVERT_PR });
    const [branch] = git.originBranches().filter((name) => name !== "main");
    const { headIdentity, branchShape, headMessage } = await identityGateVerdicts(git.originDir, branch!);
    assert.equal(headIdentity.ok, true, headIdentity.message);
    assert.equal(branchShape.ok, true, branchShape.message);
    // The revert commit CLAIMS its id by trailer, so worker-branch-shape judged the ref rather than exempting it.
    assert.match(branchShape.message, /carries the run-<taskId>-<epochMs> shape/);
    assert.match(headMessage, /^Revert "test\(review\): witness timer progress \(#10092\)"$/m, "git's own revert message is kept");
    assert.match(headMessage, new RegExp(`^Remudero-Task: ${mainRepairRevertTaskId(git.offending)}$`, "m"));
    assert.ok(git.prs[0]!.body.trimEnd().endsWith(`Remudero-Task: ${mainRepairRevertTaskId(git.offending)}`), "the body names the same id");
  } finally {
    git.cleanup();
  }
});

test("W1-T9583: a fix worker head passes head-identity-gate and worker-branch-shape, with or without its trailer", async () => {
  const root = tmpRoot();
  const origin = gitRepo({ bare: true, kind: "t9583-origin" });
  const seed = gitRepo({ kind: "t9583-seed" });
  try {
    const branches: string[] = [];
    const deps: AlertFixDispatchDeps = {
      worktreeAdd: (_repoDir, _path, branch) => {
        branches.push(branch);
      },
      worktreeRemove: () => {},
      renderWorkerSettings: () => "/tmp/fake-settings.json",
      loadMounts: () => ({}) as never,
      resolveMount: () => MOUNT,
      spawn: async () => workerResult(`REPORT\nPR_URL: ${FIX_PR}\n`),
      ensureTaskTrailer: () => {},
      checkAcceptance: () => ({ ok: true }) as never,
    };
    const request: MainRepairFixRequest = {
      branch: "main", headSha: HEAD, offendingSha: RED_MERGE, offendingPr: 10092, diffStat: "", failingChecks: ["ci"],
      failingTestTitles: [CENSUS_TITLE], testFiles: ["test/a-wall-clock-bound-declares-itself.test.ts"], logExcerpt: CENSUS_LOG,
      reason: "required check ci failed",
    };
    assert.equal(await dispatchMainRepairFixRun(OWNER, "fixture-repo", { root } as Config, request, join(root, "ledger.ndjson"), "R", deps), FIX_PR);
    const [branch] = branches;
    assert.match(branch!, new RegExp(`^run-${mainRepairTaskId(RED_MERGE)}-\\d+$`));
    // The worker commits on that branch: once with no trailer, as most rounds do, then with the dispatcher's own id.
    seed.addRemote("origin", origin.dir);
    seed.git("push", "--quiet", "origin", "main");
    seed.git("checkout", "--quiet", "-b", branch!);
    for (const message of ["fix(test): repair the wall-clock census", `fix(test): stamp the census\n\nRemudero-Task: ${mainRepairTaskId(RED_MERGE)}`]) {
      writeFileSync(join(seed.dir, "census.txt"), `${message}\n`);
      seed.git("add", "census.txt");
      seed.git("commit", "--quiet", "-m", message);
      seed.git("push", "--quiet", "origin", branch!);
      const { headIdentity, branchShape } = await identityGateVerdicts(origin.dir, branch!);
      assert.equal(headIdentity.ok, true, headIdentity.message);
      assert.equal(branchShape.ok, true, branchShape.message);
    }
  } finally {
    origin.cleanup();
    seed.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

// W1-T13438 — a merged fix PR is judged only by a completed main run of a commit that contains its merge.
const FIX_MERGE = "f1e7c0de".padEnd(40, "0");

function mergedFixRig(w: World, lane: FakeLane, ledgerPath: string) {
  const placed = { containsFix: false };
  const logged: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const daemon = rig(w, lane, ledgerPath, {
    mergeReader: {
      prMerge: () => undefined,
      prsMergedBetween: () => [],
      mergeBase: (a, b) => (a === FIX_MERGE && b === w.head && placed.containsFix ? FIX_MERGE : GREEN),
    },
    log: (step: string, fields: Record<string, unknown> = {}) => void logged.push({ step, fields }),
  });
  return { daemon, placed, logged };
}

test("W1-T13438 criterion 1: a merged fix PR is never read as stalled while main's red is decided below its merge", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    const lane = fakeLane();
    const { daemon, logged } = mergedFixRig(w, lane, ledgerPath);
    await daemon.observe(); // locate + fix PR #10102
    Object.assign(w.prs.get("10102")!, { state: "closed", merged: true, mergeCommit: FIX_MERGE });
    for (let tick = 0; tick < 6; tick++) await daemon.observe(MAIN_REPAIR_STALL_MS);
    assert.equal(lane.reverts.length, 0, "no revert while the only completed red run predates the fix's merge");
    const waits = logged.filter((row) => row.step === "main.repair.fix_merged_awaiting_run");
    assert.equal(waits.length, 1, "the wait is ledgered once per red reading, not once per tick");
    assert.equal(waits[0]!.fields.merge_sha, FIX_MERGE);
    assert.equal(waits[0]!.fields.decided_by_sha, HEAD);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T13438 criterion 2: a merged fix whose post-merge main run is still red reaches the revert rung", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    const lane = fakeLane();
    const { daemon, placed } = mergedFixRig(w, lane, ledgerPath);
    await daemon.observe();
    Object.assign(w.prs.get("10102")!, { state: "closed", merged: true, mergeCommit: FIX_MERGE });
    await daemon.observe(MAIN_REPAIR_STALL_MS);
    assert.equal(lane.reverts.length, 0);
    placed.containsFix = true; // main's completed red run is now of a commit that contains the merged fix
    await daemon.observe();
    assert.equal(lane.reverts.length, 1, "the post-merge red goes to the revert at once, with no stall window");
    assert.match(lane.reverts[0]!.whyFixInsufficient, /merged as f1e7c0de0000, and main's completed run of a52dd2760000, which contains it, is still red/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T13438 criterion 3: an open fix PR with no new head still stalls into the revert exactly as before", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    const lane = fakeLane();
    const { daemon } = mergedFixRig(w, lane, ledgerPath);
    await daemon.observe();
    await daemon.observe();
    await daemon.observe();
    await daemon.observe();
    assert.equal(lane.reverts.length, 0, "inside the quiet window");
    await daemon.observe(MAIN_REPAIR_STALL_MS);
    assert.equal(lane.reverts.length, 1);
    assert.match(lane.reverts[0]!.whyFixInsufficient, /no progress \(no new head, no merge\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T13438: a merge the lane cannot place is ledgered and waits; a merged PR with no merge sha keeps today's stall", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.ndjson");
  try {
    const w = world();
    const lane = fakeLane();
    const logged: string[] = [];
    const daemon = rig(w, lane, ledgerPath, {
      mergeReader: { prMerge: () => undefined, prsMergedBetween: () => [], mergeBase: () => { throw new Error("HTTP 502"); } },
      log: (step: string) => void logged.push(step),
    });
    await daemon.observe();
    Object.assign(w.prs.get("10102")!, { state: "closed", merged: true, mergeCommit: FIX_MERGE });
    await daemon.observe(MAIN_REPAIR_STALL_MS);
    await daemon.observe(MAIN_REPAIR_STALL_MS);
    assert.equal(lane.reverts.length, 0);
    assert.ok(logged.includes("main.repair.fix_merge_unplaced"));

    delete w.prs.get("10102")!.mergeCommit;
    await daemon.observe();
    await daemon.observe();
    await daemon.observe(MAIN_REPAIR_STALL_MS);
    assert.equal(lane.reverts.length, 1, "GitHub named no merge commit: the stall marker decides, as before");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
