// W1-T18438: an earlier review of this input left a cannot-evaluate hold, and a later review ended with none running. The
// status then has no owner, but the hold still deduped every re-run, so each pass said "re-running" and started nothing.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { noReviewRunningDescription } from "#src/cli/commands/review.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { reviewHeartbeat, reviewInputDigest } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, pendingHoldOwnerProvenDead, runSweep, type SweepDeps } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const PR = 23441;
const URL = `https://github.com/o/r/pull/${PR}`;
const HEAD = "a".repeat(40);
const TASK = "W1-T900026";
const BODY = `Remudero-Task: ${TASK}`;
const RUN = "review-PR23441-1798004825304";
const DIGEST = reviewInputDigest(HEAD, BODY);
const CLAIM = `remudero-review: review in progress (owned by run ${RUN})`;
const ENDED = noReviewRunningDescription(RUN, "the verdict was withheld (required-semantic-timeout); re-review due");
const row = { task_id: TASK, pr_url: URL, pr_number: PR, head_sha: HEAD, review_input_digest: DIGEST };

/** One green head with a cannot-evaluate hold on its input, read by the real view producer and then swept. */
async function swept(t: TestContext, live: string, opts: { beat?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-ended-hold-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const posted = (state: string, at: number): void => appendLedger(ledgerPath, { ...row,
    run_id: "review-PR23441-earlier", step: "review.posted", state, ts: ago(at),
    decision_verdict: { state: "failure", cannotEvaluate: true, criteria: [] } } as unknown as LedgerLine);
  posted("pending", 60);
  appendLedger(ledgerPath, { ...row, run_id: RUN, step: "review.pending_posted", ts: ago(38), host: hostname(),
    owner_pid: process.pid, owner_started_at: ago(38) });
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
  assert.equal(view.reviewInputDigest, DIGEST, "fixture assumption: the rows are of the view's input");
  const reviewed: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-ended-hold", now: () => NOW, rereadPrAtAct: async () => view,
    arm: () => assert.fail("a pending review cannot arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: (candidate) => { reviewed.push(candidate.prNumber); },
    reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
  };
  await runSweep([view], deps, DEFAULT_SWEEP_POLICY);
  const disposed = readLedgerLines(ledgerPath).findLast((line) => line.step === "sweep.disposed");
  return { reviewed, disposed, view, ledgerPath };
}

test("W1-T18438: flow-awaiting-review-checks-green-the-pending-status-says-its-review-ended-and-none-i clears without a person", async (t) => {
  const pass = await swept(t, ENDED);
  assert.deepEqual(pass.reviewed, [PR], String(pass.disposed?.reason));
  assert.equal(pass.disposed?.owner_gone_cause, "review-ended");
  assert.equal(pass.disposed?.acted, true);
});

test("W1-T18438: flow-awaiting-review-checks-green-the-pending-status-says-its-review-ended-and-none-i leaves other blockers held", async (t) => {
  for (const [why, live, opts] of [["the status still names a running review", CLAIM, {}],
    ["the ended run still beats", ENDED, { beat: true }]] as const) {
    const pass = await swept(t, live, opts);
    assert.deepEqual(pass.reviewed, [], `${why}: ${pass.disposed?.reason}`);
  }
  // The hold itself: every other recorded cause keeps it, and so does a verdict already delivered for the input.
  const { view, ledgerPath } = await swept(t, CLAIM);
  const lines = readLedgerLines(ledgerPath) as unknown as Array<Record<string, unknown>>;
  const ended = { ...view, reviewPendingOwnerDead: true, reviewPendingOwnerGone: "review-ended" as const };
  assert.equal(pendingHoldOwnerProvenDead(ended, lines), true, "fixture assumption: the ended review releases this hold");
  for (const cause of ["hold-unread", "heartbeat-silent", "start-failed", "owner-orphaned", "inconclusive-load"] as const) {
    assert.equal(pendingHoldOwnerProvenDead({ ...ended, reviewPendingOwnerGone: cause }, lines), false, cause);
  }
  const delivered = { ...lines.find((line) => line.step === "review.posted"), state: "success" };
  assert.equal(pendingHoldOwnerProvenDead(ended, [delivered, ...lines]), false, "a delivered verdict keeps the hold");
});
