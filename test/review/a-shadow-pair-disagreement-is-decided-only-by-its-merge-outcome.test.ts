// W1-T16299: a pair whose two reviews disagree on a criterion is decided only by its head's merge outcome; a later head
// meeting a criterion decides the pair only when both reviews failed that criterion.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  newlyScoredPairRows, pairScores, REVIEW_SHADOW_PAIR_SCORED_STEP, REVIEW_SHADOW_PAIR_STEP, scorePair, shadowPairFromRow,
  type PostedLiveReview,
} from "#src/lib/review-shadow-pairs.js";

const PR_URL = "https://github.com/acme/remudero/pull/41";
const HEAD = "a".repeat(40);
const LATER_HEAD = "b".repeat(40);
const C1 = "criterion one holds";
const C2 = "criterion two holds";

type Row = Record<string, unknown>;

const side = (provider: string, model: string, verdict: "PASS" | "FAIL", c2Met: boolean): Row => ({
  provider, model, verdict, criteria: [{ claim: C1, met: true }, { claim: C2, met: c2Met }],
});
const pairRowOf = (liveC2Met: boolean, shadowC2Met: boolean): Row => ({
  step: REVIEW_SHADOW_PAIR_STEP, outcome: "paired", at: "2026-12-01T05:10:00.000Z", pr_url: PR_URL, head_sha: HEAD,
  live: side("codex", "gpt-6.2-sol", liveC2Met ? "PASS" : "FAIL", liveC2Met),
  shadow: side("claude", "claude-sonnet-5-5", shadowC2Met ? "PASS" : "FAIL", shadowC2Met),
});
const later: PostedLiveReview = {
  prUrl: PR_URL, headSha: LATER_HEAD, provider: "codex", model: "gpt-6.2-sol", verdict: "PASS", ts: "2026-12-01T07:00:00.000Z",
  criteria: [{ claim: C1, met: true }, { claim: C2, met: true }],
};
const history = (outcomes: Array<"reverted" | "followup_fixed" | "clean"> = []) => ({
  outcomes: outcomes.map((outcome) => ({ task_id: "W1-T1", head_sha: HEAD, merge_sha: "m".repeat(40), outcome, ...(outcome === "followup_fixed" ? { fix_cites_task: true } : {}) })),
  laterReviews: [later],
});

test("W1-T16299 criterion 1: a pair whose live review failed C2 and whose shadow met it is undecided when a later head met C2 and the head has no outcome", () => {
  const pair = shadowPairFromRow(pairRowOf(false, true))!;
  const decision = scorePair(pair, history());
  assert.equal(decision.decided, false);
  assert.match((decision as { reason: string }).reason, /disagree/);
  // The shadow failing and the live review meeting it is the same disagreement the other way round.
  assert.equal(scorePair(shadowPairFromRow(pairRowOf(true, false))!, history()).decided, false);
});

test("W1-T16299 criterion 2: a pair where both reviews failed C2 is decided FAIL by a later head that met C2", () => {
  const pair = shadowPairFromRow(pairRowOf(false, false))!;
  assert.deepEqual(scorePair(pair, history()), { decided: true, right: "FAIL", basis: "later-head-fixed", claim: C2 });
});

test("W1-T16299 criterion 3: pairScores counts no run from a later-head-fixed row whose claim one side met, and counts the rest as before", () => {
  const scoredRow = (head: string, right: "PASS" | "FAIL", basis: string, claim?: string): Row => ({
    step: REVIEW_SHADOW_PAIR_SCORED_STEP, at: "2026-12-01T08:00:00.000Z", pr_url: PR_URL, head_sha: head, right, basis,
    ...(basis === "followup_fixed" ? { fix_cites_task: true } : {}),
    ...(claim === undefined ? {} : { claim }),
    live: { provider: "codex", model: "gpt-6.2-sol", verdict: "FAIL" }, shadow: { provider: "claude", model: "claude-sonnet-5-5", verdict: "PASS" },
  });
  const disagreePair = pairRowOf(false, true);
  const bothPair = { ...pairRowOf(false, false), head_sha: "c".repeat(40) };
  const codexCases = (rows: Row[]) => {
    const s = pairScores(rows).find((m) => m.provider === "codex");
    return s === undefined ? 0 : s.escapedDetection.cases + s.controlFalseFail.cases;
  };
  assert.equal(codexCases([disagreePair, scoredRow(HEAD, "FAIL", "later-head-fixed", C2)]), 0, "a disagreement's later-head-fixed row counts nothing");
  assert.equal(pairScores([disagreePair, scoredRow(HEAD, "FAIL", "later-head-fixed", C2)]).length, 0);
  assert.equal(codexCases([bothPair, scoredRow("c".repeat(40), "FAIL", "later-head-fixed", C2)]), 1, "a both-failed later-head-fixed row counts");
  for (const [right, basis] of [["FAIL", "reverted"], ["FAIL", "followup_fixed"], ["PASS", "merged-clean"]] as const) {
    assert.equal(codexCases([disagreePair, scoredRow(HEAD, right, basis)]), 1, `${basis} still counts on a disagreeing pair`);
  }
});

test("W1-T16299 criterion 4: a merge outcome decides a disagreeing pair as before, whatever the reviews disagree on", () => {
  const pair = shadowPairFromRow(pairRowOf(false, true))!;
  assert.deepEqual(scorePair(pair, history(["reverted"])), { decided: true, right: "FAIL", basis: "reverted" });
  assert.deepEqual(scorePair(pair, history(["followup_fixed"])), { decided: true, right: "FAIL", basis: "followup_fixed" });
  assert.deepEqual(scorePair(pair, history(["clean"])), { decided: true, right: "PASS", basis: "merged-clean" });
  const outcomeRow: Row = { step: "verdict_calibration.outcome", task_id: "W1-T1", head_sha: HEAD, merge_sha: "m".repeat(40), outcome: "clean" };
  assert.equal(newlyScoredPairRows([pairRowOf(false, true), outcomeRow], "x")[0]!.basis, "merged-clean");
});
