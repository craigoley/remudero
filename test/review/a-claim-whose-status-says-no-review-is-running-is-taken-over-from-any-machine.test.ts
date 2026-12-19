import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { catalogReviewPoster, reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import {
  postReviewPending, postReviewStatusGuarded, readReviewClaimHeartbeats, reviewClaimHeartbeat, reviewHeartbeat, reviewInputDigest,
  reviewLiveStatusWriterRun, reviewPendingDescriptionWithOwner, type PostReviewPendingResult,
} from "#src/lib/review.js";
import { REVIEWER_DURATION_TAIL } from "#src/lib/reviewer-duration-tail.js";
import { readLedgerLines } from "#src/lib/status.js";
import { REVIEWER_START_FAILED_OUTCOME } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T17255, the #22678 shape: a review stopped at its duration bound, and its run replaced its own claim with "no review
// running; re-review due". A review on another machine was refused for the lock's 42 minutes: that machine's ledger held no
// row of the ended run, so nothing proved it dead, though the status itself said no review was running.
const PR_NUMBER = 22678;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const BODY = "Remudero-Task: W1-T900255";
const TASK = "W1-T900255";
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
/** The run on the other machine (the operator's Mac) that asks for the head after the fleet's review ended. */
const MAC_RUN = "review-PR22678-1797520000000";

const host = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined, reviewWorktreeAsync: { fetch: () => {} },
  materializeReviewWorktree: () => { throw new Error("forbidden real materialization"); },
  realDeps: () => { throw new Error("forbidden default worker graph"); },
  reviewPostedDescription: () => "fixture",
  liveWorkerRunIds: new Set<string>(), reviewWorkerLockId: (id: string) => `fixture-${id}`,
} as unknown as ReviewCommandHost;

function tempRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17255-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  return root;
}

/** The pending the real review command posts over its own claim when its reviewer ends with `reason` and no verdict. */
async function endedReview(t: TestContext, reason: string, outcome: string): Promise<{ run: string; description: string }> {
  const root = tempRoot(t);
  const posted: Array<{ run: string; description: string }> = [];
  const deps: ReviewCommandDeps = {
    fetchView: () => ({ headRefOid: HEAD, headRefName: "codex/t17255", number: PR_NUMBER, url: PR_URL,
      body: "## Acceptance\n- it works | grep: review in src/lib/review.ts\n" }),
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    postReviewPending: (async () => ({ posted: true })) as never,
    materialize: (() => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } })) as never,
    runReview: (async (args: { log: (step: string, extra?: Record<string, unknown>) => void }) => {
      args.log("review.semantic_incomplete", { reason, head_sha: HEAD, pr_url: PR_URL, reviewer_outcome: outcome });
      return { state: "failure", criteria: [], cannotEvaluate: true, testTheater: false, summary: reason, floorDegraded: true,
        capped: true, keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: outcome, verdictWithheld: reason };
    }) as never,
    postStatus: (async (post: Parameters<typeof postReviewStatusGuarded>[0]) => {
      posted.push({ run: post.runId, description: post.description! });
      return { posted: true };
    }) as never,
  };
  await reviewCommand(host, "codex/t17255", ["--repo", "craigoley/remudero"], deps);
  assert.equal(posted.length, 1, "fixture assumption: the ended run replaced its claim once");
  return posted[0]!;
}

/** What GitHub shows once the catalog's status poster has written `description`. */
async function shown(catalog: "public" | "ops", description: string): Promise<string> {
  let text = "";
  await catalogReviewPoster(catalog, async (status) => { text = status.description!; })(
    { owner: "craigoley", repo: "remudero", sha: HEAD, state: "pending", description });
  return text;
}

/** Every text GitHub shows for a run whose review ended with no verdict: the duration bound and a reviewer that never
 *  started, on a public task and on a private one. */
