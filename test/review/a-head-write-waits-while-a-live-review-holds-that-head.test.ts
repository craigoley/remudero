import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  HEAD_WRITE_IN_FLIGHT, headWriteInFlight, operatorReviewArgs, reviewCommand, type ReviewCommandDeps, type ReviewCommandHost,
} from "#src/cli/commands/review.js";
import { ghUpdateBranch as armUpdateBranch } from "#src/lib/arm-auto-merge.js";
import {
  HEAD_WRITE_DEFERRED_STEP, HEAD_WRITE_OVER_LIVE_REVIEW_STEP, OVER_LIVE_REVIEW_ENV, headWriteHeldByReview,
} from "#src/lib/branch-update.js";
import type { Config } from "#src/lib/config.js";
import { gitPushRunBranch, HeadHeldByReviewError, PushFailedError } from "#src/lib/git-push.js";
import { acquireInflightLock } from "#src/lib/inflight-lock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { holdReviewHead, liveReviewHeadHolders, reviewHeadHoldDir } from "#src/lib/review.js";
import { BASE_RED_REFRESH_STEP, baseRedHistoryFromLedger, refreshSpentHeads, UPDATE_BRANCH_HELD_BY_REVIEW } from "#src/lib/sweep.js";
import { fixBranchClaimKey, ghUpdateBranch as fixRungUpdateBranch, updateBranchViaGh } from "#src/run-task.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OWNER = "craigoley";
const REPO = "remudero";
const PR = 4242;
const PR_URL = `https://github.com/${OWNER}/${REPO}/pull/${PR}`;
// The review fixture reads its head's task metadata from this checkout, so the head is this checkout's own.
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const OTHER = "b".repeat(40);
const BRANCH = "codex/t15389-review";

/** An instance under a private HOME: its config names `root`, so the write leaves read `<root>/state/...`. */
function instance(t: TestContext): { root: string; ledgerPath: string; rows: () => Record<string, unknown>[] } {
  const home = mkdtempSync(join(tmpdir(), "rmd-t15389-home-"));
  const root = join(home, "Remudero");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  const oldHome = process.env.HOME;
  const oldOverride = process.env[OVER_LIVE_REVIEW_ENV];
  process.env.HOME = home;
  delete process.env[OVER_LIVE_REVIEW_ENV];
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldOverride === undefined) delete process.env[OVER_LIVE_REVIEW_ENV]; else process.env[OVER_LIVE_REVIEW_ENV] = oldOverride;
    rmSync(home, { recursive: true, force: true });
  });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  return {
    root, ledgerPath,
    rows: () => existsSync(ledgerPath)
      ? readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
      : [],
  };
}

/** A review in THIS process holding `head`, with its W1-T15111 record written; the returned release ends it. */
function liveReview(t: TestContext, ledgerPath: string, head = HEAD): () => void {
  const release = holdReviewHead({ prUrl: PR_URL, headSha: head }, { ledgerPath, runId: `review-PR15389-${head.slice(0, 6)}` });
  assert.equal(liveReviewHeadHolders(ledgerPath, head).length, 1, "the hold record is written");
  let released = false;
  const end = () => { if (!released) { released = true; release(); } };
  t.after(end);
  return end;
}

/** A push seam: `capture` answers the branch and the remote tip; every git call is recorded. */
function pushSeams(remoteTip: string) {
  const captured: string[][] = [];
  const pushed: string[][] = [];
  return {
    captured, pushed,
    opts: {
      capture: (_file: string, args: string[]) => {
        captured.push(args);
        if (args.includes("--abbrev-ref")) return `${BRANCH}\n`;
        if (args.includes("ls-remote")) return `${remoteTip}\trefs/heads/${BRANCH}\n`;
        return "";
      },
      exec: (_file: string, args: string[]) => { pushed.push(args); },
    },
  };
}

