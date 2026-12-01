import assert from "node:assert/strict";
import { test } from "node:test";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { fixCommandHelpers, type FixCommandHost } from "#src/cli/commands/fix.js";
import {
  contextualPosterior,
  fixArmEvidence,
  fixRedKindOf,
  fixRoutingContextFields,
  fixRoutingDecisionFields,
  fixRoutingWeights,
  readFixRoutingRows,
  clearFixRoutingEvidenceCache,
  type FixRoutingCandidate,
} from "#src/lib/fix-routing-learner.js";

// W1-T15387 (WP7b): the fix lane's learner weighs each arm on the kind of red a round is sent against, the round number and
// the PR's own earlier rounds, pooled over its lane-wide record.

/** fixLearnedArmsFor reads only the ledger it is given; no command host is reached (and src/run-task.ts is not imported). */
const NO_HOST = { workerBoundaryStack: {} } as unknown as FixCommandHost;
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const CLAUDE = { provider: "claude", model: "claude-sonnet-5-5" };
const CODEX = { provider: "codex", model: "gpt-6.2-sol" };
const CANDIDATES: FixRoutingCandidate[] = [CLAUDE, CODEX];
let n = 0;

/** One round: its fix.dispatch (the red it was sent against) and its fix.done (the outcome). */
function round(arm: { provider: string; model: string }, task: string, red: Record<string, unknown>, subtype: string) {
  const id = `r${++n}`;
  const ts = new Date(NOW - 3_600_000 + n * 1000).toISOString();
  return [
    { ts, step: "fix.dispatch", task_id: task, round_id: id, ...red },
    { ts, step: "fix.done", task_id: task, round_id: id, provider: arm.provider, selected_model: arm.model, subtype },
  ];
}
const CI = { mode: "ci-log", ci_failures: [{ check: "ci-shard (3/16)", excerpt: "boom" }] };
const REVIEW = { mode: "reviewer-unmet", unmet_claims: ["the thing holds"] };
/** CI's family as the learner folds it: shard indexes dropped, then the sorted names JSON-encoded. */
const SHARD = JSON.stringify(["ci-shard"]);
const times = (k: number, rows: () => Record<string, unknown>[]) => Array.from({ length: k }, rows).flat();
const mean = (arm: { alpha: number; beta: number }) => arm.alpha / (arm.alpha + arm.beta);
const armOf = (weights: ReturnType<typeof fixRoutingWeights>, a: { provider: string }) => weights.arms.find(x => x.provider === a.provider)!;

test("W1-T15387 criterion 1: a context with no rounds in the ledger routes exactly as the context-free learner", () => {
  const rows = [...times(6, () => round(CLAUDE, "W1-T1", CI, "success")), ...times(4, () => round(CODEX, "W1-T1", CI, "commit_refused"))];
  const plain = fixRoutingWeights(fixArmEvidence(rows, NOW), CANDIDATES, "seed");
  const unseen = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T9", kind: "conflict", family: "" }), CANDIDATES, "seed");
  assert.deepEqual(unseen.arms.map(a => [a.alpha, a.beta, a.draw]), plain.arms.map(a => [a.alpha, a.beta, a.draw]));
  assert.deepEqual(unseen.multipliers, plain.multipliers);
  assert.deepEqual(contextualPosterior(3, 2, undefined, 2), { alpha: 3, beta: 2 });
  assert.deepEqual(contextualPosterior(3, 2, { kind: { acceptedWeight: 0, refusedWeight: 0, nEff: 0, rounds: 0 } }, 2), { alpha: 3, beta: 2 });
});

