import assert from "node:assert/strict";
import { test } from "node:test";

import { verdictArmDeps, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { HEAD_WRITE_DEFERRED_STEP, reviewOwnRunIds } from "#src/lib/branch-update.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { holdReviewHead } from "#src/lib/review.js";
import { HOLD_PR_URL as PR_URL, holdInstance as instance } from "#test/helpers/review-head-hold-fixture.js";

const HEAD = "c".repeat(40);
const OWN_RUN = "review-PR4242-1796907481407";
const OWN_ATTEMPT = "review-PR4242-dda6ee4d";

/** A head hold under `runId`, as the review child (its run) or the daemon (the sweep attempt) writes it. */
function hold(t: Parameters<typeof instance>[0], ledgerPath: string, runId: string): void {
  const release = holdReviewHead({ prUrl: PR_URL, headSha: HEAD }, { ledgerPath, runId });
  t.after(release);
}

/** The review arm's update-branch under `ownReviewRunIds`, with a recording REST reader. */
async function update(ownReviewRunIds: readonly string[] | undefined) {
  const calls: string[][] = [];
  const base = (() => ({}) as ArmDeps<true>);
  const deps = verdictArmDeps({ ...(ownReviewRunIds === undefined ? {} : { ownReviewRunIds }) }, base,
    (args) => { calls.push(args); return ""; });
  const result = deps.updateBranch === undefined ? undefined : await withLiveWritesAllowed(() => deps.updateBranch!(PR_URL));
  return { calls, result };
}

test("W1-T16615 criterion 1: a posting review's own update-branch passes a hold its run or its attempt took on the head", async (t) => {
  assert.deepEqual(reviewOwnRunIds(OWN_RUN, OWN_ATTEMPT), [OWN_RUN, OWN_ATTEMPT]);
  assert.deepEqual(reviewOwnRunIds(OWN_RUN), [OWN_RUN]);
  assert.deepEqual(reviewOwnRunIds(OWN_RUN, OWN_RUN), [OWN_RUN]);
  for (const holder of [OWN_RUN, OWN_ATTEMPT]) {
    const { ledgerPath, rows } = instance(t);
    hold(t, ledgerPath, holder);
    const { calls, result } = await update(reviewOwnRunIds(OWN_RUN, OWN_ATTEMPT));
    assert.deepEqual(result, { ok: true }, `a hold under ${holder} is the review's own`);
    assert.equal(calls.length, 1, "update-branch was called");
    assert.match(calls[0].join(" "), /pulls\/4242\/update-branch/);
    assert.equal(rows().filter((row) => row.step === HEAD_WRITE_DEFERRED_STEP).length, 0, "no deferral row");
  }
});

test("W1-T16615 criterion 2: invariant:other-holds-still-wait — a hold under any other run, or a write naming no own run, still waits", async (t) => {
  for (const own of [reviewOwnRunIds(OWN_RUN, OWN_ATTEMPT), undefined, []]) {
    const { ledgerPath, rows } = instance(t);
    hold(t, ledgerPath, "review-PR4242-another-run");
    const { calls, result } = await update(own);
    if (own === undefined || own.length === 0) {
      assert.equal(result, undefined, "without own run ids the review arm keeps the base update-branch unchanged");
      continue;
    }
    assert.equal(result?.ok, false);
    assert.match(String(result?.error), /a live review \(pid \d+, run review-PR4242-another-run\)/);
    assert.equal(calls.length, 0, "nothing was asked of GitHub");
    assert.equal(rows().filter((row) => row.step === HEAD_WRITE_DEFERRED_STEP).length, 1, "the deferral is recorded");
  }
  // Own ids still wait behind another run's hold even when the run's own hold is also present.
  const { ledgerPath } = instance(t);
  hold(t, ledgerPath, OWN_RUN);
  hold(t, ledgerPath, "review-PR4242-another-run");
  const { calls, result } = await update(reviewOwnRunIds(OWN_RUN, OWN_ATTEMPT));
  assert.match(String(result?.error), /a live review \(pid \d+, run review-PR4242-another-run\)/);
  assert.equal(calls.length, 0);
});
