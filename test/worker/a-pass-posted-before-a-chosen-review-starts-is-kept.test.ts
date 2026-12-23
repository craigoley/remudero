/**
 * W1-T18278: the sweep read #23387 at 09:21:44Z with no review on it. A hand review passed it at 09:22:29Z. The fleet's review,
 * chosen from the older reading, started at 09:24:48Z and posted "in progress" over that pass.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { postReviewPending } from "#src/lib/review.js";
import { createDetachedWorkHost, runDetachedReview, type DetachedWorkSpec } from "#src/lib/run-child.js";
import type { RunResult } from "#src/lib/run-result.js";
import { buildSweepEffects, installDetachedWorkHost, installedDetachedWorkHost, restartDrainInventory, type OpenPrView } from "#src/lib/sweep.js";
import { reviewOptionFlags, reviewOptionsFromFlags } from "#src/run-task.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PR_NUMBER = 23387;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const BODY = "## Acceptance\n- it works | grep: review in src/lib/review.ts\n";
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
type Opts = Parameters<Parameters<typeof runDetachedReview>[2]>[2];

const host = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined, reviewWorktreeAsync: { fetch: () => {} },
  materializeReviewWorktree: () => { throw new Error("forbidden real materialization"); },
  realDeps: () => { throw new Error("forbidden default worker graph"); },
  reviewPostedDescription: () => "fixture",
  liveWorkerRunIds: new Set<string>(), reviewWorkerLockId: (id: string) => `fixture-${id}`,
} as unknown as ReviewCommandHost;

/** The options the sweep's own effect hands a child review of a head it read as `reviewState`. */
async function chosenOptions(t: TestContext, reviewState: OpenPrView["reviewState"]): Promise<Opts> {
  const { dir } = ownedFixtureDir(t, "w18278-chosen");
  const runId = basename(dir);
  let work: DetachedWorkSpec | undefined;
  let settle!: (result: RunResult) => void;
  const settled = new Promise<RunResult>((resolve) => { settle = resolve; });
  const previous = installedDetachedWorkHost();
  installDetachedWorkHost(createDetachedWorkHost({
    stateRoot: dir, repoDir: dir, root: dir, repo: "remudero", log: () => {}, readMode: () => "on",
    readLedger: () => [{ step: "daemon.freshness_drain.completed", duration_ms: 1_000,
      waited_on: [{ what: "review", kind: "review", settled_after_ms: 1_000 }] }],
    spawn: async (input) => {
      work = input.work;
      return { started: true, runId, dir, pid: process.pid, settled, abort: async () => assert.fail("unexpected abort") };
    },
  }));
  try {
    const pr: OpenPrView = { prNumber: PR_NUMBER, prUrl: PR_URL, taskId: "PR-23387", reviewState, checksState: "green",
      unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(), headSha: HEAD, autoMergeArmed: false };
    await buildSweepEffects({
      owner: "craigoley", repo: "remudero", config: { root: dir } as Config, ledgerPath: join(dir, "ledger.ndjson"), runId: "sweep",
      plan: { tasks: [], byId: new Map() }, log: () => {}, contributorAdmissionImpl: async () => {},
      reviewRunner: async () => assert.fail("expected a hosted review"),
    }).postReview!(pr, { kind: "full-review" });
  } finally {
    const registered = restartDrainInventory({ children: true }).find((entry) => entry.run_id === runId);
    settle({ taskId: "PR-23387", runId, merged: false, verdict: "no_pr", costUsd: 0 });
    await registered?.settled;
    installDetachedWorkHost(previous);
  }
  assert.ok(work, "the sweep started a child review");
  let opts: Opts | undefined;
  // The spec crosses to the child as JSON.
  await runDetachedReview(JSON.parse(JSON.stringify(work)) as DetachedWorkSpec, { runId, taskId: "PR-23387" },
    async (_pr, _rest, given) => { opts = given; return 0; });
  return opts!;
}

/** One review started with `opts` that finds a status posted 120 s before it began. */
async function review(t: TestContext, opts: Partial<ReviewCommandDeps>, trusted: () => unknown, state = "success") {
  const root = ownedFixtureDir(t, "w18278-review").dir;
  mkdirSync(join(root, "state"), { recursive: true });
  const posts: string[] = [];
  let reviews = 0;
  const createdAt = new Date(Date.now() - 120_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const code = await reviewCommand(host, "codex/t18278", ["--repo", "craigoley/remudero"], {
    ...(opts.noPassWhenChosen === undefined ? {} : { noPassWhenChosen: opts.noPassWhenChosen }),
    fetchView: async () => ({ headRefOid: HEAD, headRefName: "codex/t18278", number: PR_NUMBER, url: PR_URL, body: BODY }),
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    postReviewPending: (o) => postReviewPending({ ...o, fetchLifecycle: () => ({ merged: false, closed: false }),
      fetchStatus: () => ({ statuses: [{ context: "remudero-review", description: "remudero-review: success", state, created_at: createdAt }] }),
      post: (post) => { posts.push(post.state); } }),
    readReviewEvidenceRecord: (async () => trusted()) as never,
    materialize: (() => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } })) as never,
    runReview: (async () => {
      reviews++;
      return { state: "success", criteria: [], testTheater: false, summary: "fixture", floorDegraded: false,
        capped: false, keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: "success" };
    }) as never,
    postStatus: (async () => ({ posted: true })) as never,
  });
  return { code, posts, reviews };
}
const record = () => ({ row: {}, commentId: 1 });

test("W1-T18278 criterion 1: a trusted pass posted between the choice and the start is kept", async (t) => {
  for (const reading of ["none", "pending"] as const) {
    const run = await review(t, await chosenOptions(t, reading), record);
    assert.deepEqual(run, { code: 2, posts: [], reviews: 0 }, `read as ${reading}`);
  }
});

test("W1-T18278 criterion 2: the reading reaches a child review and a fresh-tree review", async (t) => {
  const opts = await chosenOptions(t, "none");
  assert.equal(opts.noPassWhenChosen, true);
  assert.equal(reviewOptionsFromFlags(reviewOptionFlags(opts)).noPassWhenChosen, true, "a fresh-tree review is told by its flags");
});

test("W1-T18278 criterion 3: invariant:chosen-re-review-runs — a head whose reading showed a pass is reviewed as before", async (t) => {
  const opts = await chosenOptions(t, "success");
  assert.equal((opts as Partial<ReviewCommandDeps>).noPassWhenChosen, undefined);
  assert.equal("noPassWhenChosen" in reviewOptionsFromFlags(reviewOptionFlags(opts)), false);
  assert.deepEqual(await review(t, opts, record), { code: 0, posts: ["pending"], reviews: 1 });
});

test("W1-T18278 criterion 4: invariant:trust-check-unchanged — an untrusted or unreadable pass, and a failure, are still reviewed", async (t) => {
  const opts = await chosenOptions(t, "none");
  const reviewed = { code: 0, posts: ["pending"], reviews: 1 };
  assert.deepEqual(await review(t, opts, () => undefined), reviewed, "no trusted record");
  assert.deepEqual(await review(t, opts, () => { throw new Error("GitHub is unavailable"); }), reviewed, "unreadable record");
  assert.deepEqual(await review(t, opts, record, "failure"), reviewed, "a failure");
});
