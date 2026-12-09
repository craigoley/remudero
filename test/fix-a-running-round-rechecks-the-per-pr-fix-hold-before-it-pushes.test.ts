/**
 * W1-T15591 — a fix round already running when a per-PR fix hold is engaged pushes nothing. These tests drive the
 * real runFixRung with a hold row written to the ledger while the worker runs.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { harnessCommitForShellLessWorker, runFixRung } from "#test/helpers/run-task-test.js";
import type { FixRoundCommentInput } from "#src/lib/fix-round-comment.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { Config } from "#src/lib/config.js";
import type { Mount } from "#src/lib/mounts.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "W1-T15591X";
const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
const PRIOR = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const ROUND = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
type Row = Record<string, unknown> & { step: string };

function worker(text: string): WorkerResult {
  return {
    sessionId: "fix-session", costUsd: 1, numTurns: 2, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
    tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    qualitySuspect: false, provider: "claude",
  } as WorkerResult;
}

function review(headSha: string): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { state: "failure", headSha, reviewerOutcome: "failure", testTheater: false, summary: "blocked",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the fix lands", proof: "unit test: the fix lands", met: false, reason: "still blocked", proof_exec: "not_executable" }] };
}

/** One real fix round whose worker reports FIXED. `holdMode` writes a hold row while it runs. */
async function round(holdMode: "engaged" | "released" | undefined) {
  const rows: Row[] = [];
  const pushes: string[] = [];
  const comments: FixRoundCommentInput[] = [];
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15591-`));
  const worktree = gitRepo({ kind: "w1-t15591-round" }).dir;
  const outcome = await runFixRung({
    taskId: TASK, runId: "DAEMON-15591", task: { id: TASK, title: "the fix lands", files: ["src/fix.ts"] },
    prUrl: "https://github.com/craigoley/remudero/pull/15591", branch: "run-W1-T15591X-1", worktreePath: worktree,
    initialSessionId: "initial-session", mount: MOUNT, settingsFile: join(root, "settings.json"),
    config: { root, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review(PRIOR),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: worktree, reviewerMount: MOUNT },
    deps: {
      spawn: async () => {
        const hold = (step: string) => ({ ts: new Date().toISOString(), step, pr_number: 15591, by: "craig", reason: "pausing this PR",
          authority: "interactive-cli" });
        if (holdMode) rows.push(hold("fix.hold_engaged"));
        if (holdMode === "released") rows.push(hold("fix.hold_released"));
        return worker("REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(ci): repair the red");
      },
      readLiveState: async () => ({ ok: true as const, state: "OPEN" as const }),
      waitForCiGreen: async () => "green" as const,
      runReview: async () => review(PRIOR),
      fetchPrBody: async () => "REPORT",
      push: (_wt: string, _branch: string, sha?: string) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => (pushes.length > 0 ? ROUND : PRIOR),
      upsertFixRoundComment: async (input: FixRoundCommentInput) => { comments.push(input); return { action: "created" as const, commentId: 1 }; },
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(root, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => { rows.push({ ts: new Date().toISOString(), task_id: TASK, step, ...extra }); },
      say: () => {}, account: (result) => result,
      worktreeHasUncommittedChanges: () => true,
      harnessCommitForShellLessWorker: (input) => harnessCommitForShellLessWorker(input,
        { commit: () => ({ committed: true, sha: ROUND, undeclared: [] }), ahead: () => 1 }),
    },
  });
  return { outcome, rows, pushes, comments, steps: (step: string) => rows.filter((r) => r.step === step) };
}

test("W1-T15591: a hold engaged mid-round refuses the push", async () => {
  const run = await round("engaged");
  assert.deepEqual(run.pushes, [], "nothing is pushed while the hold stands");
  assert.deepEqual(run.comments, [], "no round comment is written");
  const refused = run.steps("fix.commit_refused").filter((r) => r.reason === "per-pr-fix-hold");
  assert.equal(refused.length, 1, JSON.stringify(run.rows.map((r) => [r.step, r.reason])));
  assert.match(String(refused[0]!.detail), /fix hold on #15591/);
  assert.equal(run.outcome.outcome, "stood_down");
});

test("W1-T15591: a round with no hold at push time pushes as before", async () => {
  for (const mode of [undefined, "released"] as const) {
    const run = await round(mode);
    assert.deepEqual(run.pushes, [ROUND], String(mode));
    assert.equal(run.comments.length, 1);
    assert.equal(run.steps("fix.commit_refused").filter((r) => r.reason === "per-pr-fix-hold").length, 0);
    assert.equal(run.steps("fix.done")[0]?.push_outcome, "landed");
  }
});
