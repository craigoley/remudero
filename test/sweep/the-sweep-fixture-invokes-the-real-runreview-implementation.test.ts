import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewCommand, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { NO_CRITERIA_REVIEWER_OUTCOME } from "#src/lib/required-semantic-review.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { buildSweepEffects, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "a".repeat(40);
const PR = "https://github.com/acme/remudero/pull/16059";
const BODY = "Fixes the widget.";
const DIFF = [
  "diff --git a/src/lib/widget.ts b/src/lib/widget.ts",
  "--- a/src/lib/widget.ts",
  "+++ b/src/lib/widget.ts",
  "@@ -1 +1 @@",
  "-export const widget = 1;",
  "+export const widget = 2;",
  "",
].join("\n");

function sweepFixture(t: TestContext) {
  const root = ownedFixtureDir(t, "sweep-real-review").dir;
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const view = { number: 16059, html_url: PR, updated_at: new Date().toISOString(), state: "open", body: BODY,
    head: { ref: "fix/widget", sha: HEAD } };
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "api repos/", stdout: JSON.stringify(view) },
    { when: "pr diff", stdout: DIFF },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
  ], { parent: root, kind: "sweep-real-review" });
  const priorPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${priorPath ?? ""}`;
  t.after(() => {
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
  });
  const unexpected = (): never => assert.fail("unexpected external effect in the sweep review fixture");
  const host: ReviewCommandHost = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: value => typeof value === "string" ? value : undefined,
    attributeWorkerStreamEvent: unexpected, ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected,
    liveWorkerRunIds: new Set<string>(), materializeReviewWorktree: unexpected,
    readHeadShaRest: () => view.head.sha, readMainPlanTreeSha: unexpected,
    realDeps: () => ({ reviewWorktree: { fetch: unexpected } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: verdict => verdict.summary,
    reviewWorkerLockId: runId => runId, reviewerClockBoundMs: unexpected, reviewSubjectGit: unexpected,
  };
  const config = { root, installRoot: REPO_ROOT, claudeBin: "/bin/true" } as Config;
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", repoRoot: REPO_ROOT, config, ledgerPath, runId: "sweep-real-review",
    plan: { tasks: [], byId: new Map() }, say: () => {},
    log: (step, extra) => { rows.push({ step, ...extra }); },
    // Keep both production defaults: the sweep's reviewRunner and reviewCommand's runReview.
    reviewCommandImpl: (pr, args, options) => reviewCommand(host, pr, args, {
      ...options,
      fetchView: () => view, fetchHead: () => undefined, readCoAuthors: async () => [],
      loadConfig: () => config,
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "offline fixture has no PR checkout" } }),
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
      arm: unexpected,
    }),
  });
  const pr: OpenPrView = {
    prNumber: view.number, prUrl: PR, headSha: view.head.sha, headRefName: view.head.ref,
    reviewInputDigest: reviewInputDigest(view.head.sha, view.body),
    reviewState: "none", checksState: "green", mergeState: "clean", unmetCriteria: [],
    priorStrikes: 0, lastActivityAt: view.updated_at, autoMergeArmed: false,
  };
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-real-review", postReview: effects.postReview,
    arm: unexpected, close: unexpected, dispatchFix: unexpected, escalate: unexpected,
  };
  return { pr, deps, rows, shim, ledgerPath };
}

test("the sweep fixture invokes the real runReview implementation", async t => {
  const f = sweepFixture(t);
  const summary = await withLiveWritesAllowed(() => runSweep([f.pr], f.deps));
  assert.ok(summary.actions.some(action => action.disposition === "post-review" && action.acted), JSON.stringify({ summary, rows: f.rows }));
  const posted = readLedgerLines(f.ledgerPath).filter(row => row.step === "review.posted");
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.reviewer_outcome, NO_CRITERIA_REVIEWER_OUTCOME);
  assert.deepEqual([posted[0]!.pr_url, posted[0]!.head_sha, posted[0]!.state], [PR, HEAD, "failure"]);
  assert.ok(f.shim.calls().some(call => call.includes(`/statuses/${HEAD}`) && call.includes("state=failure")));
  assert.equal(f.rows.find(row => row.step === "sweep.post_review.done")?.exit, 1);
});

test("the sweep fixture observes the real runReview verdict for the PR head", async t => {
  const f = sweepFixture(t);
  await withLiveWritesAllowed(() => runSweep([f.pr], f.deps));
  const posted = readLedgerLines(f.ledgerPath).find(row => row.step === "review.posted");
  assert.ok(posted, JSON.stringify({ rows: f.rows, ledger: readLedgerLines(f.ledgerPath) }));
  assert.deepEqual([posted.pr_url, posted.head_sha, posted.review_input_digest], [PR, HEAD, f.pr.reviewInputDigest]);
  const verdict = posted.decision_verdict as { state: string; summary: string };
  assert.equal(verdict.state, "failure");
  assert.match(verdict.summary, /FAIL.*no acceptance criteria.*Remudero-Task:/);
  const again = await withLiveWritesAllowed(() => runSweep([f.pr], f.deps));
  assert.ok(again.actions.every(action => !action.acted), "the posted verdict suppresses another review of this head");
  assert.equal(f.rows.filter(row => row.step === "sweep.post_review.attempt").length, 1);
});
