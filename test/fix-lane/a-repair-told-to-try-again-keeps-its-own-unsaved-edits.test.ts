import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { captureWorktreeSnapshotViaGit, runFixRung } from "#test/helpers/run-task-test.js";

/**
 * W1-T20496 — A REPAIR THAT IS TOLD TO TRY ONCE MORE GOES ON WITH ITS OWN UNSAVED EDITS. Two retries go on without a strike:
 * a request that names a test selector, and a request for an instrument that the round never edited. The check for local
 * content from before the first worker turn then ran again, took the worker's own edits for somebody else's, and stood the
 * repair down until a new commit arrived.
 */

const TASK = "W1-T20496";
const SOURCE = "src/repair.ts";
const INSTRUMENT = "scripts/console-parity-ratchet.mjs";
const SELECTOR = "test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts#review.promise_source_retry";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const FIXED = "FIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(repair): answer three";

/** One rung over a clean worktree. Each turn writes its edit, then answers; `before` runs between the birth snapshot and the rung. */
async function repair(t: TestContext, turns: ReadonlyArray<{ edit: string; text: string }>, before: (path: string) => void = () => {}) {
  const repo = gitRepo({ scope: t, kind: "retry-keeps-edits" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  for (const path of [SOURCE, INSTRUMENT]) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), "export const answer = 1;\n");
  }
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo.dir, SOURCE), "export const answer = 2;\n");
  repo.git("commit", "-qam", "build");
  const head = repo.git("rev-parse", "HEAD");
  const birthWorktreeSnapshot = await captureWorktreeSnapshotViaGit(repo.dir);
  before(join(repo.dir, SOURCE));
  const rows: Array<Record<string, unknown>> = [];
  const pushes: string[] = [];
  const issues: string[] = [];
  let spawned = 0;
  const review = {
    state: "failure" as const, criteria: [], summary: "test check red", headSha: head,
    reviewerOutcome: "failure", capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
  };
  const unexpectedWrite = () => assert.fail("no retry here amends the task's files");
  const result = await runFixRung({
    taskId: TASK, runId: "retry-keeps-edits", task: { id: TASK, title: "repair failing check", files: [SOURCE] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch: `run-${TASK}-1`, worktreePath: repo.dir, birthWorktreeSnapshot,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: join(repo.dir, ".git"), workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    ciFailures: [{ name: "test", logTail: "A check failed on the changed source" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    deps: {
      spawn: async () => {
        const turn = turns[spawned++];
        assert.ok(turn, "no turn beyond the ones given");
        writeFileSync(join(repo.dir, SOURCE), turn.edit);
        return {
          provider: "codex", sessionId: "fix", text: turn.text, costUsd: 0, numTurns: 1, blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      captureWorktreeSnapshot: captureWorktreeSnapshotViaGit,
      readRegisteredWorktrees: async () => [],
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => ({ path: `plan/tasks.d/${TASK}.yaml`, text: `- id: ${TASK}\n  files: [${SOURCE}]\n` }),
        lookupIdentity: () => undefined, probeExisting: unexpectedWrite, worktreePathFor: unexpectedWrite,
        worktreeAdd: unexpectedWrite, worktreeRemove: unexpectedWrite, writeFile: unexpectedWrite,
        gitAdd: unexpectedWrite, gitCommit: unexpectedWrite, gitPush: unexpectedWrite, createPr: unexpectedWrite,
        recordIdentity: unexpectedWrite, updateBranch: unexpectedWrite,
      },
      fetchPrBody: async () => `Remudero-Task: ${TASK}`,
      fetchPrDiffFiles: async () => [SOURCE],
      readPrConversation: async () => ({ body: "", instructions: [] }),
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"),
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      push: (_path, _ref, sha) => { pushes.push(sha ?? repo.git("rev-parse", "HEAD")); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? head,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: pushes.at(-1) ?? head }),
      issues: { create: (title) => { issues.push(title); return "https://github.com/acme/remudero/issues/1"; }, listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, ".git", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: TASK, pr_number: 7, ...fields }); },
      say: () => {}, account: worker => worker,
    },
  });
  return { result, rows, pushes, issues, repo, head, spawned: () => spawned };
}

test("W1-T20496 criterion 1: a repair told to try once more goes on with its own unsaved edits", async t => {
  for (const [asked, outcome] of [[SELECTOR, "test-selector-retry"], [INSTRUMENT, "instrument-untouched-retry"]] as const) {
    const run = await repair(t, [
      { edit: "export const answer = 3;\n", text: `FIX_OUTCOME: NEEDS_SCOPE ${asked}` },
      { edit: "export const answer = 3; // kept\n", text: FIXED },
    ]);
    assert.ok(run.rows.some(row => row.outcome === outcome), `the first turn is answered with ${outcome}`);
    assert.deepEqual(run.rows.filter(row => row.step === "rung.foreign_tree"), [], outcome);
    assert.equal(run.result.outcome, "fixed", outcome);
    assert.equal(run.spawned(), 2, outcome);
    assert.equal(run.pushes.length, 1, outcome);
    assert.equal(run.repo.git("show", `${run.pushes[0]}:${SOURCE}`), "export const answer = 3; // kept", outcome);
    assert.deepEqual(run.issues, [], "nobody is asked");
  }
});

test("W1-T20496 criterion 2: a worktree that changed before the first worker turn still stands down", async t => {
  const run = await repair(t, [], path => writeFileSync(path, "export const answer = 9;\n"));
  assert.equal(run.result.outcome, "stood_down");
  assert.equal(run.spawned(), 0, "no worker starts on content whose author nobody saw");
  assert.equal(run.rows.filter(row => row.step === "rung.foreign_tree").length, 1);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.issues.length, 1);
});
