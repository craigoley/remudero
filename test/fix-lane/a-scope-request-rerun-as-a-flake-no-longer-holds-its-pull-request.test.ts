import assert from "node:assert/strict";
import { test } from "node:test";
import { priorRoundHold, priorRoundRuling, PRIOR_ROUND_HOLD_FIELD } from "#src/lib/fix-progress-judge.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

// W1-T19603, OBSERVED 2026-12-28 on core #24966: a round asked for more files, the harness reran the failing job as a
// flake instead (W1-T9561), and the job failed again. The row still said NEEDS_SCOPE, so every later pass waited for a
// scope amendment that nobody had asked for.
const TASK = "W1-T19603";
const HEAD = "a".repeat(40);
const CHECK = "coverage-shard (13/24)";
const PR_NUMBER = 19603;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
type Row = Record<string, unknown>;

const round = (over: Row = {}): Row[] => [
  { step: "fix.dispatch", task_id: TASK, round_id: "R1", head_sha: HEAD, ts: at(60_000), mode: "ci-log", ci_failures: [{ check: CHECK }] },
  { step: "fix.done", task_id: TASK, round_id: "R1", head_sha: HEAD, ts: at(30_000), fix_outcome: "NEEDS_SCOPE", subtype: "success", ...over },
];
const rerouted = (over: Row = {}) => round({ flake_claim_source: "scope-rerouted", ...over });
const facts = (over: Partial<Parameters<typeof priorRoundHold>[1]> = {}) =>
  ({ taskId: TASK, headSha: HEAD, contractRevision: "contract-A", checkCompletions: [], ...over });

test("W1-T19603 criterion 1: a scope request whose rerun failed again holds nothing", () => {
  for (const flake_claim of ["refuted", "repeated"]) {
    assert.equal(priorRoundHold(rerouted({ flake_claim }), facts()), undefined, flake_claim);
  }
});

test("W1-T19603 criterion 2: a scope request whose rerun is still open waits for that check, never for an amendment", () => {
  for (const over of [{ flake_claim: "requeue_deferred" }, {}]) {
    const rows = rerouted(over);
    assert.equal(priorRoundRuling(rows, TASK, HEAD), "FLAKE", "the sweep reads the checks, not the amendments");
    assert.equal(priorRoundHold(rows, facts())?.hold, "FLAKE");
    assert.equal(priorRoundHold(rows, facts({ checkCompletions: [{ name: CHECK, completedAt: at(1_000) }] })), undefined);
  }
});

test("W1-T19603 criterion 3: the sweep runs the next fix round after a scope request's rerun failed again", async () => {
  const rows: Row[] = [
    // The no-commit gateway already reran the failed job at this head, so the pass reaches the fix rung.
    { step: "sweep.disposed", task_id: TASK, pr_number: PR_NUMBER, head_sha: HEAD, ts: at(90_000), disposition: "wait",
      acted: true, no_commit_rerun_attempted: true },
    { step: "sweep.check_requeued", task_id: TASK, pr_number: PR_NUMBER, head_sha: HEAD, check_name: CHECK, job_id: "70", ts: at(50_000) },
    ...rerouted({ flake_claim: "refuted" }),
  ];
  const pr: OpenPrView = {
    prNumber: PR_NUMBER, prUrl: `https://github.com/o/remudero/pull/${PR_NUMBER}`, taskId: TASK, headSha: HEAD,
    checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 1, autoMergeArmed: false, lastActivityAt: at(0),
    ciFailures: [{ name: CHECK, logTail: "not ok 1 - a deterministic failure", jobId: "70", completedAt: at(45_000) }],
  };
  const dispatched: string[] = [];
  const deps: SweepDeps = {
    ledgerPath: "/unused/scope-reroute-hold", runId: "W1-T19603-test", now: () => NOW,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    readHeadContractRefreshHistory: async () => ({ complete: true, lines: rows }),
    readRequiredCheckCompletions: async () => [{ name: CHECK, completedAt: at(45_000) }],
    fixProgressJudge: async () => ({ verdict: "continue", reason: "the red reproduced" }),
    readTaskContractRevision: () => "contract-A",
    arm: () => {}, close: () => {}, escalate: () => assert.fail("no escalation"),
    requeueCheck: () => assert.fail("the rerun is spent"),
    dispatchFix: target => { dispatched.push(target.headSha); },
  };
  await runSweep([pr], deps);
  assert.deepEqual(dispatched, [HEAD]);
  const disposed = rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR_NUMBER)!;
  assert.equal(Object.hasOwn(disposed, PRIOR_ROUND_HOLD_FIELD), false);
});

test("W1-T19603 criterion 4: a scope request that was not rerun still waits for its amendment", () => {
  assert.equal(priorRoundRuling(round(), TASK, HEAD), "NEEDS_SCOPE");
  assert.equal(priorRoundHold(round(), facts({ checkCompletions: [{ name: CHECK, completedAt: at(1_000) }] }))?.hold, "NEEDS_SCOPE");
});
