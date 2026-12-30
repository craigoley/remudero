import assert from "node:assert/strict";
import { test } from "node:test";
import { fixDispatchHoldAtHead, type OpenPrView } from "#src/lib/sweep.js";

const NOW = Date.parse("2026-12-30T05:42:06Z");
const MINUTE = 60_000;
const at = (ms: number) => new Date(ms).toISOString();
const pr: OpenPrView = { prNumber: 25547, prUrl: "https://github.com/craigoley/remudero/pull/25547",
  taskId: "W1-T12045", headSha: "475923a3d9a35ae34b8f30f428e6eab0eef861cc", headRefName: "run-W1-T12045-1798604536843",
  reviewState: "none", checksState: "red", unmetCriteria: [], priorStrikes: 0, lastActivityAt: at(NOW), autoMergeArmed: false };

// The two rows of the live case: the child's decline, then the daemon's row for the same child one second later.
const CHILD = "work-fix-dispatch-W1-T12045-1798609090541-ae07";
const decline = (reason = "process_cwd_probe_unreadable", child = CHILD, ms = NOW) => ({
  step: "sweep.fix.checkout_claim_declined", ts: at(ms), run_id: child, task_id: pr.taskId, pr_number: pr.prNumber, head_sha: pr.headSha,
  reason: "registered_worktree_owner", owner_recovery_reason: reason, owner_recovery_decision: "keep",
  branch: pr.headRefName, worktree_path: "/worktrees/run-W1-T12045-1798604536843" });
const lost = (error = "fix dispatch refused: fix dispatch declined at the checkout claim (registered worktree owner, " +
  "process_cwd_probe_unreadable) — no worker spawned and no strike spent; the next pass re-attempts the claim", child = CHILD, ms = NOW + 1000) => ({
  step: "sweep.fix.dispatch_failed", ts: at(ms), run_id: "DAEMON-1798608216258", task_id: "DAEMON", pr_number: pr.prNumber,
  head_sha: pr.headSha, child_run_id: child, error });

/** The hold one minute later, long before a delay of half an hour ends. */
const hold = (rows: Record<string, unknown>[], reclaimable: boolean, afterMs = MINUTE) => {
  const probed: unknown[] = [];
  const held = fixDispatchHoldAtHead(pr, rows, () => true, (_pr, row) => { probed.push(row.worktree_path); return reclaimable; },
    { nowMs: NOW + afterMs, sweepPassMs: 30 * MINUTE });
  return { held, probed };
};

test("W1-T20054 criterion 1: a repair whose checkout is free again starts on the next pass, though the daemon also recorded its child as lost", () => {
  const { held, probed } = hold([decline(), lost()], true);
  assert.equal(held, undefined);
  assert.deepEqual(probed, ["/worktrees/run-W1-T12045-1798604536843"], "the checkout the child named is the one probed");
});

test("W1-T20054 criterion 2: a checkout census that stays unreadable ends its hold with the delay, never later", () => {
  assert.equal(hold([decline(), lost()], false).held?.fields.cause, "owner-held:process_cwd_probe_unreadable");
  assert.equal(hold([decline(), lost()], false).held?.fields.probe_result, "unprobed");
  assert.equal(hold([decline(), lost()], false, 31 * MINUTE).held, undefined);
});

test("W1-T20054 criterion 3: a live owner still holds its checkout past any delay", () => {
  for (const reason of ["process_cwd_owner", "live_branch_claim"]) {
    const { held } = hold([decline(reason), lost()], false, 300 * MINUTE);
    assert.equal(held?.fields.probe_result, "present", reason);
  }
});

test("W1-T20054 criterion 4: a failure of another child after the decline keeps its own cause and delay", () => {
  const { held, probed } = hold([decline(), lost("transport failed", "work-fix-dispatch-W1-T12045-2-other")], true);
  assert.equal(held?.fields.cause, "transport failed");
  assert.deepEqual(probed, []);
});
