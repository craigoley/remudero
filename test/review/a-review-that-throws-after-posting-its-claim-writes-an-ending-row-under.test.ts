import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  endClaimOnThrow, operatorReviewArgs, pendingClaimHeldByAnotherRun, REVIEW_RUN_THREW_STEP, reviewCommand, runReview,
  type ReviewCommandDeps, type ReviewCommandHost,
} from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { DECISION_RELEVANT_LEDGER_STEPS, rotateLedger } from "#src/lib/ledger.js";
import { lastPostedReviewStatusFromLedger, REVIEW_CLAIM_SETTLING_STEPS } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { REVIEW_RUN_SETTLED_STEPS } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/**
 * W1-T15804 — a review that throws after its claim posted left that claim held until the stale reclaim, because no row
 * under the claim's run said the run had ended. The ending row is `review.run_threw`: it settles the claim, carries no
 * verdict, and is written once, whichever of the two claim sites (runReview's own, reviewCommand's) sees the throw.
 */

// The command fixture reads its head's task metadata from this checkout, so the head is this checkout's own.
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const OWNER = "craigoley";
const REPO = "remudero";
const PR = 15804;
const PR_URL = `https://github.com/${OWNER}/${REPO}/pull/${PR}`;
const BODY = "## Acceptance\n- the review command module defines the review command | grep: export async function reviewCommand( in src/cli/commands/review.ts\n";

/** A private instance whose config names its own root, so the review reads and writes only under it. */
function instance(t: TestContext): { root: string; ledgerPath: string; rows: () => Array<Record<string, unknown>> } {
  const home = mkdtempSync(join(tmpdir(), "rmd-t15804-"));
  const root = join(home, "Remudero");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  return {
    root, ledgerPath,
    rows: () => existsSync(ledgerPath)
      ? readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [],
  };
}

const host: ReviewCommandHost = {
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
};

const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const oldLog = console.log;
  console.log = () => {};
  try { return await run(); } finally { console.log = oldLog; }
};

/** `runReview` with its own claim post and the shared-history read supplied; everything past them is the real code. */
function directReview(ledgerPath: string, runId: string, seams: {
  claim: () => Promise<{ posted: boolean; lifecycle?: "merged" | "closed" }>;
  history: () => Promise<never> | Promise<{ kind: "unreadable"; reason: string }>;
}) {
  const writeRow = (step: string, extra?: Record<string, unknown>) =>
    writeFileSync(ledgerPath, JSON.stringify({ run_id: runId, task_id: "PR-15804", step, ...extra }) + "\n", { flag: "a" });
  return runReview(host, {
    owner: OWNER, repo: REPO, prUrl: PR_URL, onPhase: () => {}, report: BODY, ledgerPath, runId,
    task: { id: "PR-15804", acceptance: [] },
    config: { root: join(ledgerPath, "..", ".."), claudeBin: "/bin/true", enabledProviders: ["claude"] } as unknown as Config,
    log: writeRow, say: () => {}, account: (r: unknown) => r,
    postReviewPendingFn: async () => await seams.claim(),
    readReviewStatusHistory: seams.history as never,
  } as unknown as Parameters<typeof runReview>[1]);
}

/** One `rmd review` whose claim post answers `claim`, and whose worktree materialization then throws `boom`. */
async function commandThatThrows(t: TestContext, claim: "posted" | "throws", boom: Error) {
  const { root, ledgerPath, rows } = instance(t);
  const claimRuns: string[] = [];
  const restRow = { number: PR, html_url: PR_URL, updated_at: "t", body: BODY, state: "open", merged: false,
    head: { ref: "codex/t15804-review", sha: HEAD } };
  const deps: ReviewCommandDeps = {
    fetchView: (args) => args.join(" ").endsWith(`/pulls/${PR}`) ? restRow : {},
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
    postReviewPending: async (opts) => {
      claimRuns.push(opts.runId);
      if (claim === "throws") throw new Error("the claim post failed");
      return { posted: true };
    },
    materialize: () => { throw boom; },
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
  } satisfies ReviewCommandDeps;
  let thrown: unknown;
  try {
    await quiet(() => reviewCommand(host, String(PR), operatorReviewArgs(["--repo", `${OWNER}/${REPO}`]), deps));
  } catch (error) {
    thrown = error;
  }
  return { thrown, claimRuns, ending: rows().filter((row) => row.step === REVIEW_RUN_THREW_STEP) };
}

