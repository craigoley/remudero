// Scoring the shadow pairs searched every outcome row and every live review once for each pair, on the daemon's loop. Each pair is
// now handed its own head's outcomes and its own pull request's reviews, and the scores are the same.
import assert from "node:assert/strict";
import { test } from "node:test";

import { newlyScoredPairRows, pairHistoryOf, REVIEW_SHADOW_PAIR_STEP, scorePair, shadowPairFromRow } from "#src/lib/review-shadow-pairs.js";
import { VERDICT_OUTCOME_STEP } from "#src/lib/verdict-calibration.js";

type Row = Record<string, unknown>;
const PULLS = 12;
const headOf = (pull: number, round: number): string => (pull * 10 + round).toString(16).padStart(40, "0");
const urlOf = (pull: number): string => `https://github.com/acme/remudero/pull/${pull}`;
const criteria = (met: boolean): Row[] => [{ claim: "it holds", met }];
const side = (provider: string, model: string, met: boolean): Row => ({ provider, model, verdict: met ? "PASS" : "FAIL", criteria: criteria(met) });
const reviewed = (pull: number, round: number, met: boolean): Row => ({
  step: "review.posted", ts: `2026-12-0${round}T05:00:00.000Z`, pr_url: urlOf(pull), head_sha: headOf(pull, round), state: met ? "success" : "failure",
  review_attempt_id: "live", evaluator_provenance: { provider: "codex", requestedModel: "a-model" },
  decision_verdict: { state: met ? "success" : "failure", criteria: criteria(met) },
});

/** Each pull request has a pair at its first head. A third merged, a third had the fault fixed at a later head, a third has neither. */
function rows(pulls = PULLS): Row[] {
  return Array.from({ length: pulls }, (_, at) => at + 1).flatMap((pull) => {
    const passed = pull % 3 === 0;
    return [
      reviewed(pull, 1, passed),
      { step: REVIEW_SHADOW_PAIR_STEP, outcome: "paired", at: "2026-12-01T06:00:00.000Z", pr_url: urlOf(pull), head_sha: headOf(pull, 1),
        live: side("codex", "a-model", passed), shadow: side("claude", "b-model", passed) },
      ...(passed ? [{ step: VERDICT_OUTCOME_STEP, task_id: `W1-T${pull}`, head_sha: headOf(pull, 1), merge_sha: "e".repeat(40), outcome: "clean" }] : []),
      ...(pull % 3 === 1 ? [reviewed(pull, 2, true)] : []),
    ];
  });
}

/** How many entries of the outcome and review lists are walked for each pull request while its pairs are scored. */
function looksPerPull(pulls: number): number {
  const all = rows(pulls);
  const real = { filter: Array.prototype.filter, iterate: Array.prototype[Symbol.iterator] };
  let looks = 0;
  const count = (list: readonly unknown[]): void => {
    const first = list[0] as Row | undefined;
    if (first !== undefined && first.step === undefined && (first.head_sha !== undefined || first.prUrl !== undefined)) looks += list.length;
  };
  let scored: Row[];
  try {
    Array.prototype.filter = function (this: unknown[], ...args: Parameters<typeof real.filter>) { count(this); return real.filter.apply(this, args); } as typeof real.filter;
    Array.prototype[Symbol.iterator] = function (this: unknown[]) { count(this); return real.iterate.call(this); } as typeof real.iterate;
    scored = newlyScoredPairRows(all, "at");
  } finally {
    Array.prototype.filter = real.filter;
    Array.prototype[Symbol.iterator] = real.iterate;
  }
  assert.equal(scored.length, (pulls / 3) * 2, "control: the pairs were scored");
  assert.ok(looks > 0, "control: the history was walked");
  return looks / pulls;
}

test("W1-T20469 criterion 1: each history row is read a fixed number of times, however many pairs there are", () => {
  assert.equal(looksPerPull(96), looksPerPull(12));
});

test("each shadow pair is scored from its own head's outcomes and its own pull request's reviews", () => {
  const all = rows();
  const historyOf = pairHistoryOf(all);
  const pairs = all.flatMap((row) => shadowPairFromRow(row) ?? []);
  assert.equal(pairs.length, PULLS);
  const everything = { outcomes: pairs.flatMap((pair) => historyOf(pair).outcomes), laterReviews: pairs.flatMap((pair) => historyOf(pair).laterReviews) };
  assert.deepEqual([everything.outcomes.length, everything.laterReviews.length], [4, 16], "together the pairs get every row");
  for (const [at, pair] of pairs.entries()) {
    const own = historyOf(pair);
    const pull = at + 1;
    assert.ok(own.outcomes.every((outcome) => outcome.head_sha === pair.headSha) && own.laterReviews.every((review) => review.prUrl === pair.prUrl));
    assert.deepEqual([own.outcomes.length, own.laterReviews.length], [pull % 3 === 0 ? 1 : 0, pull % 3 === 1 ? 2 : 1]);
    assert.deepEqual(scorePair(pair, own), scorePair(pair, everything), `pull request ${pull} is decided as it is from every row`);
  }
  assert.deepEqual(newlyScoredPairRows(all, "at").map((row) => [row.pr_url, row.basis]), [
    ...[1, 3, 4, 6, 7, 9, 10, 12].map((pull) => [urlOf(pull), pull % 3 === 0 ? "merged-clean" : "later-head-fixed"])]);
  assert.deepEqual(historyOf({ prUrl: urlOf(99), headSha: headOf(99, 1) }), { outcomes: [], laterReviews: [] });
});

test("W1-T20469 criterion 2: every kind of pair is scored as before, and in the rows' order", () => {
  const [merged, reverted, fixed, undecided] = [1, 2, 3, 4];
  const pairOf = (pull: number, met: boolean): Row => ({ step: REVIEW_SHADOW_PAIR_STEP, outcome: "paired", at: "2026-12-01T06:00:00.000Z", pr_url: urlOf(pull), head_sha: headOf(pull, 1),
    live: side("codex", "a-model", met), shadow: side("claude", "b-model", met) });
  const outcomeOf = (pull: number, outcome: string): Row => ({ step: VERDICT_OUTCOME_STEP, task_id: `W1-T${pull}`, head_sha: headOf(pull, 1), merge_sha: "e".repeat(40), outcome });
  const all = [
    pairOf(fixed, false), reviewed(fixed, 1, false), pairOf(undecided, false), reviewed(undecided, 1, false), pairOf(reverted, true), reviewed(reverted, 1, true),
    // The first later review that fixes the claim is the one that counts.
    reviewed(fixed, 2, true), reviewed(fixed, 3, true), outcomeOf(reverted, "reverted"), pairOf(merged, true), outcomeOf(merged, "clean"),
  ];
  const scored = newlyScoredPairRows(all, "at");
  assert.deepEqual(scored.map((row) => [row.pr_url, row.basis]), [[urlOf(fixed), "later-head-fixed"], [urlOf(reverted), "reverted"], [urlOf(merged), "merged-clean"]]);
  assert.deepEqual(newlyScoredPairRows([...all, ...scored], "at"), [], "a pair that was scored is not scored again");
});
