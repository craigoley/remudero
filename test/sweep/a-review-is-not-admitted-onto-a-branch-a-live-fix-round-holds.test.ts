/**
 * W1-T16959 — THE SWEEP DOES NOT ADMIT A REVIEW ONTO A BRANCH A LIVE FIX ROUND HOLDS.
 *
 * A review admitted onto a head whose branch a live fix round holds only stands down again once the round moves the
 * head, and a long round loops admit-then-stand-down every pass. The review admission now asks fixRoundHoldsBranch
 * first, before it claims a review slot. The probe below is the real fixRoundHoldsBranch over a branch claim the real
 * acquireFixRoundClaim took under fixBranchClaimKey, and the ledger is a real file the sweep reads.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { defaultIsPidAlive } from "#src/lib/drain-lock.js";
import { appendLedger } from "#src/lib/ledger.js";
import {
  DEFAULT_SWEEP_POLICY,
  acquireFixRoundClaim,
  fixRoundClaimEnded,
  fixRoundClaimId,
  fixRoundHoldsBranch,
  readLiveLedgerRows,
  runSweep,
  type OpenPrView,
  type ReviewDispatchMode,
  type SweepDeps,
} from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { fixBranchClaimKey } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;

const OWNER = "craigoley";
const REPO = "remudero";
const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const BOUND_MS = 4 * 3_600_000;
const SWEEP_RUN = "DAEMON-1797670000000";
const iso = (ms: number): string => new Date(ms).toISOString();

interface Head { prNumber: number; task: string; branch: string; head: string; url: string }
const head = (prNumber: number, fill: string): Head => {
  const task = `W1-T9${prNumber}`;
  return { prNumber, task, branch: `run-${task}-1797600000000`, head: fill.repeat(40),
    url: `https://github.com/${OWNER}/${REPO}/pull/${prNumber}` };
};
const HELD = head(22901, "a");
const OTHER = head(22902, "b");
const roundOf = (h: Head) => `work-fix-dispatch-${h.task}-1797669000000-f00d`;

function view(h: Head, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: h.prNumber, prUrl: h.url, taskId: h.task, headRefName: h.branch, headSha: h.head,
    reviewInputDigest: `v2:${h.prNumber}`, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, createdAt: iso(NOW - 3_600_000), lastActivityAt: iso(NOW - 3_600_000), ciFailures: [], ...over,
  };
}

/** One world: a ledger file, an inflight dir, a live fix round's branch claim on HELD, and the real probe over it. */
function world(t: TestContext, opts: { probe?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16959-`));
  const ledgerPath = join(root, "ledger.ndjson");
  const inflightDir = join(root, "state", "inflight");
  const claimKeyFor = (branch: string) => fixBranchClaimKey(OWNER, REPO, branch);
  const claimRunId = fixRoundClaimId(SWEEP_RUN, HELD.prNumber, NOW - 600_000);
  // The fix lane's own dispatch row for the round on HELD (trimmed of its model and diff fields).
  appendLedger(ledgerPath, { ts: iso(NOW - 590_000), run_id: roundOf(HELD), task_id: HELD.task, step: "fix.dispatch",
    lane: "sweep-fix", pr_number: HELD.prNumber, repair_pr_url: HELD.url, head_sha: HELD.head, strike: 1, strike_cap: 2 });
  const claim = acquireFixRoundClaim(inflightDir, claimKeyFor(HELD.branch), claimRunId,
    (id) => fixRoundClaimEnded(ledgerPath, id));
  t.after(() => { claim?.handle.release(); rmSync(root, { recursive: true, force: true }); });
  assert.ok(claim, "the fixture's round took the branch claim");
  const holds = (pr: OpenPrView, lines: ReadonlyArray<Row>) => fixRoundHoldsBranch(pr, lines, {
    inflightDir, claimKeyFor, nowMs: NOW, boundMs: BOUND_MS, isPidAlive: defaultIsPidAlive, hostname: hostname() });
  const started: Array<[number, ReviewDispatchMode["kind"]]> = [];
  const deps: SweepDeps = {
    ledgerPath, runId: SWEEP_RUN, now: () => NOW,
    arm: () => {}, close: () => assert.fail("unexpected close"), escalate: () => assert.fail("unexpected escalation"),
    dispatchFix: () => assert.fail("a head awaiting its review dispatches no fix"),
    postReview: (pr, mode = { kind: "full-review" }) => { started.push([pr.prNumber, mode.kind]); },
    ...(opts.probe === false ? {} : { fixRoundHoldsBranch: holds }),
  };
  const rows = (step: string, h?: Head) => readLiveLedgerRows(ledgerPath)
    .filter((r) => r.step === step && (h === undefined || r.pr_number === h.prNumber));
  const disposed = (h: Head) => rows("sweep.disposed", h).at(-1);
  /** The round's own end: its fix.done names the claim it held. */
  const endRound = () => appendLedger(ledgerPath, { ts: iso(NOW - 1_000), run_id: roundOf(HELD), task_id: HELD.task,
    step: "fix.done", lane: "sweep-fix", pr_number: HELD.prNumber, branch_claim_run_id: claimRunId, head_sha: HELD.head,
    outcome: "pushed" });
  const sweep = (prs: OpenPrView[]) => runSweep(prs, deps, DEFAULT_SWEEP_POLICY);
  return { ledgerPath, deps, started, rows, disposed, endRound, sweep };
}

test("W1-T16959 criterion 1: a live fix round's branch admits no review — no slot, no admission row, no child, and the disposition names the round", async (t) => {
  const w = world(t);
  // The start check runs only after the review slot is claimed (claimSweepFlowReview, then beforeStart).
  const slotStarts: number[] = [];
  w.deps.beforeLightReviewStart = (pr) => { slotStarts.push(pr.prNumber); return undefined; };
  await w.sweep([view(HELD)]);
  assert.deepEqual(w.started, [], "no review child started on the held head");
  assert.deepEqual(w.rows("sweep.review_admitted"), [], "no sweep.review_admitted row was written");
  assert.deepEqual(slotStarts, [], "no review slot was claimed or checked");
  const row = w.disposed(HELD);
  assert.ok(row, "the pass disposed the held pull request");
  assert.equal(row.acted, false, JSON.stringify(row));
  assert.match(String(row.stand_down_reason), /a live fix round \(work-fix-dispatch-W1-T922901-1797669000000-f00d\) holds this branch/,
    JSON.stringify(row));
  // Each later pass while the round lives holds again: no admit-then-stand-down loop.
  await w.sweep([view(HELD)]);
  assert.deepEqual(w.started, []);
  assert.deepEqual(w.rows("sweep.review_admitted"), []);
});

test("W1-T16959 criterion 2: once the round has ended, or with no probe, the next pass admits that head's review with one row", async (t) => {
  await t.test("the round ends", async (t) => {
    const w = world(t);
    await w.sweep([view(HELD)]);
    assert.deepEqual(w.started, [], "held while the round lives");
    w.endRound();
    await w.sweep([view(HELD)]);
    assert.deepEqual(w.started, [[HELD.prNumber, "full-review"]]);
    const admitted = w.rows("sweep.review_admitted", HELD);
    assert.equal(admitted.length, 1, "one sweep.review_admitted row");
    assert.equal(admitted[0]?.head_sha, HELD.head);
    assert.doesNotMatch(String(w.disposed(HELD)?.stand_down_reason ?? ""), /live fix round/);
  });
  await t.test("the probe is absent", async (t) => {
    const w = world(t, { probe: false });
    await w.sweep([view(HELD)]);
    assert.deepEqual(w.started, [[HELD.prNumber, "full-review"]]);
    assert.equal(w.rows("sweep.review_admitted", HELD).length, 1, "one sweep.review_admitted row");
  });
});

test("W1-T16959 criterion 3: a round on one pull request's branch never holds another's review, and a restore is unchanged", async (t) => {
  await t.test("another pull request", async (t) => {
    const w = world(t);
    const slotStarts: number[] = [];
    w.deps.beforeLightReviewStart = (pr) => { slotStarts.push(pr.prNumber); return undefined; };
    await w.sweep([view(HELD), view(OTHER)]);
    assert.deepEqual(w.started, [[OTHER.prNumber, "full-review"]], "only the held branch waits");
    assert.deepEqual(slotStarts, [OTHER.prNumber], "the other head took its slot as before");
    assert.equal(w.rows("sweep.review_admitted", OTHER).length, 1);
    assert.deepEqual(w.rows("sweep.review_admitted", HELD), []);
    assert.doesNotMatch(String(w.disposed(OTHER)?.stand_down_reason ?? ""), /live fix round/);
  });
  await t.test("a restore on the held branch", async (t) => {
    const w = world(t);
    // A delivered success under a pending status newer than it, whose owner is dead: the claim restores it (W1-T11729).
    const digest = `v2:${HELD.prNumber}`;
    const base = { task_id: HELD.task, pr_url: HELD.url, head_sha: HELD.head, review_input_digest: digest };
    appendLedger(w.ledgerPath, { ...base, ts: iso(NOW - 1_800_000), run_id: "review-verdict", step: "review.posted",
      state: "success", unmet_criteria: [], reasons: [],
      decision_verdict: { state: "success", summary: "remudero-review: PASS", criteria: [] } });
    appendLedger(w.ledgerPath, { ...base, ts: iso(NOW - 1_500_000), run_id: "review-takeover", step: "review.pending_posted",
      owner_pid: 4242, owner_started_at: iso(NOW - 1_500_000) });
    await w.sweep([view(HELD, { reviewState: "pending", reviewPendingOwnerDead: true,
      reviewPendingSince: iso(NOW - 1_500_000) })]);
    assert.deepEqual(w.started, [[HELD.prNumber, "restore"]], "the restore keeps its path under a live round");
    assert.deepEqual(w.rows("sweep.review_admitted"), [], "a restore writes no admission row, as before");
  });
});
