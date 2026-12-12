/**
 * W1-T16627: the fix-round guards that compare a test's assertions read a TypeScript test that declares a class with a
 * constructor parameter property, which Node's strip mode refuses (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX).
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import { readExpectationRewriteRefusal } from "#src/lib/ci-remedy-execution.js";
import type { Config } from "#src/lib/config.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T999998";
const branch = `run-${taskId}-1`;
const path = "test/sweep/param-property.test.ts";
const title = "a pull request dispatches when no review is in flight";
const acceptance = [{ claim: "dispatch when no review is in flight", proof: `unit test: ${title}` }];
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

const parameterProperty = [
  "class Refusal extends Error {",
  "  constructor(public readonly code: number) {",
  "    super(String(code));",
  "  }",
  "}",
].join("\n");
const plainClass = parameterProperty.replace("public readonly code: number", "code: number");
const body = (extra = "") => [
  'import assert from "node:assert/strict";',
  "// the refusal carries its exit code",
  "%CLASS%",
  `test("${title}", () => {`,
  "  assert.equal(deferrals(rows).length, 0, \"there were no deferrals\");",
  "  assert.equal(new Refusal(2).code, 2);",
  extra,
  "});",
  "",
].join("\n");
const before = body().replace("%CLASS%", parameterProperty);
const withoutAssertion = before.replace("  assert.equal(new Refusal(2).code, 2);\n", "");
const withChangedValue = before.replace("new Refusal(2).code, 2", "new Refusal(2).code, 3");
const commentAndAnnotation = before.replace("// the refusal carries its exit code", "// the refusal carries its code")
  .replace("code: number", "code: number | undefined");
const addsFirstProperty = body().replace("%CLASS%", plainClass);

async function round(t: TestContext, start: string, after: string) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ bare: true, scope: t });
  repo.git("config", "user.name", "Fix fixture");
  repo.git("config", "user.email", "fix-fixture@example.invalid");
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
  };
  write(".gitignore", "state/\n");
  write("README.md", "fixture\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", branch);
  write(path, start);
  repo.git("add", "--", path);
  repo.git("commit", "-qm", "add a dispatch assertion");
  repo.git("push", "-q", "origin", branch);
  const startSha = repo.git("rev-parse", "HEAD");
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const pushed: string[] = [];
  const review = {
    state: "failure", criteria: [{ ...acceptance[0]!, met: false, reason: "red", proof_exec: "not_executable" }],
    summary: "red", headSha: startSha, reviewerOutcome: "failure", capped: false, floorDegraded: false,
    keywordOnly: false, planOnly: false, testTheater: false,
  } as const;
  const noAmendmentWrite = () => assert.fail("the fixture has no shard to amend");
  const result = await runFixRung({
    taskId, runId: "param-property", task: { id: taskId, title, acceptance, files: [path] },
    prUrl: "https://github.com/craigoley/remudero/pull/7", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: false } } as Config,
    budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: { ...review, criteria: [...review.criteria] },
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async () => {
        write(path, after);
        repo.git("commit", "-qam", "fix(review): repair proof");
        return {
          provider: "claude", sessionId: "worker", costUsd: 0, numTurns: 1, text: "FIX_OUTCOME: FIXED",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: mount.model, effort: mount.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [path],
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readRemoteBranchHead: async () => remoteHead(),
      readHeadShaForProvenance: () => remoteHead(),
      push: (_cwd, ref, head) => {
        assert.ok(head);
        pushed.push(head);
        repo.git("push", "-q", "origin", `${head}:refs/heads/${ref}`);
      },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, criteria: [], state: "success", reviewerOutcome: "pass", headSha: remoteHead() }),
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => undefined, lookupIdentity: () => undefined, probeExisting: () => undefined,
        worktreePathFor: noAmendmentWrite, worktreeAdd: noAmendmentWrite, worktreeRemove: noAmendmentWrite,
        writeFile: noAmendmentWrite, gitAdd: noAmendmentWrite, gitCommit: noAmendmentWrite, gitPush: noAmendmentWrite,
        createPr: noAmendmentWrite, recordIdentity: noAmendmentWrite, updateBranch: noAmendmentWrite,
      },
      issues: { create: () => "https://github.com/craigoley/remudero/issues/7", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, pr_number: 7, ...fields }),
      say: () => {}, account: (worker) => worker,
    },
  }, fixCommandHost());
  return { rows, pushed, local: repo.git("rev-parse", "HEAD"), start: startSha, remote: remoteHead() };
}

const unreadRows = (rows: Array<{ step: string } & Record<string, unknown>>) => rows.filter((row) => row.step === "fix.round_commits_read_error");

test("W1-T16627 criterion 1: a round removing a proof test's assertion beside a parameter property is refused", async (t) => {
  const result = await round(t, before, withoutAssertion);
  assert.deepEqual(unreadRows(result.rows), [], JSON.stringify(result.rows));
  assert.deepEqual(result.pushed, []);
  assert.equal(result.remote, result.start);
  const refusal = result.rows.find((row) => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.file, refusal?.test_title, refusal?.count], ["assertion-removed", path, title, 1]);
});

test("W1-T16627 criterion 2: a changed expected value in a test with a parameter property is refused", async (t) => {
  const repo = gitRepo({ scope: t, branch: "main", kind: "expectation-param-property" });
  mkdirSync(join(repo.dir, "test/sweep"), { recursive: true });
  const put = (text: string) => writeFileSync(join(repo.dir, path), text);
  put(before);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "-b", "run");
  const base = repo.git("rev-parse", "HEAD");
  const unread: string[] = [];
  const read = () => readExpectationRewriteRefusal(
    (args) => hostWorktreeGitAsync(repo.dir, args), repo.dir, base, undefined, [], (error) => unread.push(error));

  put(withChangedValue);
  assert.match(String(await read()), /new Refusal\(2\)\.code, 2/);
  assert.equal(unread.length, 0);
  // A round that adds the first parameter property changes no expected value.
  repo.git("checkout", "-q", "--", path);
  repo.git("checkout", "-q", "main");
  put(addsFirstProperty);
  repo.git("commit", "-q", "-am", "main starts without a parameter property");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "run");
  const plainBase = repo.git("rev-parse", "main");
  repo.git("reset", "-q", "--hard", plainBase);
  put(before);
  const adds = await readExpectationRewriteRefusal(
    (args) => hostWorktreeGitAsync(repo.dir, args), repo.dir, plainBase, undefined, [], (error) => unread.push(error));
  assert.equal(adds, undefined);
  assert.equal(unread.length, 0);
});

test("W1-T16627 criterion 3: a round changing only a comment or a type annotation is refused by neither guard", async (t) => {
  const result = await round(t, before, commentAndAnnotation);
  assert.deepEqual(unreadRows(result.rows), [], JSON.stringify(result.rows));
  assert.equal(result.rows.some((row) => row.step === "fix.commit_refused"), false);
  assert.deepEqual(result.pushed, [result.local]);

  // The round that adds the first parameter property is no changed assertion, either.
  const adds = await round(t, addsFirstProperty, before);
  assert.deepEqual(unreadRows(adds.rows), [], JSON.stringify(adds.rows));
  assert.deepEqual(adds.pushed, [adds.local]);

  const repo = gitRepo({ scope: t, branch: "main", kind: "expectation-param-property-unchanged" });
  mkdirSync(join(repo.dir, "test/sweep"), { recursive: true });
  writeFileSync(join(repo.dir, path), before);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "-b", "run");
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, path), commentAndAnnotation);
  const unread: string[] = [];
  assert.equal(await readExpectationRewriteRefusal(
    (args) => hostWorktreeGitAsync(repo.dir, args), repo.dir, base, undefined, [], (error) => unread.push(error)), undefined);
  assert.equal(unread.length, 0);
});
