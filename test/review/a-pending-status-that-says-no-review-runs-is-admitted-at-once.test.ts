// OBSERVED 2026-12-23 on Console #4452: a review withheld its verdict at 06:17:34Z and its status said "no review running". At
// 06:26:20Z the sweep still read that status as "a review is already in flight, waiting", until the 60 minute ceiling.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { noReviewRunningDescription } from "#src/cli/commands/review.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { postReviewPending, reviewHeartbeat, reviewInputDigest, reviewPendingDescriptionWithOwner } from "#src/lib/review.js";
import { REVIEWER_DURATION_TAIL } from "#src/lib/reviewer-duration-tail.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type SweepDeps } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const PR = 4452;
const URL = `https://github.com/o/r/pull/${PR}`;
const HEAD = "a".repeat(40);
const TASK = "W1-T900025";
const BODY = `Remudero-Task: ${TASK}`;
const RUN = "review-PR4452-1798004825304";
const DIGEST = reviewInputDigest(HEAD, BODY);
const CLAIM = `remudero-review: review in progress (owned by run ${RUN})`;
/** The text the real review command posts over its own claim when its verdict was withheld. */
const ENDED = noReviewRunningDescription(RUN, `the verdict was withheld (${REVIEWER_DURATION_TAIL}); re-review due`);
const row = { task_id: TASK, pr_url: URL, pr_number: PR, head_sha: HEAD, review_input_digest: DIGEST };

/** One green head whose newest status is `live`, read by the real view producer and then swept. `ranHere` puts the ended run's
 *  rows in this ledger, as on the machine that ran it; its owner process, a daemon, is alive. */
async function swept(t: TestContext, live: string, opts: { ranHere?: boolean; beat?: boolean; withheld?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-ended-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  let before: string | undefined;
  const claimRow = (run_id: string, at: number): void => {
    appendLedger(ledgerPath, { ...row, run_id, step: "review.pending_posted", ts: ago(at), host: hostname(), owner_pid: process.pid,
      owner_started_at: ago(at), ...(before === undefined ? {} : { took_over_run_id: before }) });
    before = run_id;
  };
  const withheldRow = (run_id: string, at: number): void => appendLedger(ledgerPath, { ...row, run_id,
    step: "review.semantic_incomplete", reason: "required-semantic-timeout", reviewer_outcome: "timeout", provider: "claude", ts: ago(at) });
  for (let i = 1; i < (opts.withheld ?? 0); i++) { claimRow(`review-PR4452-${i}`, 90 - i * 10); withheldRow(`review-PR4452-${i}`, 85 - i * 10); }
  if (opts.ranHere) { claimRow(RUN, 38); withheldRow(RUN, 9); }
  if (opts.beat) {
    reviewHeartbeat((line) => appendLedger(ledgerPath, line as LedgerLine), () => Date.now(),
      { runId: RUN, headSha: HEAD, prNumber: PR })("judge");
  }
  const pull = { number: PR, html_url: URL, head: { ref: `run-${TASK}-1`, sha: HEAD }, updated_at: ago(9), created_at: ago(120),
    body: BODY, auto_merge: null, state: "open" };
  const statuses = [{ context: "remudero-review", state: "pending", id: 9002, description: live, created_at: ago(9) },
    { context: "remudero-review", state: "pending", id: 9001, description: CLAIM, created_at: ago(38) }];
  const [view] = await buildOpenPrViewsAsync("o", "r", ledgerPath, {
    requiredContexts: () => ["ci-gate"], assessPendingOwner: () => "active",
    fetchAsync: async (args: string[]) => {
      const path = args.at(-1)!;
      if (path.includes("state=open")) return [pull];
      if (path.includes("/statuses")) return statuses;
      if (path.includes("check-runs")) return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success",
        started_at: ago(110), completed_at: ago(100) }] };
      if (path.includes("/status")) return { statuses: statuses.slice(0, 1) };
      if (path.endsWith(`/pulls/${PR}`)) return { ...pull, mergeable: true, mergeable_state: "blocked" };
      return [];
    },
  });
  assert.ok(view);
  assert.equal(view.checksState, "green", "fixture assumption: the head is green");
  assert.equal(view.reviewState, "pending", "fixture assumption: the status is pending");
  const reviewed: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-ended-review", now: () => NOW, rereadPrAtAct: async () => view,
    arm: () => assert.fail("a pending review cannot arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: (candidate) => { reviewed.push(candidate.prNumber); },
    reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
  };
  await runSweep([view], deps, DEFAULT_SWEEP_POLICY);
  const disposed = readLedgerLines(ledgerPath).findLast((line) => line.step === "sweep.disposed");
  return { ledgerPath, reviewed, disposed, view };
}

