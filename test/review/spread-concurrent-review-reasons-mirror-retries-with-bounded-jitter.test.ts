// W1-T20814: a host that loses the review-reasons ref race waits a bounded, jittered pause before it rebuilds on the new head.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  mirrorReviewReasons, REVIEW_REASONS_BRANCH, REVIEW_REASONS_PUSH_ATTEMPTS, reviewReasonsRetryDelayMs, REVIEW_REASONS_RETRY_BACKOFF,
  type MirrorApi, type ReviewReasonsMirrorPorts,
} from "#src/lib/review-reasons-mirror.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";

type Row = Record<string, unknown>;

const PR = "https://github.com/acme/remudero/pull/41";
const posted: Row = {
  step: "review.posted", ts: "2026-12-01T09:00:00Z", run_id: "r1", pr_url: PR, head_sha: "a".repeat(40), state: "failure",
  review_attempt_id: "att-1", decision_verdict: { criteria: [{ claim: "c", met: false, proof_exec: "executed_pass", reason: "why" }] },
  failure_reason: "because", failure_class: "criteria",
};
const NFF = "Command failed: gh api --method PATCH refs/heads/review-reasons -f force=false -i gh: Update is not a fast forward (HTTP 422)";

/** A seeded remote whose next `losses` ref PATCHes lose a race; `events` records every PATCH and every wait in order. */
async function seeded(losses: number) {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: REVIEW_REASONS_BRANCH });
  const events: string[] = [];
  const waits: number[] = [];
  let armed = false;
  let lost = 0;
  const api: MirrorApi = async (args, body) => {
    if (armed && args.some((a) => a.endsWith(`git/ref/heads/${REVIEW_REASONS_BRANCH}`))) events.push("read-head");
    if (armed && args.includes("PATCH")) {
      events.push("patch");
      if (lost < losses) { lost++; throw new Error(NFF); }
    }
    return gh.api(args, body);
  };
  const logged: Row[] = [];
  const p: ReviewReasonsMirrorPorts = {
    readRows: () => [posted, ...logged], readWholeReviews: async () => [posted], destination: () => ({ owner: "acme", repo: "remudero-ops" }),
    api, log: (row) => logged.push({ ...row, ts: String(row.at) }), clock: fixedClock(Date.parse("2026-12-01T10:00:00Z")),
    wait: async (ms) => { waits.push(ms); events.push(`wait:${ms}`); },
    random: () => 0.75,
  };
  await mirrorReviewReasons(p); // creates the branch, so later passes take the PATCH path
  armed = true;
  events.length = 0;
  waits.length = 0;
  p.readRows = () => [{ ...posted, review_attempt_id: "att-2", ts: "2026-12-01T09:30:00Z", head_sha: "b".repeat(40) }, ...logged];
  return { p, logged, events, waits };
}

test("W1-T20814 criterion 1: a not-fast-forward retry waits for bounded jitter before rebuilding on the new head", async () => {
  const { p, events, waits } = await seeded(1);
  const r = await mirrorReviewReasons(p);
  assert.equal(r.state, "mirrored");
  assert.deepEqual(waits, [reviewReasonsRetryDelayMs(1, 0.75)]);
  assert.equal(waits[0], Math.round(REVIEW_REASONS_RETRY_BACKOFF.baseMs * 1.25));
  const wait = events.findIndex((e) => e.startsWith("wait:"));
  assert.ok(wait > events.indexOf("patch"), "the wait follows the lost push");
  assert.ok(events.slice(wait).includes("read-head"), "the head is read again after the wait");
  assert.equal(events.slice(0, wait).filter((e) => e === "patch").length, 1);
  // Bounded and jittered: the delay never exceeds 1.5 x the cap and differs with the random draw.
  for (let attempt = 1; attempt <= 10; attempt++) {
    assert.ok(reviewReasonsRetryDelayMs(attempt, 0.999999) <= REVIEW_REASONS_RETRY_BACKOFF.maxMs * 1.5);
    assert.ok(reviewReasonsRetryDelayMs(attempt, 0) >= Math.round(Math.min(REVIEW_REASONS_RETRY_BACKOFF.maxMs, REVIEW_REASONS_RETRY_BACKOFF.baseMs * 2 ** (attempt - 1)) * 0.5));
  }
  assert.notEqual(reviewReasonsRetryDelayMs(2, 0.1), reviewReasonsRetryDelayMs(2, 0.9));
});

test("W1-T20814 criterion 2: repeated not-fast-forward collisions stop at the configured attempt cap", async () => {
  const { p, logged, events, waits } = await seeded(1000);
  const r = await mirrorReviewReasons(p);
  assert.equal(r.state, "failed");
  assert.equal(events.filter((e) => e === "patch").length, REVIEW_REASONS_PUSH_ATTEMPTS);
  assert.equal(waits.length, REVIEW_REASONS_PUSH_ATTEMPTS - 1, "no wait after the last attempt");
  assert.equal(logged.filter((l) => l.step === "review_reasons.mirror_failed").length, 1);
});
