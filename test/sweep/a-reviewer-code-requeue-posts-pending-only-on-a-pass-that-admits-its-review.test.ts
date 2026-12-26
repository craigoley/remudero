/**
 * W1-T13704 — a reviewer-code requeue posts remudero-review pending only on a pass that admits the review.
 *
 * Replays 2026-11-18 13:00Z: after a daemon reboot the W1-T11847 requeue posted pending on #19375 and #19372 from a
 * light pass that admitted neither review, and that pending held both PRs for the 60 min ceiling with no reviewer
 * behind it. The pass's admission is `actionable("post-review")`; a light pass refuses it per PR that lost the bound.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import { REVIEWER_CODE_ADVANCED } from "#src/lib/review.js";
import {
  DEFAULT_SWEEP_POLICY, REVIEW_REQUEUED_STEP, runSweep, type Disposition, type OpenPrView, type ReviewDispatchMode,
  type SweepDeps,
} from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { spentRepairTurn } from "#test/helpers/spent-repair-turn.js";

/** Fixture dates age from the real clock their thresholds read: a fixed date literal crossed sweep.staleDays as the wall
 *  clock moved (expiring-fixture census, W1-T15072). Each date keeps its offset from the
 *  UTC midnight of the file's newest one, so UTC-day boundaries hold; the anchor is yesterday's UTC midnight. */
const MINUTE_MS = 60 * 1000, HOUR_MS = 60 * MINUTE_MS, DAY_MS = 24 * HOUR_MS;
const CLOCK_ANCHOR_MS = Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS;
function clockAt(offsetMs: number): string { return new Date(CLOCK_ANCHOR_MS + offsetMs).toISOString(); }

const PR = 19375;
const URL = `https://github.com/craigoley/remudero/pull/${PR}`;
const TASK = "W1-T90375";
const HEAD = "a".repeat(40);
const DIGEST = "v2:t13704";
const CODE = "c".repeat(40);
const MAIN = "e".repeat(40);
const NOW = Date.parse(clockAt(13 * HOUR_MS + 47000));

function fixture() {
  const ledgerPath = join(makeTempDir("t13704-sweep"), "ledger.ndjson");
  const failed = {
    ts: clockAt(12 * HOUR_MS + 41 * MINUTE_MS + 2000), run_id: "review-original", task_id: TASK, step: "review.posted", state: "failure",
    pr_url: URL, head_sha: HEAD, review_input_digest: DIGEST, reviewer_code_sha: CODE,
  };
  appendLedger(ledgerPath, failed);
  appendLedger(ledgerPath, spentRepairTurn(failed, PR));
  const pr: OpenPrView = {
    prNumber: PR, prUrl: URL, taskId: TASK, headSha: HEAD, reviewInputDigest: DIGEST, reviewState: "failure",
    checksState: "green", unmetCriteria: [{ claim: "the change works", proof: "grep: t in src/x.ts", met: false, reason: "not shown", proof_exec: "executed_fail" }], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: clockAt(12 * HOUR_MS + 41 * MINUTE_MS + 2000),
  };
  const posts: string[] = [];
  const reviews: ReviewDispatchMode[] = [];
  const judged: unknown[] = [];
  const run = async (view: OpenPrView, over: Partial<SweepDeps> = {}) => {
    const deps: SweepDeps = {
      ledgerPath, runId: "DAEMON-1795006451613-7", now: () => NOW,
      reviewerCodeAdvance: {
        judge: async (sha) => { judged.push(sha); return { status: "stale", codeSha: MAIN, originMainSha: MAIN, changedPaths: ["src/lib/review.ts"] }; },
        postPending: async (target) => { posts.push(target.headSha); return { posted: true }; },
      },
      arm: () => assert.fail("a requeued head is never armed on its old verdict"),
      close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
      escalate: () => assert.fail("unexpected escalation"),
      postReview: (_pr, mode = { kind: "full-review" }) => { reviews.push(mode); },
      ...over,
    };
    await withLiveWritesAllowed(() => runSweep([view], deps, DEFAULT_SWEEP_POLICY));
    return readLedgerLines(ledgerPath).findLast((row) => row.step === "sweep.disposed");
  };
  const requeues = () => readLedgerLines(ledgerPath)
    .filter((row) => row.step === REVIEW_REQUEUED_STEP && row.reason === REVIEWER_CODE_ADVANCED);
  return { pr, posts, reviews, judged, run, requeues };
}

