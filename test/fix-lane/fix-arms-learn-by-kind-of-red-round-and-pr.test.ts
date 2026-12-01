import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import {
  contextualPosterior,
  fixArmEvidence,
  fixRedKindOf,
  fixRoutingDecisionFields,
  fixRoutingDecisionContextFields,
  fixRoutingWeights,
  readFixRoutingEvidence,
  readFixRoutingRows,
  invalidateFixRoutingEvidence,
  clearFixRoutingEvidenceCache,
  type FixRoutingCandidate,
  type FixContextEvidence,
} from "#src/lib/fix-routing-learner.js";

// W1-T15387 (WP7b): the fix lane's learner weighs each arm on the kind of red a round is sent against, the round number and
// the PR's own earlier rounds, pooled over its lane-wide record.

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const CLAUDE = { provider: "claude", model: "claude-sonnet-5-5" };
const CODEX = { provider: "codex", model: "gpt-6.2-sol" };
const CANDIDATES: FixRoutingCandidate[] = [CLAUDE, CODEX];
let n = 0;

/** One round: its fix.dispatch (the red it was sent against) and its fix.done (the outcome). */
function round(arm: { provider: string; model: string }, task: string, red: Record<string, unknown>, subtype: string) {
  const id = `r${++n}`;
  const ts = new Date(NOW - 3_600_000 + n).toISOString();
  return [
    { ts, step: "fix.dispatch", task_id: task, round_id: id, ...red },
    { ts, step: "fix.done", task_id: task, round_id: id, provider: arm.provider, selected_model: arm.model, subtype },
  ];
}
const CI = { mode: "ci-log", ci_failures: [{ check: "ci-shard (3/8)", excerpt: "boom" }] };
const REVIEW = { mode: "reviewer-unmet", unmet_claims: ["the thing holds"] };
const times = (k: number, rows: () => Record<string, unknown>[]) => Array.from({ length: k }, rows).flat();
const mean = (arm: { alpha: number; beta: number }) => arm.alpha / (arm.alpha + arm.beta);
const armOf = (weights: ReturnType<typeof fixRoutingWeights>, a: { provider: string }) => weights.arms.find(x => x.provider === a.provider)!;

test("W1-T15387 criterion 1: a context with no rounds in the ledger routes exactly as the context-free learner", () => {
  const rows = [...times(6, () => round(CLAUDE, "W1-T1", CI, "success")), ...times(4, () => round(CODEX, "W1-T1", CI, "commit_refused"))];
  const plain = fixRoutingWeights(fixArmEvidence(rows, NOW), CANDIDATES, "seed");
  const unseen = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T9", kind: "conflict", family: "" }), CANDIDATES, "seed");
  assert.deepEqual(unseen.arms.map(a => [a.alpha, a.beta, a.draw]), plain.arms.map(a => [a.alpha, a.beta, a.draw]));
  assert.deepEqual(unseen.multipliers, plain.multipliers);
  assert.deepEqual(contextualPosterior(3, 2, undefined), { alpha: 3, beta: 2 });
  assert.deepEqual(contextualPosterior(3, 2, { kind: { acceptedWeight: 0, refusedWeight: 0, nEff: 0, rounds: 0 } }), { alpha: 3, beta: 2 });
});

test("W1-T15387 criterion 1: a newly recorded review result cannot refresh the unseen CI baseline", async t => {
  const { dir, append } = writeLedger([], { scope: t });
  const baseline = await readFixRoutingRows(dir, NOW);
  const rows = round(CODEX, "W1-T1", REVIEW, "success");
  append([{ ...rows[0]! }, { ...rows[1]!, pushed_head_sha: "red" },
    { step: "fix.ci_not_green", ts: rows[1]!.ts, task_id: "W1-T1", sha: "red" }]);
  invalidateFixRoutingEvidence(dir);
  const context = { taskId: "W1-T1", kind: "ci", family: '["ci-shard (3/8)"]' } as const;
  const { evidence } = await readFixRoutingEvidence(dir, NOW + 100, context);
  const old = fixRoutingWeights(fixArmEvidence(baseline, NOW + 100), CANDIDATES, "retry");
  const actual = fixRoutingWeights(evidence, CANDIDATES, "retry");
  assert.deepEqual(actual.arms, old.arms);
  assert.deepEqual(actual.multipliers, old.multipliers);
  assert.equal(evidence.context?.levels.size, 0);
});