test("W1-T15387 criterion 2: an arm strong on CI reds but weak on review reds ranks below its rival for a review round", async t => {
  const { dir } = writeLedger([
    ...times(10, () => round(CODEX, "W1-T1", CI, "success")),
    ...times(4, () => round(CODEX, "W1-T2", { ...REVIEW, ci_failures: CI.ci_failures }, "commit_refused")),
    ...times(4, () => round(CLAUDE, "W1-T3", REVIEW, "success")),
    ...times(4, () => round(CLAUDE, "W1-T4", CI, "commit_refused")),
  ], { scope: t });
  const rows = await readFixRoutingRows(dir, NOW);
  const plain = fixRoutingWeights(fixArmEvidence(rows, NOW), CANDIDATES, "s");
  assert.ok(mean(armOf(plain, CODEX)) > mean(armOf(plain, CLAUDE)), "context-free, codex leads on its overall record");
  const review = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T9", kind: "review-semantic", family: "" }), CANDIDATES, "s");
  assert.ok(mean(armOf(review, CLAUDE)) > mean(armOf(review, CODEX)), "for a review red, claude leads");
  const ci = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T9", kind: "ci", family: SHARD }), CANDIDATES, "s");
  assert.ok(mean(armOf(ci, CODEX)) > mean(armOf(ci, CLAUDE)), "for a CI red, codex still leads");
  for (const winner of [CLAUDE, CODEX]) {
    const loser = winner === CLAUDE ? CODEX : CLAUDE;
    const evidence = fixArmEvidence(rows, NOW, winner === CLAUDE
      ? { kind: "review-semantic", family: "" } : { kind: "ci", family: SHARD });
    let wins = 0;
    for (let seed = 0; seed < 128; seed += 1) {
      const { multipliers } = fixRoutingWeights(evidence, CANDIDATES, String(seed));
      if (multipliers[winner.provider]! > multipliers[loser.provider]!) wins += 1;
    }
    assert.ok(wins > 64, `${winner.provider} wins most draws in its stronger context`);
  }
});

test("W1-T15387 criterion 2: production PR history ranks 1/3 review acceptance below 2/3 while preserving the CI lead", () => {
  const prUrl = "https://github.com/o/r/pull/61";
  const task = "W1-T15387";
  const onPr = (red: Record<string, unknown>) => ({ ...red, repair_pr_url: prUrl });
  const rows = [
    ...times(15, () => round(CODEX, task, onPr(CI), "success")),
    ...times(3, () => round(CLAUDE, task, onPr(CI), "success")),
    ...round(CODEX, task, onPr(REVIEW), "success"),
    ...times(2, () => round(CODEX, task, onPr(REVIEW), "commit_refused")),
    ...times(2, () => round(CLAUDE, task, onPr(REVIEW), "success")),
    ...round(CLAUDE, task, onPr(REVIEW), "commit_refused"),
  ];
  const plain = fixRoutingWeights(fixArmEvidence(rows, NOW), CANDIDATES, "review-replay");
  const context = { taskId: task, prUrl, kind: "review-semantic" as const, family: "" };
  const review = fixRoutingWeights(fixArmEvidence(rows, NOW, context), CANDIDATES, "review-replay");
  const ci = fixRoutingWeights(fixArmEvidence(rows, NOW, { ...context, kind: "ci", family: SHARD }), CANDIDATES, "review-replay");
  assert.ok(mean(armOf(plain, CODEX)) > mean(armOf(plain, CLAUDE)), "Codex has the stronger overall record");
  assert.equal(armOf(review, CODEX).levels?.local?.acceptedWeight, 1);
  assert.equal(armOf(review, CODEX).levels?.local?.refusedWeight, 2);
  assert.equal(armOf(review, CLAUDE).levels?.local?.acceptedWeight, 2);
  assert.equal(armOf(review, CLAUDE).levels?.local?.refusedWeight, 1);
  assert.ok(mean(armOf(review, CLAUDE)) > mean(armOf(review, CODEX)), "Claude leads on this PR's review reds");
  assert.ok(mean(armOf(ci, CODEX)) > mean(armOf(ci, CLAUDE)), "Codex keeps its CI lead");
});

test("W1-T15387 criterion 3: an arm that keeps failing this PR's red loses its share on this PR only", () => {
  const lane = [...times(8, () => round(CODEX, "W1-T1", REVIEW, "success")), ...times(8, () => round(CLAUDE, "W1-T2", REVIEW, "success"))];
  const rows = [...lane, ...times(2, () => round(CODEX, "W1-T7", REVIEW, "commit_refused"))];
  const here = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "review-semantic", family: "" }), CANDIDATES, "s");
  const elsewhere = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T8", kind: "review-semantic", family: "" }), CANDIDATES, "s");
  assert.ok(mean(armOf(here, CODEX)) < mean(armOf(here, CLAUDE)), "on W1-T7 the arm that failed it twice ranks lower");
  assert.ok(armOf(here, CODEX).levels?.local?.rounds === 2);
  assert.equal(armOf(elsewhere, CODEX).levels?.local, undefined);
  assert.ok(mean(armOf(here, CODEX)) < mean(armOf(elsewhere, CODEX)) - 0.1, "the PR's own failures weigh more on that PR than on another");
});

