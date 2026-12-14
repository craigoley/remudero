import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { fixCommandHelpers, fixDispatchFields, fixServedArm, settledFollowUpSpawn, type FixCommandHost } from "#src/cli/commands/fix.js";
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
/** fixLearnedArmsFor reads its 14-day window from the system clock: hold that clock at NOW, or these rows age out of it. */
const pinReaderClock = (t: TestContext): void => { t.mock.method(Date, "now", () => NOW); };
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
  const rows = [...round(CODEX, "W1-T7", REVIEW, "commit_refused")];
  const weights = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "review-semantic", family: "" }), CANDIDATES, "s");
  const fields = fixRoutingDecisionFields({ weights, probabilities: [{ provider: "codex", headroom: 0.5, learned: 0.5, final: 0.5 },
    { provider: "claude", headroom: 0.5, learned: 0.5, final: 0.5 }], selected: CLAUDE });
  assert.deepEqual(fields.context, { kind: "review-semantic", family: "", round_bucket: 2, task_id: "W1-T7" });
  const codex = (fields.arms as Record<string, unknown>[]).find(a => a.provider === "codex")!;
  assert.deepEqual(Object.keys(codex.context_levels as object).sort(), ["kind", "lifted", "local"]);
  assert.deepEqual(fixRoutingContextFields(weights.context!), fields.context);
});

test("W1-T15387 criterion 6: a decision row where the learner stood aside names the routed context too", async t => {
  pinReaderClock(t);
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
  assert.equal(logged.length, 0, "a stood-aside decision waits for the arm that served");
  learned!.settle!({ provider: "codex", model: CODEX.model });
  learned!.settle!(undefined);
  assert.equal(logged.length, 1, "written once");
  const row = logged[0]!;
  assert.deepEqual({ ...row, context_levels: undefined, served_context_levels: undefined }, { strike: 2, round: "reviewer-unmet",
    learner: "fix-routing", applied: false, reason: "fix-economy-first", served_provider: "codex", served_model: CODEX.model,
    context: { kind: "review-semantic", family: "", round_bucket: 2, task_id: "W1-T7" }, context_levels: undefined, served_context_levels: undefined });
  assert.deepEqual(row.served_context_levels, (row.context_levels as Record<string, unknown>)[`codex/${CODEX.model}`]);
  const levels = row.context_levels as Record<string, Record<string, { rounds: number }>>;
  assert.deepEqual(Object.keys(levels), [`codex/${CODEX.model}`], "the stood-aside row keeps each arm's recorded levels");
  assert.equal(levels[`codex/${CODEX.model}`]!.local!.rounds, 1);
});

test("W1-T15387 criterion 2: a 1-of-3 review record ranks below a 2-of-3 one however strong the arm's CI record", () => {
  const rows = [
    ...times(10, () => round(CODEX, "W1-T1", CI, "success")),
    ...round(CODEX, "W1-T2", REVIEW, "success"), ...times(2, () => round(CODEX, "W1-T3", REVIEW, "commit_refused")),
    ...times(2, () => round(CLAUDE, "W1-T4", REVIEW, "success")), ...round(CLAUDE, "W1-T5", REVIEW, "commit_refused"),
    ...times(4, () => round(CLAUDE, "W1-T6", CI, "commit_refused")),
  ];
  const review = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T9", kind: "review-semantic", family: "" }), CANDIDATES, "s");
  assert.ok(mean(armOf(review, CLAUDE)) > mean(armOf(review, CODEX)),
    `claude ${mean(armOf(review, CLAUDE))} must lead codex ${mean(armOf(review, CODEX))} on a review round`);
  const ci = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T9", kind: "ci", family: SHARD }), CANDIDATES, "s");
  assert.ok(mean(armOf(ci, CODEX)) > mean(armOf(ci, CLAUDE)), "codex keeps its lead on a CI round");
});