async function endedStatuses(t: TestContext): Promise<Array<{ run: string; live: string }>> {
  const out: Array<{ run: string; live: string }> = [];
  for (const [reason, outcome] of [[REVIEWER_DURATION_TAIL, REVIEWER_DURATION_TAIL],
    [`required-semantic-${REVIEWER_START_FAILED_OUTCOME}`, REVIEWER_START_FAILED_OUTCOME]] as const) {
    const ended = await endedReview(t, reason, outcome);
    for (const catalog of ["public", "ops"] as const) {
      const live = await shown(catalog, ended.description);
      assert.match(live, /no review running/, "fixture assumption: the ended run's status says no review is running");
      assert.equal(reviewLiveStatusWriterRun(live), ended.run, "fixture assumption: the live status's writer is the ended run");
      out.push({ run: ended.run, live });
    }
  }
  assert.equal(out.length, 4);
  return out;
}

const statusCreatedAt = (minutesAgo: number): string =>
  new Date(Date.now() - minutesAgo * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

/** One claim by `runId` against GitHub's live `remudero-review` status `live` (none when undefined), posted `minutesAgo`. The
 *  claiming machine's ledger holds no row of the status's writer unless `beatRun` names a run whose fresh heartbeat it holds. */
async function claimAgainst(t: TestContext, live: string | undefined, opts: { minutesAgo: number; beatRun?: string; runId?: string }) {
  const ledgerPath = join(tempRoot(t), "state", "ledger.ndjson");
  if (opts.beatRun !== undefined) {
    // The beat the review command writes as it claims a head (reviewHeartbeat's own row).
    reviewHeartbeat((row) => appendLedger(ledgerPath, row as LedgerLine), () => Date.now(),
      { runId: opts.beatRun, headSha: HEAD, prNumber: PR_NUMBER })("claimed");
    const lines = readLedgerLines(ledgerPath);
    assert.equal(reviewClaimHeartbeat(await readReviewClaimHeartbeats(ledgerPath, lines), opts.beatRun, HEAD, Date.now())?.state,
      "fresh", "fixture assumption: the claiming machine reads the owner's heartbeat as fresh");
  }
  const before = readLedgerLines(ledgerPath).filter((row) => row.step !== "review.heartbeat");
  assert.deepEqual(before, [], "fixture assumption: the claiming machine never saw the owner's claim");
  const posts: string[] = [];
  const assessed: string[] = [];
  const result: PostReviewPendingResult = await postReviewPending({
    owner: "craigoley", repo: "remudero", sha: HEAD, taskId: TASK, prUrl: PR_URL, runId: opts.runId ?? MAC_RUN, ledgerPath,
    reviewInputDigest: reviewInputDigest(HEAD, BODY), ownerIdentity: { pid: process.pid, startedAt: new Date().toISOString() },
    fetchLifecycle: () => ({ merged: false, closed: false }),
    fetchStatus: () => ({ statuses: live === undefined ? [] : [{ context: "remudero-review", state: "pending", description: live,
      created_at: statusCreatedAt(opts.minutesAgo) }] }),
    assessPendingOwner: (record) => { assessed.push(record.runId); return "active"; },
    post: (status) => { posts.push(status.description ?? ""); },
  });
  const claims = readLedgerLines(ledgerPath).filter((row) => row.step === "review.pending_posted");
  return { result, posts, claims, assessed };
}

test("W1-T17255 criterion 1: a claim whose status says no review is running is taken over from a machine that never saw its run", async (t) => {
  for (const { run, live } of await endedStatuses(t)) {
    const r = await claimAgainst(t, live, { minutesAgo: 1 });
    assert.equal(r.result.posted, true, `${live}: ${r.result.reason}`);
    assert.equal(r.posts.length, 1, live);
    assert.equal(r.posts[0], `pending (owned by run ${MAC_RUN}) — took over run ${run}: its review had ended`, live);
    assert.doesNotMatch(r.posts[0]!, /stale|proven dead|orphaned/, "the takeover says the run had ended, nothing else");
    assert.equal(r.claims.length, 1, live);
    assert.equal(r.claims[0]!.run_id, MAC_RUN, live);
    assert.equal(r.claims[0]!.took_over_run_id, run, "the claim names the run it took over");
    assert.deepEqual(r.assessed, [], "no owner was proven dead: the machine had no row to prove it with");
    // The takeover is a live claim in its turn: a third machine's run is refused.
    const third = await claimAgainst(t, r.posts[0], { minutesAgo: 1, runId: "review-PR22678-1797520900000" });
    assert.equal(third.result.posted, false, String(third.result.reason));
    assert.equal(third.result.heldByRun, MAC_RUN);
  }
});

test("W1-T17255 invariant a-live-claim-still-holds: an in-progress claim and a hold that quotes the ended text still hold", async (t) => {
  const OWNER = "review-PR22678-1797515509303";
  // The claim the real postReviewPending posts for a fresh review, and the one it posts over a stale claim.
  const fresh = await claimAgainst(t, undefined, { minutesAgo: 0, runId: OWNER });
  assert.equal(fresh.posts.length, 1, "fixture assumption: the owner posted its claim");
  const takeover = await claimAgainst(t, "remudero-review: review in progress (owned by run review-PR22678-1797510000000)",
    { minutesAgo: 60, runId: OWNER });
  assert.match(takeover.posts[0] ?? "", /took over a stale claim/, "fixture assumption: the owner took over a stale claim");
  const holds = [
    fresh.posts[0]!,
    takeover.posts[0]!,
    // Holds whose writer is readable and that carry the ended-review words only after their own opening.
    "pending (owned by run review-PR22678-1797515509303) — a private cause, no review running",
    "pending (owned by run review-PR22678-1797515509303) — host load; no review running: re-review due later",
    reviewPendingDescriptionWithOwner("remudero-review: pending — no review running; re-review due", OWNER),
    // A private task's hold, as the catalog's poster shows it.
    await shown("ops", reviewPendingDescriptionWithOwner("a private cause: no review running; re-review due", OWNER)),
  ];
  for (const live of holds) {
    assert.equal(reviewLiveStatusWriterRun(live), OWNER, `fixture assumption: ${live} is the owner's own status`);
    const r = await claimAgainst(t, live, { minutesAgo: 1 });
    assert.equal(r.result.posted, false, live);
    assert.equal(r.result.heldByRun, OWNER, `${live}: ${r.result.reason}`);
    assert.deepEqual(r.posts, [], live);
    assert.deepEqual(r.claims, [], live);
  }
  // Positive control: a run's own ended text, at the same age, is taken over.
  const [ended] = await endedStatuses(t);
  const control = await claimAgainst(t, ended!.live, { minutesAgo: 1 });
  assert.equal(control.result.posted, true, String(control.result.reason));
});

test("W1-T17255 invariant a-fresh-heartbeat-wins: a fresh heartbeat keeps the claim whatever the status says", async (t) => {
  for (const { run, live } of await endedStatuses(t)) {
    const held = await claimAgainst(t, live, { minutesAgo: 1, beatRun: run });
    assert.equal(held.result.posted, false, live);
    assert.equal(held.result.heldByRun, run, `${live}: ${held.result.reason}`);
    assert.deepEqual(held.posts, [], live);
    // Positive control: without the beat the same status is taken over.
    const control = await claimAgainst(t, live, { minutesAgo: 1 });
    assert.equal(control.result.posted, true, `${live}: ${control.result.reason}`);
  }
  // A fresh beat keeps a claim whose status says a review is in progress, past the lock's age as well.
  const claim = "remudero-review: review in progress (owned by run review-PR22678-1797515509303)";
  const old = await claimAgainst(t, claim, { minutesAgo: 60, beatRun: "review-PR22678-1797515509303" });
  assert.equal(old.result.posted, false, String(old.result.reason));
  assert.equal(old.result.heldByRun, "review-PR22678-1797515509303");
});
