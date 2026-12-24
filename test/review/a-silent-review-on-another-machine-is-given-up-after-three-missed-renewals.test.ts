// OBSERVED 2026-12-24 on core #23750: a review on another machine claimed the head at 16:13Z and was never heard of again. The
// sweep trusts a pending status for 60 minutes. In 35 hours 6 of 170 such claims died, each holding its pull request.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { claimRenewalForLogin, reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import {
  keepReviewClaimRenewed, postReviewPending, renewReviewClaimOnGitHub, reviewClaimUnseenHere, reviewInputDigest,
  REVIEW_CLAIM_RENEW_MS, REVIEW_LOCK_TTL_MS, UNSEEN_REVIEW_CLAIM_SILENCE_MS,
} from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type SweepDeps } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const PR = 23750;
const URL = `https://github.com/o/r/pull/${PR}`;
const HEAD = "b".repeat(40);
const TASK = "W1-T900701";
const BODY = `Remudero-Task: ${TASK}`;
const RUN = "review-PR23750-1798128807354";
const CLAIM = `remudero-review: review in progress (owned by run ${RUN})`;
const LIMIT = UNSEEN_REVIEW_CLAIM_SILENCE_MS / 60_000;

/** One green head whose `remudero-review` status `live` was last posted `minutes` ago, read by the real view producer, swept,
 *  and then claimed by the next review through the real publisher. `rowHere` gives this ledger a row of the claim's run. */
async function pass(t: TestContext, minutes: number, opts: { live?: string; rowHere?: boolean } = {}) {
  const live = opts.live ?? CLAIM;
  const ledgerPath = writeLedger([], { scope: t }).path;
  if (opts.rowHere) appendLedger(ledgerPath, { run_id: RUN, task_id: TASK, step: "review.pending_posted", head_sha: HEAD, pr_url: URL,
    pr_number: PR, review_input_digest: reviewInputDigest(HEAD, BODY), ts: ago(minutes) });
  const pull = { number: PR, html_url: URL, head: { ref: `run-${TASK}-1`, sha: HEAD }, updated_at: ago(minutes), created_at: ago(120),
    body: BODY, auto_merge: null, state: "open" };
  const statuses = [{ context: "remudero-review", state: "pending", id: 9001, description: live, created_at: ago(minutes) }];
  const [view] = await buildOpenPrViewsAsync("o", "r", ledgerPath, {
    requiredContexts: () => ["ci-gate"], assessPendingOwner: () => "active",
    fetchAsync: async (args: string[]) => {
      const path = args.at(-1)!;
      if (path.includes("state=open")) return [pull];
      if (path.includes("/statuses")) return statuses;
      if (path.includes("check-runs")) return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success",
        started_at: ago(110), completed_at: ago(100) }] };
      if (path.includes("/status")) return { statuses };
      if (path.endsWith(`/pulls/${PR}`)) return { ...pull, mergeable: true, mergeable_state: "blocked" };
      return [];
    },
  });
  assert.equal(view?.checksState, "green", "fixture assumption: the head is green");
  assert.equal(view.reviewState, "pending", "fixture assumption: the status is pending");
  const reviewed: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-t18701", now: () => NOW, rereadPrAtAct: async () => view,
    arm: () => assert.fail("a pending review cannot arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: (candidate) => { reviewed.push(candidate.prNumber); },
    reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
  };
  await runSweep([view], deps, DEFAULT_SWEEP_POLICY);
  const disposed = readLedgerLines(ledgerPath).findLast((line) => line.step === "sweep.disposed");
  const posts: string[] = [];
  const next = await postReviewPending({
    owner: "o", repo: "r", sha: HEAD, taskId: TASK, prUrl: URL, runId: "review-PR23750-next", ledgerPath,
    reviewInputDigest: reviewInputDigest(HEAD, BODY), ownerIdentity: { pid: process.pid, startedAt: ago(0) },
    fetchLifecycle: () => ({ merged: false, closed: false }), fetchStatus: () => ({ statuses }),
    assessPendingOwner: () => "active", post: (status) => { posts.push(status.description ?? ""); },
  });
  return { reviewed, reason: String(disposed?.reason), next, posts };
}

test("W1-T18701 criterion 1: a claim from another machine that was not renewed for 15 minutes is offered to the review lane and taken over", async (t) => {
  const silent = await pass(t, LIMIT + 1);
  assert.deepEqual(silent.reviewed, [PR], silent.reason);
  assert.match(silent.reason, new RegExp(`pending ${LIMIT + 1}m \\(>= ${LIMIT}m ceiling`));
  assert.equal(silent.next.posted, true, String(silent.next.reason));
  assert.match(silent.posts[0]!, new RegExp(`took over a stale claim \\(>= ${LIMIT}m old\\) from run review-PR23750-`));
});