test("W1-T15387 criterion 1: a failed refresh preserves the baseline and retries contextual evidence", async t => {
  const { dir } = writeLedger([], { scope: t });
  const baseline = await readFixRoutingRows(dir, NOW);
  invalidateFixRoutingEvidence(dir);
  await assert.rejects(readFixRoutingRows(dir, NOW + 100, async () => { throw new Error("refresh failed"); }, undefined, true), /refresh failed/);
  assert.equal(await readFixRoutingRows(dir, NOW + 100), baseline);
  const rows = round(CODEX, "W1-T1", REVIEW, "success");
  assert.equal((await readFixRoutingRows(dir, NOW + 100, async () => rows, undefined, true)).length, 2);
});

test("W1-T15387 criterion 2: an arm strong on CI reds but weak on review reds ranks below its rival for a review round", async t => {
  const { dir } = writeLedger([
    ...times(6, () => round(CODEX, "W1-T1", CI, "success")),
    ...times(6, () => round(CLAUDE, "W1-T2", CI, "commit_refused")),
    ...times(3, () => round(CODEX, "W1-T9", REVIEW, "commit_refused")),
    ...times(3, () => round(CLAUDE, "W1-T9", REVIEW, "success")),
  ], { scope: t });
  const rows = await readFixRoutingRows(dir, NOW);
  const plain = fixRoutingWeights(fixArmEvidence(rows, NOW), CANDIDATES, "s");
  assert.ok(mean(armOf(plain, CODEX)) > mean(armOf(plain, CLAUDE)), "context-free, codex leads on its overall record");
  const review = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T9", kind: "review-semantic", family: "" }), CANDIDATES, "s");
  assert.ok(mean(armOf(review, CLAUDE)) > mean(armOf(review, CODEX)), "for a review red, claude leads");
  const ci = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T9", kind: "ci", family: '["ci-shard (3/8)"]' }), CANDIDATES, "s");
  assert.ok(mean(armOf(ci, CODEX)) > mean(armOf(ci, CLAUDE)), "for a CI red, codex still leads");
  for (const winner of [CLAUDE, CODEX]) {
    const loser = winner === CLAUDE ? CODEX : CLAUDE;
    const evidence = fixArmEvidence(rows, NOW, winner === CLAUDE
      ? { kind: "review-semantic", family: "" } : { kind: "ci", family: '["ci-shard (3/8)"]' });
    let wins = 0;
    for (let seed = 0; seed < 128; seed += 1) {
      const { multipliers } = fixRoutingWeights(evidence, CANDIDATES, String(seed));
      if (multipliers[winner.provider]! > multipliers[loser.provider]!) wins += 1;
    }
    assert.ok(wins > 64, `${winner.provider} wins most draws in its stronger context`);
  }
});

test("W1-T15387 criterion 2: ten-day-old PR-local review refusals keep unit weight and change the review ranking", () => {
  const old = (rows: Record<string, unknown>[]) => rows.map(row => ({ ...row,
    ts: new Date(NOW - 10 * 24 * 3_600_000).toISOString() }));
  const rows = [...times(10, () => round(CODEX, "W1-T1", CI, "success")),
    ...times(8, () => round(CLAUDE, "W1-T2", CI, "commit_refused")),
    ...old([...round(CODEX, "W1-T7", REVIEW, "success"),
      ...times(2, () => round(CODEX, "W1-T7", REVIEW, "commit_refused"))]),
    ...times(3, () => round(CLAUDE, "W1-T8", REVIEW, "success"))];
  const evidence = fixArmEvidence(rows, NOW, { taskId: "W1-T7", ...fixRedKindOf(REVIEW) });
  const local = armOf(fixRoutingWeights(evidence, CANDIDATES, "aged-local"), CODEX).levels?.local;
  assert.equal(local?.rounds, 3);
  assert.equal(local?.nEff, 3, "local rounds have unit weight regardless of age");
  const review = fixRoutingWeights(evidence, CANDIDATES, "aged-local");
  assert.ok(mean(armOf(review, CLAUDE)) > mean(armOf(review, CODEX)));
  const ci = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T7", ...fixRedKindOf(CI) }), CANDIDATES, "aged-ci");
  assert.ok(mean(armOf(ci, CODEX)) > mean(armOf(ci, CLAUDE)), "the same history still routes by its CI record");
});

