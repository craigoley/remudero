// W1-T15805: a review that threw after its claim wrote one `review.run_threw` row (W1-T15804), yet its pending status still named
// it, so a second review of the head was refused until the stale reclaim window. The row now counts as an ended owner, for the
// claim post and for the sweep's view of the claim.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { postReviewPending, reviewInputDigest, reviewRunThrew } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type SweepDeps } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const PR = 15805;
const URL = `https://github.com/o/r/pull/${PR}`;
const HEAD = "b".repeat(40);
const OTHER_HEAD = "c".repeat(40);
const TASK = "W1-T900805";
const BODY = `Remudero-Task: ${TASK}`;
const RUN = "review-PR15805-1798100000000";
const OTHER_RUN = "review-PR15805-1798100999999";
const DIGEST = reviewInputDigest(HEAD, BODY);
const CLAIM = `remudero-review: review in progress (owned by run ${RUN})`;
const row = { task_id: TASK, pr_url: URL, pr_number: PR, head_sha: HEAD, review_input_digest: DIGEST };

type Ending = { run?: string; head?: string };

/** A ledger holding `RUN`'s young claim (its owner pid is this live process) and, per `endings`, the ending rows written. */
function ledgerWith(t: TestContext, endings: Ending[]): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t15805-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  appendLedger(ledgerPath, { ...row, run_id: RUN, step: "review.pending_posted", ts: ago(5), host: hostname(), owner_pid: process.pid,
    owner_started_at: ago(5) });
  for (const ending of endings) {
    appendLedger(ledgerPath, { ...row, run_id: ending.run ?? RUN, head_sha: ending.head ?? HEAD, step: "review.run_threw", lane: "review",
      error_class: "Error", ts: ago(2) });
  }
  return ledgerPath;
}

/** A second review's claim over the head whose live status names `RUN`; its owner process reads as live. */
async function secondClaim(ledgerPath: string) {
  const posts: string[] = [];
  const result = await postReviewPending({
    owner: "o", repo: "r", sha: HEAD, taskId: TASK, prUrl: URL, runId: "review-PR15805-next", ledgerPath, reviewInputDigest: DIGEST,
    ownerIdentity: { pid: process.pid, startedAt: ago(0) }, fetchLifecycle: () => ({ merged: false, closed: false }),
    fetchStatus: () => ({ statuses: [{ context: "remudero-review", state: "pending", description: CLAIM, created_at: ago(5) }] }),
    assessPendingOwner: () => "active", post: (status) => { posts.push(status.description ?? ""); },
  });
  return { result, posts, claims: readLedgerLines(ledgerPath).filter((line) => line.step === "review.pending_posted") };
}

/** The head read by the real view producer, with `RUN`'s pending status live on a green head, then swept. */
async function viewed(ledgerPath: string) {
  const pull = { number: PR, html_url: URL, head: { ref: `run-${TASK}-1`, sha: HEAD }, updated_at: ago(5), created_at: ago(120),
    body: BODY, auto_merge: null, state: "open" };
  const statuses = [{ context: "remudero-review", state: "pending", id: 9001, description: CLAIM, created_at: ago(5) }];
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
  assert.ok(view);
  assert.equal(view.checksState, "green", "fixture assumption: the head is green");
  assert.equal(view.reviewState, "pending", "fixture assumption: the status is pending");
  const reviewed: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-t15805", now: () => NOW, rereadPrAtAct: async () => view,
    arm: () => assert.fail("a pending review cannot arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: (candidate) => { reviewed.push(candidate.prNumber); },
    reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
  };
  await runSweep([view], deps, DEFAULT_SWEEP_POLICY);
  const disposed = readLedgerLines(ledgerPath).findLast((line) => line.step === "sweep.disposed");
  return { view, reviewed, disposed };
}

test("W1-T15805 criterion 1: a claim whose run ended with a throw is taken over at once", async (t) => {
  const r = await secondClaim(ledgerWith(t, [{}]));
  assert.equal(r.result.posted, true, String(r.result.reason));
  assert.deepEqual(r.posts, [`pending (owned by run review-PR15805-next) — re-review of run ${RUN}, whose run ended with a throw`]);
  assert.doesNotMatch(r.posts[0]!, /stale/, "the takeover is a re-review of the ended run, not a stale takeover");
  assert.equal(r.claims.at(-1)?.run_id, "review-PR15805-next");
  assert.equal(r.claims.at(-1)?.took_over_run_id, RUN, "the claim names the ended run it took over");
});

test("W1-T15805 criterion 2: an ended owner is a proven-dead owner in the sweep view", async (t) => {
  const pass = await viewed(ledgerWith(t, [{}]));
  assert.equal(pass.view.reviewPendingOwnerDead, true);
  assert.equal(pass.view.reviewPendingOwnerGone, "owner-ended");
  assert.equal(pass.view.reviewPendingOwnerGoneReason, RUN);
  assert.deepEqual(pass.reviewed, [PR], `the head is admitted without the stale reclaim: ${pass.disposed?.reason}`);
  assert.equal(pass.disposed?.owner_gone_cause, "owner-ended");
});

test("W1-T15805 criterion 3: invariant:one-live-review-owner-kept — a live young claim with no ending row still holds", async (t) => {
  const ledgerPath = ledgerWith(t, []);
  const held = await secondClaim(ledgerPath);
  assert.equal(held.result.posted, false);
  assert.equal(held.result.heldByRun, RUN);
  assert.deepEqual(held.posts, []);
  const pass = await viewed(ledgerPath);
  assert.notEqual(pass.view.reviewPendingOwnerDead, true);
  assert.deepEqual(pass.reviewed, []);
});

test("W1-T15805 criterion 4: invariant:ended-owner-is-head-scoped — an ending row for another head releases nothing", async (t) => {
  for (const ending of [{ head: OTHER_HEAD }, { run: OTHER_RUN }, { run: OTHER_RUN, head: OTHER_HEAD }]) {
    const ledgerPath = ledgerWith(t, [ending]);
    const held = await secondClaim(ledgerPath);
    assert.equal(held.result.posted, false, JSON.stringify(ending));
    assert.equal(held.result.heldByRun, RUN, JSON.stringify(ending));
    const pass = await viewed(ledgerPath);
    assert.notEqual(pass.view.reviewPendingOwnerDead, true, JSON.stringify(ending));
    assert.deepEqual(pass.reviewed, [], JSON.stringify(ending));
  }
  const lines = readLedgerLines(ledgerWith(t, [{ head: OTHER_HEAD }, { run: OTHER_RUN }]));
  assert.equal(reviewRunThrew(lines, RUN, HEAD, { prUrl: URL }), false);
  assert.equal(reviewRunThrew(lines, RUN, OTHER_HEAD, { prUrl: "https://github.com/o/r/pull/1" }), false, "another PR's row is not read");
});