test("W1-T15389 criterion 1: a push over a head a live review holds is refused and recorded", (t) => {
  const { ledgerPath, rows } = instance(t);
  liveReview(t, ledgerPath);
  const seams = pushSeams(HEAD);
  assert.throws(() => withLiveWritesAllowed(() => gitPushRunBranch("/wt", seams.opts)), (error: unknown) => {
    assert.ok(error instanceof HeadHeldByReviewError, "the refusal is typed");
    assert.ok(error instanceof PushFailedError, "and a PushFailedError, so callers keep treating it as a failed push");
    return true;
  });
  assert.deepEqual(seams.pushed, [], "nothing was pushed");
  const deferred = rows().filter((row) => row.step === HEAD_WRITE_DEFERRED_STEP);
  assert.equal(deferred.length, 1, "one deferral row");
  assert.equal(deferred[0].holder_pid, process.pid);
  assert.equal(deferred[0].head_sha, HEAD);
  assert.equal(deferred[0].ref, `refs/heads/${BRANCH}`);

  // A force push takes the same leaf.
  const forced = pushSeams(HEAD);
  assert.throws(() => withLiveWritesAllowed(() => gitPushRunBranch("/wt", { ...forced.opts, force: true })), HeadHeldByReviewError);
  assert.deepEqual(forced.pushed, []);

  // A live review of ANOTHER head does not block: that review is already void (contract T4).
  const elsewhere = pushSeams(OTHER);
  withLiveWritesAllowed(() => gitPushRunBranch("/wt", elsewhere.opts));
  assert.equal(elsewhere.pushed.length, 1, "a push replacing a head no review holds goes ahead");

  // The operator's override pushes anyway and ledgers the reason.
  process.env[OVER_LIVE_REVIEW_ENV] = "hand fix the reviewer asked for";
  const over = pushSeams(HEAD);
  withLiveWritesAllowed(() => gitPushRunBranch("/wt", over.opts));
  assert.equal(over.pushed.length, 1, "the override pushes");
  const overRow = rows().find((row) => row.step === HEAD_WRITE_OVER_LIVE_REVIEW_STEP);
  assert.equal(overRow?.override_reason, "hand fix the reviewer asked for");
  delete process.env[OVER_LIVE_REVIEW_ENV];

  // An unreadable record directory is not "no review": the push waits a pass (contract T13).
  const dir = reviewHeadHoldDir(ledgerPath);
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(dir, "not a directory");
  const blind = pushSeams(HEAD);
  assert.throws(() => withLiveWritesAllowed(() => gitPushRunBranch("/wt", blind.opts)), HeadHeldByReviewError);
  assert.deepEqual(blind.pushed, []);
  assert.ok(rows().some((row) => row.step === HEAD_WRITE_DEFERRED_STEP && row.reason === "review-head records unreadable"));
});

