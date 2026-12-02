import assert from "node:assert/strict";
import { test } from "node:test";
import { decideLoopOutcome, type LoopDecisionInput } from "#src/lib/loop-decision.js";

// W1-T15761: the shadow loop decision prices a CI or conflict red on the head's own failing checks and conflicted
// files, as the sweep read them, instead of the red this PR's latest fix round was dispatched against.

const URL = "https://github.com/acme/remudero/pull/42";
const HEAD = "a".repeat(40);
const MIN = 60_000;
let n = 0;
const ts = () => new Date(Date.parse("2026-11-30T00:00:00.000Z") + ++n * 1000).toISOString();
const failing = { step: "review.posted", pr_url: URL, head_sha: HEAD, state: "failure",
  decision_verdict: { state: "failure", criteria: [{ claim: "A", met: false, proof_exec: "executed_pass" }, { claim: "B", met: true, proof_exec: "executed_pass" }] } };
/** This PR's `k` completed rounds of `mode`, each dispatched against the same red (`fields`). */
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

test("W1-T15761 criterion 1: a red PR whose failing checks differ from its latest dispatch's is a fresh red, so the economics do not trigger", () => {
  assert.equal(decideLoopOutcome(input([...lane(), failing, ...ciRounds()], { checksGreen: false, ciFailures: ["lint"] })), undefined);
  // The aggregate `ci` check beside a real one is dropped, as the fix rung's dispatch drops it: still a fresh red.
  assert.equal(decideLoopOutcome(input([...lane(), failing, ...ciRounds()], { checksGreen: false, ciFailures: ["ci", "lint"] })), undefined);
});

test("W1-T15761 criterion 2: a red PR whose failing checks repeat its rounds' red keeps the economics-restructure trigger", () => {
  for (const ciFailures of [["test"], ["ci", "test"]]) {
    const decision = decideLoopOutcome(input([...lane(), failing, ...ciRounds()], { checksGreen: false, ciFailures }));
    assert.equal(decision?.trigger, "economics-restructure", ciFailures.join(","));
    assert.ok(decision!.expected_fix_ms! > decision!.expected_restructure_ms!);
  }
});

test("W1-T15761 criterion 3: a dirty PR's stall depth is priced on the files it conflicts on now", () => {
  const conflictRounds = () => own(4, "merge-conflict", { conflicted_files: ["src/a.ts"] });
  // The lane's rounds are CI rounds; a conflict red of the same depth reads the lane's deepest observed cell.
  const repeated = decideLoopOutcome(input([...lane(), failing, ...conflictRounds()], { mergeClean: false, conflictedFiles: ["src/a.ts"] }));
  assert.equal(repeated?.trigger, "economics-restructure");
  assert.equal(decideLoopOutcome(input([...lane(), failing, ...conflictRounds()], { mergeClean: false, conflictedFiles: ["src/b.ts"] })), undefined);
});

test("W1-T15761 criterion 4: invariant:dispatch-fallback-kept — a caller passing neither field prices the latest dispatch's red", () => {
  assert.equal(decideLoopOutcome(input([...lane(), failing, ...ciRounds()], { checksGreen: false }))?.trigger, "economics-restructure");
  assert.equal(decideLoopOutcome(input([...lane(), failing, ...ciRounds()], { checksGreen: false, ciFailures: [] }))?.trigger, "economics-restructure");
});
