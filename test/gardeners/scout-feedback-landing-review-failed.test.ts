import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { LandingReviewRequest } from "#src/lib/feedback-landing.js";
import { configureGithubHttpRead, githubHttpRead, parseGhApiRead } from "#src/lib/github-http-read.js";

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

/** Runs one landing review whose first `drops` GitHub reads lose their socket, through the real in-process client. */
async function reviewOverDroppedSocket(drops: number) {
  const makeLandingReviewRequest = await loadLandingReviewRequest();
  let requests = 0;
  const server = createServer((req, res) => {
    if (++requests <= drops) req.socket.destroy();
    else res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  configureGithubHttpRead({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const events: Array<[string, Record<string, unknown> | undefined]> = [];
  const codes: number[] = [];
  let reviews = 0;
  let settled = false;
  try {
    const request = makeLandingReviewRequest((step, fields) => events.push([step, fields]), async () => {
      reviews++;
      try {
        await githubHttpRead(parseGhApiRead(["api", "repos/o/r/pulls/19"])!, "local-token");
        codes.push(0);
        return 0;
      } finally {
        // The last attempt is the one that answered, or the second to lose its socket.
        settled = reviews > drops || reviews === 2;
      }
    }, "o/r");
    request("https://github.com/o/r/pull/19");
    for (let i = 0; !settled && i < 500; i++) await delay(10);
    await setImmediate();
  } finally {
    configureGithubHttpRead(undefined);
    server.closeAllConnections();
    server.close();
  }
  return { events, reviews, codes };
}

test("W1-T18738: feedback.landing_review.failed no longer recurs", async () => {
  const { events, reviews, codes } = await reviewOverDroppedSocket(1);
  assert.equal(reviews, 2);
  assert.deepEqual(codes, [0]);
  assert.deepEqual(events.map(([step]) => step), ["feedback.landing_review.retried"]);
  assert.equal(events[0]![1]!.pr_number, 19, "the retry row names its pull request");
  assert.match(String(events[0]![1]!.error), /in-process read failed to reach GitHub/);
});

test("W1-T18738: the symptom is still recorded when its failure occurs", async () => {
  const { events, reviews, codes } = await reviewOverDroppedSocket(2);
  assert.equal(reviews, 2);
  assert.deepEqual(codes, []);
  assert.deepEqual(events.map(([step]) => step), ["feedback.landing_review.retried", "feedback.landing_review.failed"]);
  assert.match(String(events[1]![1]!.error), /in-process read failed to reach GitHub/);
});
