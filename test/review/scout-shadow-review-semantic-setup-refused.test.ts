import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { reviewCommand, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { shadowReviewArgs } from "#src/lib/review-shadow-pairs.js";
import { readLedgerLines } from "#src/lib/status.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TARGET = { owner: "fixture", repo: "product" };
const PR_URL = "https://github.com/fixture/product/pull/41";
const TASK = "W1-T19564";
const CLAIM = "the pinned task record is available";
const SETUP_REFUSED = "shadow.review.semantic_setup_refused";

function unexpected(): never { throw new Error("unexpected review effect"); }

async function reviewPinnedHead(t: TestContext, pinOnRemote: boolean) {
  const { dir: root } = ownedFixtureDir(t, "shadow-setup");
  mkdirSync(join(root, "repos"));
  const { origin, clone } = originWithClone(join(root, "repos", TARGET.repo), { scope: t });
  const writer = gitRepo({ scope: t, cloneFrom: origin.dir });
  const current = writer.git("rev-parse", "HEAD");
  mkdirSync(join(writer.dir, "plan"));
  writeFileSync(join(writer.dir, "plan", "tasks.yaml"), `- id: ${TASK}
  title: pinned shadow fixture
  repo: product
  type: implement
  verify: auto
  risk: low
  budget_usd: 7
  origin: test
  status: queued
  files: [README.md]
  acceptance:
    - claim: ${CLAIM}
      proof: "grep: pinned in README.md"
`);
  writeFileSync(join(writer.dir, "README.md"), "pinned\n");
  writer.git("add", "plan/tasks.yaml", "README.md");
  writer.git("commit", "-qm", "record for the pinned head");
  const pinned = writer.git("rev-parse", "HEAD");
  if (pinOnRemote) writer.git("push", "--quiet", "origin", "HEAD:refs/heads/previous-pr-head");
  const githubOrigin = "https://github.com/fixture/product.git";
  clone.git("remote", "set-url", "origin", `file://${origin.dir}`);
  assert.throws(() => clone.git("cat-file", "-e", pinned), "the review checkout starts without the pinned commit");

  const host: ReviewCommandHost = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
    JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: () => undefined,
    attributeWorkerStreamEvent: unexpected,
    ledgeredNonDispatchSpawn: unexpected,
    lintPlanForReview: unexpected,
    liveWorkerRunIds: new Set<string>(),
    materializeReviewWorktree: unexpected,
    readHeadShaRest: unexpected,
    readMainPlanTreeSha: unexpected,
    realDeps: () => ({ reviewWorktree: { fetch: unexpected } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: unexpected,
    reviewWorkerLockId: (runId) => runId,
    reviewerClockBoundMs: unexpected,
    // Validate the managed checkout against the fixture's GitHub identity while fetching locally.
    reviewSubjectGit: (_dir, args) => args[0] === "config" ? githubOrigin : clone.git(...args),
  };
  let reviewed: { head?: string; budget?: number; claims: string[] } | undefined;
  const args = shadowReviewArgs("fixture/product", { provider: "claude", model: "claude-sonnet-5-6" }, pinned);
  const code = await withLiveWritesAllowed(() => reviewCommand(host, "41", args, {
    resolveOwnerRepo: () => ({ owner: "fixture", repo: "controller" }),
    loadConfig: () => ({ root, installRoot: REPO_ROOT }) as Config,
    executionMode: "semantic",
    fetchView: () => ({ number: 41, html_url: PR_URL, state: "open", body: `Remudero-Task: ${TASK}`,
      head: { sha: current, ref: `run-${TASK}-1` }, base: { sha: current, ref: "main" } }),
    fetchHead: async () => { throw new Error("PR ref fetch timed out"); },
    refreshSubjectInstall: unexpected,
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: current, originMainSha: current, advance: "none" }),
    materialize: (_config, repoDir, _pr, sha) => {
      assert.equal(repoDir, clone.dir);
      const worktreePath = join(root, "head");
      clone.git("worktree", "add", "--quiet", "--detach", worktreePath, sha);
      return { worktreePath };
    },
    withMaterialized: async (_path, _repo, run) => run(),
    buildBaseProof: () => ({
      baseCheckoutDir: undefined, baseUnreadablePaths: new Set(), baseIsCheckout: false, addedTestFiles: new Set(),
    }),
    postReviewPending: unexpected,
    postStatus: unexpected,
    runReview: async ({ task, comparedHeadSha, budgetUsd, spawnReviewer }) => {
      assert.equal(spawnReviewer, true);
      assert.ok(task.acceptance);
      reviewed = { head: comparedHeadSha, budget: budgetUsd, claims: task.acceptance.map(({ claim }) => claim) };
      return { state: "success", headSha: pinned, reviewerOutcome: "success",
        criteria: [], testTheater: false, summary: "fixture review complete",
        floorDegraded: false, capped: false, keywordOnly: false, planOnly: false };
    },
  }));
  const refusalRows = readLedgerLines(join(root, "state", "ledger.ndjson")).filter(({ step }) => step === SETUP_REFUSED);
  return { code, pinned, reviewed, refusalRows };
}

test("W1-T19564: shadow.review.semantic_setup_refused no longer recurs", async (t) => {
  const { code, pinned, reviewed, refusalRows } = await reviewPinnedHead(t, true);
  assert.equal(code, 0, JSON.stringify(refusalRows));
  assert.deepEqual(reviewed, { head: pinned, budget: 7, claims: [CLAIM] });
  assert.deepEqual(refusalRows, []);
});

test("W1-T19564: the symptom is still recorded when its failure occurs", async (t) => {
  const { code, pinned, reviewed, refusalRows } = await reviewPinnedHead(t, false);
  assert.equal(code, 2);
  assert.equal(reviewed, undefined);
  assert.deepEqual(refusalRows.map(({ reason, head_sha, pr_url }) => [reason, head_sha, pr_url]),
    [["head-task-metadata-unavailable", pinned, PR_URL]]);
});
