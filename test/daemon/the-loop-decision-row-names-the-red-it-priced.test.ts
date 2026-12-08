import assert from "node:assert/strict";
import { test } from "node:test";
import { decideLoopOutcome, type LoopDecisionInput } from "#src/lib/loop-decision.js";

// W1-T16368: the shadow loop decision names the red it priced and the PR's stall depth on that red, so a replay can
// check the economics against the PR's own red.

const URL = "https://github.com/acme/remudero/pull/42";
const HEAD = "a".repeat(40);
const MIN = 60_000;
let n = 0;
const ts = () => new Date(Date.parse("2026-11-30T00:00:00.000Z") + ++n * 1000).toISOString();
const failing = { step: "review.posted", pr_url: URL, head_sha: HEAD, state: "failure",
  decision_verdict: { state: "failure", criteria: [{ claim: "A", met: false, proof_exec: "executed_pass" }, { claim: "B", met: true, proof_exec: "executed_pass" }] } };
const own = (k: number, mode: string, fields: Record<string, unknown>) => Array.from({ length: k }, (_, i) => [
  { ts: ts(), step: "fix.dispatch", pr_url: URL, pr_number: 42, round_id: `own${mode}${i}`, mode, ...fields },
  { ts: ts(), step: "fix.done", pr_url: URL, pr_number: 42, round_id: `own${mode}${i}`, worker_duration_ms: 6 * MIN },
]).flat();
/** A lane where a fifth round on one red costs more than a rebuild and a fresh red's round costs less (W1-T15403). */
function lane() {
  const pr = (p: number, rounds: number, state: string) => [
    ...Array.from({ length: rounds }, (_, i) => [
      { ts: ts(), step: "fix.dispatch", pr_number: p, round_id: `l${p}r${i}`, mode: "ci-log", ci_failures: [{ check: "test" }] },
      { ts: ts(), step: "fix.done", pr_number: p, round_id: `l${p}r${i}`, worker_duration_ms: 6 * MIN },
    ]).flat(),
    { ts: ts(), step: "pr.terminal", pr_number: p, state },
  ];
  return [
    ...Array.from({ length: 10 }, (_, i) => pr(1000 + i, 1, "merged")).flat(),
    ...Array.from({ length: 10 }, (_, i) => pr(2000 + i, 6, "closed")).flat(),
    ...Array.from({ length: 4 }, (_, i) => [
      { ts: ts(), step: "run.start", run_id: `b${i}`, task_id: `W1-T9${i}` },
      { ts: ts(), step: "verdict", run_id: `b${i}`, task_id: `W1-T9${i}`, worker_duration_ms: 40 * MIN },
      ...(i < 3 ? [{ ts: ts(), step: "verdict.merged", task_id: `W1-T9${i}` }] : []),
    ]).flat(),
    { ts: ts(), step: "review.reviewer", run_id: "rv", worker_duration_ms: 10 * MIN },
  ];
}
const input = (ledger: Record<string, unknown>[], over: Partial<LoopDecisionInput>): LoopDecisionInput => ({ prNumber: 42, prUrl: URL,
  headSha: HEAD, reviewState: "failure", checksGreen: true, mergeClean: true, changedFiles: ["src/lib/widget.ts"], ledger, ...over });
const ciRounds = () => own(4, "ci-log", { ci_failures: [{ check: "test" }] });
/** A decision another trigger already takes: the review repeats a claim a completed round repaired. */
const repeatedClaim = () => [failing, ...own(1, "reviewer-unmet", { unmet_claims: ["A"] }), { ...failing, ts: ts() }];

test("W1-T16368 criterion 1: a loop decision on a red PR names its failing checks as priced_red", () => {
  const decision = decideLoopOutcome(input([...lane(), failing, ...ciRounds()], { checksGreen: false, ciFailures: ["ci", "test"] }));
  assert.deepEqual(decision?.priced_red, ["test"]);
  // A decision another trigger took names the red too: a CI-red head under a repeated review claim prices the CI red.
  const other = decideLoopOutcome(input(repeatedClaim(), { checksGreen: false, ciFailures: ["lint"] }));
  assert.equal(other?.trigger, "repeated-claim");
  assert.deepEqual(other?.priced_red, ["lint"]);
  // A green head prices its unmet review claims.
  assert.deepEqual(decideLoopOutcome(input(repeatedClaim(), {}))?.priced_red, ["review:A"]);
});

test("W1-T16368 criterion 2: a loop decision's stall_depth equals the PR's completed rounds in a row on that red", () => {
  assert.equal(decideLoopOutcome(input([...lane(), failing, ...ciRounds()], { checksGreen: false, ciFailures: ["test"] }))?.stall_depth, 4);
  assert.equal(decideLoopOutcome(input(repeatedClaim(), {}))?.stall_depth, 1);
  assert.equal(decideLoopOutcome(input(repeatedClaim(), { checksGreen: false, ciFailures: ["lint"] }))?.stall_depth, 0);
});

test("W1-T16368 criterion 3: invariant:trigger-unchanged — trigger and route are as the W1-T15761 fixtures decided them", () => {
  const cases: [Partial<LoopDecisionInput>, string | undefined][] = [
    [{ checksGreen: false, ciFailures: ["lint"] }, undefined],
    [{ checksGreen: false, ciFailures: ["ci", "lint"] }, undefined],
    [{ checksGreen: false, ciFailures: ["test"] }, "economics-restructure"],
    [{ checksGreen: false, ciFailures: ["ci", "test"] }, "economics-restructure"],
    [{ checksGreen: false }, "economics-restructure"],
    [{ checksGreen: false, ciFailures: [] }, "economics-restructure"],
  ];
  for (const [over, trigger] of cases) {
    const decision = decideLoopOutcome(input([...lane(), failing, ...ciRounds()], over));
    assert.equal(decision?.trigger, trigger, JSON.stringify(over));
    if (decision) assert.equal(decision.route, "close-and-rebuild", JSON.stringify(over));
  }
  const conflict = () => own(4, "merge-conflict", { conflicted_files: ["src/a.ts"] });
  assert.equal(decideLoopOutcome(input([...lane(), failing, ...conflict()], { mergeClean: false, conflictedFiles: ["src/a.ts"] }))?.trigger, "economics-restructure");
  assert.equal(decideLoopOutcome(input([...lane(), failing, ...conflict()], { mergeClean: false, conflictedFiles: ["src/b.ts"] })), undefined);
});
