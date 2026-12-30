import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { conflictGardenPass } from "#src/lib/garden-registry.js";
import { CONFLICT_REPAIR_HANDOFF_REASON, runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 11, 29);
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const TASK = "W1-T19623";
const HEAD = "a".repeat(40);
const MAIN = "b".repeat(40);
const REPAIRED = "c".repeat(40);
const RUN = "DAEMON-1798502400000";

async function sweepHeldConflict(t: TestContext, hold: { site: string; reason: string }) {
  const pr: OpenPrView = {
    prNumber: 1, prUrl: "https://github.com/acme/remudero/pull/1", headSha: HEAD,
    mergeState: "dirty", mergeable: false, mergeableState: "dirty",
    checksState: "none", reviewState: "none", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, createdAt: at(48), lastActivityAt: at(12),
    taskId: TASK, headRefName: `run-${TASK}-1`,
  };
  const rows: Record<string, unknown>[] = [
    { step: "conflict_garden.act", pr_number: 2, tier: "deterministic", outcome: "shadow", ts: at(24) },
    { step: "sweep.disposed", pr_number: 1, head_sha: HEAD, merge_state: "dirty", blocker: "conflict", ts: at(12) },
    { step: "fix.dispatch", task_id: TASK, run_id: RUN, pr_number: 1, head_sha: HEAD, ts: at(8) },
    { step: "fix.stood_down", task_id: TASK, run_id: RUN, pr_number: 1, read_head_sha: HEAD,
      read_contract_revision: "rev-1", ts: at(7), ...hold },
    { step: "sweep.disposed", task_id: TASK, run_id: RUN, pr_number: 1, head_sha: HEAD,
      disposition: "blocked-fixable", acted: true, ts: at(6) },
  ];
  const ledger = writeLedger(rows, { scope: t });
  const attempts: string[] = [];
  let live = pr;
  await runSweep([pr], {
    runId: RUN, ledgerPath: ledger.path, repairAdmissionSurface: "full", actionable: () => false,
    now: () => NOW, readMainTip: () => MAIN, readLedger: () => rows, readTaskContractRevision: () => "rev-1",
    readActiveWorkerCount: () => 0,
    appendLine: (_path, row) => { rows.push(row); ledger.append([row]); },
    continueReviewAdmissions: Object.assign(() => false, { conflictGarden: conflictGardenPass }),
    conflictGardenRepository: {
      prPrefix: "https://github.com/acme/remudero/pull/",
      ownerAtHead: async () => ({ headRepoFork: false }), hasFixClaim: () => false, reverted: async () => false,
    },
    rereadPrAtAct: async () => live,
    regenerateConflict: async (target, base, mode, owner) => {
      assert.equal(mode, "clean-merge");
      attempts.push(mode);
      assert.equal(target.headSha, HEAD);
      assert.equal(base, MAIN);
      assert.equal(owner?.kind, "fleet");
      live = { ...pr, headSha: REPAIRED, mergeState: "clean", mergeable: true, mergeableState: "clean", checksState: "green" };
      return { outcome: "pushed", newHeadSha: REPAIRED, paths: [] };
    },
    arm: () => assert.fail("unexpected arm"),
    close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("the deterministic merge needs no worker"),
    escalate: () => assert.fail("unexpected escalation"),
  });
  return { attempts, rows };
}

test("W1-T19623: fix-lane-stood-down-rung-strike-merge-state-is-dirty-mergeable-false-or-mergeable-state-d clears without a person", async t => {
  const { attempts, rows } = await sweepHeldConflict(t, { site: "rung.strike", reason: CONFLICT_REPAIR_HANDOFF_REASON });
  assert.deepEqual(attempts, ["clean-merge"]);
  assert.equal(rows.findLast(row => row.step === "conflict_garden.act" && row.pr_number === 1)?.new_head_sha, REPAIRED);
  assert.equal(rows.findLast(row => row.step === "conflict_garden.verified" && row.pr_number === 1)?.outcome, "verified");
});

test("W1-T19623: fix-lane-stood-down-rung-strike-merge-state-is-dirty-mergeable-false-or-mergeable-state-d leaves other blockers held", async t => {
  for (const hold of [
    { site: "rung.strike", reason: "empty CI evidence" },
    { site: "rung.needs_design", reason: CONFLICT_REPAIR_HANDOFF_REASON },
  ]) {
    const { attempts, rows } = await sweepHeldConflict(t, hold);
    assert.deepEqual(attempts, []);
    assert.deepEqual(rows.findLast(row => row.step === "conflict_garden.report")?.skipped,
      [{ pr_number: 1, reason: "sweep acted at this head" }]);
  }
});
