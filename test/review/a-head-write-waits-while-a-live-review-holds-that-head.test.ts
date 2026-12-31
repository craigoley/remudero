import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  HEAD_WRITE_IN_FLIGHT, headWriteInFlight, operatorReviewArgs, reviewCommand, reviewOptionFlags, reviewOptionsFromFlags, type ReviewCommandDeps, type ReviewCommandHost,
} from "#src/cli/commands/review.js";
import { ghUpdateBranch as armUpdateBranch } from "#src/lib/arm-auto-merge.js";
import {
  HEAD_WRITE_DEFERRED_STEP, HEAD_WRITE_OVER_LIVE_REVIEW_STEP, OVER_LIVE_REVIEW_ENV, headWriteHeldByReview,
} from "#src/lib/branch-update.js";
import type { Config } from "#src/lib/config.js";
import { gitPushRunBranch, HeadHeldByReviewError, PushFailedError } from "#src/lib/git-push.js";
import { acquireInflightLock } from "#src/lib/inflight-lock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { postReviewPending, reviewHeadHoldDir } from "#src/lib/review.js";
import { HOLD_OWNER as OWNER, HOLD_PR as PR, HOLD_PR_URL as PR_URL, HOLD_REPO as REPO, holdInstance as instance, liveReviewHold } from "#test/helpers/review-head-hold-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The review fixture reads its head's task metadata from this checkout, so the head is this checkout's own.
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const OTHER = "b".repeat(40);
const BRANCH = "codex/t15389-review";

/** A live review of `head` in this process (W1-T15111's record); the returned release ends it. */
const liveReview = (t: Parameters<typeof instance>[0], ledgerPath: string, head = HEAD) => liveReviewHold(t, ledgerPath, head);

/**
 * The review host's fix-branch claim key. Production wires run-task.ts's `fixBranchClaimKey`; this suite stays off
 * run-task.ts (the affected-suite reach ratchet), and the review reads whatever key its host names, so any injective
 * key pins the same behaviour. The run-task writers' own cases live in test/an-update-branch-422-is-not-always-a-conflict.test.ts.
 */
const fixBranchClaimKey = (owner: string, repo: string, branch: string) => `fix-branch--${owner}--${repo}--${branch}`.replace(/[/\\]/g, "__");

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

/**
 * One `rmd review` whose claim post's fresh lifecycle read finds `liveHead`; returns the ledger and the claims it
 * posted. A moved head runs the REAL postReviewPending, which must refuse before any GitHub write; the same head
 * stands in for the post, so the fixture reaches no network.
 */
