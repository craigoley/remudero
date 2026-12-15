import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import type { postReviewStatusGuarded } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T16918 — the console #2868 shape: a review run posted its pending claim, its reviewer ran past the duration tail,
// and the run withheld its semantic verdict (review.semantic_incomplete). Nothing replaced the claim, so the head read
// "review in progress" for 31 hours while no review ran.
const PR_NUMBER = 2868;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const TAIL = "required-semantic-reviewer-duration-tail";

/** A review command host whose unreached dependencies refuse loudly. */
const host = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined, reviewWorktreeAsync: { fetch: () => {} },
  materializeReviewWorktree: () => { throw new Error("forbidden real materialization"); },
  realDeps: () => { throw new Error("forbidden default worker graph"); },
  reviewPostedDescription: () => "fixture",
  liveWorkerRunIds: new Set<string>(), reviewWorkerLockId: (id: string) => `fixture-${id}`,
} as unknown as ReviewCommandHost;

type Posted = { state: string; description?: string; runId: string };
type Run = { posted: Posted[]; refused: string[] };

/** One review command run whose reviewer logs review.semantic_incomplete `noted` and returns a result withheld `withheld`.
 *  The status poster honours the run's claimLost guard the way the guarded poster does. */
async function reviewRun(t: TestContext, opts: { noted: string; withheld: string; claimPosted?: boolean; takenOver?: boolean }): Promise<Run> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t16918-review-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const run: Run = { posted: [], refused: [] };
  const deps: ReviewCommandDeps = {
    fetchView: () => ({ headRefOid: head, headRefName: "codex/t16918-withheld", number: PR_NUMBER, url: PR_URL,
      body: "## Acceptance\n- it works | grep: review in src/lib/review.ts\n" }),
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    postReviewPending: (async () => ({ posted: opts.claimPosted ?? true })) as never,
    materialize: (() => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } })) as never,
    runReview: (async (args: { log: (step: string, extra?: Record<string, unknown>) => void; ledgerPath: string; runId: string }) => {
      // Another run took this run's claim over while its reviewer ran (the W1-T15030 takeover row).
      if (opts.takenOver) appendFileSync(args.ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(),
        step: "review.pending_posted", run_id: "review-PR2868-other", took_over_run_id: args.runId, head_sha: head, pr_url: PR_URL })}\n`);
      args.log("review.semantic_incomplete", { reason: opts.noted, head_sha: head, pr_url: PR_URL, reviewer_outcome: "success" });
      return { state: "failure", criteria: [], cannotEvaluate: true, testTheater: false, summary: opts.withheld, floorDegraded: true,
        capped: true, keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "success", verdictWithheld: opts.withheld };
    }) as never,
    postStatus: (async (post: Parameters<typeof postReviewStatusGuarded>[0]) => {
      const taker = await post.claimLost?.();
      if (taker !== undefined) { run.refused.push(taker); return { posted: false, claimLost: taker }; }
      run.posted.push({ state: post.state, description: post.description, runId: post.runId });
      return { posted: true };
    }) as never,
  };
  const code = await reviewCommand(host, "codex/t16918-withheld", ["--repo", "craigoley/remudero"], deps);
  assert.equal(code, 2, "a withheld verdict exits 2");
  return run;
}

test("W1-T16918 criterion 1: a run that withheld its semantic verdict replaces its own claim with the truth", async (t) => {
  for (const reason of [TAIL, "required-semantic-error_max_turns"]) {
    const { posted } = await reviewRun(t, { noted: reason, withheld: reason });
    assert.equal(posted.length, 1, `${reason}: one status post: ${JSON.stringify(posted)}`);
    assert.equal(posted[0]!.state, "pending");
    assert.equal(posted[0]!.description,
      `pending (owned by run ${posted[0]!.runId}) — no review running: the verdict was withheld (${reason}); re-review due`);
    assert.doesNotMatch(String(posted[0]!.description), /review in progress/);
  }
  // Controls: a run that holds no claim replaces nothing, and a run withheld for another reason after a noted
  // semantic gap (a tail stop whose verdict went on, then lost its claim) is not a semantic withhold.
  assert.deepEqual((await reviewRun(t, { noted: TAIL, withheld: TAIL, claimPosted: false })).posted, []);
  assert.deepEqual((await reviewRun(t, { noted: TAIL, withheld: "claim_lost" })).posted, []);
  assert.deepEqual((await reviewRun(t, { noted: TAIL, withheld: "token_unrenewable" })).posted, []);
});

test("W1-T16918 criterion 2: a withheld run posts no verdict, and a run another run took over replaces nothing", async (t) => {
  const runs = [await reviewRun(t, { noted: TAIL, withheld: TAIL }),
    await reviewRun(t, { noted: "required-semantic-error_max_turns", withheld: "required-semantic-error_max_turns" })];
  for (const { posted } of runs) {
    assert.ok(posted.length > 0, "fixture assumption: the withheld run posted its replacement");
    assert.deepEqual(posted.map((p) => p.state), posted.map(() => "pending"), "never success or failure");
  }
  const taken = await reviewRun(t, { noted: TAIL, withheld: TAIL, takenOver: true });
  assert.deepEqual(taken.refused, ["review-PR2868-other"], "the replacement asks the W1-T15030 claim guard, which names the taker");
  assert.deepEqual(taken.posted, [], "a run another run took over replaces nothing");
});