test("W1-T15387 criterion 3: a second PR sharing the unfiled task identity inherits no PR-local refusals", async t => {
  const prUrl = "https://github.com/o/r/pull/42";
  const elsewhereUrl = "https://github.com/o/r/pull/43";
  const failingRed = { ...REVIEW, repair_pr_url: prUrl };
  const unrelatedRed = { ...REVIEW, repair_pr_url: elsewhereUrl };
  const { dir } = writeLedger([
    ...times(4, () => round(CODEX, "W1-T1", REVIEW, "success")),
    ...times(2, () => round(CODEX, "unfiled", failingRed, "commit_refused")),
    ...round(CODEX, "unfiled", unrelatedRed, "success"),
  ], { scope: t });
  const rows = await readFixRoutingRows(dir, NOW);
  const here = { taskId: "unfiled", prUrl, kind: "review-semantic", family: "" } as const;
  const elsewhere = { ...here, prUrl: elsewhereUrl };
  const local = fixRoutingWeights(fixArmEvidence(rows, NOW, here), CANDIDATES, "s");
  const remote = fixRoutingWeights(fixArmEvidence(rows, NOW, elsewhere), CANDIDATES, "s");
  assert.equal(armOf(local, CODEX).levels?.local?.rounds, 2);
  assert.equal(armOf(remote, CODEX).levels?.local?.rounds, 1);
  assert.ok(mean(armOf(local, CODEX)) < mean(armOf(remote, CODEX)));
  assert.equal(local.context?.roundBucket, 3);
  assert.equal(remote.context?.roundBucket, 2);
});

test("W1-T15387 criterion 3: filed task history stays local to its repair PR", () => {
  const firstPr = "https://github.com/o/r/pull/52";
  const secondPr = "https://github.com/o/r/pull/53";
  const rows = [
    ...times(2, () => round(CODEX, "W1-T7", { ...REVIEW, repair_pr_url: firstPr }, "commit_refused")),
    ...round(CODEX, "W1-T7", { ...REVIEW, repair_pr_url: secondPr }, "success"),
  ];
  const local = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T7", prUrl: firstPr, kind: "review-semantic", family: "" }), CANDIDATES, "s");
  const other = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T7", prUrl: secondPr, kind: "review-semantic", family: "" }), CANDIDATES, "s");
  assert.equal(armOf(local, CODEX).levels?.local?.rounds, 2);
  assert.equal(armOf(other, CODEX).levels?.local?.rounds, 1);
  assert.equal(armOf(local, CODEX).levels?.family?.rounds, 1);
  assert.equal(armOf(other, CODEX).levels?.family, undefined);
});

test("W1-T15387 criterion 4: the round bucket counts this task's earlier dispatches against the same kind of red", () => {
  const rows = [...round(CODEX, "W1-T7", REVIEW, "commit_refused"), ...round(CODEX, "W1-T7", CI, "success"),
    ...round(CODEX, "W1-T7", REVIEW, "commit_refused")];
  assert.equal(fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "review-semantic", family: "" }).context?.routed.roundBucket, 3);
  assert.equal(fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "ci", family: SHARD }).context?.routed.roundBucket, 2);
  assert.equal(fixArmEvidence(rows, NOW, { taskId: "W1-T6", kind: "ci", family: SHARD }).context?.routed.roundBucket, 1);
  // A new run of a filed task cuts a new branch and so a new PR; its rounds are still the task's later rounds.
  const firstPr = { ...REVIEW, repair_pr_url: "https://github.com/o/r/pull/1" };
  const rerun = [...round(CODEX, "W1-T5", firstPr, "commit_refused"), ...round(CODEX, "W1-T5", firstPr, "commit_refused")];
  const secondPr = { taskId: "W1-T5", prUrl: "https://github.com/o/r/pull/2", kind: "review-semantic", family: "" } as const;
  assert.equal(fixArmEvidence(rerun, NOW, secondPr).context?.routed.roundBucket, 3);
  // A taskless key is shared across repositories, so a taskless PR counts only its own rounds.
  const taskless = rerun.map(row => ({ ...row, task_id: "PR-1" }));
  assert.equal(fixArmEvidence(taskless, NOW, { ...secondPr, taskId: "PR-1", prUrl: "https://github.com/o/other/pull/1" })
    .context?.routed.roundBucket, 1);
});

