import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

function fixture(t: TestContext) {
  const now = Date.now();
  const head = "a".repeat(40);
  const pr: OpenPrView = { prNumber: 13561, prUrl: "https://github.com/o/r/pull/13561",
    taskId: "W1-T13561", headSha: head, checksState: "pending", reviewState: "success",
    autoMergeArmed: false, checksPendingSince: new Date(now - 3 * 60_000).toISOString(),
    lastActivityAt: new Date(now).toISOString(), priorStrikes: 0, unmetCriteria: [] };
  const ledger = writeLedger([{ ts: new Date(now).toISOString(), run_id: "review", task_id: pr.taskId,
    step: "review.posted", pr_url: pr.prUrl, head_sha: head, capped: false, plan_only: false }], { scope: t });
  let complete = false;
  let liveHead = head;
  let reads = 0;
  const armed: OpenPrView[] = [];
  const escalated: OpenPrView[] = [];
  const effects = buildSweepEffects({ owner: "o", repo: "r", config: { root: ledger.dir } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan, ledgerPath: ledger.path,
    runId: "pending-reader", log: () => {}, readJsonImpl: async args => {
      const path = args[1];
      reads++;
      if (path.endsWith("/pulls/13561")) return { number: pr.prNumber, state: "open", auto_merge: null,
        merged: false, draft: false, head: { sha: liveHead }, base: { sha: "base", ref: "main" },
        mergeable: true, mergeable_state: "clean" };
      if (path.includes("/protection/")) return { contexts: ["ci", "coverage"] };
      if (path.includes("/check-runs?")) return { total_count: complete ? 2 : 1, check_runs: [
        { name: "ci", status: "completed", conclusion: "success", id: 1 },
        ...(complete ? [{ name: "coverage", status: "completed", conclusion: "success", id: 2 }] : []),
      ] };
      if (path.endsWith("/status")) return { sha: liveHead, total_count: 1,
        statuses: [{ context: "remudero-review", state: "success" }] };
      throw new Error(`unexpected read ${path}`);
    } });
  const deps: SweepDeps = { ledgerPath: ledger.path, runId: "pending-sweep", now: () => now,
    arm: view => { armed.push(view); return "armed"; }, escalate: view => { escalated.push(view); },
    close: () => {}, dispatchFix: () => {}, readArmFacts: effects.readArmFacts,
    readLiveHeadSha: view => view.headSha, readLedgerUnion: () => ({ complete: false, lines: [] }) };
  return { pr, deps, armed, escalated, reads: () => reads,
    complete: () => { complete = true; }, move: () => { liveHead = "b".repeat(40); },
    rows: () => readLedgerLines(ledger.path) };
}

test("W1-T13561: flow-awaiting-ci-checks-pending-3m-60m-ceiling clears without a person", async t => {
  const f = fixture(t);
  const first = await runSweep([f.pr], f.deps, DEFAULT_SWEEP_POLICY);
  assert.equal(first.actions[0].disposition, "wait");
  assert.equal(f.rows().findLast(row => row.step === "sweep.disposed")?.blocker, "awaiting-ci");
  assert.equal(f.reads(), 0, "initial healthy CI wait does not need another read");
  f.complete();
  const next = await runSweep([f.pr], f.deps, DEFAULT_SWEEP_POLICY);
  assert.equal(next.actions[0].disposition, "mergeable");
  assert.equal(f.armed.length, 1);
  assert.equal(f.armed[0].checksState, "green");
  assert.equal(f.armed[0].checksPendingSince, undefined);
  assert.equal(f.escalated.length, 0);
  assert.equal(f.pr.checksState, "pending", "the cached input remains unchanged");
});

test("W1-T13561: flow-awaiting-ci-checks-pending-3m-60m-ceiling leaves other blockers held", async t => {
  const control = fixture(t);
  await runSweep([control.pr], control.deps);
  control.complete();
  const cleared = await runSweep([control.pr], control.deps);
  assert.equal(cleared.actions[0].disposition, "mergeable", "positive control: the CI hold clears");
  for (const change of [{ isDraft: true }, { checksState: "green" as const, reviewState: "pending" as const }]) {
    const f = fixture(t);
    await runSweep([f.pr], f.deps);
    const held = { ...f.pr, ...change };
    const before = await runSweep([held], f.deps);
    f.complete();
    const after = await runSweep([held], f.deps);
    assert.equal(after.actions[0].disposition, before.actions[0].disposition);
    assert.equal(f.armed.length, 0);
    assert.equal(f.reads(), 0, "another blocker does not admit a CI completion read");
  }
});

test("pending CI waits for all required checks and never adopts a different head", async t => {
  const f = fixture(t);
  await runSweep([f.pr], f.deps);
  const unfinished = await runSweep([f.pr], f.deps);
  assert.ok(f.reads() > 0, "positive control: the held head was re-read");
  assert.equal(unfinished.actions[0].disposition, "wait");
  assert.equal(f.armed.length, 0, "an absent required check is still a blocker");
  f.complete();
  f.move();
  const moved = await runSweep([f.pr], f.deps);
  assert.equal(moved.actions[0].disposition, "wait");
  assert.equal(f.armed.length, 0);
  assert.equal(f.escalated.length, 0);
});
