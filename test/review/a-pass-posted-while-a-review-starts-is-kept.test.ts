/**
 * W1-T17997: #23278 passed a hand review six seconds before the fleet, which had already chosen it, posted "in progress" over
 * that pass and reviewed the same head again. A pass that a trusted reviewer posts after a review began now stays.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { postReviewPending, reviewInputDigest } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PR_NUMBER = 23278;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const BODY = "## Acceptance\n- it works | grep: review in src/lib/review.ts\n";
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const secondsFromNow = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

const host = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined, reviewWorktreeAsync: { fetch: () => {} },
  materializeReviewWorktree: () => { throw new Error("forbidden real materialization"); },
  realDeps: () => { throw new Error("forbidden default worker graph"); },
  reviewPostedDescription: () => "fixture",
  liveWorkerRunIds: new Set<string>(), reviewWorkerLockId: (id: string) => `fixture-${id}`,
} as unknown as ReviewCommandHost;

type Read = NonNullable<ReviewCommandDeps["readReviewEvidenceRecord"]>;

/** One `rmd review` whose claim finds `status` on the head. The status is made when the claim reads it, after the review began. */
async function review(t: TestContext, status: () => { state: string; created_at: string }, read: (expected: Parameters<Read>[0]) => unknown,
  duringFirstRead: () => Promise<void> = async () => {}) {
  const root = ownedFixtureDir(t, "w17997-pass-kept").dir;
  mkdirSync(join(root, "state"), { recursive: true });
  const posts: string[] = [];
  const asked: Array<Parameters<Read>[0]> = [];
  let reviews = 0;
  const code = await reviewCommand(host, "codex/t17997", ["--repo", "craigoley/remudero"], {
    fetchView: async () => {
      await duringFirstRead();
      return { headRefOid: HEAD, headRefName: "codex/t17997", number: PR_NUMBER, url: PR_URL, body: BODY };
    },
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    postReviewPending: (opts) => postReviewPending({ ...opts, fetchLifecycle: () => ({ merged: false, closed: false }),
      fetchStatus: () => ({ statuses: [{ context: "remudero-review", description: "remudero-review: success", ...status() }] }),
      post: (post) => { posts.push(post.state); } }),
    readReviewEvidenceRecord: (async (expected: Parameters<Read>[0]) => { asked.push(expected); return read(expected); }) as Read,
    materialize: (() => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } })) as never,
    runReview: (async () => {
      reviews++;
      return { state: "success", criteria: [], testTheater: false, summary: "fixture", floorDegraded: false,
        capped: false, keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: "success" };
    }) as never,
    postStatus: (async () => ({ posted: true })) as never,
  });
  const rows = readLedgerLines(join(root, "state", "ledger.ndjson"));
  return { code, posts, asked, reviews, rows };
}

const trustedPass = () => ({ row: {}, commentId: 1 });
const passNow = () => ({ state: "success", created_at: secondsFromNow(0) });

test("W1-T17997: a trusted pass posted after a review began is kept, and that review ends before it posts or starts a reviewer", async (t) => {
  const run = await review(t, passNow, trustedPass);
  assert.deepEqual(run.posts, [], "the pass on GitHub is not replaced");
  assert.equal(run.reviews, 0);
  assert.equal(run.code, 2, "the caller is told that this run judged nothing");
  assert.deepEqual(run.asked, [{ prUrl: PR_URL, headSha: HEAD, reviewInputDigest: reviewInputDigest(HEAD, BODY), reviewState: "success" }],
    "trust is asked for this exact head and input");
  assert.match(String(run.rows.find((row) => row.step === "review.stood_down")?.reason), /^another reviewer posted a pass for this exact head and input at /);

  // The first GitHub read can wait for minutes. A pass that lands during that wait also came after the review began.
  let postedAt = "";
  const waited = await review(t, () => ({ state: "success", created_at: postedAt }), trustedPass, async () => {
    postedAt = secondsFromNow(0);
    await delay(1_100); // GitHub's times are whole seconds, so the read ends in a later second than the pass
  });
  assert.deepEqual([waited.posts, waited.reviews, waited.code], [[], 0, 2], "a pass posted during the first read is kept");
});

test("W1-T17997: invariant:only-a-trusted-fresh-pass-is-kept — an untrusted or unreadable pass, a pass from before the review began, and a failure are all reviewed", async (t) => {
  const cases: Array<[string, Parameters<typeof review>[1], Parameters<typeof review>[2], number]> = [
    ["no trusted record for this head and input", passNow, () => undefined, 1],
    ["the record cannot be read", passNow, () => { throw new Error("GitHub is unavailable"); }, 1],
    ["posted before this review began", () => ({ state: "success", created_at: secondsFromNow(-120) }), trustedPass, 0],
    ["no readable time", () => ({ state: "success", created_at: "" }), trustedPass, 0],
    ["a failure", () => ({ state: "failure", created_at: secondsFromNow(0) }), trustedPass, 0],
  ];
  for (const [name, status, read, asked] of cases) {
    const run = await review(t, status, read);
    assert.deepEqual(run.posts, ["pending"], name);
    assert.equal(run.reviews, 1, name);
    assert.equal(run.asked.length, asked, name);
  }
});
