import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { AcceptanceCriterion, Task } from "#src/lib/plan.js";
import { judgeReview, priorReviewVerdictFromLedger, reviewContractDigest, reviewInputDigest, reviewLedgerLegibilityFields,
  type ReviewVerdict } from "#src/lib/review.js";
import { readReviewEvidenceRecord, renderReviewEvidenceRecord, verdictToCarryOver } from "#src/lib/review-evidence-record.js";
import { readLedgerLines } from "#src/lib/status.js";
import { reviewReuseVerdict } from "#src/lib/sweep.js";
import { buildSweepEffects } from "#test/helpers/run-task-test.js";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";
import { withGhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW_MS = Date.now();
const at = (minutesAgo: number): string => new Date(NOW_MS - minutesAgo * 60_000).toISOString();
const PR = "https://github.com/acme/scratch/pull/42";
const TASK_ID = "W1-T42";
const JUDGED = "a".repeat(40);
const REFRESHED = "b".repeat(40);
const CODE = "c".repeat(40);
const OLD_BASE = "d".repeat(40);
const NEW_BASE = "e".repeat(40);
const OWN_DIFF = `sha256:${"1".repeat(64)}`;
const PROOF = "grep: the change works in src/change.ts";
const ACCEPTANCE: AcceptanceCriterion[] = [{ claim: "The change works", proof: PROOF }];
const DIFF = "diff --git a/src/change.ts b/src/change.ts\n+the change works\n";
const task = (acceptance = ACCEPTANCE): Task =>
  ({ id: TASK_ID, acceptance, files: ["src/change.ts"], risk: "low", design: "Make it work." }) as unknown as Task;
const contractOf = (t: Task): string =>
  reviewContractDigest({ taskId: t.id, acceptance: t.acceptance!, declaredFiles: t.files, risk: t.risk, budgetUsd: t.budget_usd, design: t.design });
const FACTS = { own_diff_digest: OWN_DIFF, merge_base_sha: OLD_BASE, review_contract_digest: contractOf(task()), reviewer_outcome: "success" };

/** The row a hand review writes on its own machine, and posts to GitHub from. */
function judgedRow() {
  const judged = judgeReview(ACCEPTANCE, { diff: DIFF, report: "The change works", headCheckoutDir: "/head", execProof: () => "pass" });
  const verdict: ReviewVerdict = { ...judged, ownDiffDigest: OWN_DIFF, mergeBaseSha: OLD_BASE, reviewContractDigest: contractOf(task()) };
  assert.equal(verdict.state, "success");
  return { pr_url: PR, head_sha: JUDGED, review_input_digest: reviewInputDigest(JUDGED, "The change works"), state: verdict.state,
    reviewer_code_sha: CODE, reviewer_outcome: "success", decision_verdict: verdict, unmet_criteria: [], reasons: [],
    ...reviewLedgerLegibilityFields(verdict) };
}
/** The same record as a review that predates W1-T17984 posted it. */
function olderRow() {
  const { own_diff_digest: _d, merge_base_sha: _m, review_contract_digest: _c, reviewer_outcome: _o, ...older } = judgedRow();
  return older;
}
const evidenceIn = (body: string): Record<string, unknown> =>
  (JSON.parse(body.slice(body.indexOf("\n") + 1, body.lastIndexOf("\n"))) as { evidence: Record<string, unknown> }).evidence;

const routes = (body: string): GhShimRoute[] => [
  { when: "issues/42/comments", stdout: JSON.stringify([[{ id: 7, body, user: { login: "operator-person", type: "User" }, created_at: at(5), updated_at: at(5) }]]) },
  { when: "/permission", stdout: JSON.stringify({ permission: "admin" }) },
  { when: "api graphql", stdout: JSON.stringify({ data: { repository: { nameWithOwner: "acme/scratch", object: { oid: JUDGED, status: { context: {
    context: "remudero-review", state: "SUCCESS", createdAt: at(6), description: `Verdict [review code ${CODE}]`,
    creator: { login: "operator-person", __typename: "User" } } } } } } }) },
  { when: "/statuses?", stdout: "[[]]" },
  { when: "pulls/42", stdout: JSON.stringify({ state: "open", merged: false }) },
  { when: "pr diff", stdout: DIFF },
];

/** Adopts `body` from GitHub through a real light pass and returns the ledger it was written to. */
async function adopt(t: TestContext, body: string) {
  const root = ownedFixtureDir(t, "t17984").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const reviewed: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "light-test", now: () => NOW_MS, readReviewEvidenceRecord,
    postReview: (pr) => { reviewed.push(pr.prNumber); }, arm: () => "armed", close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
  };
  const pull: OpenPrView = {
    prNumber: 42, prUrl: PR, taskId: TASK_ID, headSha: JUDGED, reviewInputDigest: judgedRow().review_input_digest, reviewState: "success",
    checksState: "green", mergeState: "clean", priorReviewAttemptsForInput: 0, unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: at(5),
  };
  await withGhShim(routes(body), () => runSweepLightPass([pull], deps, DEFAULT_SWEEP_POLICY));
  assert.deepEqual(reviewed, [], "the posted pass counts, so nothing is reviewed again");
  const [row] = readLedgerLines(ledgerPath).filter((line) => line.step === "review.posted");
  assert.equal(row?.review_source, "github-comment");
  return { root, ledgerPath, row: row! };
}

