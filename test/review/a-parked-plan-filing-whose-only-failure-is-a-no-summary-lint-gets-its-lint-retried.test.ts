import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { OpenIssue } from "#src/lib/escalate.js";
import { PARKED_PR_REMEDY_STEP, parkedPrRemedy, type ParkedPrFacts, type ParkedPrHost, type ParkedPrSubject }
  from "#src/lib/parked-pr-remedy.js";
import { isPlanLintRetryEligible, judgeReview, PLAN_LINT_RETRY_STEP, type PlanLintOutcome, type ReviewVerdict } from "#src/lib/review.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// W1-T16837: a fleet plan filing's review posted FAIL "plan-only PASS withheld, lint-plan could not run: lint-plan exited 1
// with no summary" with every criterion met. Its head never moved. Four days later the sweep took the parked-PR remedy
// fix-on-pr, which changed nothing, so W1-T13361 refused it at the same head and opened a needs-human issue. Run by hand,
// the reviewer's own lint exited 0 on that head. W1-T11390 had built a one-time retry for exactly that verdict, but only a
// person could ask for it. The ladder now asks for it first, once per head.

const PR = 350, PR_URL = `https://github.com/o/r/pull/${PR}`;
const NOW = Date.parse("2026-12-13T12:00:00Z");
const NO_SUMMARY: PlanLintOutcome = { ran: false, reason: "lint-plan exited 1 with no summary" };
const VIOLATIONS: PlanLintOutcome = { ran: true, label: "fixture", checked: 1, violations: ["PORTAL-T90 [sizing] too wide"] };
const FILED = [{ claim: "the filing names its repo", proof: "grep: remudero-site in plan/tasks.yaml" }];
const UNMET = [{ claim: "the filing names its repo", proof: "grep: nothing-matches-this in plan/tasks.yaml" }];
const REPORT = "The filing names its repo remudero-site in the plan.";

/** A real plan-only filing: the plan file on a branch off main, its diff, and its head checkout for the proofs. */
function planFiling(path = "plan/tasks.yaml") {
  const repo = gitRepo({ kind: "w1-t16837-filing" });
  repo.git("checkout", "--quiet", "-b", "run-PLAN-expand-1797169596000");
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), "- id: PORTAL-T90\n  title: the footer names the deploy sha\n  repo: remudero-site\n", "utf8");
  repo.git("add", path);
  repo.git("commit", "--quiet", "-m", "chore(plan): file PORTAL-T90");
  return { repo, diff: repo.git("diff", "main...HEAD"), head: repo.git("rev-parse", "HEAD") };
}

/** The verdict judgeReview posts for this filing, and the review.posted row the review lane writes for it. */
function posted(head: string, verdict: ReviewVerdict): Record<string, unknown> {
  return { run_id: "review-PR350-1", task_id: `PR-${PR}`, step: "review.posted", context: "remudero-review", state: verdict.state,
    head_sha: head, pr_url: PR_URL, review_decision_digest: "sha256:w1-t16837", decision_verdict: verdict, reviewer_outcome: "success" };
}

function judged(planLint: PlanLintOutcome, criteria = FILED, path?: string) {
  const filing = planFiling(path);
  return { ...filing, verdict: judgeReview(criteria, { diff: filing.diff, report: REPORT, planLint, headCheckoutDir: filing.repo.dir }) };
}

function view(head: string, verdict: ReviewVerdict | undefined, over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: PR, prUrl: PR_URL, taskId: undefined, headSha: head, headRefName: "run-PLAN-expand-1797169596000",
    isPlanFiling: true, autoMergeArmed: false, priorStrikes: 0, lastActivityAt: new Date(NOW - 4 * 86_400_000).toISOString(),
    checksState: "red", reviewState: "failure", unmetCriteria: [], body: "Files PORTAL-T90.\n",
    ciFailures: [{ name: "remudero-review", logTail: "", statusDescription: verdict?.summary ?? "remudero-review: FAIL" }], ...over } as OpenPrView;
}

