/**
 * W1-T17754 — a review the ledger already holds counts on the next pass, even when the open-PR list is older than it.
 *
 * OBSERVED 2026-12-21 on #23093, head 8f194b55: the fleet's own review posted success at 22:46:35Z. At 22:54:33Z a pass
 * deciding from a list read at 22:42:32Z held the head as "the ledger has no matching completed review.posted evidence",
 * asked for another review, and refused that review because "a verdict was already DELIVERED". Nothing merged it.
 *
 * Every stamp below is aged only against the clock each fixture injects, never the wall clock.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import {
  DEFAULT_SWEEP_POLICY, passedSinceListRead, readLiveLedgerRows, reviewAttemptsSettledFromDeliveredSuccess, runSweep, type OpenPrView,
  type SweepDeps,
} from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const TASK = "W1-T17686";
const HEAD = "8f194b55".padEnd(40, "d");
const DIGEST = "v2:b3084448";
const PR_URL = "https://github.com/acme/scratch/pull/23093";
const POSTED_AT = "2026-12-21T22:46:35.290Z";
const LIST_READ_AT = Date.parse("2026-12-21T22:42:32.562Z");
const NOW = Date.parse("2026-12-21T22:54:33.435Z");

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17754-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  // The view a list read at 22:42:32Z holds: an earlier success status from outside the fleet, and no review.posted row yet.
  const pr: OpenPrView = {
    prNumber: 23093, prUrl: PR_URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1797884532615`,
    reviewInputDigest: DIGEST, priorReviewAttemptsForInput: 0, reviewState: "success", reviewVerdictPostedAt: "2026-12-21T22:34:38.000Z",
    checksState: "green", mergeState: "clean", mergeable: true, unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: "2026-12-21T22:42:00.000Z",
  };
  const post = (state: "success" | "failure", over: Record<string, unknown> = {}) => appendLedger(ledgerPath, {
    run_id: "review-PR23093-1797893005698", task_id: TASK, step: "review.posted", ts: POSTED_AT, pr_url: PR_URL, head_sha: HEAD,
    review_input_digest: DIGEST, state, capped: false, plan_only: false, unmet_criteria: [], reasons: [],
    decision_verdict: { state, summary: `remudero-review: ${state}`, criteria: [] }, ...over,
  });
  const armed: number[] = [];
  const reviews: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-t17754", now: () => NOW,
    arm: (p) => { armed.push(p.prNumber); },
    close: () => assert.fail("unexpected close"), escalate: () => assert.fail("unexpected escalation"),
    dispatchFix: () => assert.fail("unexpected fix round"),
    postReview: (p) => { reviews.push(p.prNumber); },
  };
  const run = async (view: Partial<OpenPrView> = {}, over: Partial<SweepDeps> = {}) => {
    await runSweep([{ ...pr, ...view }], { ...deps, ...over }, DEFAULT_SWEEP_POLICY);
    const disposed = readLiveLedgerRows(ledgerPath).filter(r => r.step === "sweep.disposed").at(-1);
    assert.ok(disposed, "the pass disposed the pull request");
    return disposed;
  };
  return { pr, post, armed, reviews, run, lines: () => readLiveLedgerRows(ledgerPath) };
}

test("W1-T17754 criterion 1: a success posted after the list was read is counted, so the pass merges the head instead of asking for another review", async t => {
  const f = fixture(t);
  f.post("success");
  const disposed = await f.run();
  assert.equal(disposed.disposition, "mergeable", JSON.stringify(disposed));
  assert.doesNotMatch(String(disposed.reason), /no matching completed review\.posted evidence/);
  assert.deepEqual(f.armed, [23093], JSON.stringify(disposed));
  assert.deepEqual(f.reviews, []);
});

test("W1-T17754 criterion 2: a GitHub success with no matching success row still asks for the fleet's own review", async t => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ["no row at all", () => {}],
    ["a success for another head", f => f.post("success", { head_sha: "0".repeat(40) })],
    ["a success for another review input", f => f.post("success", { review_input_digest: "v2:other" })],
    ["a success for another pull request", f => f.post("success", { pr_url: "https://github.com/acme/scratch/pull/1" })],
  ];
  for (const [label, seed] of cases) {
    const f = fixture(t);
    seed(f);
    const disposed = await f.run();
    assert.equal(disposed.disposition, "post-review", `${label}: ${JSON.stringify(disposed)}`);
    assert.deepEqual(f.armed, [], label);
  }
  // The newest full verdict decides: a failure, or a hold that judged nothing, never counts as the pass.
  for (const [label, seed] of [
    ["a failure", f => f.post("failure")],
    ["a failure after a success", f => { f.post("success", { ts: "2026-12-21T22:44:00.000Z" }); f.post("failure"); }],
    ["a cannot-evaluate hold", f => f.post("success", { decision_verdict: { state: "success", cannotEvaluate: true, summary: "hold", criteria: [] } })],
  ] as Array<[string, (f: ReturnType<typeof fixture>) => void]>) {
    const f = fixture(t);
    seed(f);
    assert.equal(reviewAttemptsSettledFromDeliveredSuccess(f.pr, true, f.lines()), undefined, label);
  }
});

test("W1-T17754 criterion 3: a head that passed after the list was read is read once more, and the pass decides from that fresh view", async t => {
  // The list still shows no review and no finished checks; GitHub now shows both, and only a fresh read can say so.
  const stale: Partial<OpenPrView> = { reviewState: "none", reviewVerdictPostedAt: undefined, checksState: "pending" };
  const reread = (f: ReturnType<typeof fixture>, reads: number[]): Partial<SweepDeps> => ({
    listReadStartedAtMs: LIST_READ_AT, rereadPrAtAct: (p) => { reads.push(p.prNumber); return { ...f.pr, priorReviewAttemptsForInput: 1 }; } });

  const f = fixture(t);
  f.post("success");
  const reads: number[] = [];
  const disposed = await f.run(stale, reread(f, reads));
  assert.deepEqual(reads, [23093], "one read, of this pull request only");
  assert.equal(disposed.disposition, "mergeable", JSON.stringify(disposed));
  assert.equal(disposed.passed_since_list_reread, true);
  assert.deepEqual(f.armed, [23093]);

  // No extra read when the list is newer than the pass, when the newest verdict is a failure, or when nothing was posted.
  for (const [label, seed] of [
    ["passed before the list", g => g.post("success", { ts: "2026-12-21T22:41:00.000Z" })],
    ["failed since the list", g => g.post("failure")],
    ["no verdict", () => {}],
  ] as Array<[string, (g: ReturnType<typeof fixture>) => void]>) {
    const g = fixture(t);
    seed(g);
    assert.equal(passedSinceListRead(g.pr, LIST_READ_AT, g.lines()), false, label);
  }
  assert.equal(passedSinceListRead(f.pr, undefined, f.lines()), false, "a pass that does not know when its list was read asks for nothing");
});

test("W1-T17754 criterion 4: a failed re-read keeps the listed view, and the ledgered success still counts", async t => {
  const f = fixture(t);
  f.post("success");
  const disposed = await f.run({}, { listReadStartedAtMs: LIST_READ_AT, rereadPrAtAct: () => { throw new Error("HTTP 502"); } });
  assert.match(String(disposed.rollup_reread_error), /HTTP 502/);
  assert.equal(disposed.disposition, "mergeable", JSON.stringify(disposed));
  assert.deepEqual(f.armed, [23093]);
});