test("W1-T15387 criterion 2: a worse PR-local review record ranks lower while the CI record still leads", () => {
  const rows = [
    ...times(6, () => round(CODEX, "W1-T1", CI, "success")),
    ...times(6, () => round(CLAUDE, "W1-T2", CI, "commit_refused")),
    ...times(4, () => round(CODEX, "W1-T9", REVIEW, "commit_refused")),
    ...times(4, () => round(CLAUDE, "W1-T9", REVIEW, "success")),
  ];
  const rank = (red: ReturnType<typeof fixRedKindOf>, preferred: typeof CODEX, rival: typeof CLAUDE) => {
    const evidence = fixArmEvidence(rows, NOW, { taskId: "W1-T9", ...red });
    const weights = fixRoutingWeights(evidence, CANDIDATES, "comparison");
    assert.ok(mean(armOf(weights, preferred)) > mean(armOf(weights, rival)));
    let wins = 0;
    for (let seed = 0; seed < 128; seed++) {
      const { multipliers } = fixRoutingWeights(evidence, CANDIDATES, String(seed));
      if (multipliers[preferred.provider]! > multipliers[rival.provider]!) wins++;
    }
    assert.ok(wins > 64);
  };
  rank(fixRedKindOf(REVIEW), CLAUDE, CODEX);
  rank(fixRedKindOf(CI), CODEX, CLAUDE);
});

test("W1-T15387 criterion 2: unrelated CI evidence cannot override a stronger local review record", () => {
  const rows = [
    ...times(6, () => round(CODEX, "W1-T1", CI, "success")),
    ...times(6, () => round(CLAUDE, "W1-T2", CI, "commit_refused")),
    ...times(4, () => round(CODEX, "W1-T9", REVIEW, "commit_refused")),
    ...times(4, () => round(CLAUDE, "W1-T9", REVIEW, "success")),
  ];
  const evidence = fixArmEvidence(rows, NOW, { taskId: "W1-T9", ...fixRedKindOf(REVIEW) });
  const weights = fixRoutingWeights(evidence, CANDIDATES, "close");
  assert.ok(mean(armOf(weights, CLAUDE)) > mean(armOf(weights, CODEX)));
});

test("W1-T15387 criterion 2: aged review evidence keeps the better arm ahead in the auction", () => {
  const older = [...round(CLAUDE, "W1-T9", REVIEW, "success"),
    ...times(2, () => round(CLAUDE, "W1-T9", REVIEW, "commit_refused"))]
    .map(row => ({ ...row, ts: new Date(NOW - 12 * 24 * 3_600_000).toISOString() }));
  const rows = [...times(4, () => round(CODEX, "W1-T1", CI, "success")),
    ...times(4, () => round(CLAUDE, "W1-T2", CI, "commit_refused")),
    ...round(CODEX, "W1-T9", REVIEW, "success"),
    ...times(5, () => round(CODEX, "W1-T9", REVIEW, "commit_refused")),
    ...times(4, () => round(CLAUDE, "W1-T9", REVIEW, "success")), ...older];
  const evidence = fixArmEvidence(rows, NOW, { taskId: "W1-T9", ...fixRedKindOf(REVIEW) });
  let share = 0;
  let reviewWins = 0;
  for (let seed = 0; seed < 2048; seed++) {
    const { multipliers } = fixRoutingWeights(evidence, CANDIDATES, String(seed));
    const codex = multipliers.codex!, claude = multipliers.claude!;
    share += claude / (claude + codex);
    if (claude > codex) reviewWins++;
  }
  assert.ok(reviewWins > 1024, `Claude won only ${reviewWins}/2048 review draws`);
  assert.ok(share / 2048 > 0.5);
});

test("W1-T15387 criterion 2: later local successes cannot reverse the same-kind ordering", () => {
  const rows = [...times(6, () => round(CODEX, "W1-T1", CI, "success")),
    ...times(6, () => round(CLAUDE, "W1-T2", CI, "commit_refused")),
    ...times(3, () => round(CODEX, "W1-T9", REVIEW, "commit_refused")),
    ...times(3, () => round(CLAUDE, "W1-T9", REVIEW, "success"))];
  const evidence = fixArmEvidence(rows, NOW, { taskId: "W1-T9", ...fixRedKindOf(REVIEW) });
  assert.equal(evidence.context?.levels.get(`codex\u0000${CODEX.model}`)?.local?.rounds, 3);
  const weights = fixRoutingWeights(evidence, CANDIDATES, "local-lead");
  assert.ok(mean(armOf(weights, CLAUDE)) > mean(armOf(weights, CODEX)));
});

test("W1-T15387 criterion 3: a single observed arm still responds more to a local refusal", () => {
  const rows = [...round(CODEX, "W1-T7", REVIEW, "success"),
    ...round(CODEX, "W1-T7", REVIEW, "commit_refused"),
    ...round(CODEX, "W1-T7", REVIEW, "success")];
  const refused = rows.map((row, i) => i === rows.length - 1 ? { ...row, subtype: "commit_refused" } : row);
  const rate = (history: readonly Record<string, unknown>[], taskId: string) => mean(armOf(fixRoutingWeights(
    fixArmEvidence(history, NOW, { taskId, ...fixRedKindOf(REVIEW) }), [CODEX], "s"), CODEX));
  assert.ok(rate(rows, "W1-T7") - rate(refused, "W1-T7") > rate(rows, "W1-T8") - rate(refused, "W1-T8"));
});

