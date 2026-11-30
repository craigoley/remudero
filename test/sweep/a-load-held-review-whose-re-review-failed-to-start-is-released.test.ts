import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  DEFAULT_SWEEP_POLICY, REVIEW_RERUN_CONTRADICTION_STEP, readLiveLedgerRows, runSweep,
  type OpenPrView, type ReviewDispatchMode, type SweepDeps,
} from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const PR = 21071;
const URL = "https://github.com/craigoley/remudero/pull/21071";
const TASK = "W1-T15030";
const HEAD = "fda416d875".padEnd(40, "a");
const INPUT = "v2:load-held";
const FAILED_REVIEW = "review-PR21071-1795937098677";
const FRESH_REVIEW = "review-PR21071-released";
const at = (time: string) => `2026-11-29T${time}.000Z`;
const pendingAt = at("07:25:25");
const failedAt = at("08:53:39");
const freshAt = at("10:42:01");

function fixture(t: TestContext, onReview = false) {
  const ledger = writeLedger([], { scope: t });
  const row = (step: string, time: string, run: string, extra: Record<string, unknown> = {}) => ledger.append([{
    step, ts: time, run_id: run, task_id: TASK, pr_url: URL, head_sha: HEAD, review_input_digest: INPUT, ...extra,
  }]);
  const hold = () => row("review.posted", at("07:23:47"), "review-load-hold", {
    state: "pending",
    decision_verdict: { state: "pending", criteria: [{
      claim: "proof on a busy host", met: false, proof_exec: "inconclusive_load",
      load: { start: { load1: 32 }, end: { load1: 39 } },
    }] },
  });
  const claim = (run = FAILED_REVIEW, ts = pendingAt, extra: Record<string, unknown> = {}) =>
    row("review.pending_posted", ts, run, extra);
  const spawnFailure = (run = FAILED_REVIEW, ts = failedAt, extra: Record<string, unknown> = {}) =>
    row("review.semantic_incomplete", ts, run, {
      reviewer_outcome: "spawn_error", reason: "required-semantic-spawn_error", ...extra,
    });
  const verdict = (state: "success" | "failure", time = at("07:20:00"), extra: Record<string, unknown> = {}) =>
    row("review.posted", time, "previous-terminal", {
      state, decision_verdict: { state, criteria: [] }, ...extra,
    });
  const view: OpenPrView = {
    prNumber: PR, prUrl: URL, taskId: TASK, headSha: HEAD, headRefName: "run-W1-T15030-1795850100000",
    reviewInputDigest: INPUT, reviewState: "pending", checksState: "green", unmetCriteria: [],
    priorStrikes: 0, autoMergeArmed: false, reviewPendingSince: pendingAt,
    reviewPendingOwnerRunId: FAILED_REVIEW, reviewPendingStatusRunId: FAILED_REVIEW,
    lastActivityAt: at("07:20:00"),
  };
  let now = Date.parse(at("10:42:00"));
  const modes: string[] = [];
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "sweep-release-load-held", now: () => now,
    arm: () => assert.fail("pending review cannot arm"),
    close: () => assert.fail("pending review cannot close"),
    escalate: () => assert.fail("pending review cannot escalate"),
    dispatchFix: () => {},
    postReview: (_pr, mode: ReviewDispatchMode = { kind: "full-review" }) => {
      modes.push(mode.kind);
      if (mode.kind === "full-review" && onReview) claim(FRESH_REVIEW, freshAt);
    },
  };
  const rows = (step: string) => readLiveLedgerRows(ledger.path).filter((event) => event.step === step);
  const run = async (over: Partial<OpenPrView> = {}) => {
    await runSweep([{ ...view, ...over }], deps, DEFAULT_SWEEP_POLICY);
    const disposition = rows("sweep.disposed").at(-1);
    assert.ok(disposition);
    now += 60_000;
    return disposition;
  };
  return { claim, hold, modes, rows, run, spawnFailure, verdict };
}

test("W1-T15320 criterion 1: one review is admitted after an exact load hold and the replacement owner's spawn failure", async (t) => {
  const f = fixture(t);
  f.hold();
  f.claim();
  f.spawnFailure();
  const actual = await f.run();
  assert.deepEqual(f.modes, ["full-review"], JSON.stringify(actual));
  assert.equal(actual.acted, true);
  assert.equal(f.rows("sweep.review_admitted").length, 1);
  assert.equal(f.rows(REVIEW_RERUN_CONTRADICTION_STEP).length, 0);
});

test("W1-T15320 criterion 2: another live claim prevents a duplicate review", async (t) => {
  const f = fixture(t, true);
  f.hold();
  f.claim();
  f.spawnFailure();
  await f.run();
  const next = await f.run({
    reviewPendingSince: freshAt, reviewPendingOwnerRunId: FRESH_REVIEW, reviewPendingStatusRunId: FRESH_REVIEW,
    reviewPendingOwnerDead: false,
  });
  assert.deepEqual(f.modes, ["full-review"], JSON.stringify(next));
  assert.equal(f.rows("sweep.review_admitted").length, 1);
});

test("W1-T15320 criterion 2: terminal verdicts stay delivered even when a later attempt fails to start", async (t) => {
  for (const state of ["success", "failure"] as const) {
    for (const failedAgain of [false, true]) {
      await t.test(`${state}, later failure: ${failedAgain}`, async (subtest) => {
        const f = fixture(subtest);
        f.verdict(state);
        f.hold();
        f.claim();
        if (failedAgain) f.spawnFailure();
        const actual = await f.run();
        assert.ok(!f.modes.includes("full-review"), JSON.stringify(actual));
      });
    }
  }
});

test("W1-T15320 criterion 2: only matching start failures count and all later claims must be settled", async (t) => {
  const f = fixture(t);
  f.hold();
  f.claim();
  f.spawnFailure(FAILED_REVIEW, failedAt, { review_input_digest: "v2:another-input" });
  assert.equal((await f.run()).acted, false);
  f.claim("another-owner", at("09:00:00"));
  f.spawnFailure("another-owner", at("09:00:01"));
  const actual = await f.run({
    reviewPendingSince: at("09:00:00"), reviewPendingOwnerRunId: "another-owner", reviewPendingStatusRunId: "another-owner",
  });
  assert.equal(actual.acted, false);
  assert.deepEqual(f.modes, []);
});
