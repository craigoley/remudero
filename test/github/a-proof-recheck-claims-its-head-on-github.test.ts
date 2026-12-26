import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeReview, postReviewPending, reviewInputDigest, reviewLedgerLegibilityFields, reviewStatusEndedRun,
  type ReviewVerdict } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { buildSweepEffects } from "#test/helpers/run-task-test.js";
import { withGhShim, type GhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PR = "https://github.com/acme/scratch/pull/42";
const TASK_ID = "W1-T42";
const JUDGED = "a".repeat(40);
const HEAD = "b".repeat(40);
const CODE = "c".repeat(40);
const OLD_BASE = "d".repeat(40);
const NEW_BASE = "e".repeat(40);
const OWN_DIFF = `sha256:${"1".repeat(64)}`;
const CONTRACT = `sha256:${"2".repeat(64)}`;
const INPUT = reviewInputDigest(HEAD, "The change works");
const DIFF = "diff --git a/src/change.ts b/src/change.ts\n+the change works\n";
const OTHER_RUN = "review-PR42-1111111111111";

interface Recheck {
  /** The live remudero-review status another run left on the head; absent, the head has none. */
  live?: string;
  statusUnreadable?: boolean;
  headProof?: "pass" | "fail";
  noWorktree?: boolean;
  /** Runs inside the full review the re-check falls back to. */
  onFullReview?: (ledgerPath: string) => Promise<void>;
  liveHead?: string;
}

/** Runs the sweep's real proof re-check of HEAD, with only GitHub, the two checkouts and the proof run replaced. */
async function recheck(t: TestContext, given: Recheck = {}) {
  const root = ownedFixtureDir(t, "t17997").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  const judged = judgeReview([{ claim: "The change works", proof: "grep: the change works in src/change.ts" }],
    { diff: DIFF, report: "The change works", headCheckoutDir: "/head", execProof: () => "pass" });
  const verdict: ReviewVerdict = { ...judged, ownDiffDigest: OWN_DIFF, mergeBaseSha: OLD_BASE, reviewContractDigest: CONTRACT };
  appendLedger(ledgerPath, { run_id: "earlier", task_id: TASK_ID, step: "review.posted", pr_url: PR, head_sha: JUDGED, state: "success",
    context: "remudero-review", reviewer_code_sha: CODE, reviewer_outcome: "success", decision_verdict: verdict,
    ...reviewLedgerLegibilityFields(verdict) });
  const statuses = given.live === undefined ? []
    : [{ id: 1, context: "remudero-review", state: "pending", description: given.live, created_at: new Date(Date.now() - 60_000).toISOString() }];
  const routes: GhShimRoute[] = [
    { when: `commits/${HEAD}/statuses`, stdout: "[[]]" },
    given.statusUnreadable ? { when: `commits/${HEAD}/status`, stderr: "HTTP 500", exit: 1 }
      : { when: `commits/${HEAD}/status`, stdout: JSON.stringify({ state: "pending", statuses }) },
    { when: "pulls/42", stdout: JSON.stringify({ state: "open", merged: false, head: { sha: given.liveHead ?? HEAD }, body: "The change works" }) },
    { when: "pr diff", stdout: DIFF },
  ];
  const statusPosts = (shim: GhShim): string[] => shim.calls().filter((call) => call.includes(`statuses/${HEAD}`) && call.includes("state="));
  const seen = { atFirstProof: undefined as string[] | undefined, atFullReview: undefined as string[] | undefined };
  let exit: unknown;
  let posts: string[] = [];
  await withGhShim(routes, async (shim: GhShim) => {
    const effects = buildSweepEffects({
      owner: "acme", repo: "scratch", localRepoName: "not-scratch", config: { root } as never, ledgerPath, runId: "SWEEP-1",
      plan: { tasks: [], byId: new Map() } as never,
      log: (step, fields) => { if (step === "sweep.post_review.done") exit = fields?.exit; },
      reviewerCodeFreshnessImpl: () => ({ status: "fresh" as const, codeSha: CODE, originMainSha: CODE, advance: "none" as const }),
      reviewRunner: async () => { seen.atFullReview = statusPosts(shim); await given.onFullReview?.(ledgerPath); return 0; },
      armImpl: () => "armed",
      materializeReviewWorktreeImpl: () => given.noWorktree
        ? ({ failure: { errorClass: "fetch-failed", message: "no such ref" } }) as never : ({ worktreePath: "/head" }),
      buildBaseProofDirImpl: () => ({ baseCheckoutDir: "/base", baseUnreadablePaths: new Set<string>(), baseIsCheckout: true, addedTestFiles: new Set<string>() }),
      reviewReuseExecProofImpl: (_proof, cwd) => {
        seen.atFirstProof ??= statusPosts(shim);
        return cwd === "/head" ? given.headProof ?? "pass" : "fail";
      },
      worktreeRemoveImpl: () => {},
    });
    const pr = {
      prNumber: 42, prUrl: PR, taskId: TASK_ID, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
      lastActivityAt: new Date().toISOString(), headSha: HEAD, autoMergeArmed: false, body: "The change works", reviewInputDigest: INPUT,
      currentOwnDiffDigest: OWN_DIFF, currentMergeBaseSha: NEW_BASE,
    } as OpenPrView;
    await withLiveWritesAllowed(() => effects.postReview!(pr, { kind: "discriminate-only", judgedHeadSha: JUDGED }));
    posts = statusPosts(shim);
  });
  const rows = readLedgerLines(ledgerPath).filter((row) => row.head_sha === HEAD);
  return { rows, posts, exit, ...seen, of: (step: string) => rows.filter((row) => row.step === step) };
}

test("W1-T17997: a proof re-check says on GitHub that it runs before its first proof, and beats while it runs", async (t) => {
  const run = await recheck(t);
  assert.equal(run.atFirstProof?.length, 1, "one status was posted before the first proof ran");
  const [claim] = run.of("review.pending_posted");
  assert.match(run.atFirstProof![0]!, /state=pending/);
  assert.ok(run.atFirstProof![0]!.includes(`review in progress (owned by run ${String(claim?.run_id)})`));
  assert.match(String(claim?.run_id), /^review-PR42-\d+$/, "the claim names a reviewer run, which is what another review stands down for");
  assert.deepEqual(run.of("review.heartbeat").map((row) => [row.run_id, row.phase]),
    ["claimed", "merge-base", "proof"].map((phase) => [claim!.run_id, phase]));
  assert.deepEqual(run.of("review.posted").map((row) => [row.run_id, row.state, row.effective_review_mode]),
    [[claim!.run_id, "success", "proof-only-discrimination"]]);
});

test("W1-T17997: a proof re-check stands down while another reviewer holds the head", async (t) => {
  const held = await recheck(t, { live: `remudero-review: review in progress (owned by run ${OTHER_RUN})` });
  assert.deepEqual([held.posts, held.atFirstProof, held.atFullReview, held.exit], [[], undefined, undefined, 2]);
  assert.match(String(held.of("review.stood_down")[0]?.reason), new RegExp(`another reviewer run \\(${OTHER_RUN}\\)`));

  const moved = await recheck(t, { liveHead: "f".repeat(40) });
  assert.deepEqual([moved.posts, moved.atFirstProof, moved.atFullReview, moved.exit], [[], undefined, undefined, 2], "the head moved");
});

test("W1-T17997: a proof re-check that needs a full review frees the head for it first", async (t) => {
  let taken: Awaited<ReturnType<typeof postReviewPending>> | undefined;
  const run = await recheck(t, { noWorktree: true, onFullReview: async (ledgerPath) => {
    const own = String(readLedgerLines(ledgerPath).find((row) => row.step === "review.pending_posted")?.run_id);
    taken = await postReviewPending({
      owner: "acme", repo: "scratch", sha: HEAD, taskId: TASK_ID, runId: OTHER_RUN, ledgerPath, prUrl: PR, reviewInputDigest: INPUT,
      fetchLifecycle: () => ({ merged: false, closed: false }), post: async () => {},
      fetchStatus: () => ({ statuses: [{ context: "remudero-review", state: "pending", created_at: new Date().toISOString(),
        description: `pending (owned by run ${own}) — no review running; re-review due` }] }),
    });
  } });
  assert.equal(run.atFullReview?.length, 2, "the claim and its end were both posted before the full review started");
  const [claim] = run.of("review.pending_posted");
  const ended = /description=(pending \(owned by run .*?re-review due)/.exec(run.atFullReview![1]!)?.[1];
  assert.equal(reviewStatusEndedRun(ended), claim?.run_id, "the status names the re-check's own run and says it ended");
  assert.doesNotMatch(run.atFullReview![1]!, /no such ref/, "the public text carries no host detail");
  assert.match(String(run.of("review.stood_down")[0]?.reason), /no such ref/);
  assert.equal(taken?.posted, true, "the full review's own claim is accepted at once");
});

test("W1-T17997: a fault found by the proof re-check is still posted as a failure", async (t) => {
  const run = await recheck(t, { headProof: "fail" });
  assert.deepEqual(run.of("review.posted").map((row) => row.state), ["failure"]);
  assert.match(run.posts.at(-1)!, /state=failure/);
});

test("W1-T17997: a proof re-check whose claim cannot be posted runs as before", async (t) => {
  const run = await recheck(t, { statusUnreadable: true });
  assert.deepEqual([run.of("review.pending_posted"), run.of("review.heartbeat"), run.of("review.stood_down")], [[], [], []]);
  assert.equal(run.of("review.pending_post.error").length, 1);
  assert.deepEqual(run.of("review.posted").map((row) => row.state), ["success"]);
});

test("W1-T18807 criterion 2: a proof re-check under its daemon's claim beats and leaves that claim to the daemon", async (t) => {
  const run = await recheck(t, { live: "remudero-review: review in progress (owned by run DAEMON-1798146674647-7)" });
  assert.deepEqual(run.of("review.pending_posted"), [], "setup: it holds no claim of its own");
  assert.deepEqual(run.of("review.heartbeat").map((row) => row.phase), ["claimed", "merge-base", "proof"]);
  const early = await recheck(t, { live: "remudero-review: review in progress (owned by run DAEMON-1798146674647-7)", noWorktree: true });
  assert.deepEqual(early.atFullReview, [], "it does not free a claim that is not its own");
});
