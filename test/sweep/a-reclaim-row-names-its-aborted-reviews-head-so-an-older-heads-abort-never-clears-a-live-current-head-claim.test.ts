/**
 * W1-T18990 — a `review.in_process_reclaimed` row names the head of the review it aborted, not the pull request's listed head.
 *
 * The abort finds its review by pull request number, so it can stop an older head's review while a review of the listed head
 * runs beside it. A reader ends every claim on the head such a row names, so the listed head's live review lost its claim.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import {
  DEFAULT_SWEEP_POLICY, REVIEW_IN_PROCESS_RECLAIMED_STEP, reviewInFlightOnHead, runSweepLightPass, trackInFlightReview,
  type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const CEILING_MS = DEFAULT_SWEEP_POLICY.pendingCeilingMinutes * 60_000;
const OLDER = "a2777c00".padEnd(40, "0");
const LISTED = "974306eb".padEnd(40, "0");
let nextPr = 918_990;

/** One pull request, its ledger, and light passes over it. Each test takes a number of its own: the lane state is per process. */
function fixture(t: TestContext) {
  const prNumber = nextPr++;
  const ledgerPath = join(ownedFixtureDir(t, "w1t18990").dir, "ledger.ndjson");
  const prUrl = `https://github.com/acme/scratch/pull/${prNumber}`;
  const taskId = `PR-${prNumber}`;
  const view = (over: Partial<OpenPrView> = {}): OpenPrView => ({ prNumber, prUrl, taskId, reviewState: "none", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: "2026-12-26T11:00:00Z", createdAt: "2026-12-26T11:00:00Z", headSha: LISTED,
    autoMergeArmed: false, ...over });
  const pending = () => view({ reviewState: "pending", reviewPendingSince: new Date(NOW).toISOString() });
  const pass = (prs: OpenPrView[], now: number, over: Partial<SweepDeps> = {}) => runSweepLightPass(prs, { arm: () => {}, close: () => {},
    dispatchFix: () => {}, escalate: () => {}, postReview: () => {}, ledgerPath, runId: "SWEEP-T18990", now: () => now, ...over }, DEFAULT_SWEEP_POLICY);
  /** A review whose lane ignores its abort until the test ends, tracked as the daemon tracks one. */
  const stuck = (headSha: string | undefined) => {
    let finish!: () => void;
    const work = trackInFlightReview(new Promise<void>((resolve) => { finish = resolve; }), { prNumber, taskId, headSha, admittedAtMs: NOW });
    t.after(async () => { finish(); await work; });
  };
  /** The listed head's own review, admitted by a light pass and still running. */
  const admitListed = async () => {
    let finish!: () => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    const first = pass([view()], NOW, { postReview: async () => { began(); await new Promise<void>((resolve) => { finish = resolve; }); } });
    await started;
    t.after(async () => { finish(); await first; });
  };
  const claim = (headSha: string, runId: string) => appendLedger(ledgerPath, { run_id: runId, task_id: taskId, step: "review.pending_posted",
    pr_url: prUrl, head_sha: headSha });
  const reclaims = () => readLedgerLines(ledgerPath).filter((row) => row.step === REVIEW_IN_PROCESS_RECLAIMED_STEP)
    .map((row) => [row.outcome, row.head_sha]);
  const inFlight = () => reviewInFlightOnHead(pending(), readLedgerLines(ledgerPath), () => true);
  return { pending, pass, stuck, admitListed, claim, reclaims, inFlight };
}

test("W1-T18990 criterion 1: an older head's in-process abort writes its aborted and released rows under that head", async (t) => {
  const f = fixture(t);
  f.stuck(OLDER);
  await f.admitListed();
  await f.pass([f.pending()], NOW + CEILING_MS + 60_000);
  await f.pass([f.pending()], NOW + CEILING_MS + 120_000);
  assert.deepEqual(f.reclaims(), [["aborted", OLDER], ["released-unsettled", OLDER]]);
});

test("W1-T18990: a reclaimed review whose pull request left the list is still named by its own head", async (t) => {
  const f = fixture(t);
  f.stuck(OLDER);
  await f.admitListed();
  await f.pass([f.pending()], NOW + CEILING_MS + 60_000);
  await f.pass([{ ...f.pending(), prNumber: 1, prUrl: "https://github.com/acme/scratch/pull/1", taskId: "PR-1", reviewState: "none", headSha: "c".repeat(40) }],
    NOW + CEILING_MS + 120_000);
  assert.deepEqual(f.reclaims(), [["aborted", OLDER], ["released-unsettled", OLDER]]);
});

test("W1-T18990 criterion 2: an older head's reclaim leaves a live current-head review claim standing", async (t) => {
  const f = fixture(t);
  f.stuck(OLDER);
  await f.admitListed();
  f.claim(OLDER, "review-older");
  f.claim(LISTED, "review-listed");
  assert.equal(f.inFlight(), "review-listed", "the control: the claim stands before the reclaim");
  await f.pass([f.pending()], NOW + CEILING_MS + 60_000);
  assert.equal(f.reclaims().length, 1, "the older head's review was reclaimed");
  assert.equal(f.inFlight(), "review-listed");
});

test("W1-T18990 criterion 3: a reclaim of the listed head's own stuck review still ends that head's claim", async (t) => {
  const f = fixture(t);
  f.stuck(LISTED);
  await f.admitListed();
  f.claim(LISTED, "review-listed");
  await f.pass([f.pending()], NOW + CEILING_MS + 60_000);
  assert.deepEqual(f.reclaims(), [["aborted", LISTED]]);
  assert.equal(f.inFlight(), undefined);
});

test("W1-T18990 criterion 4: a headless review's reclaim row still names the listed head", async (t) => {
  const f = fixture(t);
  f.stuck(undefined);
  await f.admitListed();
  await f.pass([f.pending()], NOW + CEILING_MS + 60_000);
  assert.deepEqual(f.reclaims(), [["aborted", LISTED]]);
});