test("W1-T15804 criterion 1: a review that throws after its claim writes one ending row and rethrows", async (t) => {
  const { ledgerPath, rows } = instance(t);
  const boom = new TypeError("secret detail that must never reach the ledger");
  await assert.rejects(directReview(ledgerPath, "review-PR15804-1", {
    claim: async () => ({ posted: true }),
    history: () => Promise.reject(boom),
  }), (error: unknown) => error === boom);
  const ending = rows().filter((row) => row.step === REVIEW_RUN_THREW_STEP);
  assert.equal(ending.length, 1, "exactly one ending row");
  assert.equal(ending[0]!.run_id, "review-PR15804-1", "under the claim's own run");
  assert.equal(ending[0]!.head_sha, HEAD);
  assert.equal(ending[0]!.pr_url, PR_URL);
  assert.equal(ending[0]!.task_id, "PR-15804");
  assert.match(String(ending[0]!.review_input_digest), /^v2:[0-9a-f]{64}$/, "the input the claim named");
  assert.equal(ending[0]!.error_class, "TypeError", "the constructor name");
  assert.ok(!JSON.stringify(ending[0]).includes("secret detail"), "never the message");
});

test("W1-T15804 criterion 2: a throw between the command claim and the review writes its ending row", async (t) => {
  const boom = new RangeError("materialize failed after the claim");
  const run = await commandThatThrows(t, "posted", boom);
  assert.equal(run.thrown, boom, "the original error is rethrown");
  assert.equal(run.claimRuns.length, 1);
  assert.equal(run.ending.length, 1, "exactly one ending row");
  assert.equal(run.ending[0]!.run_id, run.claimRuns[0], "under the command claim's run_id");
  assert.equal(run.ending[0]!.head_sha, HEAD);
  assert.equal(run.ending[0]!.error_class, "RangeError");
});

test("W1-T15804 criterion 3: a review that throws before any claim writes no ending row", async (t) => {
  // runReview: its claim answers not-posted, then the same throw as criterion 1.
  const { ledgerPath, rows } = instance(t);
  const boom = new Error("history unreadable");
  await assert.rejects(directReview(ledgerPath, "review-PR15804-3", {
    claim: async () => ({ posted: false }),
    history: () => Promise.reject(boom),
  }), (error: unknown) => error === boom);
  assert.equal(rows().filter((row) => row.step === REVIEW_RUN_THREW_STEP).length, 0, "runReview: no claim, no ending row");

  // reviewCommand: its claim post itself throws (swallowed as pending_post.error), then the materialization throw.
  const later = new Error("materialize failed with no claim");
  const run = await commandThatThrows(t, "throws", later);
  assert.equal(run.thrown, later, "the error still escapes");
  assert.equal(run.claimRuns.length, 1, "the claim was attempted");
  assert.deepEqual(run.ending, [], "command: no claim, no ending row");
});

test("W1-T15804 criterion 4: a failing ending-row append still rethrows the original error", (t) => {
  const { root } = instance(t);
  const original = new SyntaxError("the review's own failure");
  const row = (runId: string, ledgerPath: string) => ({ ledgerPath, runId, taskId: "PR-15804", prUrl: PR_URL, headSha: HEAD });
  const stderr: string[] = [];
  const oldError = console.error;
  console.error = (...parts: unknown[]) => { stderr.push(parts.join(" ")); };
  try {
    // The REAL append, aimed at a path it cannot open: a directory.
    assert.throws(() => endClaimOnThrow(original, true, row("review-PR15804-4a", root)), (error: unknown) => error === original);
    // An injected append that throws its own error.
    assert.throws(() => endClaimOnThrow(original, true, row("review-PR15804-4b", root), () => { throw new Error("disk full"); }),
      (error: unknown) => error === original);
  } finally {
    console.error = oldError;
  }
  assert.equal(stderr.length, 2, "each failed append is logged, never silent");
  assert.ok(stderr.every((line) => line.includes(REVIEW_RUN_THREW_STEP)));
  assert.ok(!stderr.some((line) => line.includes("the review's own failure")), "the log names the append failure, not the original");
});

