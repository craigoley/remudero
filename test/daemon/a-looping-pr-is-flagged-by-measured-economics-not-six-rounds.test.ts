import assert from "node:assert/strict";
import { test } from "node:test";
import { decideLoopOutcome, type LoopDecisionInput } from "#src/lib/loop-decision.js";

// W1-T15403 (stuck-PR plan WP7d): the shadow loop decision's fixed six-fix-rounds trigger is replaced by W1-T15388's
// measured economics: a PR loops when another fix round is expected to cost more worker time than a rebuild.

const URL = "https://github.com/acme/remudero/pull/42";
const HEAD = "a".repeat(40);
const MIN = 60_000;
let n = 0;
const ts = () => new Date(Date.parse("2026-11-30T00:00:00.000Z") + ++n * 1000).toISOString();
const failing = { step: "review.posted", pr_url: URL, head_sha: HEAD, state: "failure",
  decision_verdict: { state: "failure", criteria: [{ claim: "A", met: false, proof_exec: "executed_pass" }, { claim: "B", met: true, proof_exec: "executed_pass" }] } };
/** This PR's `k` completed rounds, each dispatched against the same CI red (a stall `k` rounds deep). */
const own = (k: number) => Array.from({ length: k }, (_, i) => [
  { ts: ts(), step: "fix.dispatch", pr_url: URL, pr_number: 42, round_id: `own${i}`, mode: "ci-log", ci_failures: [{ check: "test" }] },
  { ts: ts(), step: "fix.done", pr_url: URL, pr_number: 42, round_id: `own${i}`, worker_duration_ms: 6 * MIN },
]).flat();
/** The lane: `merged` PRs that merged after one round, `closed` PRs closed after six on one red; builds 40 min, 3 of 4 merge. */
function lane(merged: number, closed: number) {
  const pr = (p: number, rounds: number, state: string) => [
    ...Array.from({ length: rounds }, (_, i) => [
      { ts: ts(), step: "fix.dispatch", pr_number: p, round_id: `l${p}r${i}`, mode: "ci-log", ci_failures: [{ check: "test" }] },
      { ts: ts(), step: "fix.done", pr_number: p, round_id: `l${p}r${i}`, worker_duration_ms: 6 * MIN },
    ]).flat(),
    { ts: ts(), step: "pr.terminal", pr_number: p, state },
  ];
  return [
    ...Array.from({ length: merged }, (_, i) => pr(1000 + i, 1, "merged")).flat(),
    ...Array.from({ length: closed }, (_, i) => pr(2000 + i, 6, "closed")).flat(),
    ...Array.from({ length: 4 }, (_, i) => [
      { ts: ts(), step: "run.start", run_id: `b${i}`, task_id: `W1-T9${i}` },
      { ts: ts(), step: "verdict", run_id: `b${i}`, task_id: `W1-T9${i}`, worker_duration_ms: 40 * MIN },
      ...(i < 3 ? [{ ts: ts(), step: "verdict.merged", task_id: `W1-T9${i}` }] : []),
    ]).flat(),
    { ts: ts(), step: "review.reviewer", run_id: "rv", worker_duration_ms: 10 * MIN },
  ];
}
const input = (ledger: Record<string, unknown>[], checksGreen = true): LoopDecisionInput => ({ prNumber: 42, prUrl: URL,
  headSha: HEAD, reviewState: "failure", checksGreen, mergeClean: true, changedFiles: ["src/lib/widget.ts"], ledger });
/** This PR's `k` completed rounds, each dispatched against unmet claim `claim`. */
const ownReview = (k: number, claim: string) => Array.from({ length: k }, (_, i) => [
  { ts: ts(), step: "fix.dispatch", pr_url: URL, pr_number: 42, round_id: `rv${claim}${i}`, mode: "reviewer-unmet", unmet_claims: [claim] },
  { ts: ts(), step: "fix.done", pr_url: URL, pr_number: 42, round_id: `rv${claim}${i}`, worker_duration_ms: 6 * MIN },
]).flat();
const failingOnly = (claim: string) => ({ ...failing, decision_verdict: { state: "failure",
  criteria: [{ claim: "A", met: claim !== "A", proof_exec: "executed_pass" }, { claim: "B", met: claim !== "B", proof_exec: "executed_pass" }] } });

test("W1-T15403 criterion 1: a PR whose next round is expected to cost more than a rebuild loops on the economics trigger, with both expectations", () => {
  // The CI check "test" is still red after four rounds against it, so the next round is a fifth on the same red.
  const decision = decideLoopOutcome(input([...lane(10, 10), failing, ...own(4)], false));
  assert.equal(decision?.trigger, "economics-restructure");
  assert.ok(decision!.expected_fix_ms! > decision!.expected_restructure_ms!);
  // A rebuild: a build and its review per merged build (3 of 4 merge), plus the lane's one fresh fix round (and its
  // review) per merged PR.
  assert.equal(decision!.expected_restructure_ms, (40 * MIN + 10 * MIN) / 0.75 + (6 * MIN + 10 * MIN));
});

test("W1-T15403 criterion 2: a PR whose next round is still likelier than a rebuild does not loop, whatever its round count", () => {
  // A lane where every PR merges after its first round: a deeper stall reads the deepest observed cell, which merged.
  assert.equal(decideLoopOutcome(input([...lane(20, 0), failing, ...own(1)])), undefined);
  assert.equal(decideLoopOutcome(input([...lane(20, 0), failing, ...own(7)], false)), undefined, "seven rounds are not a trigger by count");
  // The lane that prices a fifth round on one red above a rebuild (criterion 1) prices a FRESH red below it: four
  // rounds fixed CI and the review now fails claim A, or rounds on claim A fixed it and the review now fails only B.
  assert.equal(decideLoopOutcome(input([...lane(10, 10), failing, ...own(4)])), undefined, "CI is green: the next round is on claim A");
  assert.equal(decideLoopOutcome(input([...lane(10, 10), failingOnly("A"), ...ownReview(4, "A"), failingOnly("B")])), undefined,
    "the next round is on claim B, not the A the latest round was dispatched against");
});

test("W1-T15403 criterion 3: invariant:no-round-count-trigger — six or more rounds with no measured costs decide nothing", () => {
  assert.equal(decideLoopOutcome(input([failing, ...own(6)])), undefined);
  assert.equal(decideLoopOutcome(input([failing, ...own(12)])), undefined);
});
