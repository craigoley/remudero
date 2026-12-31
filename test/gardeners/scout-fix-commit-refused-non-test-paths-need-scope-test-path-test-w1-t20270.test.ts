import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T20270";
const source = "src/repair.ts";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function repair(t: TestContext, selectors: readonly string[], retryReport: string) {
  const repo = gitRepo({ scope: t, kind: "test-scope-selector" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, source), "export const answer = 1;\n");
  repo.git("add", source);
  repo.git("commit", "-qm", "seed source");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo.dir, source), "export const answer = 2;\n");
  repo.git("commit", "-qam", "start repair");
  const head = repo.git("rev-parse", "HEAD");
  const request = `FIX_OUTCOME: NEEDS_SCOPE ${selectors.join(",")}`;
  const rows: Array<Record<string, unknown>> = [];
  const prompts: string[] = [];
  const pushes: string[] = [];
  const review = {
    state: "failure" as const, criteria: [], summary: "test check red", headSha: head,
    reviewerOutcome: "failure", capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
  };
  const unexpectedWrite = () => assert.fail("a test selector cannot amend the task's files");
  const result = await runFixRung({
    taskId, runId: "test-selector-retry", task: { id: taskId, title: "repair failing check", files: [source] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch: `run-${taskId}-1`, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: join(repo.dir, ".git"), workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    ciFailures: [{ name: "test", logTail: "A check failed on the changed source" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    deps: {
      spawn: async ({ prompt }) => {
        assert.ok(prompts.length < 2, "a selector request gets at most one retry");
        prompts.push(prompt);
        const text = prompts.length === 1 ? request : retryReport === "repeat" ? request : retryReport;
        if (text === "FIX_OUTCOME: FIXED") writeFileSync(join(repo.dir, source), "export const answer = 3;\n");
        return {
          provider: "codex", sessionId: "fix", text, costUsd: 0, numTurns: 1, blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => ({ path: `plan/tasks.d/${taskId}.yaml`, text: `- id: ${taskId}\n  files: [${source}]\n` }),
        lookupIdentity: () => undefined, probeExisting: unexpectedWrite, worktreePathFor: unexpectedWrite,
        worktreeAdd: unexpectedWrite, worktreeRemove: unexpectedWrite, writeFile: unexpectedWrite,
        gitAdd: unexpectedWrite, gitCommit: unexpectedWrite, gitPush: unexpectedWrite, createPr: unexpectedWrite,
        recordIdentity: unexpectedWrite, updateBranch: unexpectedWrite,
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [source],
      readPrConversation: async () => ({ body: "", instructions: [] }),
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"),
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      push: (_path, _ref, sha) => { pushes.push(sha ?? repo.git("rev-parse", "HEAD")); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? head,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: pushes.at(-1) ?? head }),
      issues: { create: unexpectedWrite, listOpen: () => [], comment: unexpectedWrite },
      ledgerPath: join(repo.dir, ".git", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: result => result,
    },
  });
  return { result, rows, prompts, pushes, repo, head };
}

test("W1-T20270: fix.commit_refused no longer recurs", async t => {
  for (const selectors of [
    ["test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts#acquireLedgerAppendLock",
      "test/no-serve-route-path-reaches-a-synchronous-spawn.test.ts#acquireLedgerAppendLock"],
    ["test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts#review.promise_source_retry"],
    ["test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts#security.codeql_summary_wording_captured"],
    ["test/host-capability-fixtures.test.ts#origin/main"],
  ]) {
    const run = await repair(t, selectors, "FIX_OUTCOME: FIXED");
    assert.equal(run.result.outcome, "fixed");
    assert.equal(run.prompts.length, 2);
    assert.match(run.prompts[1]!, /repair the underlying code or fixture within the existing scope/);
    assert.ok(selectors.every(selector => run.prompts[1]!.includes(selector)));
    assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
    assert.deepEqual(run.rows.find(row => row.outcome === "test-selector-retry")?.paths, [...selectors].sort());
    assert.equal(run.pushes.length, 1);
    assert.equal(run.repo.git("diff", "--name-only", run.head, run.pushes[0]!), source);
    assert.equal(run.repo.git("show", `${run.pushes[0]}:${source}`), "export const answer = 3;");
  }
});

test("W1-T20270: the symptom is still recorded when its failure occurs", async t => {
  const selector = "test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts#review.promise_source_retry";
  const run = await repair(t, [selector], "repeat");
  assert.equal(run.result.outcome, "stood_down");
  assert.equal(run.prompts.length, 2);
  assert.deepEqual(run.pushes, []);
  const refusals = run.rows.filter(row => row.step === "fix.commit_refused");
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0]?.reason, `non-test paths need scope (test-path: ${selector})`);
  assert.equal(refusals[0]?.head_sha, run.head);
  assert.equal(refusals[0]?.round_id, run.rows.filter(row => row.step === "fix.dispatch").at(-1)?.round_id);
});

test("W1-T20270: a selector mixed with a real scope request keeps the refusal", async t => {
  const selector = "test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts#review.promise_source_retry";
  const run = await repair(t, [selector, "src/outside.ts"], "repeat");
  assert.equal(run.result.outcome, "stood_down");
  assert.equal(run.prompts.length, 1);
  assert.deepEqual(run.pushes, []);
  assert.deepEqual(run.rows.find(row => row.step === "fix.scope_needed")?.paths, [selector, "src/outside.ts"]);
  assert.equal(run.rows.find(row => row.step === "fix.commit_refused")?.scope_amendment_refusal, "test-path");
});