test("W1-T15387 criterion 3: one more refusal on this PR lowers the arm's posterior here more than on another PR", () => {
  const LINT = { mode: "ci-log", ci_failures: ["Lint"] };
  const routes = { review: { kind: "review-semantic" as const, family: "" }, ci: { kind: "ci" as const, family: JSON.stringify(["Lint"]) } };
  const codexMean = (rows: Record<string, unknown>[], task: string, route: keyof typeof routes) =>
    mean(armOf(fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: task, ...routes[route] }), CANDIDATES, "s"), CODEX));
  const drops = (ledger: (flip: boolean) => Record<string, unknown>[], route: keyof typeof routes = "review") => {
    const [kept, flipped] = [ledger(false), ledger(true)];
    return { own: codexMean(kept, "W1-T7", route) - codexMean(flipped, "W1-T7", route),
      other: codexMean(kept, "W1-T8", route) - codexMean(flipped, "W1-T8", route) };
  };
  // OBSERVED 2026-12-01 at 26c0bcb67: on this ledger the flip lowered W1-T8's posterior by more than W1-T7's own.
  const observed = drops(flip => { n = 0; return [
    ...round(CLAUDE, "W1-T7", REVIEW, "commit_refused"), ...round(CODEX, "W1-T8", LINT, "commit_refused"),
    ...round(CLAUDE, "W1-T9", LINT, "commit_refused"), ...round(CLAUDE, "W1-T8", REVIEW, "success"),
    ...round(CODEX, "W1-T7", REVIEW, "commit_refused"), ...round(CLAUDE, "W1-T7", REVIEW, "success"),
    ...round(CODEX, "W1-T9", REVIEW, "commit_refused"), ...round(CLAUDE, "W1-T8", LINT, "commit_refused"),
    ...round(CLAUDE, "W1-T8", LINT, "success"), ...round(CLAUDE, "W1-T8", REVIEW, "success"),
    ...round(CODEX, "W1-T7", REVIEW, flip ? "commit_refused" : "success")]; });
  assert.ok(observed.other > 0 && observed.own > observed.other, `own ${observed.own} vs other ${observed.other}`);
  // OBSERVED 2026-12-01 at 289301829: the second of three acceptances on this PR, flipped, matched the other PR's
  // round bucket (2) and so its family level, and moved that PR more.
  const bucketed = drops(flip => { n = 0; return [
    ...round(CLAUDE, "W1-T8", REVIEW, "success"),
    ...round(CODEX, "W1-T7", REVIEW, "success"), ...round(CODEX, "W1-T7", REVIEW, flip ? "commit_refused" : "success"),
    ...round(CODEX, "W1-T7", REVIEW, "success")]; });
  assert.ok(bucketed.other > 0 && bucketed.own > bucketed.other, `own ${bucketed.own} vs other ${bucketed.other}`);
  // And on every one of a seeded sweep of small ledgers, over both kinds, every round bucket and every position.
  let state = 7;
  const rnd = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  const reds = [REVIEW, LINT, { mode: "ci-log", ci_failures: ["Test"] }];
  for (let trial = 0; trial < 600; trial++) {
    const route = trial % 2 === 0 ? "review" : "ci";
    const spec = Array.from({ length: 2 + Math.floor(rnd() * 12) }, () => ({ arm: rnd() < 0.5 ? CODEX : CLAUDE,
      task: ["W1-T7", "W1-T8", "W1-T9"][Math.floor(rnd() * 3)]!, red: reds[Math.floor(rnd() * 3)]!, ok: rnd() < 0.5 }));
    const at = Math.floor(rnd() * (spec.length + 1));
    spec.splice(at, 0, { arm: CODEX, task: "W1-T7", red: route === "review" ? REVIEW : LINT, ok: true });
    const d = drops(flip => { n = 0; return spec.flatMap((r, i) =>
      round(r.arm, r.task, r.red, (flip && i === at) || !r.ok ? "commit_refused" : "success")); }, route);
    assert.ok(d.own > d.other, `trial ${trial} (${route}, flipped #${at}): own ${d.own} <= other ${d.other}`);
  }
});