test("W1-T15389 criterion 2: each update-branch writer waits while a live review holds the head", async (t) => {
  const { ledgerPath, rows } = instance(t);
  liveReview(t, ledgerPath);
  const recorded: Record<string, unknown>[] = [];
  const record = (row: Record<string, unknown>) => { recorded.push(row); };

  await withGhShim([{ when: "update-branch", stdout: "{}" }], async (shim) => {
    const outcome = await withLiveWritesAllowed(() => updateBranchViaGh({ prNumber: PR, prUrl: PR_URL, headSha: HEAD,
      updateReason: "ready-overlap" }, record));
    assert.equal(outcome, UPDATE_BRANCH_HELD_BY_REVIEW, "the sweep's refresh returns its held outcome");
    assert.deepEqual(shim.calls(), [], "the sweep's refresh makes no GitHub call");
  });

  let calls = 0;
  const exec = (() => { calls++; return ""; }) as unknown as Parameters<typeof fixRungUpdateBranch>[3];
  const rung = withLiveWritesAllowed(() => fixRungUpdateBranch(OWNER, REPO, PR, exec, "fix-rung", record, HEAD));
  assert.equal(rung.ok, false);
  assert.equal(rung.heldByReview, true, "the fix rung's update is held");
  const arm = withLiveWritesAllowed(() => armUpdateBranch(OWNER, REPO, PR, exec as Parameters<typeof armUpdateBranch>[3], record));
  assert.equal(arm.heldByReview, true, "the arm preflight, which knows only the PR, is held by any live hold on it");
  assert.equal(calls, 0, "neither writer called GitHub");

  const deferrals = recorded.filter((row) => row.step === HEAD_WRITE_DEFERRED_STEP);
  assert.deepEqual(deferrals.map((row) => row.via), ["sweep:ready-overlap", "fix-rung", "arm-direct-merge-preflight"]);
  assert.ok(deferrals.every((row) => row.holder_pid === process.pid && row.head_sha === HEAD), "each row names the holder and head");
  assert.ok(!recorded.some((row) => row.step === "branch.update_requested"), "no update was requested");
  assert.equal(rows().length, 0, "an injected recorder takes every row");

  // The sweep reads a held attempt as not acted: it spends no once-per-head refresh, and no base-red refresh.
  const key = `${PR}@${HEAD}`;
  const attempted = { step: "sweep.update_branch.attempted", pr_number: PR, head_sha: HEAD };
  assert.equal(refreshSpentHeads([attempted, { step: `sweep.update_branch.${UPDATE_BRANCH_HELD_BY_REVIEW}`, pr_number: PR, head_sha: HEAD }]).has(key), false);
  assert.equal(refreshSpentHeads([attempted, { step: "sweep.update_branch.updated", pr_number: PR, head_sha: HEAD }]).has(key), true);
  assert.equal(refreshSpentHeads([{ step: "sweep.ci_timeout_refresh.attempted", pr_number: PR, head_sha: HEAD },
    { step: "sweep.ci_timeout_refresh.outcome", pr_number: PR, head_sha: HEAD, outcome: UPDATE_BRANCH_HELD_BY_REVIEW }]).has(key), false);
  const baseRed = (outcome: string) => baseRedHistoryFromLedger([{ step: BASE_RED_REFRESH_STEP, pr_number: PR, head_sha: HEAD, outcome }]);
  assert.equal(baseRed(UPDATE_BRANCH_HELD_BY_REVIEW).refreshed.has(key), false);
  assert.equal(baseRed("updated").refreshed.has(key), true);
});

const reviewHost: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: (event) => event,
  ledgeredNonDispatchSpawn: (_lane, raw) => raw!,
  lintPlanForReview: () => { throw new Error("unexpected"); },
  liveWorkerRunIds: new Set<string>(),
  materializeReviewWorktree: () => { throw new Error("unexpected"); },
  readHeadShaRest: () => HEAD,
  readMainPlanTreeSha: () => { throw new Error("unexpected"); },
  realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: () => 60_000,
  reviewSubjectGit: () => { throw new Error("unexpected"); },
  fixBranchClaimKey,
};

const BODY = "## Acceptance\n- the review command module defines the review command | grep: export async function reviewCommand( in src/cli/commands/review.ts\n";

/** One `rmd review` whose re-read of the PR head returns `liveHead`; returns the ledger and the claims it posted. */
async function reviewWhile(root: string, ledgerPath: string, liveHead: string) {
  let reads = 0;
  let posted = 0;
  const restRow = (sha: string) => ({ number: PR, html_url: PR_URL, updated_at: "t", body: BODY, state: "open", merged: false,
    head: { ref: BRANCH, sha } });
  const oldLog = console.log;
  console.log = () => {};
  const deps: ReviewCommandDeps = {
    fetchView: (args) => args.join(" ").endsWith(`/pulls/${PR}`) ? restRow(reads++ === 0 ? HEAD : liveHead) : {},
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
    postReviewPending: async () => { posted++; return { posted: true }; },
    materialize: () => { throw new Error("the review must stand down before materializing"); },
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
  } satisfies ReviewCommandDeps;
  let code: number | undefined;
  try {
    code = await reviewCommand(reviewHost, String(PR), operatorReviewArgs(["--repo", `${OWNER}/${REPO}`]), deps);
  } catch {
    code = undefined; // past the claim the fixture wires nothing further; only the claim is under test
  } finally {
    console.log = oldLog;
  }
  const rows = existsSync(ledgerPath)
    ? readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  return { code, posted, rows, reads };
}

