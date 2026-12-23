/**
 * W1-T18515: #23529 passed a hand review at 21:58:35Z on 2026-12-23. The fleet had chosen it at 21:57:48Z and posted
 * "in progress" over that pass at 21:58:51Z. Its ledger held no claim for the head, so it read the status through a cache.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { combinedStatusRestArgs } from "#src/lib/open-prs-rest.js";
import { postReviewPending } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PR_NUMBER = 23529;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const BODY = "## Acceptance\n- it works | grep: review in src/lib/review.ts\n";
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();

const host = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined, reviewWorktreeAsync: { fetch: () => {} },
  materializeReviewWorktree: () => { throw new Error("forbidden real materialization"); },
  realDeps: () => { throw new Error("forbidden default worker graph"); },
  reviewPostedDescription: () => "fixture",
  liveWorkerRunIds: new Set<string>(), reviewWorkerLockId: (id: string) => `fixture-${id}`,
} as unknown as ReviewCommandHost;

type Status = { context: string; state: string; description: string; created_at: string };
const combined = (...statuses: Status[]) => ({ state: statuses[0]?.state ?? "pending", sha: HEAD, total_count: statuses.length, statuses });
const status = (state: string, description: string): Status =>
  ({ context: "remudero-review", state, description, created_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") });
const passNow = () => combined(status("success", "remudero-review: success — detailed evidence retained on host"));
const nothingYet = () => combined();

/** One `rmd review` on a host whose ledger holds no claim for the head. `fresh` is GitHub's answer now, `cached` the plain read's. */
async function review(t: TestContext, fresh: () => unknown, cached: () => unknown) {
  const root = ownedFixtureDir(t, "w18515-fresh-claim").dir;
  mkdirSync(join(root, "state"), { recursive: true });
  const posts: string[] = [];
  const freshReads: string[][] = [];
  let cachedReads = 0;
  let reviews = 0;
  const code = await reviewCommand(host, "codex/t18515", ["--repo", "craigoley/remudero"], {
    fetchView: async () => ({ headRefOid: HEAD, headRefName: "codex/t18515", number: PR_NUMBER, url: PR_URL, body: BODY }),
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    fetchPendingStatus: (async (args: string[]) => { freshReads.push(args); return fresh(); }) as ReviewCommandDeps["fetchPendingStatus"],
    postReviewPending: (opts) => postReviewPending({ ...opts, fetchLifecycle: () => ({ merged: false, closed: false }),
      fetchStatus: opts.fetchStatus ?? (() => { cachedReads++; return cached(); }),
      post: (post) => { posts.push(post.state); } }),
    readReviewEvidenceRecord: (async () => ({ row: {}, commentId: 1 })) as unknown as ReviewCommandDeps["readReviewEvidenceRecord"],
    materialize: (() => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } })) as never,
    runReview: (async () => {
      reviews++;
      return { state: "success", criteria: [], testTheater: false, summary: "fixture", floorDegraded: false,
        capped: false, keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: "success" };
    }) as never,
    postStatus: (async () => ({ posted: true })) as never,
  });
  const stoodDown = readLedgerLines(join(root, "state", "ledger.ndjson")).find((row) => row.step === "review.stood_down");
  return { code, posts, freshReads, cachedReads, reviews, reason: String(stoodDown?.reason ?? "") };
}

test("W1-T18515 criterion 1: a pass the cached read does not show yet is kept, and no second review runs", async (t) => {
  const run = await review(t, passNow, nothingYet);
  assert.deepEqual(run.posts, [], "nothing is posted over the pass");
  assert.deepEqual([run.reviews, run.code, run.cachedReads], [0, 2, 0]);
  assert.deepEqual(run.freshReads, [combinedStatusRestArgs("craigoley", "remudero", HEAD)]);
  assert.match(run.reason, /^another reviewer posted a pass for this exact head and input at /);
});

test("W1-T18515 criterion 2: when the fresh read fails, the claim is decided by the plain read", async (t) => {
  const unreadable = () => { throw new Error("GitHub is unavailable"); };
  const claimed = await review(t, unreadable, nothingYet);
  assert.deepEqual([claimed.posts, claimed.reviews, claimed.cachedReads], [["pending"], 1, 1]);
  const kept = await review(t, unreadable, passNow);
  assert.deepEqual([kept.posts, kept.reviews, kept.cachedReads], [[], 0, 1]);
});

test("W1-T18515 criterion 3: invariant:one-live-review-owner — another reviewer's live claim holds the head, and a head with no status is claimed", async (t) => {
  const claimNow = () => combined(status("pending", "remudero-review: review in progress (owned by run review-PR23529-1798063013922)"));
  const held = await review(t, claimNow, claimNow);
  assert.deepEqual([held.posts, held.reviews, held.code], [[], 0, 2]);
  assert.match(held.reason, /review-PR23529-1798063013922/);
  const free = await review(t, nothingYet, nothingYet);
  assert.deepEqual([free.posts, free.reviews], [["pending"], 1]);
});
