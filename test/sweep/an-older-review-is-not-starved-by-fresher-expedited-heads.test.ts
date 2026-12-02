// W1-T15565: review admission ranks each eligible head by its aged wait, an expedited head's by REVIEW_EXPEDITE_WEIGHT
// times as much, so a stream of fresher expedited heads never starves an older ordinary one.
// OBSERVED 2026-12-01 12:00-17:10Z on the fleet host (host desk): 17 of 33 review admissions were expedited, several
// re-admitted as their heads moved, while ordinary heads waited 234-362 min; #21360 had waited since 12:20Z unadmitted.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_SWEEP_POLICY, needsPersonPredicate, orderPendingReviewsNeedsPersonLast, REVIEW_AGING_PER_MINUTE, REVIEW_EXPEDITE_WEIGHT,
  reviewWaitScore, selectReviewAdmissions, type OpenPrView,
} from "#src/lib/sweep.js";

const NOW = Date.parse("2026-12-01T17:10:00Z");

function pr(prNumber: number, minutesAgo: number): OpenPrView {
  const createdAt = new Date(NOW - minutesAgo * 60_000).toISOString();
  return {
    prNumber, prUrl: `https://github.com/fixture/repo/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headRefName: `run-W1-T${prNumber}-1`, headSha: `head-${prNumber}`, createdAt, lastActivityAt: createdAt,
    reviewState: "none", checksState: "green", mergeState: "clean", changedFiles: ["src/fixture.ts"],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  };
}

/** Both orderings the passes use: the light pass's admission and the full pass's queue. */
function firstAdmitted(prs: OpenPrView[], expedited: (candidate: OpenPrView) => boolean, needsPerson?: (candidate: OpenPrView) => boolean) {
  const light = selectReviewAdmissions(prs, DEFAULT_SWEEP_POLICY, NOW, undefined, 1, undefined, needsPerson, undefined, false, [], expedited).spawning;
  const full = orderPendingReviewsNeedsPersonLast(prs.map((candidate) => ({ pr: candidate })), needsPerson, undefined, expedited, NOW);
  return { light: light.map((candidate) => candidate.prNumber), full: full[0]?.pr.prNumber };
}

test("W1-T15565 criterion 1: an ordinary head eligible for hours outranks a stream of fresher expedited heads", () => {
  const old = pr(21360, 290);
  // Each expedited head became eligible a few minutes ago, as heads that moved and re-entered the queue do.
  for (const minutes of [1, 5, 20, 60]) {
    const fresh = pr(21400 + minutes, minutes);
    const order = firstAdmitted([fresh, old], (candidate) => candidate === fresh);
    assert.deepEqual(order, { light: [old.prNumber], full: old.prNumber },
      `THE CLAIM: the 290-minute head is admitted before an expedited head eligible ${minutes} min ago`);
  }
  assert.ok(reviewWaitScore(290 * 60_000, false) > reviewWaitScore(60 * 60_000, true), "the rank is the aged wait times its weight");
});

test("W1-T15565 criterion 2: expedite still wins at comparable waits, and a person-held head still goes last", () => {
  const ordinary = pr(21500, 30);
  const expedited = pr(21501, 10);
  assert.deepEqual(firstAdmitted([ordinary, expedited], (candidate) => candidate === expedited),
    { light: [expedited.prNumber], full: expedited.prNumber }, "an expedited head ten minutes old outranks a thirty-minute one");
  assert.deepEqual(firstAdmitted([ordinary, expedited], () => false), { light: [ordinary.prNumber], full: ordinary.prNumber },
    "with nothing expedited the order is oldest first");
  // Monotone in wait: a waiter's rank only grows, and at equal waits the expedited weight decides.
  assert.ok(reviewWaitScore(0, true) === REVIEW_EXPEDITE_WEIGHT && reviewWaitScore(0, false) === 1);
  assert.ok(reviewWaitScore(61_000, false) > reviewWaitScore(60_000, false) && REVIEW_AGING_PER_MINUTE > 0);
  assert.equal(reviewWaitScore(-5_000, false), 1, "a key in the future counts as no wait");
  const held: OpenPrView = { ...pr(21502, 600), reviewQueueHold: { kind: "changes-requested", headSha: "head-21502",
    holds: [{ login: "operator", reviewId: 1, commitId: "head-21502", submittedAt: new Date(NOW).toISOString() }] } };
  const needsPerson = needsPersonPredicate([]);
  assert.deepEqual(firstAdmitted([held, ordinary], () => false, needsPerson), { light: [ordinary.prNumber], full: ordinary.prNumber },
    "a head that needs a person waits behind every other however long it has waited (W1-T11153)");
  // The light pass ranks a head with no parseable key after every keyed one, an expedited one first; the full pass
  // falls back to the PR number there, which W1-T1218 pins.
  const unkeyed = { ...pr(21503, 5), createdAt: "not a time", lastActivityAt: "not a time" };
  const unkeyedOrdinary = { ...unkeyed, prNumber: 21504 };
  const lightOrder = (prs: OpenPrView[], expedited: (candidate: OpenPrView) => boolean) => selectReviewAdmissions(prs,
    DEFAULT_SWEEP_POLICY, NOW, undefined, prs.length, undefined, undefined, undefined, false, [], expedited).spawning.map((c) => c.prNumber);
  assert.deepEqual(lightOrder([unkeyed, ordinary], (candidate) => candidate === unkeyed), [ordinary.prNumber, unkeyed.prNumber],
    "an unkeyed head has no measured wait and ranks after a keyed one");
  assert.deepEqual(lightOrder([unkeyedOrdinary, unkeyed], (candidate) => candidate === unkeyed), [unkeyed.prNumber, unkeyedOrdinary.prNumber],
    "between unkeyed heads the expedited one goes first");
});