/** The sweep with W1-T12709's parked-PR host; `retried` records each head the remedy asked W1-T11390 to retry. */
function fixture(seed: Record<string, unknown>[], retryRow?: (head: string) => Record<string, unknown> | undefined) {
  const rows: Record<string, unknown>[] = [...seed];
  const asked: string[] = [], retried: string[] = [];
  const open: OpenIssue[] = [];
  const host: ParkedPrHost = {
    planFilingTarget: { owner: "o", repo: "r", checkoutDir: "/unused" },
    readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }),
    reserveTaskId: () => "W1-T916837",
    landTaskFiles: async () => ({ prUrl: "https://github.com/o/r/pull/99" }),
    closePr: async () => {},
    retryPlanLint: async (pr: ParkedPrSubject) => {
      retried.push(pr.headSha);
      const row = retryRow?.(pr.headSha);
      if (row !== undefined) rows.push(row);
    },
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t16837", runId: "w1-t16837", now: () => NOW, readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); }, arm: () => {}, close: () => {}, dispatchFix: () => {},
    escalate: (pr, reason) => {
      asked.push(reason);
      open.push({ number: asked.length, title: "[BLOCKED] clarification", url: `https://github.com/o/r/issues/${asked.length}`,
        body: `**Task:** PR-${pr.prNumber}\n**Class:** BLOCKED\n${pr.prUrl}\n**Head:** ${pr.headSha}\n**Cause:** ci\n` });
    },
    parkedPr: host,
  };
  return { rows, asked, retried,
    pass: (pr: OpenPrView) => runSweep([pr], deps, DEFAULT_SWEEP_POLICY),
    remedies: () => rows.filter(r => r.step === PARKED_PR_REMEDY_STEP),
    /** What a pass decided, without its run's ids: the remedy rows and the disposition rows, in order. */
    decided: () => rows.filter(r => r.step === PARKED_PR_REMEDY_STEP || r.step === "sweep.disposed")
      .map(r => [r.step, r.remedy, r.cause, r.outcome, r.disposition, r.blocker, r.acted, r.reason]) };
}

/** origin/main's ladder for this pull request and head: the same passes over a ledger whose terminal names no lint retry. */
async function mainLadder(pr: OpenPrView, passes: number) {
  const control = fixture([]);
  for (let i = 0; i < passes; i++) await control.pass(pr);
  return { decided: control.decided(), asked: control.asked.length };
}

const retryRowFor = (outcome: string) => (head: string) => ({ run_id: "review-PR350-2", task_id: `PR-${PR}`, step: PLAN_LINT_RETRY_STEP,
  attempt_id: "review-PR350-attempt", pr_url: PR_URL, head_sha: head, outcome });

test("W1-T16837 criterion 1: a parked plan filing whose terminal is a lone no-summary lint failure takes W1-T11390's lint retry before fix-on-pr, for that exact head", async () => {
  const { verdict, head } = judged(NO_SUMMARY);
  assert.equal(isPlanLintRetryEligible({ state: verdict.state, verdict }), true,
    `fixture assumption: judgeReview's verdict is the one W1-T11390 retries: ${verdict.summary}`);
  const pr = view(head, verdict);
  const main = await mainLadder(pr, 1);
  assert.equal(main.decided[0]?.[1], "fix-on-pr", "origin/main's ladder takes fix-on-pr for this pull request");

  const f = fixture([posted(head, verdict)], retryRowFor("published"));
  await f.pass(pr);
  assert.deepEqual(f.retried, [head], "the sweep runs the review with W1-T11390's retry, once, for the pull request's exact head");
  assert.deepEqual(f.remedies().map(r => [r.remedy, r.cause, r.outcome, r.head_sha]), [["plan-lint-retry", "plan-gate", "taken", head]],
    "one remedy row records the retry, and no fix-on-pr is taken");
  const disposed = f.rows.filter(r => r.step === "sweep.disposed").at(-1)!;
  assert.deepEqual([disposed.disposition, disposed.blocker], ["wait", "awaiting-review"], "the pull request waits on the retried review");
  assert.match(String(disposed.reason), /^parked-pr remedy plan-lint-retry \(W1-T12709\): the head's review failed only because lint-plan printed no summary/);
  assert.equal(f.asked.length, 0, "no needs-human issue is opened");

  // The production host runs it through the review command with the same deps field W1-T11390's --plan-lint-retry sets.
  const calls: Array<[string, string[], Record<string, unknown>]> = [];
  const effects = buildSweepEffects({ owner: "o", repo: "r", config: { root: "/unused" } as never, ledgerPath: "/unused/ledger.ndjson",
    runId: "w1-t16837", plan: { tasks: [], byId: new Map() } as never, log: () => {},
    reviewCommandImpl: async (prNumber: string, rest: string[], deps: Record<string, unknown>) => { calls.push([prNumber, rest, deps]); return 1; },
  } as never);
  await effects.parkedPr!.retryPlanLint!({ prNumber: PR, prUrl: PR_URL, headSha: head, isPlanFiling: true, unmetCriteria: [] });
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0]![0], calls[0]![1], calls[0]![2].planOnlyFiling, calls[0]![2].planLintRetryHead, calls[0]![2].executionMode],
    [String(PR), ["--repo", "r"], true, head, "semantic"]);
});

