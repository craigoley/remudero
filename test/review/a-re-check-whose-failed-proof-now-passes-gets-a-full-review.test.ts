import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeReview, type ReviewVerdict } from "#src/lib/review.js";
import { discriminateReviewReuse, type ReviewReuseDiscriminationResult } from "#src/lib/sweep.js";

const RAN = { claim: "a still player survives longer on easier levels", proof: "grep: survives in src/match.ts" };
const OTHER = { claim: "a match ends within five minutes", proof: "grep: minutes in src/match.ts" };
const CRITERIA = [RAN, OTHER];
const EVIDENCE = {
  diff: "diff --git a/src/match.ts b/src/match.ts\n+survives minutes\n",
  report: "a still player survives longer on easier levels, and a match ends within five minutes",
  headCheckoutDir: "/head",
};
type Outcome = "pass" | "fail";

/** The verdict on the head before main moved: `ran` is what the first criterion's proof did. */
function earlier(ran: Outcome): ReviewVerdict {
  return judgeReview(CRITERIA, {
    ...EVIDENCE,
    execProof: (proof) => (proof.label.includes("survives") ? ran : "pass"),
  });
}

/** The re-check after main moved: `ran` is what the first criterion's proof does now, `other` the second one's. */
function recheck(prior: ReviewVerdict, ran: Outcome, other: Outcome = "pass"): ReviewReuseDiscriminationResult {
  return discriminateReviewReuse({
    ...EVIDENCE,
    target: { owner: "craigoley", repo: "remudero" },
    prior,
    baseCheckoutDir: "/base",
    baseIsCheckout: true,
    execProof: (proof, cwd) => (cwd === "/base" ? "fail" : proof.label.includes("survives") ? ran : other),
  });
}

test("W1-T18699 criterion 1: a re-check hands the head to a full review when the proof that failed before now passes", () => {
  const prior = earlier("fail");
  assert.equal(prior.state, "failure");
  assert.equal(prior.criteria[0]?.proof_exec, "executed_fail");
  assert.deepEqual(recheck(prior, "pass"), {
    ok: false,
    reason: "the proof that failed before now passes for a still player survives longer on easier levels",
    failedProofNowPasses: true,
  });
  // Another proof that fails now changes nothing: the full review judges the whole head.
  assert.equal(recheck(prior, "pass", "fail").ok, false);
});

test("W1-T18699 criterion 3: invariant: a re-check keeps the failure when the proof still fails", () => {
  const result = recheck(earlier("fail"), "fail");
  assert.ok(result.ok);
  assert.equal(result.verdict.state, "failure");
  assert.deepEqual(result.verdict.criteria.map((criterion) => criterion.met), [false, true]);
});

test("W1-T18699 criterion 4: invariant: a re-check keeps a failure that the reviewer's judgement gave, although every proof passes", () => {
  // A proof that passes on main too shows nothing about the change, so the reviewer's word decides its criterion.
  const provesNothing = { ...EVIDENCE, baseCheckoutDir: "/base", baseIsCheckout: true, execProof: () => "pass" as const };
  const prior = judgeReview(CRITERIA, { ...provesNothing, semantic: [false, true] });
  assert.equal(prior.state, "failure");
  assert.equal(prior.criteria[0]?.proof_exec, "executed_stale");
  const result = discriminateReviewReuse({ ...provesNothing, target: { owner: "craigoley", repo: "remudero" }, prior });
  assert.ok(result.ok);
  assert.equal(result.verdict.state, "failure");
  assert.deepEqual(result.verdict.criteria.map((criterion) => criterion.met), [false, true]);
});

test("W1-T18699 criterion 5: invariant: a re-check of a passed review still passes without a full review, and fails when a proof fails now", () => {
  const prior = earlier("pass");
  assert.equal(prior.state, "success");
  const kept = recheck(prior, "pass");
  assert.ok(kept.ok);
  assert.equal(kept.verdict.state, "success");
  const broken = recheck(prior, "fail");
  assert.ok(broken.ok);
  assert.equal(broken.verdict.state, "failure");
});
