import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { harnessCommitForShellLessWorker, runFixRung } from "#test/helpers/run-task-test.js";
import { applyOperatorMergeHold } from "#src/lib/operator-merge-hold.js";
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

async function round(t: TestContext, mode: "engaged" | "archived" | "released" | "none" | "other-pr") {
  const rows: Row[] = [];
  const pushes: string[] = [];
  const comments: FixRoundCommentInput[] = [];
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15591-`));
  const worktree = gitRepo({ kind: "w1-t15591-round" }).dir;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const ledgerPath = join(root, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const hold = (action: "engage" | "release", prNumber = 15591) => applyOperatorMergeHold(ledgerPath,
    { scope: "fix", action, prNumber, by: "operator", reason: "hand fix landing", authority: "console-confirmed" });
  if (mode === "released") hold("engage");
  const outcome = await runFixRung({
    taskId: TASK, runId: "DAEMON-15591", task: { id: TASK, title: "the fix lands", files: ["src/fix.ts"] },
    prUrl: "https://github.com/craigoley/remudero/pull/15591", branch: "run-W1-T15591X-1", worktreePath: worktree,
    initialSessionId: "initial-session", mount: MOUNT, settingsFile: join(root, "settings.json"),
    config: { root, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review(PRIOR),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: worktree, reviewerMount: MOUNT },
    deps: {
      spawn: async () => {
        if (mode === "engaged" || mode === "archived") hold("engage");
        if (mode === "archived") {
          renameSync(ledgerPath, join(root, "ledger.2026-12-01T00-00-00-000Z.ndjson"));
          writeFileSync(ledgerPath, "");
        }
        if (mode === "released") hold("release");
        if (mode === "other-pr") hold("engage", 15592);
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
      ledgerPath,
      log: (step, extra) => { rows.push({ ts: new Date().toISOString(), task_id: TASK, step, ...extra }); },
      say: () => {}, account: (result) => result,
      worktreeHasUncommittedChanges: () => true,
      harnessCommitForShellLessWorker: (input) => harnessCommitForShellLessWorker(input,
        { commit: () => ({ committed: true, sha: ROUND, undeclared: [] }), ahead: () => 1 }),
    },
  });
  return { outcome, rows, pushes, comments, steps: (step: string) => rows.filter((r) => r.step === step) };
}

test("W1-T15591: a hold engaged mid-round refuses the push", async (t) => {
  assert.deepEqual((await round(t, "archived")).pushes, [], "a hold whose row has moved to an archive still stands");
  const run = await round(t, "engaged");
  assert.deepEqual(run.pushes, []);
  assert.deepEqual(run.comments, []);
  assert.equal(run.outcome.outcome, "stood_down");
  assert.equal(run.outcome.reason, "per-pr-fix-hold");
  const refused = run.steps("fix.commit_refused");
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.reason, "per-pr-fix-hold");
  assert.equal(refused[0]!.held_by, "operator");
  assert.equal(refused[0]!.hold_reason, "hand fix landing");
  assert.equal(refused[0]!.pr_number, 15591);
  assert.equal(refused[0]!.head_sha, ROUND);
  assert.equal(run.steps("fix.done")[0]?.push_outcome, "refused");
});

test("W1-T15591: a round with no hold at push time pushes as before", async (t) => {
  for (const mode of ["none", "released", "other-pr"] as const) {
    const run = await round(t, mode);
    assert.deepEqual(run.pushes, [ROUND], mode);
    assert.equal(run.comments.length, 1, mode);
    assert.equal(run.steps("fix.commit_refused").length, 0, mode);
    assert.equal(run.steps("fix.done")[0]?.push_outcome, "landed", mode);
  }
});
