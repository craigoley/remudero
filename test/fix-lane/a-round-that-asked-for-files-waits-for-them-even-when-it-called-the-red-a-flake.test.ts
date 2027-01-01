import assert from "node:assert/strict";
import { test } from "node:test";
import { priorRoundHold, priorRoundRuling, PRIOR_ROUND_HOLD_FIELD } from "#src/lib/fix-progress-judge.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

// W1-T20486, OBSERVED 2026-12-31 on core #25881: a round's request for one test file was granted, but its worker had called
// the red a flake. No check was rerun, so the hold waited for a completion that could not come, and the merged amendment
// released nothing. The refresh waited for the repair at the same time: 13 passes, 27 minutes.
const TASK = "W1-T20486";
const HEAD = "a".repeat(40);
const CHECK = "coverage-shard (13/24)";
const PR_NUMBER = 20486;
const AMENDMENT = "https://github.com/o/ops/pull/10122";
const NOW = Date.parse("2026-12-31T20:14:00.000Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
type Row = Record<string, unknown>;

const round = (done: Row = {}): Row[] => [
  { step: "fix.scope_amendment", task_id: TASK, pr_number: PR_NUMBER, head_sha: HEAD, ts: at(320_000), outcome: "created",
    kind: "created", catalog: "ops", amendment_url: AMENDMENT, amendmentNumber: 10122, paths: ["test/a.test.ts"] },
  { step: "fix.dispatch", task_id: TASK, round_id: "R1", head_sha: HEAD, ts: at(319_000), mode: "ci-log", ci_failures: [{ check: CHECK }] },
  { step: "fix.done", task_id: TASK, round_id: "R1", head_sha: HEAD, ts: at(318_000), fix_outcome: "FLAKE",
    subtype: "scope_amendment_pending", ...done },
];
const facts = (over: Partial<Parameters<typeof priorRoundHold>[1]> = {}) =>
  ({ taskId: TASK, headSha: HEAD, contractRevision: "contract-A", checkCompletions: [], ...over });

test("W1-T20486 criterion 1: a round that called the red a flake but was granted files waits for those files", () => {
  assert.equal(priorRoundRuling(round(), TASK, HEAD), "NEEDS_SCOPE");
  const open = priorRoundHold(round(), facts({ amendmentMergedAt: new Map([["o/ops#10122", null]]) }));
  assert.equal(open?.hold, "NEEDS_SCOPE");
});

test("W1-T20486 criterion 2: the sweep starts the owed repair once that amendment has merged, with no check run in between", async () => {
  const pass = async (mergedAt: string | null) => {
    const rows = [
      // The no-commit gateway already reran the failed job at this head, so the pass reaches the fix rung.
      { step: "sweep.disposed", task_id: TASK, pr_number: PR_NUMBER, head_sha: HEAD, ts: at(400_000), disposition: "wait",
        acted: true, no_commit_rerun_attempted: true } as Row,
      ...round(),
    ];
    const pr: OpenPrView = {
      prNumber: PR_NUMBER, prUrl: `https://github.com/o/remudero/pull/${PR_NUMBER}`, taskId: TASK, headSha: HEAD,
      checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 1, autoMergeArmed: false, lastActivityAt: at(0),
      ciFailures: [{ name: CHECK, logTail: "not ok 1 - a deterministic failure", completedAt: at(900_000) }],
    };
    const dispatched: string[] = [];
    const deps: SweepDeps = {
      ledgerPath: "/unused/granted-files-hold", runId: "W1-T20486-test", now: () => NOW,
      readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
      readHeadContractRefreshHistory: async () => ({ complete: true, lines: rows }),
      readRequiredCheckCompletions: async () => [{ name: CHECK, completedAt: at(900_000) }],
      readAmendmentMergedAt: async url => { assert.equal(url, AMENDMENT); return mergedAt; },
      fixProgressJudge: async () => ({ verdict: "continue", reason: "the files were granted" }),
      readTaskContractRevision: () => "contract-A",
      arm: () => {}, close: () => {}, escalate: () => assert.fail("no escalation"),
      dispatchFix: target => { dispatched.push(target.headSha); },
    };
    await runSweep([pr], deps);
    return { dispatched, disposed: rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR_NUMBER)! };
  };
  const merged = await pass(at(240_000));
  assert.deepEqual(merged.dispatched, [HEAD]);
  assert.equal(Object.hasOwn(merged.disposed, PRIOR_ROUND_HOLD_FIELD), false);

  const open = await pass(null);
  assert.deepEqual(open.dispatched, [], "an amendment that has not merged grants nothing yet");
  assert.equal(open.disposed[PRIOR_ROUND_HOLD_FIELD], "NEEDS_SCOPE");
});

test("W1-T20486 criterion 3: a flake answer that asked for no files still waits for its check", () => {
  for (const subtype of ["success", undefined]) {
    assert.equal(priorRoundRuling(round({ subtype }), TASK, HEAD), "FLAKE");
    assert.equal(priorRoundHold(round({ subtype }), facts())?.hold, "FLAKE");
  }
});
