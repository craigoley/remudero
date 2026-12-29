import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { REVIEW_CONTEXT, REVIEW_ENGINE_REVISION, reviewInputDigest, type ReviewVerdict } from "#src/lib/review.js";
import type { ReviewerCodeFreshness } from "#src/lib/self-sync.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { buildRequiredFixReviewRunner, buildReviewerCodeFreshnessGate, reviewOptionsFromFlags } from "#test/helpers/run-task-test.js";

const headSha = "a".repeat(40);
const otherHead = "b".repeat(40);
const prUrl = "https://github.com/acme/remudero/pull/7";
const body = "## Acceptance Criteria\nA reviewed requirement";
const stale: ReviewerCodeFreshness = { status: "stale", codeSha: "c".repeat(40), originMainSha: "d".repeat(40) };

const success: ReviewVerdict = {
  state: "success",
  criteria: [{ claim: "A reviewed requirement", proof: "grep: expected in src/example.ts", proof_exec: "executed_pass", met: true, reason: "proved" }],
  testTheater: false, summary: "proved", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
};

function requiredReview(t: TestContext, {
  verdict = success, code = 0, publication = "current", liveHead = headSha, loseHeadRead = false,
}: {
  verdict?: ReviewVerdict; code?: number; publication?: "current" | "earlier" | "other-head" | "other-body" | "absent";
  liveHead?: string; loseHeadRead?: boolean;
} = {}) {
  const root = makeTempDir("required-fix-review");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root, claudeBin: "unused" };
  const ledgerPath = ledgerPathFor(config);
  let childFinished = false;
  const gate = buildReviewerCodeFreshnessGate(() => stale, () => {},
    async () => assert.fail("stale code cannot judge the verdict"), async (_pr, flags, _freshness, _failure, _entry, onExit) => {
      const options = reviewOptionsFromFlags(flags);
      assert.equal(options.executionMode, "semantic");
      assert.equal(options.judgeAtOwnStart, true);
      assert.equal(options.askedByFixPid, process.pid, "the child is told which process holds the branch for it");
      const postedHead = publication === "other-head" ? otherHead : headSha;
      if (publication !== "absent") appendLedger(ledgerPath, {
        run_id: "review-PR7-1", task_id: "PR-7", step: "review.posted", context: REVIEW_CONTEXT,
        review_attempt_id: publication === "earlier" ? "review-PR7-00000000-0000-4000-8000-000000000000" : options.reviewAttemptId,
        pr_url: prUrl, head_sha: postedHead, state: verdict.state, decision_verdict: verdict, reviewer_outcome: "success",
        review_input_digest: reviewInputDigest(postedHead, publication === "other-body" ? "edited body" : body),
        review_engine_revision: REVIEW_ENGINE_REVISION,
      });
      childFinished = true;
      if (code === 1) onExit?.({ cause: "verdict-failure" });
      if (code === 2) onExit?.({ cause: "verdict-not-posted" });
      return code;
    });
  const run = buildRequiredFixReviewRunner(async () => assert.fail("no in-process reviewer can run after a stale read"),
    () => stale, { gate, readHead: () => {
      if (!childFinished) return headSha;
      if (loseHeadRead) throw new Error("live PR read unavailable");
      return liveHead;
    } });
  return run({
    owner: "acme", repo: "remudero", prUrl, ledgerPath, config, task: { id: "PR-7" }, runId: "fix-PR7-1",
    report: body, reviewInputBody: body, settingsFile: join(root, "settings.json"),
    log: () => {}, say: () => {}, account: (result) => result,
  });
}

test("W1-T17511: fix-lane-stood-down-rung-reviewer-code-freshness-reviewer-code-sha-is-behind-origin-main- clears without a person", async (t) => {
  const result = await requiredReview(t);
  assert.equal(result.verdictWithheld, undefined);
  assert.equal(result.state, "success");
  assert.equal(result.reviewerOutcome, "success");
  assert.equal(result.headSha, headSha);
  assert.deepEqual(result.criteria, success.criteria);
});

test("W1-T17511: fix-lane-stood-down-rung-reviewer-code-freshness-reviewer-code-sha-is-behind-origin-main- leaves other blockers held", async (t) => {
  const failure: ReviewVerdict = {
    ...success, state: "failure",
    criteria: success.criteria.map(criterion => ({ ...criterion, met: false, proof_exec: "executed_fail", reason: "proof failed" })),
  };
  const failed = await requiredReview(t, { verdict: failure, code: 1 });
  assert.equal(failed.state, "failure");
  assert.deepEqual(failed.criteria, failure.criteria);

  for (const options of [
    { publication: "absent" }, { publication: "earlier" }, { publication: "other-head" }, { publication: "other-body" },
    { liveHead: otherHead }, { loseHeadRead: true }, { code: 1, publication: "absent" }, { code: 2 },
  ] as const) {
    const held = await requiredReview(t, options);
    assert.equal(held.state, "pending");
    assert.match(held.verdictWithheld ?? "", /review ran from a fresh tree and exited/);
  }
});