/** A light pass that lost this PR's post-review admission: every other disposition is left to the base predicate. */
const notAdmitting = (d: Disposition) => d !== "post-review";

test("W1-T13704 criterion 1: a pass that does not admit the requeued review posts no pending and leaves the delivered verdict showing", async () => {
  const f = fixture();
  const row = await f.run(f.pr, { actionable: notAdmitting });
  assert.deepEqual(f.posts, [], "no pending is posted over the delivered verdict on a pass that admits no review");
  assert.deepEqual(f.reviews, [], "no review is started");
  assert.equal(f.requeues().length, 1, "the requeue itself is still recorded once");
  assert.equal(row?.disposition, "wait", JSON.stringify(row));
  assert.match(String(row?.reason), /requeue waits for a pass that admits its review/, JSON.stringify(row));
  assert.match(String(row?.reason), /delivered verdict stays showing/, JSON.stringify(row));

  // The next non-admitting pass still posts nothing and writes no second requeue row.
  await f.run(f.pr, { actionable: notAdmitting });
  assert.deepEqual(f.posts, []);
  assert.equal(f.requeues().length, 1);
});

test("W1-T13704 criterion 2: a pass that admits the requeued review posts pending and starts the review in that same pass", async () => {
  const f = fixture();
  await f.run(f.pr, { actionable: notAdmitting });
  assert.deepEqual(f.posts, []);
  // The admitting pass that follows: the requeue row is already written, so it posts pending and reviews now.
  const row = await f.run(f.pr, { actionable: () => true });
  assert.deepEqual(f.posts, [HEAD], "pending is posted on the exact head by the admitting pass");
  assert.deepEqual(f.reviews.map((mode) => mode.kind), ["full-review"], "the review starts in the same pass");
  assert.equal(row?.disposition, "post-review", JSON.stringify(row));
  assert.equal(f.requeues().length, 1);

  // A pass with no admission predicate at all (the full sweep) admits too, from a fresh requeue.
  const g = fixture();
  const full = await g.run(g.pr);
  assert.deepEqual(g.posts, [HEAD]);
  assert.deepEqual(g.reviews.map((mode) => mode.kind), ["full-review"]);
  assert.equal(full?.disposition, "post-review", JSON.stringify(full));
});

test("W1-T13704 criterion 3: the requeue still writes one row per head and reviewer-code sha, and a pending head is admitted without a second post", async () => {
  const f = fixture();
  for (let pass = 0; pass < 3; pass++) await f.run(f.pr, { actionable: notAdmitting });
  assert.equal(f.requeues().length, 1, "repeated non-admitting passes add no requeue row");
  assert.deepEqual(f.judged, [CODE], "the reviewer code is judged once; the row is the dedupe");
  const [requeue] = f.requeues();
  assert.equal(requeue?.requeue_key, `${URL}|${HEAD}|${CODE}`);
  assert.equal(requeue?.judged_reviewer_code_sha, CODE);

  // GitHub already shows pending on this head: the admitting pass admits it with no post (the branch W1-T13704 leaves unchanged).
  const pending = { ...f.pr, reviewState: "pending" as const };
  const admitted = await f.run(pending, { actionable: () => true });
  assert.equal(admitted?.disposition, "post-review", JSON.stringify(admitted));
  assert.deepEqual(f.posts, [], "a head already showing pending gets no second post");
  assert.equal(f.reviews.length, 1);
  assert.equal(f.requeues().length, 1, "one requeue row per head and reviewer-code sha");
});