/** What the sweep decides for the refreshed head: the same own diff and contract on a newer merge base. */
function modeAfterMainMoved(ledgerPath: string) {
  const prior = priorReviewVerdictFromLedger(readLedgerLines(ledgerPath), TASK_ID, PR);
  return reviewReuseVerdict({ reviewedOwnDiffDigest: prior?.ownDiffDigest, currentOwnDiffDigest: OWN_DIFF,
    reviewedMergeBaseSha: prior?.mergeBaseSha, currentMergeBaseSha: NEW_BASE, reviewedHeadSha: prior?.headSha,
    reviewedContractDigest: prior?.reviewContractDigest, currentContractDigest: contractOf(task()) });
}

/** Runs the sweep's real carry-over for the refreshed head, with only the checkouts and the proof run replaced. */
async function carryOver(ledger: { root: string; ledgerPath: string }, plan: Task | undefined, kind: "discriminate-only" | "reuse" = "discriminate-only") {
  const proofs: string[] = [];
  const fallbacks: string[] = [];
  let fullReviews = 0;
  const effects = buildSweepEffects({
    owner: "acme", repo: "scratch", localRepoName: "not-scratch", config: { root: ledger.root } as never,
    ledgerPath: ledger.ledgerPath, runId: "carry-over",
    plan: { tasks: [], byId: new Map(plan === undefined ? [] : [[TASK_ID, plan]]) } as never,
    log: (_step, fields) => { if (fields?.fallback_reason !== undefined) fallbacks.push(String(fields.fallback_reason)); },
    reviewerCodeFreshnessImpl: () => ({ status: "fresh" as const, codeSha: CODE, originMainSha: CODE, advance: "none" as const }),
    reviewRunner: async () => { fullReviews++; return 0; },
    armImpl: () => "armed",
    materializeReviewWorktreeImpl: () => ({ worktreePath: "/head" }),
    buildBaseProofDirImpl: () => ({ baseCheckoutDir: "/base", baseUnreadablePaths: new Set<string>(), baseIsCheckout: true, addedTestFiles: new Set<string>() }),
    reviewReuseExecProofImpl: (proof, cwd) => { proofs.push(`${cwd} ${JSON.stringify(proof)}`); return cwd === "/head" ? "pass" : "fail"; },
    worktreeRemoveImpl: () => {},
  });
  const pr = {
    prNumber: 42, prUrl: PR, taskId: TASK_ID, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: at(1), headSha: REFRESHED, autoMergeArmed: false, body: "The change works",
    currentOwnDiffDigest: OWN_DIFF, currentMergeBaseSha: NEW_BASE,
  } as OpenPrView;
  await withGhShim(routes(""), () => withLiveWritesAllowed(() => effects.postReview!(pr, { kind, judgedHeadSha: JUDGED })));
  const posted = readLedgerLines(ledger.ledgerPath).filter((line) => line.step === "review.posted" && line.head_sha === REFRESHED);
  return { proofs, fallbacks, fullReviews, posted };
}

test("W1-T17984: a posted record carries the facts the carry-over compares, and adopting it keeps them", async (t) => {
  const { row, ledgerPath } = await adopt(t, renderReviewEvidenceRecord(judgedRow(), "ops"));
  const { own_diff_digest, merge_base_sha, review_contract_digest, reviewer_outcome } = row;
  assert.deepEqual({ own_diff_digest, merge_base_sha, review_contract_digest, reviewer_outcome }, FACTS);
  assert.deepEqual(modeAfterMainMoved(ledgerPath), { kind: "discriminate-only", judgedHeadSha: JUDGED });
});

