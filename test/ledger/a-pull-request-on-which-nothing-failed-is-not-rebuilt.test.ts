import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger, blockerClearedRow } from "#src/lib/ledger.js";
import type { ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { postReviewPending, postReviewStatusGuarded, reviewInputDigest, type ReviewVerdict } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, NOTHING_FAILED_RERUN, nothingFailedAt, runSweep, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

// PR 170 of the Word Isles repository, 2026-12-23: every check was green and its review ended capped (no proof could run).
// The parked-PR lane recorded "the review runs again" and started nothing, and five minutes later the strike ladder asked
// the fix-progress judge, which named no failure, and closed the pull request for a rebuild.

const MIN = 60_000;
const TASK = "W1-T918106";
const HEAD = "a".repeat(40);
const URL = "https://github.com/acme/remudero/pull/918106";
const BODY = `Remudero-Task: ${TASK}`;
const CAPPED: ReviewVerdict = {
  state: "success", capped: true, planOnly: false, keywordOnly: false, testTheater: false, floorDegraded: false,
  summary: "remudero-review: CAPPED — 0/1 proofs executed",
  criteria: [{ claim: "the change ships", proof: "grep: ships in src/x.ts", met: true, floorMet: true,
    reason: "keyword floor only", proof_exec: "exec_error" }],
};

async function fixture(t: TestContext, over: Partial<OpenPrView> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-nothing-failed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const clock = { now: Date.now() };
  // Cleared blockers give the ladder a measured deadline of one minute, so every pass below is past it.
  for (let i = 0; i < 20; i++) appendLedger(ledgerPath, { run_id: "earlier", task_id: "SWEEP", ...blockerClearedRow({
    pr: 900000 + i, blocker: "plan-proof-unrunnable", startMs: clock.now - 600 * MIN, endMs: clock.now - 599 * MIN }) });
  const digest = reviewInputDigest(HEAD, BODY);
  const calls = { closed: [] as string[], fixed: 0, judged: 0, reviewed: 0, asked: [] as string[], digests: 0 };
  /** One whole review through the real publisher: it claims the head, then records a capped hold. */
  const cappedReview = async (runId: string) => {
    const opts = {
      owner: "acme", repo: "remudero", sha: HEAD, taskId: TASK, runId, ledgerPath, prUrl: URL, reviewInputDigest: digest,
      fetchLifecycle: () => ({ merged: false, closed: false }), fetchCurrentStatusEntry: () => undefined,
      readReviewStatusHistory: async () => ({ kind: "readable" as const, failures: [] }), post: () => {},
    };
    assert.equal((await postReviewPending({ ...opts, fetchStatus: () => ({ statuses: [] }) })).posted, true);
    const held = await postReviewStatusGuarded({ ...opts, state: "success", verdict: CAPPED,
      evidence: "no_evidence", semanticJudgement: { planOnly: false, reviewerOutcome: "success" } });
    assert.ok(held.cappedHold, "the publisher keeps a capped pass pending");
  };
  const pr = {
    prNumber: 918106, prUrl: URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1797993704556`, body: BODY,
    reviewInputDigest: digest, reviewState: "pending", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, isPlanFiling: false, currentMergeBaseSha: "main-tip",
    lastActivityAt: new Date(clock.now - 60 * MIN).toISOString(), ...over,
  } as OpenPrView;
  const parkedPr: ParkedPrHost = {
    planFilingTarget: { owner: "o", repo: "r", checkoutDir: "/unused" },
    readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }), reserveTaskId: () => "W1-T918107",
    landTaskFiles: async () => ({ prUrl: "https://github.com/o/r/pull/99" }), closePr: async () => {},
  };
  const deps = {
    ledgerPath, runId: "sweep-nothing-failed", now: () => clock.now, parkedPr,
    strikeLadder: { readNotes: () => [], appendNote: () => true, readAuthor: async () => "remudero-fleet[bot]",
      readMergeBase: async () => "main-tip", digest: () => { calls.digests++; return { outcome: "opened", reason: "one issue" }; } },
    fixProgressJudge: async () => {
      calls.judged++;
      return { verdict: "change-approach", reason: "Zero rounds have run and no failure is named", approach: "none" };
    },
    readMainRepair: () => ({ sha: "main-tip", committedAt: new Date(clock.now - 120 * MIN).toISOString() }), readMainTip: () => "main-tip",
    readLiveState: (candidate: OpenPrView) => ({ ok: true, state: "OPEN", headSha: candidate.headSha }),
    arm: () => "armed", updateBranch: () => "updated",
    close: (_candidate: OpenPrView, reason: string) => { calls.closed.push(reason); },
    withRebuildCloseFence: async (_pr: OpenPrView, _head: string, writeNote: () => boolean, close: () => Promise<void>) => {
      if (!writeNote()) return { closed: false };
      await close();
      return { closed: true };
    },
    dispatchFix: () => { calls.fixed++; },
    escalate: (_candidate: OpenPrView, reason: string) => { calls.asked.push(reason); },
    postReview: async () => { calls.reviewed++; await cappedReview(`review-again-${calls.reviewed}`); },
    rereadPrAtAct: (candidate: OpenPrView) => candidate,
    reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
  } as unknown as SweepDeps;
  const rows = () => readLedgerLines(ledgerPath);
  const pass = async (view: Partial<OpenPrView> = {}, sweep: typeof runSweep | typeof runSweepLightPass = runSweep) => {
    clock.now += 45 * MIN;
    await sweep([{ ...pr, ...view }], deps, DEFAULT_SWEEP_POLICY);
    const row = rows().findLast((line) => line.step === "sweep.disposed" && line.pr_number === pr.prNumber);
    assert.ok(row);
    return row;
  };
  return { pr, calls, rows, pass, cappedReview, ledgerPath };
}

test("W1-T18106 criterion 1: a green pull request whose review ran no proof gets its review again and is never closed", async (t) => {
  const f = await fixture(t);
  await f.cappedReview("review-first");
  const first = await f.pass();
  assert.equal(first.disposition, "post-review", String(first.reason));
  assert.equal(f.calls.reviewed, 1, "the review really starts again, not only its row");
  assert.deepEqual(f.calls.closed, []);
  assert.equal(f.calls.judged, 0, "no judge is asked about a pull request on which nothing failed");
  assert.equal(f.rows().some((row) => String(row.step).startsWith("sweep.strike_ladder.")), false);
});

test("W1-T18106 criterion 2: an unchanged head gets one re-run and then one issue, with no judge call on any later pass", async (t) => {
  const f = await fixture(t);
  await f.cappedReview("review-first");
  for (let i = 0; i < 6; i++) await f.pass();
  assert.equal(f.calls.reviewed, 1, "one re-run for this head");
  assert.equal(f.calls.asked.length, 1, "one issue once the re-run changed nothing");
  assert.equal(f.rows().filter((row) => row.step === "sweep.review_requeued" && row.reason === NOTHING_FAILED_RERUN).length, 1);
  assert.deepEqual(f.calls.closed, []);
  assert.equal(f.calls.judged, 0);
  assert.equal(f.calls.digests, 0);
  assert.equal(f.calls.fixed, 0);
});

test("W1-T18106 criterion 3: stuck checks with no failure never close the pull request and ask no judge", async (t) => {
  const f = await fixture(t, { checksState: "pending", reviewState: "success" });
  for (let i = 0; i < 8; i++) await f.pass();
  assert.deepEqual(f.calls.closed, []);
  assert.equal(f.calls.judged, 0);
  assert.equal(f.calls.reviewed, 0, "a review cannot clear stuck checks");
  assert.equal(f.calls.asked.length, 1, "the stall still reaches a person once");
});

test("W1-T18106 criterion 4: invariant:a-real-failure-is-still-rebuilt — a red check, a failed review, an unmet criterion or a conflict still reaches the rebuild", async (t) => {
  const green = (await fixture(t)).pr;
  assert.equal(nothingFailedAt(green), true, "control");
  for (const over of [{ checksState: "red" }, { reviewState: "failure" }, { mergeState: "dirty" }, { mergeable: false },
    { ciFailures: [{ name: "build", logTail: "broken" }], checksState: "red" },
    { unmetCriteria: [{ claim: "needs a fix", met: false, proof: "unit test: fix", reason: "broken" }] }] as Partial<OpenPrView>[]) {
    assert.equal(nothingFailedAt({ ...green, ...over } as OpenPrView), false, JSON.stringify(over));
  }
  const red = await fixture(t, { checksState: "red", reviewState: "success", priorStrikes: DEFAULT_SWEEP_POLICY.strikeCap,
    ciFailures: [{ name: "ci (3/8)", logTail: "not ok 7 - a broken invariant\n at test/ladder.test.ts:12:1" }],
    strikeHistory: [{ strike: 1, round: "fresh", unmetCount: 1, ciGreen: false }],
    progressEscalation: { judged: true, reason: "judged" } } as unknown as Partial<OpenPrView>);
  for (let i = 0; i < 2 && red.calls.closed.length === 0; i++) await red.pass();
  assert.ok(red.calls.closed.length > 0, "a red pull request with its rounds spent is still closed for a rebuild");
});

test("W1-T19876 criterion 1: a light pass starts the one review again that it asked for", async (t) => {
  const f = await fixture(t);
  await f.cappedReview("review-first");
  await f.pass({}, runSweepLightPass);
  const started = await f.pass({}, runSweepLightPass);
  assert.equal(started.acted, true, String(started.stand_down_reason));
  assert.equal(f.calls.reviewed, 1, "the review runs without a full pass");
});

test("W1-T19876 criterion 2: the review a light pass runs again is still the only one for its head", async (t) => {
  const f = await fixture(t);
  await f.cappedReview("review-first");
  for (let i = 0; i < 6; i++) await f.pass({}, runSweepLightPass);
  assert.equal(f.calls.reviewed, 1);
  assert.equal(f.rows().filter((row) => row.step === "sweep.review_requeued").length, 1);
  assert.deepEqual(f.calls.closed, []);
});

test("W1-T19876 criterion 3: a light pass starts no such review on a draft, a plan filing, a red check or a conflict", async (t) => {
  for (const over of [{ isDraft: true }, { isPlanFiling: true }, { checksState: "red", ciFailures: [{ name: "build", logTail: "broken" }] },
    { mergeable: false, mergeState: "dirty" }] as Partial<OpenPrView>[]) {
    const f = await fixture(t);
    await f.cappedReview("review-first");
    await f.pass({}, runSweepLightPass);
    assert.equal(f.rows().some((row) => row.step === "sweep.review_requeued"), true, "control: the review was asked for");
    await f.pass(over, runSweepLightPass);
    assert.equal(f.calls.reviewed, 0, JSON.stringify(over));
  }
});