/** The next run's own claim on that head, through the real publisher. */
function claim(ledgerPath: string, live: string | "unread") {
  const posts: string[] = [];
  return postReviewPending({
    owner: "o", repo: "r", sha: HEAD, taskId: TASK, prUrl: URL, runId: "review-PR4452-next", ledgerPath, reviewInputDigest: DIGEST,
    ownerIdentity: { pid: process.pid, startedAt: ago(0) }, fetchLifecycle: () => ({ merged: false, closed: false }),
    fetchStatus: () => {
      if (live === "unread") throw new Error("status unreadable");
      return { statuses: [{ context: "remudero-review", state: "pending", description: live, created_at: ago(9) }] };
    },
    assessPendingOwner: () => "active", post: (status) => { posts.push(status.description ?? ""); },
  }).then((result) => ({ result, posts }));
}

test("W1-T18025 criterion 1: a green head whose live status says its review ended with none running is offered to the review lane on the next pass, also when another machine ran that review", async (t) => {
  for (const ranHere of [true, false]) {
    for (const live of [ENDED, noReviewRunningDescription(RUN)]) {
      const pass = await swept(t, live, { ranHere });
      assert.deepEqual(pass.reviewed, [PR], `${live} (ran here: ${ranHere}): ${pass.disposed?.reason}`);
      assert.equal(pass.disposed?.owner_gone_cause, "review-ended");
      assert.match(String(pass.disposed?.reason), new RegExp(`says its review ended and none is running \\(run ${RUN}\\)`));
      // The admitted review's own claim must be taken too, or the pass would offer the head for nothing.
      const next = await claim(pass.ledgerPath, live);
      assert.equal(next.result.posted, true, String(next.result.reason));
      assert.deepEqual(next.posts, [`pending (owned by run review-PR4452-next) — took over run ${RUN}: its review had ended`]);
    }
  }
});

test("W1-T18025 criterion 2: invariant:running-review-still-holds — a status of a review in progress, a hold that quotes the words later, and a fresh heartbeat still wait", async (t) => {
  const quoted = reviewPendingDescriptionWithOwner("remudero-review: pending — no review running; re-review due", RUN);
  for (const live of [CLAIM, quoted, `pending (owned by run ${RUN}) — host load; no review running: later`]) {
    const pass = await swept(t, live, { ranHere: true });
    assert.deepEqual(pass.reviewed, [], live);
    assert.equal(pass.disposed?.disposition, "wait", live);
    assert.equal((await claim(pass.ledgerPath, live)).result.posted, false, live);
  }
  const beating = await swept(t, ENDED, { ranHere: true, beat: true });
  assert.deepEqual(beating.reviewed, []);
  assert.match(String(beating.disposed?.reason), /heartbeat fresh .* already in flight, waiting/);
  assert.equal((await claim(beating.ledgerPath, ENDED)).result.heldByRun, RUN);
  const unread = await swept(t, ENDED, { ranHere: true });
  const held = (await claim(unread.ledgerPath, "unread")).result;
  assert.equal(held.posted, false, "an unread status proves no end");
  assert.match(String(held.reason), /already pending .* its live status could not be read: Error: status unreadable/);
});

test("W1-T18025 criterion 3: invariant:withheld-ladder-kept — a head withheld before keeps its place on the withheld ladder", async (t) => {
  const pass = await swept(t, ENDED, { ranHere: true, withheld: 2 });
  assert.match(String(pass.disposed?.reason), /withheld its verdict 2 times at head/, JSON.stringify(pass.disposed));
});
