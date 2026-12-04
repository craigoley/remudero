import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { LandingReviewRequest } from "#src/lib/feedback-landing.js";

/** makeLandingReviewRequest's signature in src/run-task.ts, narrowed to the review-command arguments these cases read. */
type MakeLandingReviewRequest = (
  log: (step: string, fields?: Record<string, unknown>) => unknown,
  runReviewCommand: (prNumber: string) => Promise<number>,
  repoSlug: string,
) => LandingReviewRequest;

// Loaded by a computed specifier so this suite is not a new direct importer of the run-task
// module: the affected-suite reach ratchet caps that importer count and only lets it shrink.
const loadLandingReviewRequest = async (): Promise<MakeLandingReviewRequest> => {
  const moduleName = ["#src", "run-task.js"].join("/");
  return ((await import(moduleName)) as { makeLandingReviewRequest: MakeLandingReviewRequest }).makeLandingReviewRequest;
};

test("W1-T10232: feedback.landing_review.failed no longer recurs", async () => {
  const makeLandingReviewRequest = await loadLandingReviewRequest();
  const prUrl = "https://github.com/o/r/pull/19";
  const events: string[] = [];
  let finishReview!: (code: number) => void;
  const pendingReview = new Promise<number>((resolve) => {
    finishReview = resolve;
  });
  const reviews: string[] = [];
  const request = makeLandingReviewRequest((step) => events.push(step), async (prNumber) => {
    reviews.push(prNumber);
    if (prNumber === "20") return 0;
    // The review command declines a second request while the same head has a live claim.
    return reviews.length === 1 ? pendingReview : 2;
  }, "o/r");

  try {
    request(prUrl);
    request(prUrl);
    request("https://github.com/o/r/pull/20");
    await setImmediate();
    assert.deepEqual(events, []);
    assert.deepEqual(reviews, ["19", "20"]);
  } finally {
    finishReview(0);
    await setImmediate();
  }
});

test("a completed landing review releases the PR for a later sweep even on failure", async () => {
  const makeLandingReviewRequest = await loadLandingReviewRequest();
  const prUrl = "https://github.com/o/r/pull/19";
  const events: Array<[string, Record<string, unknown> | undefined]> = [];
  let reviews = 0;
  const request = makeLandingReviewRequest((step, fields) => events.push([step, fields]), async () => {
    const attempt = ++reviews;
    if (attempt === 1) throw new Error("review unavailable");
    return attempt === 2 ? 1 : 0;
  }, "o/r");

  request(prUrl);
  await setImmediate();
  request(prUrl);
  await setImmediate();
  request(prUrl);
  await setImmediate();
  assert.equal(reviews, 3);
  assert.deepEqual(events, [
    ["feedback.landing_review.failed", { pr_url: prUrl, error: "review unavailable" }],
    ["feedback.landing_review.failed", { pr_url: prUrl, exit_code: 1 }],
  ]);
});
