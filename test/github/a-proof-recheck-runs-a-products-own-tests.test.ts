import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeReview, reviewInputDigest, reviewLedgerLegibilityFields, type ReviewVerdict, type WhitelistedProof } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { targetProfiles } from "#src/lib/target-profiles.js";
import { buildSweepEffects } from "#test/helpers/run-task-test.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TASK_ID = "W1-T42";
const JUDGED = "a".repeat(40);
const HEAD = "b".repeat(40);
const CODE = "c".repeat(40);
const BODY = "The row has one square per word";
const PROOF = "unit test: the row has one square per word";
const DIFF = "diff --git a/lib/row.ts b/lib/row.ts\n+the row has one square per word\n";

/** Re-checks a passed pull request of `repo` through the sweep's own path. Only GitHub, the checkouts and the proof run are
 *  replaced; the proof run answers as the host does, so a run outside the repository's suite matches no test. */
async function recheck(t: TestContext, repo: string, suite: { root: string; runner: string }) {
  const ledgerPath = join(ownedFixtureDir(t, "t18322").dir, "ledger.ndjson");
  const prUrl = `https://github.com/craigoley/${repo}/pull/42`;
  const judged = judgeReview([{ claim: BODY, proof: PROOF }],
    { diff: DIFF, report: BODY, target: { owner: "craigoley", repo: "remudero" }, headCheckoutDir: "/head", execProof: () => "pass" });
  const verdict: ReviewVerdict = { ...judged, ownDiffDigest: "sha256:own", mergeBaseSha: "d".repeat(40), reviewContractDigest: "sha256:contract" };
  assert.equal(verdict.state, "success");
  appendLedger(ledgerPath, { run_id: "earlier", task_id: TASK_ID, step: "review.posted", pr_url: prUrl, head_sha: JUDGED, state: "success",
    context: "remudero-review", reviewer_code_sha: CODE, reviewer_outcome: "success", decision_verdict: verdict,
    ...reviewLedgerLegibilityFields(verdict) });
  const ran: WhitelistedProof[] = [];
  const fallbacks: string[] = [];
  await withGhShim([
    { when: `commits/${HEAD}/statuses`, stdout: "[[]]" },
    { when: `commits/${HEAD}/status`, stdout: JSON.stringify({ state: "pending", statuses: [] }) },
    { when: "pulls/42", stdout: JSON.stringify({ state: "open", merged: false, head: { sha: HEAD }, body: BODY }) },
    { when: "pr diff", stdout: DIFF },
  ], async () => {
    const effects = buildSweepEffects({
      owner: "craigoley", repo, localRepoName: "not-scratch", config: { root: join(ledgerPath, "..") } as never, ledgerPath, runId: "SWEEP-1",
      plan: { tasks: [], byId: new Map() } as never,
      log: (_step, fields) => { if (fields?.fallback_reason !== undefined) fallbacks.push(String(fields.fallback_reason)); },
      reviewerCodeFreshnessImpl: () => ({ status: "fresh" as const, codeSha: CODE, originMainSha: CODE, advance: "none" as const }),
      reviewRunner: async () => 0,
      armImpl: () => "armed",
      materializeReviewWorktreeImpl: () => ({ worktreePath: "/head" }),
      buildBaseProofDirImpl: () => ({ baseCheckoutDir: "/base", baseUnreadablePaths: new Set<string>(), baseIsCheckout: true, addedTestFiles: new Set<string>() }),
      reviewReuseExecProofImpl: (proof: WhitelistedProof, cwd: string) => {
        ran.push(proof);
        const inSuite = (proof.runner ?? "node") === suite.runner && proof.args.some((arg) => arg.startsWith(suite.root));
        if (!inSuite) return "no-match";
        return cwd === "/head" ? "pass" : "fail";
      },
      worktreeRemoveImpl: () => {},
    });
    const pr = {
      prNumber: 42, prUrl, taskId: TASK_ID, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
      lastActivityAt: new Date().toISOString(), headSha: HEAD, autoMergeArmed: false, body: BODY, reviewInputDigest: reviewInputDigest(HEAD, BODY),
      currentOwnDiffDigest: "sha256:own", currentMergeBaseSha: "e".repeat(40),
    } as OpenPrView;
    await withLiveWritesAllowed(() => effects.postReview!(pr, { kind: "discriminate-only", judgedHeadSha: JUDGED }));
  });
  const posted = readLedgerLines(ledgerPath).filter((row) => row.step === "review.posted" && row.head_sha === HEAD);
  return { ran, fallbacks, states: posted.map((row) => row.state) };
}

test("W1-T18322 a refreshed product pull request keeps its pass because its proofs run in its own suite", async (t) => {
  const products = targetProfiles().filter((profile) => profile.repo !== "remudero");
  assert.ok(products.some((profile) => profile.suiteRoots.some((root) => root.runner === "vitest")), "the registry holds a Vitest product");
  for (const { repo, suiteRoots } of products) {
    const run = await recheck(t, repo, suiteRoots[0]!);
    assert.deepEqual([run.states, run.fallbacks], [["success"], []], repo);
    assert.ok(run.ran.length > 0, `${repo}: the proof ran`);
  }
});

test("W1-T18322 a refreshed core pull request still runs its proofs with the node test runner", async (t) => {
  const run = await recheck(t, "remudero", { root: "test/", runner: "node" });
  assert.deepEqual([run.states, run.fallbacks], [["success"], []]);
  assert.ok(run.ran[0]?.args.includes("--test"));
});

test("W1-T18322 a repository with no registered suite gets a full review, never a failure", async (t) => {
  const run = await recheck(t, "unregistered-product", { root: "tests/", runner: "vitest" });
  assert.deepEqual([run.states, run.ran], [[], []]);
  assert.match(run.fallbacks.join("; "), /did not produce an observed result/);
});