test("W1-T15387 criterion 4: every fix.dispatch writer names the PR, so a taskless PR's rounds count on it", () => {
  const url = "https://github.com/o/r/pull/41";
  // A merge that never started writes its dispatch with no worker receipt: the row still names the PR.
  const refused = fixDispatchFields(url, { round_id: "m1", strike: 1, mode: "merge-conflict", reason: "no MERGE_HEAD" });
  assert.equal(refused.repair_pr_url, url);
  assert.equal(fixDispatchFields(url, { mode: "body-repair" }).repair_pr_url, url);
  // A taskless PR's dispatch, keyed by its URL, counts toward this PR's bucket.
  const rows = [{ ts: new Date(NOW - 60_000).toISOString(), step: "fix.dispatch", task_id: "PR-41", ...refused, ...CI }];
  const evidence = fixArmEvidence(rows, NOW, { taskId: "PR-41", prUrl: url, kind: "ci", family: SHARD });
  assert.equal(evidence.context?.routed.roundBucket, 2);
});

test("W1-T15387 criterion 5: a shard-range label is part of the check name, not a shard index", () => {
  assert.notDeepEqual(fixRedKindOf({ mode: "ci-log", ci_failures: ["node compatibility 20/22 smoke"] }),
    fixRedKindOf({ mode: "ci-log", ci_failures: ["node compatibility smoke"] }));
  assert.deepEqual(fixRedKindOf({ mode: "ci-log", ci_failures: ["ci-shard (3/16)"] }), fixRedKindOf({ mode: "ci-log", ci_failures: ["ci-shard (7 of 16)"] }));
});

test("W1-T15387 criterion 6: an arm its provider did not serve still shows its contextual posterior and levels", () => {
  const other = { provider: "codex", model: "gpt-older" };
  const rows = [...times(3, () => round(other, "W1-T7", REVIEW, "commit_refused")), ...round(CODEX, "W1-T1", CI, "success")];
  const evidence = fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "review-semantic", family: "" });
  const weights = fixRoutingWeights(evidence, CANDIDATES, "s");
  const fields = fixRoutingDecisionFields({ weights, probabilities: [{ provider: "codex", headroom: 0.5, learned: 0.5, final: 0.5 },
    { provider: "claude", headroom: 0.5, learned: 0.5, final: 0.5 }], selected: CLAUDE });
  const older = (fields.arms as Record<string, unknown>[]).find(a => a.model === "gpt-older")!;
  assert.equal(older.draw, null);
  assert.deepEqual(older.context_levels, evidence.context!.levels.get(`codex\u0000gpt-older`));
  const stats = evidence.arms.find(a => a.model === "gpt-older")!;
  assert.deepEqual({ alpha: older.alpha, beta: older.beta }, contextualPosterior(evidence.priorWeight * evidence.priorMean + stats.acceptedWeight,
    evidence.priorWeight * (1 - evidence.priorMean) + stats.refusedWeight, evidence.context!.levels.get(`codex\u0000gpt-older`),
    evidence.priorWeight, evidence.context!.pool));
});

