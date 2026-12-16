// W1-T16994 — A REPLAYED PASS RETRIES THE ARM ITS FIRST REVIEW COULD NOT TAKE.
//
// Core #22367, 2026-12-15: a review passed and its arm failed for a reason that clears by itself (the security scan had
// not reported). Running `rmd review` again an hour later, with every check green, confirmed the recorded pass and left
// the pull request open, because only the fresh-verdict path reached the arm.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewCommand, runReview, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { ArmOutcome } from "#src/lib/arm-auto-merge.js";
import type { Config } from "#src/lib/config.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type PostStatus = NonNullable<ReviewCommandDeps["postStatus"]>;
type PostResult = Awaited<ReturnType<PostStatus>>;
type Reviewed = Awaited<ReturnType<typeof runReview>>;
const PR = "https://github.com/acme/remudero/pull/1";
const host = (head: string) => ({
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start", acceptedReviewAttemptId: () => undefined, liveWorkerRunIds: new Set<string>(),
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", realDeps: () => ({ reviewWorktree: { fetch: () => {} } }),
  readHeadShaRest: () => head, reviewWorkerLockId: (runId: string) => runId, reviewerClockBoundMs: (bound?: number) => bound!,
  reviewPostedDescription: (verdict: ReviewVerdict) => verdict.summary,
} as unknown as ReviewCommandHost);

for (const [outcome, second] of [["confirmed", { posted: false, replayed: true }], ["restored", { posted: true }]] as const) {
  test(`W1-T16994 criterion 1: re-running a passed review whose arm failed arms it once more, with no second judge (${outcome})`, async (t) => {
    const repo = gitRepo({ scope: t, kind: "replayed-pass-arm" });
    const root = repo.dir;
    writeFileSync(join(root, "changed.ts"), "export const changed = true;\n");
    repo.git("add", "changed.ts");
    repo.git("commit", "-qm", "changed");
    const head = repo.git("rev-parse", "HEAD");
    const view = { number: 1, state: "open", merged_at: null, html_url: PR, head: { ref: "topic", sha: head },
      body: "## Acceptance\n- changed exists | grep: changed in changed.ts\n" };
    const arms: ArmOutcome[] = [];
    const arm = (): ArmOutcome => { arms.push(arms.length === 0 ? "arm-error-ignored" : "armed"); return arms.at(-1)!; };
    const reviews: Reviewed[] = [];
    let judges = 0;
    const review = () => reviewCommand(host(head), "1", ["--repo", "acme/remudero"], {
      resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }), fetchView: () => view, fetchHead: () => {},
      loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/unused" }) as Config,
      executionMode: "deterministic", materialize: () => ({ worktreePath: root }), withMaterialized: async (_path, _repo, run) => run(),
      buildBaseProof: () => ({ baseCheckoutDir: undefined, baseUnreadablePaths: new Set(), baseIsCheckout: false, addedTestFiles: new Set() }),
      postReviewPending: async () => ({ posted: true }), readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: head, originMainSha: head, advance: "none" }),
      postStatus: async () => second as PostResult, arm,
      runReview: async (args) => {
        reviews.push(await runReview(host(head), { ...args, headCheckoutDir: root, readReviewReuseFacts: () => undefined, spawnReviewer: true,
          requireSemanticReview: false, reviewerMount: { model: "sonnet", effort: "high", maxTurns: 10, contextBudget: 120_000 },
          reviewerClockBoundMs: 120_000, disarm: () => "not-armed", arm,
          reviewerSpawnWorker: async () => {
            judges++;
            return { sessionId: "judge", costUsd: 0, numTurns: 1, text: "REVIEW_VERDICT 1: PASS (the changed file proves the claim)",
              blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, exit: { kind: "exit", code: 0 },
              permissionDenials: [], childEnvKeys: [], model: "sonnet", provider: "codex", servedModel: "fixture", effort: "high",
              tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
          } }));
        return reviews.at(-1)!;
      },
    });
    const diff = "diff --git a/changed.ts b/changed.ts\n+++ b/changed.ts\n@@ -0,0 +1 @@\n+export const changed = true;\n";
    await withGhShim([{ when: "pulls/1/reviews", stdout: "[]" }, { when: "pulls/1", stdout: JSON.stringify(view) },
      { when: "pr diff", stdout: diff }, { when: "pr view", stdout: '{"state":"OPEN"}' }, { when: "/status", stdout: '{"statuses":[]}' },
      { when: "api ", stdout: "{}" }], async (gh) => {
      assert.equal(await review(), 0);
      assert.equal(reviews[0]?.decisionDisposition, "computed");
      assert.deepEqual(arms, ["arm-error-ignored"], "the first review's own arm failed for a retryable reason");
      const judged = judges;
      assert.ok(judged > 0, "the first review asked a judge");
      const status = { context: "remudero-review", state: "success", id: 2 };
      gh.addRoute({ when: `commits/${head}/status`, stdout: JSON.stringify({ statuses: [status] }) });
      gh.addRoute({ when: `commits/${head}/statuses?per_page=100`, stdout: JSON.stringify([status]) });

      assert.equal(await review(), 0);
      assert.equal(reviews[1]?.decisionDisposition, "replayed", "the second run replays the recorded decision");
      assert.equal(judges, judged, "and asks no second judge");
      assert.deepEqual(arms, ["arm-error-ignored", "armed"], "the replayed pass tries the arm once more");
    });
    const rows = readLedgerLines(join(root, "state", "ledger.ndjson"));
    assert.equal(rows.findLast((row) => row.step === "review.posted")?.[outcome === "confirmed" ? "status_confirmed" : "status_recovered"], true);
  });
}