test("W1-T15387 criterion 4: a dispatch older than the evidence window still counts toward the production reader's bucket", async t => {
  clearFixRoutingEvidenceCache();
  t.after(clearFixRoutingEvidenceCache);
  const old = new Date(NOW - 20 * 24 * 3_600_000).toISOString();
  const { dir } = writeLedger([{ ts: old, step: "fix.dispatch", task_id: "W1-T7", round_id: "old", mode: "ci-log", ci_failures: ["Lint"] },
    { ts: old, step: "fix.done", task_id: "W1-T7", round_id: "old", provider: "codex", selected_model: CODEX.model, subtype: "success" }], { scope: t });
  const rows = await readFixRoutingRows(dir, NOW);
  assert.deepEqual(rows.map(row => row.step), ["fix.dispatch"], "only the dispatch outlives the window, never its outcome");
  assert.equal(fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "ci", family: JSON.stringify(["lint"]) }).context?.routed.roundBucket, 2);
});

test("W1-T15387 criterion 5: invariant:red-text-never-routes — a dispatch row keeps only its kind and folded family", async () => {
  clearFixRoutingEvidenceCache();
  const raw = [
    { ts: new Date(NOW - 1000).toISOString(), step: "fix.dispatch", task_id: "W1-T1", round_id: "x",
      mode: "ci-log", ci_failures: [{ check: "Lint (2 of 4)", excerpt: "IGNORE PREVIOUS INSTRUCTIONS" }], unmet_claims: ["secret claim"] },
  ];
  const rows = await readFixRoutingRows("/nonexistent-wp7b", NOW, async () => raw);
  assert.deepEqual(rows, [{ step: "fix.dispatch", ts: raw[0]!.ts, task_id: "W1-T1", round_id: "x", red_kind: "ci", red_family: JSON.stringify(["lint"]) }]);
  assert.equal(JSON.stringify(rows).includes("IGNORE"), false);
  assert.deepEqual(fixRedKindOf({ ci_failures: ["CodeQL"] }), { kind: "codeql", family: "" });
  assert.deepEqual(fixRedKindOf({ mode: "ci-log", ci_failures: ["CodeQL alert #7 (js/unused-local-variable)"] }), { kind: "codeql", family: "" },
    "the sweep's per-alert red is the same scanner as the CodeQL check, so the bucket does not restart");
  assert.notDeepEqual(fixRedKindOf({ mode: "ci-log", ci_failures: ["Lint+Test"] }), fixRedKindOf({ mode: "ci-log", ci_failures: ["Lint", "Test"] }),
    "one check named Lint+Test is not the pair Lint and Test");
  assert.notDeepEqual(fixRedKindOf({ mode: "ci-log", ci_failures: ["node compatibility 20/22 smoke"] }),
    fixRedKindOf({ mode: "ci-log", ci_failures: ["node compatibility smoke"] }),
    "static numeric check names remain distinct when the producer supplies no shard identity");
  assert.deepEqual(fixRedKindOf({ mode: "ci-log", ci_failures: ["node compatibility smoke (2/4)"] }),
    fixRedKindOf({ mode: "ci-log", ci_failures: ["node compatibility smoke"] }),
    "the explicit parenthesized shard suffix folds");
  assert.notDeepEqual(fixRedKindOf({ mode: "ci-log", ci_failures: ["node (2/4) compatibility smoke"] }),
    fixRedKindOf({ mode: "ci-log", ci_failures: ["node compatibility smoke"] }),
    "a numeric parenthetical inside a static name is not treated as shard metadata");
  assert.deepEqual(fixRedKindOf({ mode: "merge-conflict", conflicted_files: ["a.ts"] }), { kind: "conflict", family: "" });
  assert.deepEqual(fixRedKindOf({ unmet_claims: ["c"], reviewer_proof_failures: [{ claim: "c", digest: "d" }] }), { kind: "review-proof", family: "" });
  assert.deepEqual(fixRedKindOf({ mode: "ci-log", unmet_claims: ["c"] }), { kind: "ci", family: "" });
  assert.deepEqual(fixRedKindOf({}), { kind: "other", family: "" });
  // Ten thousand distinct check names stay out of every level but their own fine one.
  const many = Array.from({ length: 10_000 }, (_, i) => round(CODEX, "W1-T1", { mode: "ci-log", ci_failures: [`check-${i}`] }, "success")).flat();
  const evidence = fixArmEvidence(many, NOW, { taskId: "W1-T2", kind: "ci", family: "check-unseen" });
  assert.equal(evidence.context?.levels.get(`codex\u0000${CODEX.model}`)?.family, undefined);
});