test("W1-T15387 criterion 6: a stood-aside row names the serving arm even when only its rival holds history", async t => {
  pinReaderClock(t);
  clearFixRoutingEvidenceCache();
  t.after(clearFixRoutingEvidenceCache);
  const { path } = writeLedger(round(CLAUDE, "W1-T7", REVIEW, "success"), { scope: t });
  const logged: Record<string, unknown>[] = [];
  const ledger = { ledgerPath: path, log: (step: string, fields?: Record<string, unknown>) => {
    if (step === "fix.routing_decision") logged.push(fields ?? {});
  } };
  const learned = await fixCommandHelpers(NO_HOST).fixLearnedArmsFor(ledger, { strike: 1, round: "fresh" },
    { taskId: "W1-T7", kind: "review-semantic", family: "" });
  learned!.onDecision!({ learner: "fix-routing", applied: false, reason: "operator-preference" });
  learned!.settle!({ provider: "codex", model: CODEX.model });
  assert.equal(logged[0]!.served_provider, "codex");
  assert.deepEqual(logged[0]!.served_context_levels, {}, "the serving arm holds no round of this context");
  // A spawn that returned no result names no serving arm.
  const unserved = await fixCommandHelpers(NO_HOST).fixLearnedArmsFor(ledger, { strike: 2, round: "fresh" },
    { taskId: "W1-T7", kind: "review-semantic", family: "" });
  unserved!.onDecision!({ learner: "fix-routing", applied: false, reason: "operator-preference" });
  unserved!.settle!(undefined);
  assert.deepEqual([logged[1]!.served_provider, logged[1]!.served_context_levels], [null, null]);
  // An applied decision is written at once, as before.
  unserved!.onDecision!({ learner: "fix-routing", applied: true });
  assert.equal(logged.length, 3);
});

test("W1-T15387 criterion 4: a dispatch another process appends is read on the next round, not served from the snapshot", async t => {
  clearFixRoutingEvidenceCache();
  t.after(clearFixRoutingEvidenceCache);
  const url = "https://github.com/o/r/pull/51";
  const dispatch = (id: string) => ({ ts: new Date(NOW - 60_000).toISOString(), step: "fix.dispatch", task_id: "W1-T51", round_id: id,
    repair_pr_url: url, ...CI });
  const { path } = writeLedger([dispatch("a")], { scope: t });
  const bucket = async () => fixArmEvidence(await readFixRoutingRows(dirname(path), NOW), NOW,
    { taskId: "W1-T51", prUrl: url, kind: "ci", family: SHARD }).context!.routed.roundBucket;
  assert.equal(await bucket(), 2);
  appendFileSync(path, `${JSON.stringify(dispatch("b"))}\n`);
  assert.equal(await bucket(), 3, "the warm snapshot sees the other process's append");
  // A ledger whose stat cannot be read is never served from a snapshot.
  let reads = 0;
  const read = async () => { reads += 1; return [dispatch("c")]; };
  const notADir = join(path, "nested");
  await readFixRoutingRows(notADir, NOW, read);
  await readFixRoutingRows(notADir, NOW, read);
  assert.equal(reads, 2);
});

test("W1-T15387 criterion 4: two of a task's dispatches older than the window, still in the live ledger, both count", async t => {
  clearFixRoutingEvidenceCache();
  t.after(clearFixRoutingEvidenceCache);
  const url = "https://github.com/o/r/pull/61";
  const old = (id: string, ageDays: number) => ({ ts: new Date(NOW - ageDays * 86_400_000).toISOString(), step: "fix.dispatch",
    task_id: "W1-T61", round_id: id, repair_pr_url: url, ...CI });
  const { path } = writeLedger([old("a", 20), old("b", 19)], { scope: t });
  const rows = await readFixRoutingRows(dirname(path), NOW);
  assert.equal(fixArmEvidence(rows, NOW, { taskId: "W1-T61", prUrl: url, kind: "ci", family: SHARD }).context!.routed.roundBucket, 3);
});

test("W1-T15387 criterion 5: invariant:red-text-never-routes — an old dispatch read from the live ledger keeps no red text", async t => {
  clearFixRoutingEvidenceCache();
  t.after(clearFixRoutingEvidenceCache);
  const old = { ts: new Date(NOW - 20 * 86_400_000).toISOString(), step: "fix.dispatch", task_id: "W1-T62", round_id: "x",
    mode: "ci-log", ci_failures: [{ check: "ci-shard (2/8)", excerpt: "SECRET-EXCERPT" }], unmet_claims: ["SECRET-CLAIM"] };
  const { path } = writeLedger([old], { scope: t });
  const rows = await readFixRoutingRows(dirname(path), NOW);
  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify(rows).includes("SECRET"), false, JSON.stringify(rows));
  assert.equal(rows[0]!.red_kind, "ci");
});

