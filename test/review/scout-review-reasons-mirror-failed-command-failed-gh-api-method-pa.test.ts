// W1-T20742: concurrent hosts race on the review-reasons ref; a PATCH that loses ("Update is not a fast forward") is
// retried on the new head instead of ending the pass with a review_reasons.mirror_failed row.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  mirrorReviewReasons, REVIEW_REASONS_BRANCH, REVIEW_REASONS_MIRROR_FAILED_STEP,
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

/** An ops remote whose first `losses` ref PATCHes lose a race, as a second host's push would make them. */
function racedRemote(losses: number) {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: REVIEW_REASONS_BRANCH });
  let lost = 0;
  let patches = 0;
  const api: MirrorApi = async (args, body) => {
    if (args.includes("PATCH")) {
      patches++;
      if (lost < losses) {
        lost++;
        throw new Error("Command failed: gh api --method PATCH refs/heads/review-reasons -f force=false -i gh: Update is not a fast forward (HTTP 422)");
      }
    }
    return gh.api(args, body);
  };
  return { api, patches: () => patches };
}

function ports(api: MirrorApi) {
  const logged: Row[] = [];
  const p: ReviewReasonsMirrorPorts = {
    readRows: () => [posted, ...logged], readWholeReviews: async () => [posted], destination: () => ({ owner: "acme", repo: "remudero-ops" }),
    api, log: (row) => logged.push({ ...row, ts: String(row.at) }), clock: fixedClock(Date.parse("2026-12-01T10:00:00Z")),
  };
  return { p, logged };
}

test("W1-T20742: review_reasons.mirror_failed no longer recurs", async () => {
  const branch = racedRemote(2);
  // The first pass creates the branch (no PATCH); the second pass loses two races and wins the third.
  assert.equal((await mirrorReviewReasons(ports(branch.api).p)).state, "mirrored");
  const second = ports(branch.api);
  second.p.readRows = () => [{ ...posted, review_attempt_id: "att-2", ts: "2026-12-01T09:30:00Z", head_sha: "b".repeat(40) }, ...second.logged];
  const r = await mirrorReviewReasons(second.p);
  assert.equal(r.state, "mirrored");
  assert.equal(branch.patches(), 3, "two lost races retried, the third push landed");
  assert.equal(second.logged.filter((l) => l.step === REVIEW_REASONS_MIRROR_FAILED_STEP).length, 0);
});

test("W1-T20742: the symptom is still recorded when its failure occurs", async () => {
  // Seed a branch through an unraced remote so the PATCH path is taken, then lose every attempt.
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: REVIEW_REASONS_BRANCH });
  await mirrorReviewReasons(ports(gh.api).p);
  const always: MirrorApi = async (args, body) => {
    if (args.includes("PATCH")) throw new Error("Command failed: gh api --method PATCH ... Update is not a fast forward (HTTP 422)");
    return gh.api(args, body);
  };
  const { p, logged } = ports(always);
  p.readRows = () => [{ ...posted, review_attempt_id: "att-3", ts: "2026-12-01T09:40:00Z", head_sha: "c".repeat(40) }, ...logged];
  const r = await mirrorReviewReasons(p);
  assert.equal(r.state, "failed");
  const rows = logged.filter((l) => l.step === REVIEW_REASONS_MIRROR_FAILED_STEP);
  assert.equal(rows.length, 1);
  assert.match(String(rows[0]!.error), /not a fast forward/);
});
