import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  DEFAULT_SWEEP_POLICY, runSweep, runSweepLightPass, selectReviewAdmissions,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";

const TASK = "W1-T90447";

function fixture(t: TestContext) {
  const root = makeTempDir("t13847-review");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "ledger.ndjson");
  const now = Date.now();
  const pr: OpenPrView = {
    prNumber: 19447, prUrl: "https://github.com/craigoley/remudero/pull/19447", taskId: TASK,
    headSha: "a".repeat(40), reviewInputDigest: "v2:t13847", reviewState: "success", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(now - 60_000).toISOString(),
  };
  appendLedger(ledgerPath, {
    ts: new Date(now - 60_000).toISOString(), run_id: "original", task_id: TASK, step: "review.posted",
    pr_url: pr.prUrl, head_sha: pr.headSha, review_input_digest: pr.reviewInputDigest,
    // A pass that names its reviewer code is kept; one that names none is still requeued.
    state: "success",
  });
  const posts: string[] = [], reviews: string[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "t13847", now: () => now,
    reviewerCodeAdvance: {
      judge: async () => ({ status: "stale", codeSha: "c".repeat(40), originMainSha: "e".repeat(40),
        changedPaths: ["src/lib/review.ts"] }),
      postPending: async (view) => { posts.push(view.headSha); return { posted: true }; },
      mergeProbe: async () => ({ verdict: "clean", tree: "f".repeat(40) }),
    },
    arm: () => assert.fail("stale verdict must not arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: (view) => { reviews.push(view.headSha); },
  };
  const queue = async () => {
    await withLiveWritesAllowed(() => runSweep([pr], { ...deps, actionable: () => false }, DEFAULT_SWEEP_POLICY));
    const row = readLedgerLines(ledgerPath).findLast(r => r.step === "sweep.disposed");
    assert.equal(row?.disposition, "wait");
    assert.match(String(row?.reason), /the delivered verdict names no full reviewer-code sha/);
    assert.deepEqual(posts, []);
  };
  const select = (view = pr, lines = readLedgerLines(ledgerPath)) => selectReviewAdmissions(
    [view], DEFAULT_SWEEP_POLICY, now, { delivered: new Set(), refused: new Set() },
    1, 0, undefined, undefined, false, lines,
  );
  return { pr, deps, posts, reviews, queue, select, ledgerPath };
}

test("W1-T13847: flow-awaiting-review-reviewer-code-sha-is-materially-behind-origin-main clears without a person", async (t) => {
  const f = fixture(t);
  await f.queue();
  assert.deepEqual(f.select().spawning.map(pr => pr.headSha), [f.pr.headSha]);
  await withLiveWritesAllowed(() => runSweepLightPass([f.pr], f.deps, DEFAULT_SWEEP_POLICY));
  assert.deepEqual(f.posts, [f.pr.headSha]);
  assert.deepEqual(f.reviews, [f.pr.headSha], "the owning light pass starts the requeued review");
  assert.equal(readLedgerLines(f.ledgerPath).findLast(r => r.step === "sweep.disposed")?.disposition, "post-review");
});

test("W1-T13847: flow-awaiting-review-reviewer-code-sha-is-materially-behind-origin-main leaves other blockers held", async (t) => {
  const f = fixture(t);
  await f.queue();
  assert.deepEqual(f.select().spawning, [f.pr], "positive control: this requeue is visible");
  for (const over of [{ isDraft: true }, { checksState: "red" as const }, { mergeState: "dirty" as const }]) {
    const view = { ...f.pr, ...over };
    assert.deepEqual(f.select(view).spawning, [], JSON.stringify(over));
  }
  assert.deepEqual(f.select({ ...f.pr, headSha: "b".repeat(40) }).spawning, [], "a requeue belongs to its exact head");
  appendLedger(f.ledgerPath, {
    run_id: "fresh", task_id: TASK, step: "review.posted", state: "success",
    pr_url: f.pr.prUrl, head_sha: f.pr.headSha, review_input_digest: f.pr.reviewInputDigest,
    reviewer_code_sha: "e".repeat(40),
  });
  assert.deepEqual(f.select().spawning, [], "a replacement verdict consumes the request");
});
