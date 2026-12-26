import assert from "node:assert/strict";
import { test } from "node:test";
import { decideLoopOutcome, type LoopDecisionInput } from "#src/lib/loop-decision.js";

const REPO = "https://github.com/acme/remudero";
const PR = 42;
const URL = `${REPO}/pull/${PR}`;
const HEAD = "a".repeat(40);
const TASK = "W1-T17496";

const criterion = (claim: string, met = false, proof_exec = "executed_pass") => ({ claim, met, proof_exec });
const review = (criteria = [criterion("A", false, "executed_fail")]) => ({
  step: "review.posted", pr_url: URL, head_sha: HEAD, state: "failure",
  decision_verdict: { state: "failure", testTheater: false, criteria },
});

function round(pr: number, fix_outcome = "FIXED", unmet_claims = ["A"]) {
  const identity = { repair_pr_url: `${REPO}/pull/${pr}`, round_id: `round-${pr}`, head_sha: HEAD };
  return {
    dispatch: { step: "fix.dispatch", ...identity, mode: "reviewer-unmet", unmet_claims },
    done: { step: "fix.done", ...identity, fix_outcome, worker_duration_ms: 100 },
  };
}

function lane(state: "merged" | "closed") {
  const historical = round(50);
  const built = { pr_url: `${REPO}/pull/51`, task_id: "W1-T51" };
  return [
    historical.dispatch, historical.done,
    { step: "pr.terminal", pr_url: historical.dispatch.repair_pr_url, state },
    { step: "run.start", lane: "run-task", type: "implement", run_id: "build-51", task_id: built.task_id, repo: "remudero" },
    { step: "verdict", ...built, run_id: "build-51", worker_duration_ms: 200 },
    { step: "verdict.merged", ...built, verdict: "merged", source: "sweep.credit_backfill" },
    { step: "pr.terminal", pr_url: built.pr_url, state: "merged" },
    { step: "review.reviewer", worker_duration_ms: 20 },
  ];
}

function scopeAmendment(outcome: string, path: string, pr = PR) {
  return { step: "fix.scope_amendment", pr_number: pr, head_sha: HEAD, round_id: `round-${pr}`,
    outcome, paths: [path], issue_url: `${REPO}/issues/52` };
}

function input(ledger: LoopDecisionInput["ledger"], over: Partial<LoopDecisionInput> = {}): LoopDecisionInput {
  return { taskId: TASK, prNumber: PR, prUrl: URL, headSha: HEAD, reviewState: "failure",
    checksGreen: true, mergeClean: true, changedFiles: ["src/lib/widget.ts"], ledger, ...over };
}

test("W1-T17496 criterion 1: a cheaper fix keeps the rule trigger and records both expected costs", () => {
  const scoped = round(PR, "NEEDS_SCOPE");
  const fixed = round(PR);
  const judgement = (key: string) => ({ step: "fix.progress_judged", pr_number: PR, head_sha: HEAD,
    verdict: "change-approach", red_class: "review:A", input_key: key.repeat(64) });
  const histories = {
    "needs-scope-or-design": [scoped.dispatch, scoped.done],
    "repeated-claim": [fixed.dispatch, fixed.done, review()],
    "repeated-change-approach": [fixed.dispatch, fixed.done, judgement("b"), judgement("c")],
  };
  for (const [trigger, rows] of Object.entries(histories)) {
    const decision = decideLoopOutcome(input([...lane("merged"), review(), ...rows]));
    assert.equal(decision?.trigger, trigger);
    assert.equal(decision.route, "continue", trigger);
    assert.equal(decision.expected_fix_ms, 120, trigger);
    assert.equal(decision.expected_restructure_ms, 280, trigger);
  }
});

test("W1-T17496 criterion 2: a rule trigger without lane costs continues even on a splittable PR", () => {
  const scoped = round(PR, "NEEDS_SCOPE");
  const ledger = [review([criterion("A"), criterion("B"), criterion("C", true), criterion("D", true)]),
    scoped.dispatch, scoped.done];
  for (const changedFiles of [["src/lib/a.ts"], ["src/lib/a.ts", "src/lib/b.ts", "src/lib/c.ts", "src/lib/d.ts"]]) {
    const decision = decideLoopOutcome(input(ledger, { changedFiles, checksGreen: false, ciFailures: ["test"] }));
    assert.equal(decision?.trigger, "needs-scope-or-design");
    assert.equal(decision.route, "continue");
    assert.equal(decision.expected_fix_ms, undefined);
    assert.equal(decision.expected_restructure_ms, undefined);
  }
});