test("W1-T15387 criterion 6: a stood-aside row that fails to write never fails the round", async t => {
  pinReaderClock(t);
  clearFixRoutingEvidenceCache();
  t.after(clearFixRoutingEvidenceCache);
  const { path } = writeLedger(round(CLAUDE, "W1-T7", REVIEW, "success"), { scope: t });
  const errors: unknown[] = [];
  t.mock.method(console, "error", (line: unknown) => { errors.push(line); });
  const ledger = { ledgerPath: path, log: (step: string) => {
    if (step === "fix.routing_decision") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  } };
  const learned = await fixCommandHelpers(NO_HOST).fixLearnedArmsFor(ledger, { strike: 1, round: "fresh" },
    { taskId: "W1-T7", kind: "review-semantic", family: "" });
  learned!.onDecision!({ learner: "fix-routing", applied: false, reason: "operator-preference" });
  assert.doesNotThrow(() => learned!.settle!({ provider: "codex", model: CODEX.model }));
  assert.match(String(errors[0]), /fix.routing_decision_write_failed/);
});

test("W1-T15387 criterion 4: a body-only repair's dispatch, written with no round id, still counts toward the bucket", () => {
  const at = (s: number) => new Date(NOW - s * 1000).toISOString();
  const body = { ts: at(30), step: "fix.dispatch", task_id: "W1-T71", mode: "body-repair", defect: "no-header", head_sha: "h" };
  const evidence = fixArmEvidence([body, { ...body, ts: at(20) }], NOW, { taskId: "W1-T71", kind: "other", family: "" });
  assert.equal(evidence.context!.routed.roundBucket, 3, "two body-only strikes, then this round");
});

test("W1-T15387 criterion 6: a server reroute names the model that served, not the one the assignment drew", () => {
  assert.deepEqual(fixServedArm({ provider: "codex", selected_model: "gpt-6.2-sol" }, { servedModel: "gpt-6.2-luna" }),
    { provider: "codex", model: "gpt-6.2-luna" });
  // OBSERVED 2026-12-01 review of 8c43c2f00: a provider reporting no served model (null) was read as the assigned Sol,
  // and the stood-aside row attached Sol's history as serving-arm evidence.
  assert.equal(fixServedArm({ provider: "codex", selected_model: "gpt-6.2-sol" }, { servedModel: null }), undefined,
    "no reported served model names no serving arm");
  assert.equal(fixServedArm({}, { provider: "claude" }), undefined);
});

// OBSERVED 2026-12-01 review of 37e0059fd: run-task's plan conflict round writes `mode: "plan-conflict"`, which read as
// `other`, so it never advanced the conflict bucket that a `merge-conflict` dispatch advances.
test("W1-T15387 criterion 4: a plan conflict round's dispatch counts toward the task's conflict bucket", () => {
  const at = (s: number) => new Date(NOW - s * 1000).toISOString();
  assert.deepEqual(fixRedKindOf({ mode: "plan-conflict" }), { kind: "conflict", family: "" });
  const plan = { ts: at(30), step: "fix.dispatch", task_id: "W1-T72", round_id: "pc1", mode: "plan-conflict", head_sha: "h" };
  const merge = { ...plan, ts: at(20), round_id: "mc1", mode: "merge-conflict" };
  const bucket = (rows: Record<string, unknown>[]) =>
    fixArmEvidence(rows, NOW, { taskId: "W1-T72", kind: "conflict", family: "" }).context!.routed.roundBucket;
  assert.equal(bucket([plan]), 2);
  assert.equal(bucket([plan]), bucket([{ ...plan, mode: "merge-conflict" }]), "the two conflict modes count alike");
  assert.equal(bucket([plan, merge]), 3);
});

// OBSERVED 2026-12-01 review of 37e0059fd: an abandoned admission returns after the assignment with no worker launched,
// and the stood-aside row named the assigned model as served.
test("W1-T15387 criterion 6: an abandoned admission names no served arm", () => {
  assert.equal(fixServedArm({ provider: "codex", selected_model: "gpt-6.2-luna" }, { notStarted: "admission-abandoned" }), undefined);
});