/** W1-T15713: the requeue's own merge read, replayed as #21379 (2026-12-02): three requeued reviews on one conflicting head. */
function probing(f: ReturnType<typeof fixture>, verdicts: Array<"conflict" | "clean" | "unreadable" | "throw">) {
  const probed: string[] = [];
  const advance: NonNullable<SweepDeps["reviewerCodeAdvance"]> = {
    judge: async () => ({ status: "stale", codeSha: MAIN, originMainSha: MAIN, changedPaths: ["src/lib/review.ts"] }),
    postPending: async (target) => { f.posts.push(target.headSha); return { posted: true }; },
    mergeProbe: async (target) => {
      probed.push(target.headSha);
      const verdict = verdicts.shift();
      if (verdict === "throw") throw new Error("probe exploded");
      if (verdict === "conflict") return { verdict, paths: ["src/lib/sweep.ts"], mainSha: MAIN };
      if (verdict === "unreadable") return { verdict, reason: "origin/main could not be fetched (git exited 128)" };
      return { verdict: "clean", tree: "f".repeat(40), mainSha: MAIN };
    },
  };
  return { probed, over: { actionable: () => true, reviewerCodeAdvance: advance } satisfies Partial<SweepDeps> };
}

test("W1-T15713 criterion 1: a reviewer-code requeue on a head that conflicts with main posts no pending and starts no review", async () => {
  const f = fixture();
  const p = probing(f, ["conflict", "conflict", "clean"]);
  const held = await f.run(f.pr, p.over);
  assert.deepEqual(p.probed, [HEAD], "the admitting pass reads the head's merge with main before posting");
  assert.deepEqual(f.posts, [], "no pending is posted on a head that cannot merge");
  assert.deepEqual(f.reviews, [], "no review is started on a head that cannot merge");
  assert.equal(held?.disposition, "wait", JSON.stringify(held));
  assert.match(String(held?.reason), /conflicts with origin\/main eeeeeee \(git merge-tree: src\/lib\/sweep\.ts\)/, JSON.stringify(held));
  assert.equal(f.requeues().length, 1, "the requeue is still recorded once");

  // Every later admitting pass reads the merge again and holds while it conflicts.
  await f.run(f.pr, p.over);
  assert.deepEqual(f.posts, []);
  assert.deepEqual(f.reviews, []);

  // Main moves and the head merges cleanly: the one fresh review is admitted as before.
  const admitted = await f.run(f.pr, p.over);
  assert.deepEqual(f.posts, [HEAD]);
  assert.deepEqual((f.reviews as ReviewDispatchMode[]).map((mode) => mode.kind), ["full-review"]);
  assert.equal(admitted?.disposition, "post-review", JSON.stringify(admitted));
  assert.doesNotMatch(String(admitted?.reason), /merge with origin\/main unread/, JSON.stringify(admitted));
  assert.equal(f.requeues().length, 1);
});

test("W1-T15713: an unread merge never holds the requeued review, and the disposition says it was unread", async () => {
  for (const verdict of ["unreadable", "throw"] as const) {
    const f = fixture();
    const p = probing(f, [verdict]);
    const row = await f.run(f.pr, p.over);
    assert.deepEqual(f.posts, [HEAD], verdict);
    assert.deepEqual(f.reviews.map((mode) => mode.kind), ["full-review"], verdict);
    assert.equal(row?.disposition, "post-review", JSON.stringify(row));
    assert.match(String(row?.reason), verdict === "throw" ? /merge with origin\/main unread \(probe exploded\), so the review proceeds/
      : /merge with origin\/main unread \(origin\/main could not be fetched \(git exited 128\)\), so the review proceeds/, JSON.stringify(row));
  }
});

test("W1-T15713: a head already showing pending is admitted without a merge read", async () => {
  const f = fixture();
  const p = probing(f, ["conflict"]);
  await f.run(f.pr, { actionable: notAdmitting, reviewerCodeAdvance: p.over.reviewerCodeAdvance });
  assert.deepEqual(p.probed, [], "a pass that admits no review reads no merge");
  const row = await f.run({ ...f.pr, reviewState: "pending" }, p.over);
  assert.deepEqual(p.probed, [], "the review in flight is not re-judged by the merge read");
  assert.equal(row?.disposition, "post-review", JSON.stringify(row));
});
