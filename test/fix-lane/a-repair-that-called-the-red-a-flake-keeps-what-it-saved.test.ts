/** W1-T20798: on 2027-01-02 three repairs of PR 26275 made the right edit, named its commit and still answered FLAKE. Each edit
 *  was dropped with its worktree. Real git, through the real harness commit. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const RUNG_HOST = fixCommandHost();
type Run = Parameters<typeof runFixRung>[0];
type Row = { step: string } & Record<string, unknown>;
const taskId = "W1-T20798";
const branch = `run-${taskId}-1`;
const declared = "src/declared.ts";
const undeclared = "src/another.ts";
const failing = "test/independent.test.ts";
const repair = "export const repaired = true;\n";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

const MESSAGE = "COMMIT_MESSAGE: test(deploy): align the probe expectation";

async function runRound(t: TestContext, editedPaths: string[], message = MESSAGE, censusRefusal?: string) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ scope: t, bare: true });
  const root = ownedFixtureDir(t, "flake-keep-state").dir;
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const write = (path: string, content: string) => {
    const file = join(repo.dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write(declared, "export const original = true;\n");
  write(failing, "import { test } from 'node:test';\ntest('independent', () => {});\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  const mainSha = repo.git("rev-parse", "HEAD");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", branch);
  write(declared, "export const initialChange = true;\n");
  repo.git("commit", "-qam", "build");
  repo.git("push", "-q", "origin", branch);
  const start = repo.git("rev-parse", "HEAD");
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);
  const rows: Row[] = [{ step: "sweep.base_reproduction", task_id: taskId, pr_number: 7,
    head_sha: start, main_sha: mainSha, verdict: "clear", files: [{ file: failing, outcome: "passes" }] }];
  const pushes: string[] = [];
  const requeues: string[] = [];
  const writeAmendment = () => assert.fail("the fixture has no task shard to amend");
  const review = {
    state: "failure", criteria: [], summary: "red", headSha: start, reviewerOutcome: "failure",
    capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
  } satisfies Run["initialReview"];
  const run: Run = {
    taskId, runId: "flake-keep-fixture",
    task: { id: taskId, title: "repair declared surface", files: [declared] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch, worktreePath: repo.dir, initialSessionId: "initial",
    mount, settingsFile: join(root, "settings.json"), config: { root, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review, guardRoundHead: true,
    ciFailures: [{ name: "test-slow-shard", logTail: `not ok 1 - ${failing}`, jobId: "77" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
    deps: {
      // Only a round that core measures has a snapshot; the other projects repair without one.
      ...(censusRefusal === undefined ? {} : { writeFixCensusSnapshot: async () => join(root, "census") }),
      spawn: async () => {
        for (const path of editedPaths) write(path, repair);
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text: `REPORT\nFIX_OUTCOME: FLAKE — one other test could not run here\n${message}`,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      readMainTip: () => mainSha,
      requeueCheck: (failure) => { requeues.push(failure.jobId!); return true; },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success" }),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [declared],
      push: (_path, ref, head) => {
        assert.ok(head);
        pushes.push(head);
        repo.git("push", "-q", "origin", `${head}:refs/heads/${ref}`);
      },
      readRemoteBranchHead: async () => remoteHead(),
      scopeAmendmentWritePorts: { repoDir: repo.dir, findShard: () => undefined, lookupIdentity: () => undefined,
        probeExisting: () => undefined, worktreePathFor: writeAmendment, worktreeAdd: writeAmendment,
        worktreeRemove: writeAmendment, writeFile: writeAmendment, gitAdd: writeAmendment, gitCommit: writeAmendment,
        gitPush: writeAmendment, createPr: writeAmendment, recordIdentity: writeAmendment, updateBranch: writeAmendment },
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(root, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: (worker) => worker,
    },
  };
  const result = await runFixRung(run, { ...RUNG_HOST,
    checkFixCensusSnapshotAsync: async () => censusRefusal === undefined ? {}
      : { refusal: { text: censusRefusal, censuses: [], offeredBaselines: [] } } });
  return { remote, start, head: remoteHead(), pushes, requeues, rows, result };
}

test("W1-T20798 criterion 1: a saved repair is pushed although the worker called the red a flake", async (t) => {
  for (const edited of [[declared], [failing], [declared, failing]]) {
    const { remote, start, head, pushes, requeues, rows, result } = await runRound(t, edited);
    assert.deepEqual(pushes, [head], JSON.stringify(result));
    assert.equal(remote.git("rev-parse", `${head}^`), start);
    assert.deepEqual(remote.git("diff", "--name-only", start, head).split("\n"), edited);
    assert.match(remote.git("log", "-1", "--format=%s", head), /^test\(deploy\): align the probe expectation/);
    assert.deepEqual(requeues, [], "the pushed head runs every check anew");
    assert.equal(result.outcome, "fixed");
    assert.equal(rows.find((row) => row.step === "fix.done")?.fix_outcome, "FLAKE", "the row keeps what the worker said");
  }
});

test("W1-T20798 criterion 2: a flake answer without an allowed, named repair only reruns the jobs", async (t) => {
  for (const [edited, message, censusRefusal] of [
    [[], MESSAGE], [[declared], ""], [[declared], "COMMIT_MESSAGE: none"], [[undeclared], MESSAGE], [[declared, undeclared], MESSAGE],
    [[declared], MESSAGE, "census-precheck: NOT MEASURED"],
  ] as Array<[string[], string, string?]>) {
    const label = JSON.stringify([edited, message, censusRefusal]);
    const { start, head, pushes, requeues, rows } = await runRound(t, edited, message, censusRefusal);
    assert.deepEqual(pushes, [], label);
    assert.equal(head, start, label);
    assert.deepEqual(requeues, ["77"], label);
    assert.equal(rows.find((row) => row.step === "fix.done")?.flake_claim, "confirmed", label);
  }
});
