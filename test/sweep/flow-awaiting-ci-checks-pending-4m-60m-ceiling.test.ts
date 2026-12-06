import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DEFAULT_SWEEP_POLICY, deriveDisposition, runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { buildRereadPrAtAct } from "#test/helpers/run-task-test.js";

const HEAD = "a".repeat(40);
const BODY = "Remudero-Task: W1-T13635";
const URL = "https://github.com/o/r/pull/13635";

async function fixture(t: TestContext, minutes = 4.5) {
  const now = Date.now();
  const started = new Date(now - minutes * 60_000).toISOString();
  const ledger = writeLedger([], { scope: t });
  let ci = "pending";
  let review = "pending";
  let head = HEAD;
  const checkReads: string[] = [];
  const rereadPrAtAct = buildRereadPrAtAct("o", "r", ledger.path, {
    views: { requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [],
      readMainPlan: () => ({ tasks: [], byId: new Map() }) },
    fetchAsync: async args => {
      const path = args[1];
      if (path.endsWith("/pulls/13635")) return { number: 13635, html_url: URL, state: "open",
        draft: false, title: "pending CI", body: BODY, updated_at: started, created_at: started,
        mergeable: true, mergeable_state: "clean",
        head: { ref: "run-W1-T13635-1796558257531", sha: head }, base: { ref: "main" } };
      if (path.includes("/check-runs?")) {
        checkReads.push(path);
        return { check_runs: [{ name: "ci-gate", started_at: started,
          status: ci === "pending" ? "in_progress" : "completed",
          conclusion: ci === "pending" ? null : ci }] };
      }
      if (path.endsWith("/status")) return { statuses: [{ context: "remudero-review", state: review }] };
      return path.includes("/files") ? [{ filename: "src/lib/sweep.ts" }] : {};
    },
  });
  const listed = await rereadPrAtAct({ prNumber: 13635 } as OpenPrView);
  assert.ok(listed);
  assert.equal(listed.reviewState, "pending");
  assert.equal(listed.checksState, "pending");
  assert.equal(listed.checksPendingSince, started);
  assert.ok(listed.reviewInputDigest);
  checkReads.length = 0;
  const armed: OpenPrView[] = [];
  return {
    now, listed, armed, checkReads,
    complete: (ciResult = "success", liveHead = HEAD) => {
      ci = ciResult;
      review = "success";
      head = liveHead;
      ledger.append([{ ts: new Date(now).toISOString(), run_id: "review", task_id: "W1-T13635",
        step: "review.posted", pr_url: URL, head_sha: head, capped: false, plan_only: false,
        state: "success", review_input_digest: listed.reviewInputDigest }]);
    },
    sweep: (pr = listed) => runSweep([pr], {
      ledgerPath: ledger.path, runId: "pending-sweep", now: () => now, rereadPrAtAct,
      arm: view => { armed.push(view); return "armed"; },
      close: () => {}, dispatchFix: () => {}, escalate: () => {},
      readLiveHeadSha: view => view.headSha,
      readLedgerUnion: () => ({ complete: false, lines: [] }),
    }),
    disposed: () => readLedgerLines(ledger.path).findLast(row => row.step === "sweep.disposed"),
  };
}

test("W1-T13635: flow-awaiting-ci-checks-pending-4m-60m-ceiling clears without a person", async t => {
  const f = await fixture(t);
  assert.match(deriveDisposition(f.listed, DEFAULT_SWEEP_POLICY, f.now).reason, /checks pending 4m \(< 60m ceiling\)/);
  f.complete();
  const result = await f.sweep();
  assert.equal(f.disposed()?.pending_ci_reread, true);
  assert.equal(result.actions[0].disposition, "mergeable", result.actions[0].reason);
  assert.equal(f.armed[0]?.headSha, HEAD);
  assert.equal(f.armed[0]?.checksState, "green");
  assert.equal(f.armed[0]?.reviewState, "success");
  assert.equal(f.checkReads.length, 1);
});

test("W1-T13635: flow-awaiting-ci-checks-pending-4m-60m-ceiling leaves other blockers held", async t => {
  const conflict = await fixture(t);
  conflict.complete();
  const held: OpenPrView = { ...conflict.listed, mergeState: "dirty" };
  const before = deriveDisposition(held, DEFAULT_SWEEP_POLICY, conflict.now);
  assert.equal(before.blocker, "conflict");
  await conflict.sweep(held);
  assert.equal(conflict.disposed()?.blocker, before.blocker);
  assert.equal(conflict.disposed()?.disposition, before.disposition);
  assert.equal(conflict.checkReads.length, 0);
  assert.deepEqual(conflict.armed, []);

  const review = await fixture(t);
  review.complete();
  await review.sweep({ ...review.listed, checksState: "green", checksPendingSince: undefined });
  assert.equal(review.disposed()?.blocker, "awaiting-review");
  assert.equal(review.checkReads.length, 0);
  assert.deepEqual(review.armed, []);

  for (const minutes of [3, 5]) {
    const neighbor = await fixture(t, minutes);
    neighbor.complete();
    await neighbor.sweep();
    assert.equal(neighbor.disposed()?.blocker, "awaiting-ci");
    assert.equal(neighbor.checkReads.length, 0);
    assert.deepEqual(neighbor.armed, []);
  }

  const unfinished = await fixture(t);
  await unfinished.sweep();
  assert.equal(unfinished.checkReads.length, 1, "the eligible hold was re-read");
  assert.equal(unfinished.disposed()?.blocker, "awaiting-ci");
  assert.deepEqual(unfinished.armed, []);
});

test("four-minute CI re-read keeps the wait when checks fail or the head moved", async t => {
  for (const [conclusion, head] of [["failure", HEAD], ["success", "b".repeat(40)]]) {
    const f = await fixture(t);
    f.complete(conclusion, head);
    await f.sweep();
    assert.equal(f.checkReads.length, 1);
    assert.equal(f.disposed()?.blocker, "awaiting-ci");
    assert.deepEqual(f.armed, []);
  }
});