test("W1-T15387 criterion 3: a ten-day-old local refusal keeps unit weight on its PR", () => {
  const older = round(CODEX, "W1-T7", REVIEW, "commit_refused").map(row => ({ ...row,
    ts: new Date(NOW - 10 * 24 * 3_600_000).toISOString() }));
  const prior = times(6, () => round(CLAUDE, "W1-T1", CI, "success"));
  const accepted = [...prior, ...older, ...round(CODEX, "W1-T7", REVIEW, "success")];
  const refused = [...prior, ...older, ...round(CODEX, "W1-T7", REVIEW, "commit_refused")];
  const rate = (history: typeof accepted, taskId: string) => mean(armOf(fixRoutingWeights(
    fixArmEvidence(history, NOW, { taskId, ...fixRedKindOf(REVIEW) }), CANDIDATES, "s"), CODEX));
  const local = fixArmEvidence(accepted, NOW, { taskId: "W1-T7", ...fixRedKindOf(REVIEW) })
    .context?.levels.get(`codex\u0000${CODEX.model}`)?.local;
  const elsewhere = fixArmEvidence(accepted, NOW, { taskId: "W1-T8", ...fixRedKindOf(REVIEW) })
    .context?.levels.get(`codex\u0000${CODEX.model}`)?.kind;
  assert.equal(local?.nEff, 2);
  assert.ok((elsewhere?.nEff ?? 0) < 1.1, "the same old rounds decay outside their PR");
  assert.ok(rate(refused, "W1-T7") < rate(refused, "W1-T8"));
});

test("W1-T15387 criterion 3: aged same-kind outcomes lower their own PR posterior more than a fresh PR", () => {
  const aged = times(2, () => round(CODEX, "W1-T7", REVIEW, "success"))
    .map(row => ({ ...row, ts: new Date(NOW - 10 * 24 * 3_600_000).toISOString() }));
  const rows = [...times(6, () => round(CLAUDE, "W1-T1", CI, "success")), ...aged];
  const first = rows.find(row => row.step === "fix.done" && row.task_id === "W1-T7")!;
  const withRefusal = rows.map(row => row === first ? { ...row, subtype: "commit_refused" } : row);
  const rate = (history: typeof rows, taskId: string) => mean(armOf(fixRoutingWeights(
    fixArmEvidence(history, NOW, { taskId, ...fixRedKindOf(REVIEW) }), CANDIDATES, "s"), CODEX));
  assert.ok(rate(withRefusal, "W1-T7") < rate(withRefusal, "W1-T8"));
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

test("W1-T15387 criterion 3: older refusals stay more punitive on the same PR", () => {
  const rows = [...times(6, () => round(CLAUDE, "W1-T1", CI, "success")),
    ...times(3, () => round(CODEX, "W1-T7", REVIEW, "commit_refused")).map(row => ({ ...row,
      ts: new Date(NOW - 6 * 24 * 3_600_000).toISOString() }))];
  const context = { kind: "review-semantic", family: "" } as const;
  const here = fixRoutingWeights(fixArmEvidence(rows, NOW, { ...context, taskId: "W1-T7" }), CANDIDATES, "s");
  const away = fixRoutingWeights(fixArmEvidence(rows, NOW, { ...context, taskId: "W1-T8" }), CANDIDATES, "s");
  assert.equal(armOf(away, CODEX).levels?.kind?.rounds, 2);
  assert.equal(armOf(away, CODEX).levels?.family?.rounds, 1);
  assert.ok(armOf(here, CODEX).alpha > 0);
  assert.ok(mean(armOf(here, CODEX)) < mean(armOf(away, CODEX)));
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

test("W1-T15387 criteria 2 and 3: posterior levels update in order and local refusals matter more on their PR", () => {
  const context: FixContextEvidence = {
    lifted: { acceptedWeight: 4, refusedWeight: 2, nEff: 6, rounds: 6 },
    kind: { acceptedWeight: 1, refusedWeight: 2, nEff: 3, rounds: 3 },
    family: { acceptedWeight: 1, refusedWeight: 1, nEff: 2, rounds: 2 },
    local: { acceptedWeight: 0, refusedWeight: 1, nEff: 1, rounds: 1 },
  };
  const posterior = contextualPosterior(10, 6, context);
  const baseMean = (10 - 4) / ((10 - 4) + (6 - 2));
  const afterKind = { alpha: 2 * baseMean + 1, beta: 2 * (1 - baseMean) + 2 };
  const afterFamily = { alpha: 2 * afterKind.alpha / (afterKind.alpha + afterKind.beta) + 1,
    beta: 2 * afterKind.beta / (afterKind.alpha + afterKind.beta) + 1 };
  assert.deepEqual(posterior, { alpha: 2 * afterFamily.alpha / (afterFamily.alpha + afterFamily.beta),
    beta: 2 * afterFamily.beta / (afterFamily.alpha + afterFamily.beta) + 1 });

  const rows = [...times(8, () => round(CODEX, "W1-T1", REVIEW, "success")),
    ...times(8, () => round(CLAUDE, "W1-T2", REVIEW, "success")),
    ...times(3, () => round(CODEX, "W1-T7", REVIEW, "success")).map(row => ({ ...row,
      ts: new Date(NOW - 10 * 24 * 3_600_000).toISOString() }))];
  const done = rows.filter(row => row.step === "fix.done" && row.task_id === "W1-T7");
  const first = done[2]!;
  const refused = rows.map(row => row === first ? { ...row, subtype: "commit_refused" } : row);
  const rate = (history: typeof rows, taskId: string) => mean(armOf(fixRoutingWeights(
    fixArmEvidence(history, NOW, { taskId, ...fixRedKindOf(REVIEW) }), CANDIDATES, "pr-effect"), CODEX));
  assert.ok(rate(rows, "W1-T7") - rate(refused, "W1-T7") >
    rate(rows, "W1-T8") - rate(refused, "W1-T8"), "a same-kind refusal has a larger posterior effect on its PR");
});

test("W1-T15387 criterion 4: the round bucket counts this task's earlier dispatches against the same kind of red", () => {
  const rows = [...round(CODEX, "W1-T7", REVIEW, "commit_refused"), ...round(CODEX, "W1-T7", CI, "success"),
    ...round(CODEX, "W1-T7", REVIEW, "commit_refused")];
  assert.equal(fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "review-semantic", family: "" }).context?.routed.roundBucket, 3);
  assert.equal(fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "ci", family: '["ci-shard (3/8)"]' }).context?.routed.roundBucket, 2);
  assert.equal(fixArmEvidence(rows, NOW, { taskId: "W1-T6", kind: "ci", family: '["ci-shard (3/8)"]' }).context?.routed.roundBucket, 1);
});

