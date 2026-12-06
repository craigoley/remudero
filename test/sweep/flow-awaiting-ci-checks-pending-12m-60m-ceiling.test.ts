import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DEFAULT_SWEEP_POLICY, deriveDisposition, runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { buildRereadPrAtAct } from "#test/helpers/run-task-test.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { readLedgerLines } from "#src/lib/status.js";

async function fixture(t: TestContext) {
  const now = Date.now();
  const head = "13607".padEnd(40, "a");
  const body = "Remudero-Task: W1-T13607";
  const pr: OpenPrView = { prNumber: 13607, prUrl: "https://github.com/o/r/pull/13607",
    taskId: "W1-T13607", body, headSha: head, checksState: "pending", reviewState: "pending",
    checksPendingSince: new Date(now - 12 * 60_000).toISOString(),
    reviewPendingSince: new Date(now - 12 * 60_000).toISOString(),
    lastActivityAt: new Date(now).toISOString(), autoMergeArmed: false, priorStrikes: 0, unmetCriteria: [] };
  const ledger = writeLedger([], { scope: t });
  let complete = false;
  let reads = 0;
  const armed: OpenPrView[] = [];
  const reader = buildRereadPrAtAct("o", "r", ledger.path, {
    views: { requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [],
      readMainPlan: () => ({ tasks: [], byId: new Map() }) },
    fetchAsync: async args => {
      const path = args[1];
      reads++;
      if (path.includes("/check-runs?")) return { check_runs: [{ name: "ci-gate",
        status: complete ? "completed" : "in_progress", conclusion: complete ? "success" : null,
        started_at: pr.checksPendingSince }] };
      if (path.endsWith("/status")) return { statuses: [{ context: "remudero-review",
        state: complete ? "success" : "pending", updated_at: pr.reviewPendingSince }] };
      if (path.endsWith("/pulls/13607")) return { number: pr.prNumber, html_url: pr.prUrl, state: "open",
        draft: false, title: "t", body, updated_at: new Date(now).toISOString(),
        created_at: new Date(now - 12 * 60_000).toISOString(), mergeable: true, mergeable_state: "clean",
        head: { ref: "run-W1-T13607-1796554088407", sha: head }, base: { ref: "main" } };
      return path.includes("/files") ? [{ filename: "src/lib/sweep.ts" }] : {};
    },
  });
  const snapshot = await reader(pr);
  assert.ok(snapshot);
  assert.equal(snapshot.checksState, "pending");
  assert.equal(snapshot.reviewState, "pending");
  ledger.append([{ ts: new Date(now).toISOString(), run_id: "review", task_id: pr.taskId,
    step: "review.posted", pr_url: pr.prUrl, head_sha: head, state: "success", capped: false,
    plan_only: false, review_input_digest: snapshot.reviewInputDigest }]);
  complete = true;
  reads = 0;
  const sweep = (view = snapshot) => runSweep([view], { ledgerPath: ledger.path, runId: "W1-T13607",
    now: () => now, rereadPrAtAct: reader, readLiveHeadSha: view => view.headSha,
    readLedgerUnion: () => ({ complete: false, lines: [] }),
    arm: view => { armed.push(view); }, close: () => {}, dispatchFix: () => {}, escalate: () => {},
  }, DEFAULT_SWEEP_POLICY);
  return { pr: snapshot, now, sweep, armed, reads: () => reads, incomplete: () => { complete = false; },
    disposed: () => readLedgerLines(ledger.path).findLast(row => row.step === "sweep.disposed") };
}

test("W1-T13607: flow-awaiting-ci-checks-pending-12m-60m-ceiling clears without a person", async t => {
  const f = await fixture(t);
  assert.match(deriveDisposition(f.pr, DEFAULT_SWEEP_POLICY, f.now).reason, /checks pending 12m \(< 60m ceiling\)/);
  const result = await f.sweep();
  assert.equal(f.disposed()?.pending_ci_reread, true);
  assert.equal(result.actions[0].disposition, "mergeable", result.actions[0].reason);
  assert.equal(f.armed.length, 1);
  assert.equal(f.armed[0].checksState, "green");
  assert.equal(f.armed[0].reviewState, "success");
  assert.ok(f.reads() > 0);
  assert.equal(f.pr.reviewState, "pending");
});

test("W1-T13607: flow-awaiting-ci-checks-pending-12m-60m-ceiling leaves other blockers held", async t => {
  const control = await fixture(t);
  await control.sweep();
  assert.equal(control.disposed()?.pending_ci_reread, true);
  assert.equal(control.armed.length, 1, "positive control: completed CI and review clear the wait");
  for (const change of [{ mergeState: "dirty" as const }, { isDraft: true },
    { checksState: "red" as const }, { reviewState: "failure" as const, unmetCriteria: [
      { claim: "unmet", proof: "unit test: unmet", met: false, reason: "proof failed", proof_exec: "executed_fail" as const },
    ] },
    { checksState: "green" as const }]) {
    const f = await fixture(t);
    const held = { ...f.pr, ...change };
    const before = deriveDisposition(held, DEFAULT_SWEEP_POLICY, f.now);
    const after = await f.sweep(held);
    assert.equal(after.actions[0].disposition, before.disposition);
    assert.equal(f.disposed()?.blocker, before.blocker);
    assert.equal(f.reads(), 0);
    assert.equal(f.armed.length, 0);
  }
});

test("unfinished CI and review still wait after the pending reread", async t => {
  const f = await fixture(t);
  f.incomplete();
  const result = await f.sweep();
  assert.equal(f.disposed()?.pending_ci_reread, true);
  assert.equal(result.actions[0].disposition, "wait");
  assert.equal(f.disposed()?.blocker, "awaiting-ci");
  assert.equal(f.armed.length, 0);
});
