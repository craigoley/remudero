import assert from "node:assert/strict";
import { test } from "node:test";
import { FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP, fixAttemptYieldedToReview } from "#src/lib/sweep.js";

const head = "a".repeat(40);
const url = "https://github.com/craigoley/remudero/pull/15005";
const attempt = "review-PR15005-attempt-1";
const run = "review-PR15005-1796100000000";
const pr = { prNumber: 15005, headSha: head, taskId: "W1-T15005", prUrl: url };
const identity = { head_sha: head, task_id: pr.taskId, pr_url: url, pr_number: pr.prNumber };
const wait = { ...identity, step: FIX_DEFERRED_REVIEW_IN_FLIGHT_STEP, head, review_run: attempt };
const provenance = { ...identity, step: "review.provider_provenance", run_id: run, review_attempt_id: attempt };
const threw = { ...identity, step: "review.run_threw", run_id: run };
const acted = { ...identity, step: "sweep.disposed", acted: true, disposition: "blocked-fixable", reason: "CI red" };

function assertWait(rows: Array<Record<string, unknown>>, stillWaiting: boolean) {
  assert.equal(fixAttemptYieldedToReview(rows, pr), stillWaiting, "fix dedup after the first retry");
}

test("a review.run_threw row ends the wait that names its attempt through the attempt's run_id", () => {
  const ambiguous = { ...provenance, run_id: "review-PR15005-other" };
  assertWait([wait, threw, acted], true);
  assertWait([wait, provenance, ambiguous, threw, acted], true);
  assertWait([wait, provenance, { ...threw, head_sha: "b".repeat(40) }, acted], true);
  assertWait([wait, provenance, threw, acted], false);
});

test("a review.run_threw row ends the wait of the run its run_id names", () => {
  const direct = [{ ...wait, review_run: run }, threw, acted];
  assertWait(direct, false);
  assert.equal(fixAttemptYieldedToReview([wait, provenance, threw, acted], pr), fixAttemptYieldedToReview(direct, pr),
    "a throw named through its attempt and the same throw named by its run restore fix dedup equally");
});

test("a review.posted row still ends a wait named by its review_attempt_id", () => {
  const posted = [wait, { ...threw, step: "review.posted", review_attempt_id: attempt }, acted];
  assertWait(posted, false);
  assert.equal(fixAttemptYieldedToReview([wait, provenance, threw, acted], pr), fixAttemptYieldedToReview(posted, pr),
    "the reconstructed attempt ends its wait just as an explicit attempt on a posted verdict does");
});