test("W1-T17984: an adopted pass is carried over by a proof re-run, with no full review", async (t) => {
  for (const catalog of ["ops", "public"] as const) {
    const run = await carryOver(await adopt(t, renderReviewEvidenceRecord(judgedRow(), catalog)), task());
    assert.deepEqual([run.fullReviews, run.fallbacks], [0, []], catalog);
    assert.equal(run.proofs.length, 2, `${catalog}: the proof ran at the head and at the merge base`);
    assert.deepEqual(run.posted.map((row) => [row.state, row.effective_review_mode, row.own_diff_digest, row.merge_base_sha, row.review_contract_digest]),
      [["success", "proof-only-discrimination", OWN_DIFF, NEW_BASE, FACTS.review_contract_digest]], catalog);
  }
  const reused = await carryOver(await adopt(t, renderReviewEvidenceRecord(judgedRow(), "ops")), task(), "reuse");
  assert.deepEqual([reused.fullReviews, reused.posted.map((row) => [row.state, row.effective_review_mode])], [0, [["success", "verdict-reuse"]]],
    "main could not reach the pull request, so the pass is re-posted as it stood");
});

test("W1-T17984: an older record without the facts is adopted, and a refreshed head gets a full review", async (t) => {
  const older = await adopt(t, renderReviewEvidenceRecord(olderRow(), "ops"));
  assert.equal(older.row.state, "success");
  assert.deepEqual(modeAfterMainMoved(older.ledgerPath), { kind: "full-review" });
  for (const kind of ["discriminate-only", "reuse"] as const) {
    const run = await carryOver(older, task(), kind);
    assert.deepEqual([run.fullReviews, run.fallbacks, run.posted], [1, ["adopted-record-without-carry-over-facts"], []], kind);
  }
  for (const odd of [{ merge_base_sha: "main" }, { reviewer_outcome: "timeout" }, { own_diff_digest: undefined }]) {
    const evidence = evidenceIn(renderReviewEvidenceRecord({ ...judgedRow(), ...odd }));
    assert.deepEqual(Object.keys(FACTS).filter((key) => key in evidence), [], "facts that are not all usable are left out");
    assert.equal(evidence.state, "success");
  }
});

test("W1-T17984: a changed or unreadable contract is never used to fill in a proof", async (t) => {
  const changed = { claim: "The change works", proof: "grep: something else in src/change.ts" };
  for (const [name, plan] of Object.entries({
    "a changed proof": task([changed]),
    "another claim": task([{ claim: "Another claim", proof: PROOF }]),
    "one more criterion": task([...ACCEPTANCE, changed]),
  })) {
    const run = await carryOver(await adopt(t, renderReviewEvidenceRecord(judgedRow(), "ops")), plan);
    assert.deepEqual([run.fullReviews, run.fallbacks, run.proofs], [1, ["adopted-record-contract-changed"], []], name);
  }
  const unread = await carryOver(await adopt(t, renderReviewEvidenceRecord(judgedRow(), "ops")), undefined);
  assert.deepEqual([unread.fullReviews, unread.fallbacks, unread.proofs], [1, ["adopted-record-contract-unreadable"], []]);
  const { row } = await adopt(t, renderReviewEvidenceRecord(judgedRow(), "ops"));
  const failed = await verdictToCarryOver(row, async () => { throw new Error("catalog offline"); });
  assert.deepEqual(failed, { verdict: undefined, refusal: "adopted-record-contract-unreadable: catalog offline" });
  // The digest is what refuses: the same claims under another contract still do not fill in a proof.
  const sameClaims = await verdictToCarryOver(row, async () => ({ digest: `contract-v1:${"0".repeat(64)}`, criteria: ACCEPTANCE }));
  assert.equal(sameClaims.refusal, "adopted-record-contract-changed");
});

test("W1-T17984: a private task's record still publishes no proof text", () => {
  const evidence = evidenceIn(renderReviewEvidenceRecord(judgedRow(), "ops"));
  assert.doesNotMatch(JSON.stringify(evidence), /grep:|src\/change\.ts|Make it work/);
  assert.deepEqual(Object.fromEntries(Object.keys(FACTS).map((key) => [key, evidence[key]])), FACTS, "the new fields are digests, a commit and one word");
});
