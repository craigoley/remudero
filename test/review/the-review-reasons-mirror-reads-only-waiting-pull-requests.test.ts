import assert from "node:assert/strict";
import { test } from "node:test";
import { mirroredReviewsOf, reviewsToMirror } from "#src/lib/review-reasons-mirror.js";

type Row = Record<string, unknown>;
// Synthetic chronology only: no timestamp here is compared with the wall clock or a trailing window.
const at = (n: number): string => new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString();
const posted = (pr: number, n: number, onVerdict: () => void = () => {}): Row => ({
  step: "review.posted", ts: at(n), pr_url: `https://github.com/acme/widgets/pull/${pr}`, head_sha: `head-${pr}`, state: "failure",
  review_attempt_id: `review-${pr}-${n}`,
  get decision_verdict() { onVerdict(); return { criteria: [{ claim: `claim ${n}`, met: false, proof_exec: "", reason: `reason ${n}` }] }; },
});
const mirrored = (pr: number, n: number): Row => ({ step: "review_reasons.mirrored", ts: at(n), review_key: `review-${pr}-${n}` });

test("the mirror renders only the pull requests with a review waiting, with their rounds counted from the first", () => {
  const read: string[] = [];
  const settled = [1, 2, 3].map((n) => posted(41, n, () => read.push(`41-${n}`)));
  const rows = [...settled, ...[1, 2, 3].map((n) => mirrored(41, n)), posted(42, 4), mirrored(42, 4), posted(42, 6), posted(43, 5)];
  const { pending, ofTheirPrs } = reviewsToMirror(rows);
  assert.deepEqual(read, [], "a pull request whose reviews are all mirrored is not rendered");
  assert.deepEqual(pending.map((r) => [r.key, r.round]), [["review-43-5", 1], ["review-42-6", 2]]);
  assert.deepEqual(ofTheirPrs.map((r) => r.key), ["review-42-4", "review-43-5", "review-42-6"], "the head file keeps the earlier review");
  const all = mirroredReviewsOf(rows);
  assert.ok(read.length > 0, "positive control: rendering every review reads the settled ones");
  assert.deepEqual(ofTheirPrs, all.filter((r) => r.prNumber !== 41), "each review is the one a full pass renders");
});

test("a ledger whose reviews are all mirrored has nothing waiting", () => {
  assert.deepEqual(reviewsToMirror([posted(41, 1), mirrored(41, 1)]), { pending: [], ofTheirPrs: [] });
});