// OBSERVED 2026-12-01 review of 8c43c2f00: run-task's proof-amendment writer logs a fix.dispatch identity record
// (kind proof_amendment, no round, no red) that advanced the task's next bucket as an earlier other-red round.
test("W1-T15387 criterion 4: a proof amendment's identity dispatch is no earlier round of the task", async t => {
  const at = (s: number) => new Date(NOW - s * 1000).toISOString();
  const identity = { ts: at(30), step: "fix.dispatch", kind: "proof_amendment", task_id: "W1-T73", pr_number: 73,
    identity_key: "k", amendment_url: "https://github.com/o/ops/pull/9", amendment_number: 9 };
  const routed = { taskId: "W1-T73", kind: "other", family: "" } as const;
  assert.equal(fixArmEvidence([identity], NOW, routed).context!.routed.roundBucket, 1);
  const { dir } = writeLedger([identity], { scope: t });
  assert.equal(fixArmEvidence(await readFixRoutingRows(dir, NOW), NOW, routed).context!.routed.roundBucket, 1,
    "the production reader keeps the identity mark through its projection");
  const body = { ts: at(20), step: "fix.dispatch", task_id: "W1-T73", mode: "body-repair", head_sha: "h" };
  assert.equal(fixArmEvidence([identity, body], NOW, routed).context!.routed.roundBucket, 2, "a real dispatch still counts");
});

// OBSERVED 2026-12-01 review of cbf46f4c7: the commit-line re-ask, self-check and reproduction turns reuse the round's
// learned arms, but only the first spawn settled its stood-aside decision: 2 spawns, 1 fix.routing_decision row.
test("W1-T15387 criterion 6: every spawn that takes the learned arms writes its own fix.routing_decision row", async t => {
  pinReaderClock(t);
  clearFixRoutingEvidenceCache();
  t.after(clearFixRoutingEvidenceCache);
  const { path } = writeLedger(round(CODEX, "W1-T7", REVIEW, "commit_refused"), { scope: t });
  const logged: Record<string, unknown>[] = [];
  const ledger = { ledgerPath: path, log: (step: string, fields?: Record<string, unknown>) => {
    if (step === "fix.routing_decision") logged.push(fields ?? {});
  } };
  const learned = await fixCommandHelpers(NO_HOST).fixLearnedArmsFor(ledger, { strike: 1, round: "reviewer-unmet" },
    { taskId: "W1-T7", kind: "review-semantic", family: "" });
  const receipt = { ledgerFields: () => ({ provider: "codex", selected_model: CODEX.model }) };
  const stoodAside = { learner: "fix-routing", applied: false, reason: "fix-economy-first" };
  // The round's first spawn, settled by the rung itself.
  learned!.onDecision!(stoodAside);
  learned!.settle!({ provider: "codex", model: CODEX.model });
  // The commit-line re-ask: a second spawn with the same learned arms.
  await settledFollowUpSpawn(learned, receipt, (async () => {
    learned!.onDecision!(stoodAside);
    return { kind: "spawned", result: { servedModel: CODEX.model } as never };
  })());
  assert.equal(logged.length, 2, "two spawns, two rows");
  assert.equal(logged[1]!.served_model, CODEX.model);
  // A follow-up that throws after its decision still writes the row, naming no served arm.
  await assert.rejects(settledFollowUpSpawn(learned, receipt, (async () => {
    learned!.onDecision!(stoodAside);
    throw new Error("spawn failed");
  })()));
  assert.equal(logged.length, 3);
  assert.equal(logged[2]!.served_model, null);
  // A follow-up that did not spawn names no served arm either.
  await settledFollowUpSpawn(learned, receipt, (async () => { learned!.onDecision!(stoodAside); return { kind: "abandoned" }; })());
  assert.equal(logged.length, 4);
  assert.equal(logged[3]!.served_model, null);
});