async function reviewWhile(root: string, ledgerPath: string, liveHead: string, extra: Partial<ReviewCommandDeps> = {}) {
  let flagged = 0;
  let posted = 0;
  const restRow = (sha: string) => ({ number: PR, html_url: PR_URL, updated_at: "t", body: BODY, state: "open", merged: false,
    head: { ref: BRANCH, sha } });
  const oldLog = console.log;
  console.log = () => {};
  const deps: ReviewCommandDeps = {
    fetchView: (args) => args.join(" ").endsWith(`/pulls/${PR}`) ? restRow(HEAD) : {},
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
    postReviewPending: async (opts) => {
      if (opts.standDownOnMovedHead === true) flagged++;
      if (liveHead === opts.sha) { posted++; return { posted: true }; }
      return postReviewPending({ ...opts, fetchLifecycle: () => ({ merged: false, closed: false, reviewInputHeadSha: liveHead }),
        post: () => { throw new Error("a moved head must post nothing"); } });
    },
    materialize: () => { throw new Error("the review must stand down before materializing"); },
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
    ...extra,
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
  return { code, posted, rows, flagged };
}

test("W1-T15389 criterion 3: a review that finds a head write in flight stands down before its claim", async (t) => {
  const { root, ledgerPath } = instance(t);
  const moved = await reviewWhile(root, ledgerPath, OTHER);
  assert.equal(moved.posted, 0, "no claim is posted over a moved head");
  const stood = moved.rows.find((row) => row.step === "review.stood_down" && row.reason === HEAD_WRITE_IN_FLIGHT);
  assert.ok(stood, `a review.stood_down row with reason ${HEAD_WRITE_IN_FLIGHT}; steps: ${moved.rows.map((r) => r.step).join(",")}`);
  assert.match(String(stood.detail), new RegExp(`moved from ${HEAD} to ${OTHER}`));
  assert.equal(moved.code, 2);
  assert.equal(moved.flagged, 1, "the review asks its claim post to refuse a moved head");

  // A live fix round on the head branch stands the review down too, before the claim post.
  const inflightDir = join(root, "state", "inflight");
  const claim = acquireInflightLock(inflightDir, fixBranchClaimKey(OWNER, REPO, BRANCH), { run_id: "fix-run-1" });
  t.after(() => claim.release());
  const reason = headWriteInFlight({ inflightDir, owner: OWNER, repo: REPO, headRefName: BRANCH, claimKey: fixBranchClaimKey });
  assert.match(String(reason), /fix round fix-run-1/);
  const fixHeld = await reviewWhile(root, ledgerPath, HEAD);
  assert.equal(fixHeld.posted, 0, "no claim is posted while a fix round holds the head branch");
  assert.ok(fixHeld.rows.some((row) => row.step === "review.stood_down" && row.reason === HEAD_WRITE_IN_FLIGHT &&
    /fix round fix-run-1/.test(String(row.detail))));
  // Its holder dead, the claim is no write in flight: liveness comes from the holder, never a time bound.
  const dead = headWriteInFlight({ inflightDir, owner: OWNER, repo: REPO, headRefName: BRANCH, claimKey: fixBranchClaimKey,
    isPidAlive: () => false });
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

  let calls = 0;
  const exec = (() => { calls++; return ""; }) as unknown as Parameters<typeof armUpdateBranch>[3];
  assert.equal(withLiveWritesAllowed(() => armUpdateBranch(OWNER, REPO, PR, exec, () => {})).ok, true);
  assert.equal(calls, 1, "the arm preflight makes its one call");
  assert.equal(headWriteHeldByReview({ headSha: HEAD }, { via: "probe" }), undefined);
  assert.ok(!rows().some((row) => row.step === HEAD_WRITE_DEFERRED_STEP), "no deferral row");

  // A review whose claim post finds the same head and no fix round claims it as today.
  const same = await reviewWhile(root, ledgerPath, HEAD);
  assert.equal(same.posted, 1, "the claim is posted");
  assert.ok(!same.rows.some((row) => row.reason === HEAD_WRITE_IN_FLIGHT));
});

test("a review that a fix round asked for starts while that round holds the branch", async (t) => {
  const { root, ledgerPath } = instance(t);
  const claim = acquireInflightLock(join(root, "state", "inflight"), fixBranchClaimKey(OWNER, REPO, BRANCH), { run_id: "fix-run-1" });
  t.after(() => claim.release());

  // The round's own review child is told the round's process, the way the fresh-tree launcher tells it.
  const flags = reviewOptionFlags(reviewHost, { askedByFixPid: process.pid });
  const asked = await reviewWhile(root, ledgerPath, HEAD, reviewOptionsFromFlags(reviewHost, flags));
  assert.equal(asked.posted, 1, "the review posts its claim");
  assert.ok(!asked.rows.some((row) => row.reason === HEAD_WRITE_IN_FLIGHT));
});

test("a review that a fix round asked for still stands down for another process's claim", async (t) => {
  const { root, ledgerPath } = instance(t);
  const claim = acquireInflightLock(join(root, "state", "inflight"), fixBranchClaimKey(OWNER, REPO, BRANCH), { run_id: "fix-run-2" });
  t.after(() => claim.release());
  const other = await reviewWhile(root, ledgerPath, HEAD, { askedByFixPid: process.pid + 1 });
  assert.equal(other.posted, 0);
  assert.ok(other.rows.some((row) => row.step === "review.stood_down" && /fix round fix-run-2/.test(String(row.detail))));

  // Only a process id is read from the flag, so nothing else can lift the hold.
  for (const value of ["0", "-1", "any", "1 2"]) {
    assert.equal(reviewOptionsFromFlags(reviewHost, ["--asked-by-fix-pid", value]).askedByFixPid, undefined, value);
  }
});