const HEAD = "d".repeat(40);
const PASS: Reviewed = {
  state: "success", criteria: [{ claim: "it works", proof: "grep: x in a.ts", met: true, reason: "executed", proof_exec: "executed_pass" }],
  testTheater: false, summary: "fixture verdict", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: HEAD,
  reviewerOutcome: "success", decisionDisposition: "replayed", reviewDecisionDigest: "b".repeat(64),
};

/** One replay of `verdict` whose publication answers `post`; returns its arm attempts, exit code and rows. */
async function replay(t: TestContext, verdict: Partial<Reviewed>, post: PostStatus, deps: Partial<ReviewCommandDeps> = {}) {
  const { dir: root } = ownedFixtureDir(t, "t16994-replay");
  const arms: string[] = [];
  const code = await withGhShim([], () => reviewCommand(host(HEAD), "1", [], {
    resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }), loadConfig: () => ({ root }) as Config, fetchHead: () => {},
    fetchView: () => ({ number: 1, html_url: PR, body: "it works", head: { sha: HEAD, ref: "topic" } }),
    postReviewPending: async () => ({ posted: false }), disarm: () => "not-armed",
    materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
    arm: (prUrl) => { arms.push(prUrl); return "armed"; }, runReview: async () => ({ ...PASS, ...verdict }), postStatus: post, ...deps,
  }));
  return { arms, code, rows: readLedgerLines(join(root, "state", "ledger.ndjson")) };
}
const answer = (result: Partial<PostResult>): PostStatus => async () => result as PostResult;

test("W1-T16994 criterion 2: no refused, withheld, disputed, capped or shadow replay attempts an arm", async (t) => {
  const posted = answer({ posted: true });
  assert.deepEqual((await replay(t, {}, posted)).arms, [PR], "control: the same replay of a clean pass does arm");

  assert.deepEqual((await replay(t, { state: "failure" }, posted)).arms, [], "a failed verdict");
  assert.deepEqual((await replay(t, { state: "pending" }, posted)).arms, [], "a pending verdict");
  assert.deepEqual((await replay(t, { capped: true }, posted)).arms, [], "a capped pass nobody released");
  assert.deepEqual((await replay(t, { verdictWithheld: "a guard withheld it" }, posted)).arms, [], "a verdict withheld before publication");
  for (const refused of [{ posted: false, reason: "wrong publisher" }, { posted: false, claimLost: "review-PR1-2" },
    { posted: false, semanticHold: "no semantic judgement", reason: "held" }, { posted: false, cappedHold: "uncertified pass held" },
    { posted: true, effectiveState: "failure", effectiveVerdict: { ...PASS, state: "failure" } }] as Partial<PostResult>[]) {
    const run = await replay(t, {}, answer(refused));
    assert.deepEqual(run.arms, [], `publication answered ${JSON.stringify(refused).slice(0, 60)}`);
    assert.notEqual(run.code, 0);
  }

  // A standing FAIL that names no readable criterion is one no PASS can answer.
  const standingFailure = { headSha: HEAD, runId: "review-PR1-1", unmet: [] };
  let disputed = false;
  const run = await replay(t, {}, async (args) => {
    if (disputed) return { posted: true } as PostResult;
    disputed = true;
    await args.readReviewStatusHistory!("acme", "remudero", PR, HEAD);
    return { posted: false, effectiveState: "pending" } as PostResult;
  }, { readReviewStatusHistory: async () => ({ kind: "readable", failures: [], standingFailure }) as never });
  assert.deepEqual(run.arms, [], "a pass another run's standing failure disputes");
  assert.ok(run.rows.some((row) => row.outcome === "disputed_pass_held"), "the dispute path ran");

  const shadow = await replay(t, {}, posted, { repoMode: "shadow" });
  assert.deepEqual(shadow.arms, [], "a shadow instance");
  assert.ok(shadow.rows.some((row) => row.step === "automerge.shadow_refused"), "reaches the gate and is refused there");
});
