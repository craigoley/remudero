import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CONFLICT_REPAIR_HANDOFF_REASON, fixSeedRead, runSweep, terminalStateReason, type OpenPrView } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const AT = "2026-12-27T18:00:00.000Z";
const CHECK = "coverage-shard (1/8)";
const pr: OpenPrView = {
  prNumber: 24820, headSha: "a".repeat(40), prUrl: "https://github.com/craigoley/remudero/pull/24820",
  headRefName: "garden/fix-seed-fixture", reviewState: "success", checksState: "red", unmetCriteria: [],
  priorStrikes: 0, lastActivityAt: AT, autoMergeArmed: false,
  redRequiredChecks: [CHECK], ciFailures: [{ name: CHECK, logTail: "Error: fixture coverage failure" }],
};
const seed = {
  step: "sweep.disposed", task_id: "SWEEP", run_id: "DAEMON-1", pr_number: pr.prNumber, head_sha: pr.headSha,
  disposition: "blocked-fixable", acted: true, ts: AT,
};
const closed = {
  step: "fix.stood_down", task_id: `PR-${pr.prNumber}`, run_id: seed.run_id, pr_number: pr.prNumber,
  read_head_sha: pr.headSha, site: "rung.strike", reason: terminalStateReason("CLOSED"),
};

async function redispatches(t: TestContext, rows: Record<string, unknown>[]) {
  const ledger = writeLedger(rows, { scope: t });
  const dispatched: string[] = [];
  await runSweep([pr], {
    runId: "DAEMON-2", ledgerPath: ledger.path, now: () => Date.parse(AT) + 30 * 60_000,
    readLiveState: () => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
    dispatchFix: view => { dispatched.push(view.headSha); },
    arm: () => assert.fail("a red PR cannot arm"), close: () => assert.fail("the reopened PR cannot close"),
    escalate: (_view, reason) => assert.fail(`unexpected escalation: ${reason}`),
  });
  return dispatched;
}

test("W1-T19455: fix-lane-stood-down-rung-strike-state-is-closed-only-an-open-pr-carries-a-live-block clears without a person", async t => {
  // Synchronous repairs log before the seed. Detached in-process repairs can log after it.
  for (const rows of [[closed, seed], [seed, closed]]) {
    assert.deepEqual(await redispatches(t, rows), [pr.headSha]);
  }
});

test("W1-T19455: fix-lane-stood-down-rung-strike-state-is-closed-only-an-open-pr-carries-a-live-block leaves other blockers held", async t => {
  const otherBlocker = { ...closed, reason: CONFLICT_REPAIR_HANDOFF_REASON };
  for (const rows of [
    [seed, otherBlocker],
    [seed, closed, otherBlocker],
    [seed, { ...closed, run_id: "DAEMON-3" }],
    [seed, { ...closed, read_head_sha: "b".repeat(40) }],
  ]) {
    assert.deepEqual(await redispatches(t, rows), []);
  }

  const dispatch = { step: "fix.dispatch", task_id: closed.task_id, run_id: seed.run_id, head_sha: pr.headSha };
  assert.equal(fixSeedRead([seed, dispatch, otherBlocker], pr, "DAEMON-2", { headSha: pr.headSha })?.kind, "held");
});