test("W1-T18701 criterion 2: a review on another machine renews its claim every five minutes for at most the lock's 42 minutes, and never over a verdict or another run's claim", async (t) => {
  const ledgerPath = writeLedger([], { scope: t }).path;
  const renew = async (state: string, description: string) => {
    const posts: unknown[] = [];
    const kept = await renewReviewClaimOnGitHub({ owner: "o", repo: "r", sha: HEAD, taskId: TASK, runId: RUN, ledgerPath, io: {
      read: () => ({ statuses: [{ context: "remudero-review", state, description }] }), post: (o) => { posts.push(o); } } });
    return { kept, posts };
  };
  assert.deepEqual(await renew("pending", CLAIM), { kept: undefined,
    posts: [{ owner: "o", repo: "r", sha: HEAD, state: "pending", description: CLAIM }] });
  for (const [state, description, why] of [
    ["success", "remudero-review: success", /the live remudero-review is success/],
    ["pending", CLAIM.replace(RUN, "review-PR23750-other"), /owned by run review-PR23750-other/],
    ["pending", `pending (owned by run ${RUN}) — no review running; re-review due`, /says this review ended/],
  ] as const) {
    const refused = await renew(state, description);
    assert.match(String(refused.kept), why);
    assert.deepEqual(refused.posts, [], description);
  }
  assert.match(String(await renewReviewClaimOnGitHub({ owner: "o", repo: "r", sha: HEAD, taskId: TASK, runId: RUN,
    ledgerPath: "/dev/null/ledger.ndjson" })), /could not be renewed/);

  t.mock.timers.enable({ apis: ["setInterval"] });
  let renewals = 0;
  const kept: string[] = [];
  keepReviewClaimRenewed(async () => { renewals += 1; return renewals === 2 ? "refused once" : undefined; }, (reason) => kept.push(reason));
  t.mock.timers.tick(REVIEW_CLAIM_RENEW_MS - 1);
  assert.equal(renewals, 0);
  t.mock.timers.tick(1);
  assert.equal(renewals, 1);
  t.mock.timers.tick(10 * REVIEW_LOCK_TTL_MS);
  assert.equal(renewals, Math.floor(REVIEW_LOCK_TTL_MS / REVIEW_CLAIM_RENEW_MS), "a hung review stops renewing");
  await Promise.resolve();
  assert.deepEqual(kept, ["refused once"]);
  const stop = keepReviewClaimRenewed(async () => { renewals = -1; return undefined; }, () => {});
  stop();
  t.mock.timers.tick(REVIEW_CLAIM_RENEW_MS * 2);
  assert.notEqual(renewals, -1, "a finished review renews nothing");
});

test("W1-T18701 criterion 3: only a review that posts under a person's login renews its claim", (t) => {
  assert.equal(claimRenewalForLogin({ GH_APP_ID: "12" }), undefined);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = claimRenewalForLogin({})!({ owner: "o", repo: "r", sha: HEAD, taskId: TASK, runId: RUN, ledgerPath: writeLedger([], { scope: t }).path });
  stop();
});

test("W1-T18701 criterion 4: the review command renews the claim it posted and stops when the review ends", async (t) => {
  const root = dirname(writeLedger([], { scope: t }).path);
  mkdirSync(join(root, "state"));
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: () => undefined, reviewWorktreeAsync: { fetch: () => {} }, reviewPostedDescription: () => "fixture",
    materializeReviewWorktree: () => assert.fail("forbidden real materialization"),
    realDeps: () => assert.fail("forbidden default worker graph"),
    liveWorkerRunIds: new Set<string>(), reviewWorkerLockId: (id: string) => `fixture-${id}`,
  } as unknown as ReviewCommandHost;
  for (const posted of [true, false]) {
    const events: string[] = [];
    const deps: ReviewCommandDeps = {
      fetchView: () => ({ headRefOid: head, headRefName: "codex/t18701", number: PR, url: URL,
        body: "## Acceptance\n- it works | grep: review in src/lib/review.ts\n" }),
      fetchHead: () => {}, loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
      postReviewPending: (async () => ({ posted, ...(posted ? {} : { reason: "held", heldByRun: "review-other" }) })) as never,
      renewClaim: (claim) => { events.push(`renews ${claim.sha === head}`); return () => { events.push("stopped"); }; },
      materialize: (() => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } })) as never,
      runReview: (async () => { events.push("review"); throw new Error("fixture ends the review"); }) as never,
    };
    await reviewCommand(host, "codex/t18701", ["--repo", "o/r"], deps).catch((error: Error) => assert.match(error.message, /fixture ends/));
    assert.deepEqual(events, posted ? ["renews true", "review", "stopped"] : ["review"], "a claim it did not post is not its own to renew");
  }
});

test("W1-T18701 criterion 5: invariant:live-claim-keeps-its-hold - a claim renewed within 15 minutes, a hold, and a run this ledger knows still wait", async (t) => {
  const hold = `remudero-review: promise-harvest-incomplete — promise harvest unavailable (owned by run ${RUN})`;
  for (const [minutes, opts] of [[LIMIT - 1, {}], [LIMIT + 5, { live: hold }], [LIMIT + 5, { rowHere: true }]] as const) {
    const waiting = await pass(t, minutes, opts);
    assert.deepEqual(waiting.reviewed, [], waiting.reason);
    assert.equal(waiting.next.posted, false, JSON.stringify(opts));
    assert.equal(waiting.next.heldByRun, RUN);
  }
  assert.equal(reviewClaimUnseenHere(`pending (owned by run ${RUN}) — took over run x: owner orphaned`, RUN, []), true);
  assert.equal(reviewClaimUnseenHere(undefined, RUN, []), false);
});