test("W1-T15387 criterion 4: a filed task keeps its same-kind dispatch count across replacement PRs", async t => {
  const taskId = "W1-T7";
  const prUrl = "https://github.com/o/r/pull/42";
  const olderPr = "https://github.com/o/r/pull/41";
  const [first, refused] = round(CODEX, taskId, { ...REVIEW, repair_pr_url: olderPr }, "commit_refused");
  assert.ok(first && refused);
  const context = { taskId, prUrl, kind: "review-semantic", family: "" } as const;
  const { dir } = writeLedger([
    ...round(CODEX, taskId, { ...CI, repair_pr_url: prUrl }, "success"),
    { ...first, round_id: "future", ts: new Date(NOW + 1000).toISOString() },
  ], { scope: t, rotations: [{ at: String(first.ts), gz: true, rows: [first, refused] }] });
  const rows = await readFixRoutingRows(dir, NOW);
  const weights = fixRoutingWeights(fixArmEvidence(rows, NOW, context), CANDIDATES, "replacement");
  assert.equal(weights.context?.roundBucket, 2);
  assert.equal(armOf(weights, CODEX).levels?.local, undefined);
  const otherTaskDispatch = { ...first, round_id: "other-task", task_id: "W1-T8", repair_pr_url: prUrl };
  assert.equal(fixArmEvidence([...rows, otherTaskDispatch], NOW, context).context?.routed.roundBucket, 2);
  assert.equal(fixArmEvidence([...rows, otherTaskDispatch], NOW, { ...context, taskId: "W1-T9" }).context?.routed.roundBucket, 1);

  const legacyDispatch = { ts: first.ts, step: "fix.dispatch", task_id: taskId, ...REVIEW };
  assert.equal(fixArmEvidence([...rows, legacyDispatch], NOW, context).context?.routed.roundBucket, 3);
});

test("W1-T15387 criterion 4: a check-name imitation does not share the CodeQL round counter", () => {
  const rows = round(CODEX, "W1-T7", { mode: "ci-log", ci_failures: [{ check: "CodeQL alert #456 (js/rule)" }] }, "commit_refused");
  const retry = fixRedKindOf({ mode: "ci-log", ci_failures: ["CodeQL"] });
  assert.equal(fixArmEvidence(rows, NOW, { taskId: "W1-T7", ...retry }).context?.routed.roundBucket, 1);
});

