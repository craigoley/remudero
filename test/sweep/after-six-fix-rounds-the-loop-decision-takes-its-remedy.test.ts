import assert from "node:assert/strict";
import { test } from "node:test";
import { stringify } from "yaml";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import type { FixProgressVerdict } from "#src/lib/fix-progress-judge.js";
import { DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const TASK = "W1-T14150";
const REPO = "https://github.com/acme/remudero";
const URL = `${REPO}/pull/42`;
const head = (n: number) => n.toString(16).padStart(40, "a");
const HEAD = head(6);
const PATHS = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
type Route = "push-through" | "split" | "close-and-rebuild";
type Row = Record<string, unknown>;

function ledgerFor(pr: OpenPrView, criteria: OpenPrView["unmetCriteria"], priced: boolean): Row[] {
  const identity = { task_id: TASK, pr_number: 42, pr_url: URL };
  const review = (sha: string) => ({ step: "review.posted", ...identity, head_sha: sha, state: "failure",
    proof_exec: criteria.map(c => c.proof_exec), decision_verdict: { state: "failure", testTheater: false, criteria } });
  const rounds = Array.from({ length: 6 }, (_, n) => {
    const round = { ...identity, repair_pr_url: URL, round_id: `round-${n}`, head_sha: head(n) };
    return [
      { step: "fix.dispatch", ...round, verdict_regime: "executed", mode: "reviewer-unmet",
        unmet_claims: pr.unmetCriteria.map(c => c.claim) },
      { step: "fix.done", ...round, subtype: "success", fix_outcome: "FIXED", pushed_head_sha: head(n + 1),
        worker_duration_ms: 100 },
      review(head(n + 1)),
    ];
  }).flat();
  const built = { pr_url: `${REPO}/pull/51`, task_id: "W1-T51" };
  return [review(head(0)), ...rounds, ...(!priced ? [] : [
    { step: "run.start", lane: "run-task", type: "implement", run_id: "build-51", task_id: built.task_id, repo: "acme/remudero" },
    { step: "verdict", ...built, run_id: "build-51", worker_duration_ms: 200 },
    { step: "verdict.merged", ...built, verdict: "merged", source: "sweep.credit_backfill" },
    { step: "pr.terminal", ...built, state: "merged" },
  ])];
}

function fixture(route: Route, opts: { priced?: boolean; previousCiJudgment?: boolean; judge?: FixProgressVerdict } = {}) {
  const now = Date.now();
  const criteria = ["claim A", "claim B", "claim C", "claim D"].map((claim, index) => ({
    claim, met: index >= 2, proof: `unit test: ${claim}`, proof_exec: index < 2 && route !== "push-through"
      ? "executed_fail" as const : "executed_pass" as const,
    reason: index >= 2 ? "the proof establishes the claim" : "the claim remains unmet",
  }));
  const pr: OpenPrView = { prNumber: 42, prUrl: URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1`,
    checksState: "green", reviewState: "failure", mergeState: "clean", changedFiles: route === "split" ? PATHS : PATHS.slice(0, 1),
    unmetCriteria: criteria.filter(c => !c.met), priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(now).toISOString() };
  const rows = ledgerFor(pr, criteria, opts.priced ?? true);
  if (opts.previousCiJudgment !== false) {
    // A judgment on the preceding head's CI red makes a fresh preflight judgment due on this review red.
    rows.push({ step: "fix.progress_judged", task_id: TASK, pr_number: 42, head_sha: head(5), red_class: "test",
      round_count: 5, verdict: "continue", reason: "the test failure can be repaired" });
  }
  const actions: string[] = [];
  const landings: TaskFileInput[][] = [];
  const judgments: number[] = [];
  const policy = { ...DEFAULT_SWEEP_POLICY, fixStallRounds: 7 };
  const judge = opts.judge ?? { verdict: "continue", reason: "judge permits the round" };
  const shard = { relPath: `plan/tasks.d/${TASK}-fixture.yaml`, text: stringify([{
    id: TASK, title: "Widget example", repo: "remudero", type: "implement", files: ["src/"],
    status: "queued", depends_on: [], attempts: 0,
    acceptance: criteria.map(({ claim, proof }) => ({ claim, proof })),
  }]) };
  const deps: SweepDeps = {
    runId: "loop-decision-test", ledgerPath: "/unused/loop-decision-test", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    fixProgressJudge: async input => { judgments.push(input.rounds.length); return judge; },
    arm: () => { actions.push("arm"); }, close: () => { actions.push("bare close"); },
    dispatchFix: () => { actions.push("dispatch"); }, escalate: () => { actions.push("escalate"); },
    parkedPr: {
      readPrFiles: async () => [...pr.changedFiles!],
      readTaskShard: async () => ({ outcome: "read", shard, target: { owner: "acme", repo: "remudero", checkoutDir: "/unused" } }),
      reserveTaskId: () => "W1-T99999",
      landTaskFiles: async files => { actions.push("land"); landings.push([...files]); return { prUrl: `${REPO}/pull/52` }; },
      closePr: async () => { actions.push("close for rebuild"); },
    },
  };
  const decisionRows = () => rows.filter(row => row.step === "loop.decision");
  return { actions, landings, judgments, decisionRows, rows, pr, deps, policy,
    run: () => runSweep([pr], deps, policy) };
}

test("W1-T14150 criterion 1: push-through skips the progress judge after six completed rounds", async () => {
  const w = fixture("push-through");
  await w.run();
  assert.deepEqual(w.judgments, []);
  assert.deepEqual(w.actions, ["dispatch"]);
});

test("W1-T17912 criterion 1: a priced split or rebuild lands nothing, closes nothing and leaves the round to the judge", async () => {
  for (const route of ["split", "close-and-rebuild"] as const) {
    const w = fixture(route);
    await w.run();
    assert.deepEqual(w.judgments, [6], route);
    assert.deepEqual(w.actions, ["dispatch"], route);
    assert.deepEqual(w.landings, [], route);
    assert.ok(w.rows.every(row => row.step !== "parked_pr.remedy"), route);
  }
});

test("W1-T17912 criterion 2: the split or rebuild it would have taken is recorded with both expected costs", async () => {
  for (const route of ["split", "close-and-rebuild"] as const) {
    const w = fixture(route);
    await w.run();
    const [row, ...rest] = w.decisionRows();
    assert.deepEqual(rest, [], route);
    assert.deepEqual([row?.route, row?.shadow], [route, true]);
    assert.ok(Number(row?.expected_fix_ms) > Number(row?.expected_restructure_ms), route);
  }
});

test("W1-T17912 criterion 3: a PR first recorded as continue is recorded again when its route becomes a rebuild, once", async () => {
  const w = fixture("close-and-rebuild", { priced: false });
  const quiet = { ...w.deps, actionable: () => false };
  await runSweep([w.pr], quiet, w.policy);
  assert.deepEqual(w.decisionRows().map(row => [row.route, row.shadow]), [["continue", true]]);
  // The lane history that prices a restructure arrives after the first decision.
  w.rows.unshift(...fixture("close-and-rebuild").rows.filter(row =>
    row.step === "run.start" || row.step === "verdict" || row.step === "verdict.merged" || row.step === "pr.terminal"));
  await runSweep([w.pr], quiet, w.policy);
  await runSweep([w.pr], quiet, w.policy);
  assert.deepEqual(w.decisionRows().map(row => [row.route, row.shadow]), [["continue", true], ["close-and-rebuild", true]]);
});

test("W1-T14150 criterion 2: the taken route is ledgered as live even after a shadow observation", async () => {
  const w = fixture("push-through");
  await runSweep([w.pr], { ...w.deps, actionable: () => false }, w.policy);
  assert.deepEqual(w.decisionRows().map(row => [row.route, row.shadow]), [["push-through", true]]);
  w.rows.splice(w.rows.indexOf(w.decisionRows()[0]!), 1); // The sweep disposition keeps the shadow receipt after rotation.
  await w.run();
  assert.deepEqual(w.decisionRows().map(row => [row.route, row.shadow]), [["push-through", false]]);
  w.rows.splice(w.rows.indexOf(w.decisionRows()[0]!), 1);
  await runSweep([w.pr], { ...w.deps, actionable: () => false }, w.policy);
  assert.deepEqual(w.decisionRows(), []);
});

test("W1-T14150 criterion 3: an escalated progress judgement and an open operator question keep their existing paths", async () => {
  const latched = fixture("push-through", { priced: false, previousCiJudgment: false,
    judge: { verdict: "escalate", loop: "unchanged claim", reason: "operator decision needed" } });
  await latched.run();
  assert.deepEqual(latched.actions, ["escalate"]);
  assert.ok(latched.rows.some(row => row.step === "sweep.disposed" && typeof row.progress_escalated_key === "string"));
  latched.rows.unshift(...fixture("push-through").rows.filter(row =>
    row.step === "run.start" || row.step === "verdict" || row.step === "verdict.merged" || row.step === "pr.terminal"));
  await latched.run();
  assert.deepEqual(latched.actions, ["escalate"]);
  assert.deepEqual(latched.judgments, [6]);
  assert.ok(latched.decisionRows().every(row => row.shadow === true));

  const open = fixture("push-through");
  open.deps.readOpenEscalations = () => [{
    number: 5, title: `[BLOCKED] ${TASK}: review false-block — ${URL}`, url: `${REPO}/issues/5`,
    body: `**Class:** BLOCKED\n**Task:** ${TASK}\n**Head:** ${HEAD}\n**Cause:** review\n\nReview the requested behavior for ${URL}.`,
  }];
  await open.run();
  assert.deepEqual(open.judgments, [6]);
  assert.ok(open.rows.some(row => row.step === "parked_pr.remedy" && row.cause === "open-escalation"));
  assert.deepEqual(open.landings, []);
  assert.ok(open.decisionRows().every(row => row.shadow === true));

  const unheld = fixture("push-through");
  await unheld.run();
  assert.deepEqual(unheld.actions, ["dispatch"]);
  assert.deepEqual(unheld.judgments, []);
});

test("W1-T14150 criterion 4: invariant:a-remedy-not-a-ceiling moves the PR through dispatch", async () => {
  for (const detachFixWait of [false, true]) {
    const pushed = fixture("push-through");
    pushed.deps.detachFixWait = detachFixWait;
    await pushed.run();
    if (detachFixWait) await drainDetachedSweepActions();
    assert.deepEqual(pushed.actions, ["dispatch"]);
    assert.deepEqual(pushed.decisionRows().map(row => [row.route, row.shadow]), [["push-through", false]]);
  }

  for (const route of ["split", "close-and-rebuild"] as const) {
    const recorded = fixture(route);
    const pass = await recorded.run();
    assert.deepEqual(recorded.actions, ["dispatch"], route);
    assert.equal(pass.actions[0]?.disposition, "blocked-fixable", route);
  }
});

test("continue still asks the judge and await-operator leaves the scope hold in charge", async () => {
  const continuing = fixture("split", { priced: false });
  await continuing.run();
  assert.deepEqual(continuing.judgments, [6]);
  assert.deepEqual(continuing.actions, ["dispatch"]);
  assert.deepEqual(continuing.decisionRows().map(row => [row.route, row.shadow]), [["continue", true]]);

  const held = fixture("split");
  held.rows.push({ step: "fix.scope_amendment", task_id: TASK, pr_number: 42, head_sha: HEAD,
    outcome: "workflow-escalated", paths: [".github/workflows/ci.yml"], issue_url: `${REPO}/issues/5` });
  await held.run();
  assert.deepEqual(held.actions, []);
  assert.deepEqual(held.judgments, []);
  assert.deepEqual(held.decisionRows().map(row => [row.route, row.shadow]), [["await-operator", true]]);
});

test("an unreadable operator question list leaves the ordinary progress path in charge", async () => {
  const w = fixture("push-through");
  w.deps.readOpenEscalations = () => { throw new Error("issue list unavailable"); };
  await w.run();
  assert.deepEqual(w.judgments, [6]);
  assert.deepEqual(w.actions, ["dispatch"]);
  assert.deepEqual(w.decisionRows().map(row => [row.route, row.shadow]), [["push-through", true]]);
});
