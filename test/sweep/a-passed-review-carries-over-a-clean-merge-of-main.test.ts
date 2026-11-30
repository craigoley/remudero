/**
 * W1-T15392 — operator ruling 2026-11-30 (the stuck-PR plan's WP5 card): a clean merge of main that leaves the PR's own
 * diff unchanged keeps the passed semantic verdict, and every proof and CI still re-run on the new head. Before it, the
 * 2026-10-13 ruling sent any reached judged path to a full 30 to 90 minute review even with a byte-identical own diff.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  mainDeltaReachingReview, reviewDispatchModeFor, reviewModeAfterReach, reviewReuseVerdict, type OpenPrView,
  type ReviewReuseInputs, type ReviewReuseReach,
} from "#src/lib/sweep.js";

const JUDGED_HEAD = "a".repeat(40);
const inputs = (over: Partial<ReviewReuseInputs> = {}): ReviewReuseInputs => ({
  reviewedOwnDiffDigest: "own-diff:1",
  currentOwnDiffDigest: "own-diff:1",
  reviewedContractDigest: "contract:1",
  currentContractDigest: "contract:1",
  reviewedMergeBaseSha: "b".repeat(40),
  currentMergeBaseSha: "c".repeat(40),
  reviewedHeadSha: JUDGED_HEAD,
  ...over,
});
const reach = (mainChangedFiles: string[], over: Partial<ReviewReuseReach> = {}): ReviewReuseReach => ({
  mainChangedFiles,
  prFiles: ["src/lib/feature.ts", "test/feature.test.ts"],
  proofTargetPaths: ["src/lib/target.ts"],
  proofTestFiles: ["test/feature.test.ts"],
  closure: new Map([["test/feature.test.ts", new Set(["test/feature.test.ts", "src/lib/feature.ts", "src/lib/helper.ts"])]]),
  ...over,
});

test("W1-T15392 criterion 1: a judged path main reached keeps the passed verdict and re-runs its proofs", () => {
  const mode = reviewReuseVerdict(inputs());
  assert.deepEqual(mode, { kind: "discriminate-only", judgedHeadSha: JUDGED_HEAD }, "a moved merge base with the own diff unchanged");
  // Each way main can reach what the review judged: a PR file, a proof target path, a proof test's import closure.
  for (const path of ["src/lib/feature.ts", "src/lib/target.ts", "src/lib/helper.ts"]) {
    const decided = reviewModeAfterReach(mode, mainDeltaReachingReview(reach([path, "docs/unrelated.md"])));
    assert.deepEqual(decided.mode, mode, `${path}: the prior verdict stands and every proof re-runs, no full review`);
    assert.match(decided.reason, new RegExp(`main changed 1 path\\(s\\) the review judged \\(${path.replaceAll(".", "\\.")}\\)`));
    assert.match(decided.reason, /verdict is kept and every proof re-runs/);
  }
  // A green refreshed head dispatches that same discrimination mode, never a plain reuse that would skip the proofs.
  const pr = { ...inputs(), checksState: "green", reviewOrphanedByPush: true } as unknown as OpenPrView;
  assert.deepEqual(reviewDispatchModeFor(pr, "discriminate-only"), mode);
});

test("W1-T15392 criterion 2: an own-diff change still gets a full review", () => {
  assert.deepEqual(reviewReuseVerdict(inputs({ currentOwnDiffDigest: "own-diff:2" })), { kind: "full-review" });
  assert.deepEqual(reviewReuseVerdict(inputs({ currentContractDigest: "contract:2" })), { kind: "full-review" });
  for (const key of Object.keys(inputs()) as (keyof ReviewReuseInputs)[]) {
    assert.deepEqual(reviewReuseVerdict(inputs({ [key]: undefined })), { kind: "full-review" }, `unreadable ${key}`);
  }
  const mode = { kind: "discriminate-only" as const, judgedHeadSha: JUDGED_HEAD };
  assert.deepEqual(reviewModeAfterReach(mode, undefined).mode, mode, "an unread reach never upgrades to reuse");
  assert.deepEqual(reviewModeAfterReach(mode, mainDeltaReachingReview(reach(["docs/x.md"], { closure: undefined }))).mode, mode,
    "an incomplete reach never upgrades to reuse");
  assert.deepEqual(reviewModeAfterReach({ kind: "full-review" }, mainDeltaReachingReview(reach(["src/lib/feature.ts"]))).mode,
    { kind: "full-review" }, "a full review stays a full review");
});