test("W1-T17496 criterion 3: the latest operator escalation takes precedence over any price", () => {
  const scoped = round(PR, "NEEDS_SCOPE");
  const prices = [
    { history: lane("closed"), fix: 540, restructure: 220 },
    { history: lane("merged"), fix: 120, restructure: 280 },
    { history: [], fix: undefined, restructure: undefined },
  ];
  for (const [outcome, path] of [["instrument-escalated", "scripts/preflight-author.mjs"],
    ["workflow-escalated", ".github/workflows/ci.yml"]]) {
    for (const { history, fix, restructure } of prices) {
      const ledger = [...history, review(), scoped.dispatch, scopeAmendment(outcome, path), scoped.done];
      const decision = decideLoopOutcome(input(ledger));
      assert.equal(decision?.trigger, "needs-scope-or-design");
      assert.equal(decision.route, "await-operator", outcome);
      assert.equal(decision.expected_fix_ms, fix);
      assert.equal(decision.expected_restructure_ms, restructure);
    }
  }

  // CI can need scope while the most recent review still passed. The later failing review has no rule trigger.
  const earlierPass = { ...review(), head_sha: "b".repeat(40), state: "success",
    decision_verdict: { state: "success", criteria: [criterion("A", true)] } };
  const ciRound = { ...scoped.dispatch, mode: "ci-log", unmet_claims: [], ci_failures: [{ check: "test" }] };
  const workflowEscalation = scopeAmendment("workflow-escalated", ".github/workflows/ci.yml");
  const afterCi = decideLoopOutcome(input([...lane("merged"), earlierPass, ciRound, workflowEscalation, scoped.done, review()]));
  assert.equal(afterCi?.trigger, "needs-scope-or-design");
  assert.equal(afterCi.route, "await-operator");

  const superseded = [review(), scoped.dispatch, scopeAmendment("instrument-escalated", "scripts/preflight-author.mjs"),
    scoped.done, { step: "fix.scope_amendment", pr_number: PR, head_sha: HEAD, round_id: "round-42-retry",
      outcome: "already-declared", paths: ["src/lib/widget.ts"] },
    scopeAmendment("workflow-escalated", ".github/workflows/ci.yml", PR + 1)];
  assert.equal(decideLoopOutcome(input([...lane("closed"), ...superseded]))?.route, "close-and-rebuild");

  // The fix rung's scope row names its PR by number and round ID. The dispatch supplies the repository.
  const otherRound = { round_id: "other-repo-round", repair_pr_url: `https://github.com/acme/other/pull/${PR}` };
  const otherScope = { ...workflowEscalation, round_id: otherRound.round_id };
  const otherHistory = [{ ...scoped.dispatch, ...otherRound }, otherScope, { ...scoped.done, ...otherRound }];
  const sharedLedger = [...lane("closed"), review(), scoped.dispatch, scoped.done, ...otherHistory];
  assert.equal(decideLoopOutcome(input(sharedLedger))?.route, "close-and-rebuild");
});

test("W1-T17496 criterion 4: a cheaper restructure preserves all three routing choices", () => {
  const claims = [criterion("A"), criterion("B"), criterion("C", true), criterion("D", true)];
  const paths = ["src/lib/a.ts", "src/lib/b.ts", "src/lib/c.ts", "src/lib/d.ts"];
  const routes = {
    "push-through": { changedFiles: paths },
    "split": { changedFiles: paths, checksGreen: false, ciFailures: ["test"] },
    "close-and-rebuild": { changedFiles: paths.slice(0, 3), checksGreen: false, ciFailures: ["test"] },
  };
  for (const [route, over] of Object.entries(routes)) {
    for (const [outcome, trigger] of [["FIXED", "economics-restructure"], ["NEEDS_SCOPE", "needs-scope-or-design"]]) {
      const current = round(PR, outcome, ["A", "B"]);
      const ledger = [...lane("closed"), review(claims), current.dispatch, current.done];
      const decision = decideLoopOutcome(input(ledger, over));
      assert.equal(decision?.route, route, `${trigger} ${route}`);
      assert.equal(decision.trigger, trigger);
      assert.equal(decision.expected_fix_ms, 540);
      assert.equal(decision.expected_restructure_ms, 220);
    }
  }
});