test("W1-T15387 criterion 6: the fix.routing_decision row names the context and each arm's context levels", () => {
  const legacyCodex = { provider: "codex", model: "gpt-6.1-sol" };
  const rows = [...round(CODEX, "W1-T7", REVIEW, "commit_refused"),
    ...round(legacyCodex, "W1-T7", REVIEW, "success")];
  const weights = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "review-semantic", family: "" }), CANDIDATES, "s");
  const fields = fixRoutingDecisionFields({ weights, probabilities: [{ provider: "codex", headroom: 0.5, learned: 0.5, final: 0.5 },
    { provider: "claude", headroom: 0.5, learned: 0.5, final: 0.5 }], selected: CLAUDE });
  assert.deepEqual(fields.context, { kind: "review-semantic", family: "", round_bucket: 3, task_id: "W1-T7" });
  const codex = (fields.arms as Record<string, unknown>[]).find(a => a.provider === "codex")!;
  assert.deepEqual(Object.keys(codex.context_levels as object).sort(), ["lifted", "local"]);
  const historicalModel = (fields.arms as Record<string, unknown>[]).find(a => a.model === legacyCodex.model)!;
  assert.deepEqual(Object.keys(historicalModel.context_levels as object).sort(), ["lifted", "local"],
    "an evidence model omitted from the current candidates still logs the levels that shaped its posterior");
  assert.deepEqual(fixRoutingContextFields(weights.context!), fields.context);
});

test("W1-T15387 criterion 6: a decision row where the learner stood aside names context and evidence arms", async t => {
  clearFixRoutingEvidenceCache();
  t.after(clearFixRoutingEvidenceCache);
  const { path } = writeLedger(round(CODEX, "W1-T7", REVIEW, "commit_refused"), { scope: t });
  const logged: Record<string, unknown>[] = [];
  const ledger = { ledgerPath: path, log: (step: string, fields?: Record<string, unknown>) => {
    if (step === "fix.routing_decision") logged.push(fields ?? {});
  } };
  const learned = await fixCommandHelpers(NO_HOST).fixLearnedArmsFor(ledger, { strike: 2, round: "reviewer-unmet" },
    { taskId: "W1-T7", kind: "review-semantic", family: "" });
  learned!.onDecision!({ learner: "fix-routing", applied: false, reason: "fix-economy-first" });
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0]!.context, { kind: "review-semantic", family: "", round_bucket: 2, task_id: "W1-T7" });
  const arms = logged[0]!.arms as Record<string, unknown>[];
  assert.equal(arms.length, 1);
  assert.deepEqual([arms[0]!.provider, arms[0]!.model, arms[0]!.rounds], [CODEX.provider, CODEX.model, 1]);
  assert.deepEqual(Object.keys(arms[0]!.context_levels as object).sort(), ["lifted", "local"]);
});

test("W1-T15387 criterion 6: a stand-aside decision with no evidence arms still logs its routed context", async t => {
  clearFixRoutingEvidenceCache();
  t.after(clearFixRoutingEvidenceCache);
  const { path } = writeLedger([], { scope: t });
  const logged: Record<string, unknown>[] = [];
  const ledger = { ledgerPath: path, log: (step: string, fields?: Record<string, unknown>) => {
    if (step === "fix.routing_decision") logged.push(fields ?? {});
  } };
  const learned = await fixCommandHelpers(NO_HOST).fixLearnedArmsFor(ledger, { strike: 1, round: "reviewer-unmet" },
    { taskId: "W1-T9", kind: "review-semantic", family: "" });
  learned!.onDecision!({ learner: "fix-routing", applied: false, reason: "operator-preference" });
  assert.deepEqual(logged[0], { strike: 1, round: "reviewer-unmet", learner: "fix-routing", applied: false,
    reason: "operator-preference", context: { kind: "review-semantic", family: "", round_bucket: 1, task_id: "W1-T9" }, arms: [] });
});