test("W1-T15387 criterion 4: equal synthetic PR numbers in different repositories have separate buckets", () => {
  const taskId = "PR-42";
  const repoA = "https://github.com/o/a/pull/42";
  const repoB = "https://github.com/o/b/pull/42";
  const rows = round(CODEX, taskId, { ...CI, repair_pr_url: repoA }, "success");
  const red = fixRedKindOf(CI);
  assert.equal(fixArmEvidence(rows, NOW, { taskId, prUrl: repoA, ...red }).context?.routed.roundBucket, 2);
  const retry = fixArmEvidence(rows, NOW, { taskId, prUrl: repoB, ...red });
  assert.equal(retry.context?.routed.roundBucket, 1);
  assert.equal(armOf(fixRoutingWeights(retry, CANDIDATES, "other-repo"), CODEX).levels?.local, undefined);
});

test("W1-T15387 criterion 4: shared synthetic lane IDs keep separate PR round counters", () => {
  for (const taskId of ["RETRO", "TRIAGE-a", "PLAN-expand", "APPROVE-a"]) {
    const prUrl = "https://github.com/o/r/pull/42";
    const rows = round(CODEX, taskId, { ...CI, repair_pr_url: prUrl }, "success");
    const context = { taskId, ...fixRedKindOf(CI) };
    assert.equal(fixArmEvidence(rows, NOW, { ...context, prUrl }).context?.routed.roundBucket, 2);
    assert.equal(fixArmEvidence(rows, NOW, { ...context, prUrl: "https://github.com/o/r/pull/43" })
      .context?.routed.roundBucket, 1);
  }
});

test("W1-T15387 criterion 4: a warm reader counts a dispatch appended by another process", async t => {
  const { dir, path } = writeLedger([], { scope: t });
  const context = { taskId: "W1-T7", ...fixRedKindOf(CI) } as const;
  assert.equal((await readFixRoutingEvidence(dir, NOW, context)).evidence.context?.routed.roundBucket, 1);
  const [dispatch] = round(CODEX, context.taskId, CI, "success");
  execFileSync(process.execPath, ["-e", 'require("node:fs").appendFileSync(process.argv[1], process.argv[2] + "\\n")',
    path, JSON.stringify(dispatch)]);
  assert.equal((await readFixRoutingEvidence(dir, NOW + 10, context)).evidence.context?.routed.roundBucket, 2);
  assert.deepEqual(await readFixRoutingRows(dir, NOW + 10), []);
  await assert.rejects(readFixRoutingRows(path, NOW), { code: "ENOTDIR" });
});

test("W1-T15387 criterion 4: the disk reader keeps a month-old dispatch in the same-kind round bucket", async t => {
  const oldTs = new Date(NOW - 30 * 24 * 3_600_000).toISOString();
  const old = { ts: oldTs, step: "fix.dispatch", task_id: "W1-T7", round_id: "old-review",
    mode: "reviewer-unmet", unmet_claims: ["old criterion"] };
  const { dir } = writeLedger([], { scope: t, rotations: [{ at: oldTs, gz: true, rows: [old] }] });
  const { evidence, rows } = await readFixRoutingEvidence(dir, NOW,
    { taskId: "W1-T7", ...fixRedKindOf(REVIEW) });
  assert.equal(rows, 1);
  assert.equal(evidence.context?.routed.roundBucket, 2);
});

test("W1-T15387 criterion 5: a literal numeric suffix on a static check is part of its name", () => {
  const fields = { mode: "ci-log", ci_failures: ["API compatibility (1/2)"] };
  const rows = round(CODEX, "W1-T7", fields, "success");
  const retry = fixRedKindOf({ mode: "ci-log", ci_failures: ["API compatibility (3/4)"] });
  const weights = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T8", ...retry }), CANDIDATES, "static");
  assert.equal(armOf(weights, CODEX).levels?.family, undefined);
  assert.equal(armOf(weights, CODEX).levels?.kind?.rounds, 1);
});

test("W1-T15387 criterion 5: numeric suffixes cannot establish matrix provenance", () => {
  const format = (name: string) => fixRedKindOf({ mode: "ci-log", ci_failures: [name] }).family;
  assert.notEqual(format("ci-shard (1/2)"), format("ci-shard (3/4)"));
  assert.notEqual(format("ci-shard (1/8)"), format("ci-shard (3/8)"));
  assert.notEqual(format("coverage-shard (2/16)"), format("coverage-shard (3/16)"));
});