test("W1-T15389 criterion 3: a review that finds a head write in flight stands down before its claim", async (t) => {
  const { root, ledgerPath } = instance(t);
  const moved = await reviewWhile(root, ledgerPath, OTHER);
  assert.equal(moved.posted, 0, "no claim is posted over a moved head");
  const stood = moved.rows.find((row) => row.step === "review.stood_down" && row.reason === HEAD_WRITE_IN_FLIGHT);
  assert.ok(stood, `a review.stood_down row with reason ${HEAD_WRITE_IN_FLIGHT}; steps: ${moved.rows.map((r) => r.step).join(",")}`);
  assert.match(String(stood.detail), new RegExp(`moved from ${HEAD} to ${OTHER}`));
  assert.equal(moved.code, 2);

  // A live fix round on the head branch stands the review down too, before any re-read.
  const inflightDir = join(root, "state", "inflight");
  const claim = acquireInflightLock(inflightDir, fixBranchClaimKey(OWNER, REPO, BRANCH), { run_id: "fix-run-1" });
  t.after(() => claim.release());
  let reread = 0;
  const reason = await headWriteInFlight({ inflightDir, owner: OWNER, repo: REPO, headRefName: BRANCH, headSha: HEAD,
    claimKey: fixBranchClaimKey, readHead: async () => { reread++; return HEAD; } });
  assert.match(String(reason), /fix round fix-run-1/);
  assert.equal(reread, 0);
  // Its holder dead, the claim is no write in flight: liveness comes from the holder, never a time bound.
  const dead = await headWriteInFlight({ inflightDir, owner: OWNER, repo: REPO, headRefName: BRANCH, headSha: HEAD,
    claimKey: fixBranchClaimKey, readHead: async () => HEAD, isPidAlive: () => false });
  assert.equal(dead, undefined);
});

test("W1-T15389 criterion 4: a head no live review holds is written exactly as today", async (t) => {
  const { root, ledgerPath, rows } = instance(t);
  // A review that held this head and ended leaves no live hold behind.
  liveReview(t, ledgerPath)();

  const seams = pushSeams(HEAD);
  withLiveWritesAllowed(() => gitPushRunBranch("/wt", seams.opts));
  assert.deepEqual(seams.pushed, [["-C", "/wt", "push", "origin", "HEAD"]], "the push argv is today's");
  assert.deepEqual(seams.captured, [], "no extra git read, local or remote");

  await withGhShim([{ when: "update-branch", stdout: "{}" }], async (shim) => {
    const outcome = await withLiveWritesAllowed(() => updateBranchViaGh({ prNumber: PR, prUrl: PR_URL, headSha: HEAD }, () => {}));
    assert.equal(outcome, "updated");
    assert.equal(shim.calls().length, 1, "one GitHub call: the update itself");
  });
  let calls = 0;
  const exec = (() => { calls++; return ""; }) as unknown as Parameters<typeof fixRungUpdateBranch>[3];
  assert.equal(withLiveWritesAllowed(() => fixRungUpdateBranch(OWNER, REPO, PR, exec, "fix-rung", () => {}, HEAD)).ok, true);
  assert.equal(withLiveWritesAllowed(() => armUpdateBranch(OWNER, REPO, PR, exec as Parameters<typeof armUpdateBranch>[3], () => {})).ok, true);
  assert.equal(calls, 2);
  assert.equal(headWriteHeldByReview({ headSha: HEAD }, { via: "probe" }), undefined);
  assert.ok(!rows().some((row) => row.step === HEAD_WRITE_DEFERRED_STEP), "no deferral row");

  // A review whose re-read finds the same head and no fix round claims it as today.
  const same = await reviewWhile(root, ledgerPath, HEAD);
  assert.equal(same.posted, 1, "the claim is posted");
  assert.ok(!same.rows.some((row) => row.reason === HEAD_WRITE_IN_FLIGHT));
});