test("W1-T16837 criterion 2: once a review.plan_lint_retry row or a taken retry names the head, the ladder takes origin/main's remedies", async () => {
  const { verdict, head } = judged(NO_SUMMARY);
  const pr = view(head, verdict);
  const main = await mainLadder(pr, 2);
  assert.deepEqual(main.decided.filter(d => d[0] === PARKED_PR_REMEDY_STEP).map(d => [d[1], d[3]]), [["fix-on-pr", "taken"], ["fix-on-pr", "refused"]],
    "origin/main takes fix-on-pr, then refuses it at the same head and asks a person");

  for (const outcome of ["admitted", "refused", "incomplete", "published", "held", "post_failed"]) {
    const f = fixture([posted(head, verdict), retryRowFor(outcome)(head)]);
    await f.pass(pr);
    await f.pass(pr);
    assert.deepEqual(f.retried, [], `a ${outcome} retry row spends the retry at this head`);
    assert.deepEqual([f.decided(), f.asked.length], [main.decided, main.asked], `after a ${outcome} retry the ladder is origin/main's`);
  }

  // The retry was taken and its review wrote nothing (it threw, or died before its claim): the taken row spends it.
  const silent = fixture([posted(head, verdict)]);
  for (let i = 0; i < 3; i++) await silent.pass(pr);
  assert.deepEqual(silent.retried, [head], "the retry is asked for once at this head");
  assert.deepEqual(silent.remedies().map(r => [r.remedy, r.outcome]),
    [["plan-lint-retry", "taken"], ["fix-on-pr", "taken"], ["fix-on-pr", "refused"]],
    "then the ladder takes fix-on-pr, and refuses it at the same head, as origin/main does");
  assert.equal(silent.asked.length, 1);

  // A retry row for another head spends nothing here.
  const other = fixture([posted(head, verdict), retryRowFor("published")("c".repeat(40))]);
  await other.pass(pr);
  assert.deepEqual(other.retried, [head]);
});

test("W1-T16837 criterion 3: a parked pull request whose review failed for any other reason gets exactly origin/main's remedy", async () => {
  const lint = judged(NO_SUMMARY);
  const unmet = judged(NO_SUMMARY, UNMET);
  const violations = judged(VIOLATIONS);
  const code = judged(NO_SUMMARY, FILED, "src/footer.ts");
  const capped = { ...lint.verdict, capped: true } as ReviewVerdict;
  const cases: Array<[string, string, ReviewVerdict, Partial<OpenPrView>]> = [
    ["an unmet criterion beside the same lint reason", unmet.head, unmet.verdict, {}],
    ["a lint that ran and named violations", violations.head, violations.verdict, {}],
    ["a code diff", code.head, code.verdict, { isPlanFiling: false }],
    ["a capped verdict", lint.head, capped, {}],
    ["a terminal of an earlier head", "d".repeat(40), lint.verdict, {}],
  ];
  assert.equal(unmet.verdict.criteria[0]!.met, false, "fixture assumption: the criterion failed on its own");
  assert.equal(code.verdict.planOnly, false, "fixture assumption: a source path makes it a code review");
  for (const [name, head, verdict, over] of cases) {
    assert.equal(isPlanLintRetryEligible({ state: verdict.state, verdict }) && name !== "a terminal of an earlier head", false, name);
    const pr = view(head, verdict, over);
    const main = await mainLadder(pr, 2);
    const f = fixture([posted(name === "a terminal of an earlier head" ? lint.head : head, verdict)]);
    await f.pass(pr);
    await f.pass(pr);
    assert.deepEqual(f.retried, [], `${name}: no lint retry`);
    assert.deepEqual([f.decided(), f.asked.length], [main.decided, main.asked], `${name}: origin/main's remedies`);
  }

  // The ladder itself: without the retry fact every rung is the one origin/main names.
  const needsInput = { claim: "a criterion that needs a design answer", needsInput: true };
  const ladder: ParkedPrFacts[] = [
    { unmetCriteria: [], redChecks: ["remudero-review"], isPlanFiling: true },
    { unmetCriteria: [{ ...needsInput, ladderSpent: true }], redChecks: [], isPlanFiling: false, taskCriteria: 3 },
    { unmetCriteria: [], redChecks: ["lint-plan"], isPlanFiling: true, designHoldChecks: ["lint-plan"] },
  ];
  for (const facts of ladder) {
    assert.notEqual(parkedPrRemedy(facts).remedy, "plan-lint-retry");
    assert.equal(parkedPrRemedy({ ...facts, planLintRetryDue: true }).remedy, "plan-lint-retry");
    assert.deepEqual(parkedPrRemedy({ ...facts, planLintRetryDue: true }, ["plan-lint-retry"]), parkedPrRemedy(facts));
  }
});