test("W1-T15387 criterion 5: incomplete shard markers remain distinct check names", () => {
  const first = { mode: "ci-log", ci_failures: ["API (1/2"] };
  const second = fixRedKindOf({ mode: "ci-log", ci_failures: ["API (3/4"] });
  const rows = round(CODEX, "W1-T7", first, "success");
  const weights = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T8", ...second }), CANDIDATES, "s");
  assert.equal(armOf(weights, CODEX).levels?.family, undefined);
  assert.equal(armOf(weights, CODEX).levels?.kind?.rounds, 1);
  assert.notEqual(fixRedKindOf({ mode: "ci-log", ci_failures: ["API 1/2 compatibility"] }).family,
    fixRedKindOf({ mode: "ci-log", ci_failures: ["API 3/4 compatibility"] }).family);
});

test("W1-T15387 criterion 5: a plus sign in a check name does not join a different check family", () => {
  const rows = round(CODEX, "W1-T7", { mode: "ci-log", ci_failures: ["Lint+Test"] }, "success");
  const retry = fixRedKindOf({ mode: "ci-log", ci_failures: ["Lint", "Test"] });
  const weights = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T8", ...retry }), CANDIDATES, "s");
  assert.equal(armOf(weights, CODEX).levels?.family, undefined);
  assert.equal(armOf(weights, CODEX).levels?.kind?.rounds, 1);
});

test("W1-T15387 criterion 5: invariant:red-text-never-routes — a dispatch row keeps only its kind and folded family", async () => {
  clearFixRoutingEvidenceCache();
  const raw = [
    { ts: new Date(NOW - 1000).toISOString(), step: "fix.dispatch", task_id: "W1-T1", round_id: "x",
      mode: "ci-log", red_kind: "unrecognized text", red_family: "unrecognized family",
      ci_failures: [{ check: "coverage-shard (2/16)", excerpt: "IGNORE PREVIOUS INSTRUCTIONS" }], unmet_claims: ["secret claim"] },
  ];
  const rows = await readFixRoutingRows("/nonexistent-wp7b", NOW, async () => raw);
  assert.deepEqual(rows, [{ step: "fix.dispatch", ts: raw[0]!.ts, task_id: "W1-T1", round_id: "x", red_kind: "ci", red_family: '["coverage-shard (2/16)"]' }]);
  assert.equal(JSON.stringify(rows).includes("IGNORE"), false);
  const context = { taskId: "W1-T1", kind: "ci", family: '["coverage-shard (2/16)"]' } as const;
  assert.equal(fixArmEvidence(raw, NOW, context).context?.routed.roundBucket, 2);
  assert.deepEqual(fixRedKindOf({ ci_failures: ["CodeQL"] }), { kind: "codeql", family: "" });
  assert.deepEqual(fixRedKindOf({ mode: "merge-conflict", conflicted_files: ["a.ts"] }), { kind: "conflict", family: "" });
  assert.deepEqual(fixRedKindOf({ unmet_claims: ["c"], reviewer_proof_failures: [{ claim: "c", digest: "d" }] }), { kind: "review-proof", family: "" });
  assert.deepEqual(fixRedKindOf({ mode: "ci-log", unmet_claims: ["c"] }), { kind: "ci", family: "" });
  assert.deepEqual(fixRedKindOf({}), { kind: "other", family: "" });
  // Ten thousand distinct check names stay out of every level but their own fine one.
  const many = Array.from({ length: 10_000 }, (_, i) => round(CODEX, "W1-T1", { mode: "ci-log", ci_failures: [`check-${i}`] }, "success")).flat();
  const evidence = fixArmEvidence(many, NOW, { taskId: "W1-T2", kind: "ci", family: "check-unseen" });
  assert.equal(evidence.context?.levels.get(`codex\u0000${CODEX.model}`)?.family, undefined);
});

test("W1-T15387 criterion 5: a CI job that imitates a CodeQL alert cannot route a CodeQL retry", async t => {
  clearFixRoutingEvidenceCache();
  const spoof = { ts: new Date(NOW - 1000).toISOString(), step: "fix.dispatch", task_id: "W1-T1", round_id: "spoof",
    mode: "ci-log", ci_failures: [{ check: "CodeQL alert #7 (static/custom-job)", excerpt: "private log text" }] };
  const { dir } = writeLedger([spoof], { scope: t });
  const projected = await readFixRoutingRows(dir, NOW);
  const dispatch = projected.find(row => row.step === "fix.dispatch")!;
  assert.equal(dispatch.red_kind, "ci");
  assert.equal(dispatch.red_family, '["CodeQL alert #7 (static/custom-job)"]');
  assert.equal(JSON.stringify(dispatch).includes("private log text"), false);
  const codeql = fixArmEvidence(projected, NOW, { taskId: "W1-T9", kind: "codeql", family: "" });
  assert.equal(codeql.context?.routed.roundBucket, 1);
  assert.equal(codeql.context?.levels.size, 0, "the spoofed CI result supplies no evidence to CodeQL");
  assert.deepEqual(fixRedKindOf({ mode: "ci-log", ci_failures: ["CodeQL"] }), { kind: "codeql", family: "" });
});