test("W1-T15804 criterion 5: review.run_threw settles its claim in both sets and survives rotation", (t) => {
  assert.ok(REVIEW_RUN_SETTLED_STEPS.has(REVIEW_RUN_THREW_STEP), "sweep's settled set");
  assert.ok(REVIEW_CLAIM_SETTLING_STEPS.has(REVIEW_RUN_THREW_STEP), "review's claim-settling set");
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(REVIEW_RUN_THREW_STEP), "the rotation-retained core");

  const { ledgerPath } = instance(t);
  const notice = { task_id: "PR-42", head_sha: HEAD };
  const noise = Array.from({ length: 250 }, (_, n) =>
    JSON.stringify({ step: "ci.polling", run_id: `noise-${n}`, task_id: "W1-NOISE", detail: "x".repeat(64) }));
  writeFileSync(ledgerPath, [
    JSON.stringify({ ...notice, step: "review.pending_posted", run_id: "review-PR42-1" }),
    JSON.stringify({ ...notice, step: REVIEW_RUN_THREW_STEP, run_id: "review-PR42-1" }),
    ...noise,
  ].join("\n") + "\n");
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 2000 }).rotated, true);
  const live = readLedgerLines(ledgerPath);
  assert.ok(live.some((row) => row.step === REVIEW_RUN_THREW_STEP && row.run_id === "review-PR42-1"), "the ending row stays live");
  assert.ok(!live.some((row) => row.step === "ci.polling"), "positive control: the rotation removed ordinary rows");
  assert.equal(pendingClaimHeldByAnotherRun({ posted: false, reason: "already pending (owned by run review-PR42-1)" },
    "review-PR42-2", live, HEAD), undefined, "the claim the ended run left is no longer held");
});

test("W1-T15804 criterion 6: a completed review writes no ending row", async (t) => {
  const { ledgerPath, rows } = instance(t);
  // The claim posted, then the review ran to a stand-down result: a return, not a throw.
  const result = await directReview(ledgerPath, "review-PR15804-6", {
    claim: async () => ({ posted: true }),
    history: async () => ({ kind: "unreadable", reason: "status history unreadable" }),
  });
  assert.equal(result.verdictWithheld, "pending: status history unreadable", "positive control: the review reached its own stand-down");
  assert.ok(rows().some((row) => row.step === "review.stood_down"), "the stand-down row is written as before");
  assert.equal(rows().filter((row) => row.step === REVIEW_RUN_THREW_STEP).length, 0);
  // The helper itself writes nothing for a claim-less throw.
  const appended: string[] = [];
  assert.throws(() => endClaimOnThrow(new Error("x"), false,
    { ledgerPath, runId: "review-PR15804-6b", taskId: "PR-15804", prUrl: PR_URL, headSha: HEAD }, (_path, line) => { appended.push(line.step); }));
  assert.deepEqual(appended, []);
});

test("W1-T15804 criterion 7: the ending row is never read as a verdict", async (t) => {
  const { ledgerPath, rows } = instance(t);
  await assert.rejects(directReview(ledgerPath, "review-PR15804-7", {
    claim: async () => ({ posted: true }),
    history: () => Promise.reject(new Error("boom")),
  }));
  const ending = rows().filter((row) => row.step === REVIEW_RUN_THREW_STEP);
  assert.equal(ending.length, 1, "positive control: the ending row exists");
  assert.ok(!("state" in ending[0]!), "it carries no verdict state");
  assert.ok(!("decision_verdict" in ending[0]!) && !("review_decision_digest" in ending[0]!), "and no decision");
  assert.equal(lastPostedReviewStatusFromLedger(rows(), "PR-15804"), undefined, "no posted verdict is read from it");
  assert.ok(!rows().some((row) => row.step === "review.posted"), "and nothing is posted from it");
});