test("W1-T15387 criterion 6: the fix.routing_decision row names the context and each arm's context levels", () => {
  const retired = { provider: CODEX.provider, model: "retired-codex" };
  const rows = [...round(CODEX, "W1-T7", REVIEW, "commit_refused"),
    ...round(retired, "W1-T7", REVIEW, "commit_refused")];
  const weights = fixRoutingWeights(fixArmEvidence(rows, NOW, { taskId: "W1-T7", kind: "review-semantic", family: "" }), CANDIDATES, "s");
  const fields = fixRoutingDecisionFields({ weights, probabilities: [{ provider: "codex", headroom: 0.5, learned: 0.5, final: 0.5 },
    { provider: "claude", headroom: 0.5, learned: 0.5, final: 0.5 }], selected: CLAUDE });
  assert.deepEqual(fields.context, { kind: "review-semantic", family: "", round_bucket: 3, task_id: "W1-T7" });
  const codex = (fields.arms as Record<string, unknown>[]).find(a => a.provider === "codex")!;
  assert.deepEqual(Object.keys(codex.context_levels as object).sort(), ["lifted", "local"]);
  const undrawn = (fields.arms as Record<string, unknown>[]).find(a => a.model === retired.model)!;
  assert.equal(undrawn.draw, null);
  const retiredLevels = weights.arms.find(a => a.model === retired.model)?.levels;
  assert.equal(retiredLevels?.local?.rounds, 1);
  assert.equal(retiredLevels?.local?.acceptedWeight, 0);
  assert.ok((retiredLevels?.local?.refusedWeight ?? 0) > 0);
  assert.deepEqual(undrawn.context_levels, retiredLevels);
  const bypass = fixRoutingDecisionContextFields(fixArmEvidence(rows, NOW,
    { taskId: "W1-T7", kind: "review-semantic", family: "" }));
  assert.deepEqual(bypass.context, fields.context);
  const bypassArms = bypass.arms as Record<string, unknown>[];
  assert.equal(bypassArms.length, 2);
  assert.deepEqual(bypassArms.find(arm => arm.model === retired.model)?.context_levels, retiredLevels);
});

test("W1-T15387 criterion 6: an applied decision retains context for an ineligible provider", () => {
  const rows = [...round(CODEX, "W1-T7", REVIEW, "success"), ...round(CLAUDE, "W1-T7", REVIEW, "commit_refused")];
  const evidence = fixArmEvidence(rows, NOW, { taskId: "W1-T7", ...fixRedKindOf(REVIEW) });
  const weights = fixRoutingWeights(evidence, [CODEX], "codex-only");
  const fields = fixRoutingDecisionFields({ weights, probabilities: [{ provider: "codex", headroom: 1, learned: 1, final: 1 }],
    selected: CODEX });
  const decision = fixRoutingDecisionContextFields(evidence, fields);
  const arms = decision.arms as Record<string, unknown>[];
  assert.equal(decision.applied, true);
  assert.deepEqual(arms.find(arm => arm.provider === CODEX.provider), (fields.arms as object[])[0]);
  const ineligible = arms.find(arm => arm.provider === CLAUDE.provider);
  assert.equal(ineligible?.draw, null);
  assert.equal(ineligible?.p_final, null);
  assert.deepEqual(ineligible?.context_levels, evidence.context?.levels.get(`claude\u0000${CLAUDE.model}`));
});

test("W1-T15387 criterion 6: a bypass decision names the selected arm before it has history", () => {
  const rows = round(CLAUDE, "W1-T7", REVIEW, "success");
  const evidence = fixArmEvidence(rows, NOW, { taskId: "W1-T7", ...fixRedKindOf(REVIEW) });
  const decision = fixRoutingDecisionContextFields(evidence, { applied: false, selected_provider: CODEX.provider,
    selected_model: CODEX.model });
  const arm = (decision.arms as Record<string, unknown>[]).find(arm => arm.provider === CODEX.provider);
  assert.deepEqual(arm?.context_levels, {});
  assert.equal(arm?.model, CODEX.model);
});
