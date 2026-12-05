import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { decideFixOutcomeAction, type RedAttribution } from "#src/lib/fix-outcome.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
type Row = { step: string } & Record<string, unknown>;
const taskId = "W1-T16074";
const branch = `run-${taskId}-1`;
const declared = "src/declared.ts";
const requested = "src/another.ts";
const failing = "test/independent.test.ts";
const repair = "export const repaired = true;\n";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function runRound(t: TestContext, editedPaths: string[], lateEdit?: string) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ scope: t, bare: true });
  const root = ownedFixtureDir(t, "scope-reroute-state").dir;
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
    taskId, runId: "scope-reroute-fixture",
    task: { id: taskId, title: "repair declared surface", files: [declared] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch, worktreePath: repo.dir, initialSessionId: "initial",
    mount, settingsFile: join(root, "settings.json"), config: { root, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review, guardRoundHead: true,
    ciFailures: [{ name: "test-slow-shard", logTail: `not ok 1 - ${failing}`, jobId: "77" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
    deps: {
      spawn: async () => {
        for (const path of editedPaths) write(path, repair);
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_SCOPE ${requested}`,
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
      log: (step, fields) => {
        rows.push({ step, task_id: taskId, pr_number: 7, ...fields });
        // Model a delayed worktree write after routing, before the reroute is recorded.
        if (step === "transcript.archived" && lateEdit) write(lateEdit, repair);
      },
      say: () => {}, account: (worker) => worker,
    },
  };
  const result = await runFixRung(run);
  return { remote, start, head: remoteHead(), pushes, requeues, rows, result };
}

test("a needs-scope round with in-scope edits keeps them instead of rerouting", async (t) => {
  const { remote, start, head, pushes, requeues, rows } = await runRound(t, [declared]);
  const rerouted = rows.find((row) => row.step === "fix.scope_rerouted");
  assert.equal(rows.find((row) => row.step === "fix.scope_needed")?.attribution, "diff-cannot-reach",
    JSON.stringify({ rerouted, pushes }));
  assert.equal(rerouted, undefined);
  assert.deepEqual(requeues, []);
  assert.deepEqual(pushes, [head]);
  assert.equal(remote.git("rev-parse", `${head}^`), start);
  assert.equal(remote.git("diff", "--name-only", start, head), declared);
  assert.equal(remote.git("show", `${head}:${declared}`), repair.trim());
});

test("only an edit-free needs-scope round is rerouted as a flake", () => {
  const outcome = { kind: "NEEDS_SCOPE" as const, paths: [requested] };
  const attribution: RedAttribution = { kind: "diff-cannot-reach", reached: [], reason: "independent red", failingTestFiles: [failing] };
  assert.deepEqual(decideFixOutcomeAction(outcome, { admitTests: true, attribution, hasInScopeEdits: true }),
    { kind: "scope-needed", paths: [requested], testPaths: [], attribution });
  assert.deepEqual(decideFixOutcomeAction(outcome, { admitTests: true, attribution, hasInScopeEdits: false }),
    { kind: "rerun-once", rerouted: { paths: [requested], attribution } });
});

test("a rerouted round lists every path its worker changed", async (t) => {
  const { start, head, pushes, requeues, rows } = await runRound(t, [requested], declared);
  const rerouted = rows.find((row) => row.step === "fix.scope_rerouted");
  assert.equal(rerouted?.attribution, "diff-cannot-reach");
  assert.deepEqual(rerouted?.saved_paths, [declared, requested]);
  assert.deepEqual(requeues, ["77"]);
  assert.deepEqual(pushes, []);
  assert.equal(head, start);
});

test("an edit-free diff-cannot-reach round reroutes as before", async (t) => {
  const { start, head, pushes, requeues, rows, result } = await runRound(t, []);
  const rerouted = rows.find((row) => row.step === "fix.scope_rerouted");
  assert.equal(rerouted?.head_sha, start);
  assert.equal(rerouted?.attribution, "diff-cannot-reach");
  assert.deepEqual(rerouted?.saved_paths, []);
  assert.deepEqual(requeues, ["77"]);
  assert.deepEqual(pushes, []);
  assert.equal(head, start);
  assert.equal(result.reason, "flake-confirmed");
  assert.equal(result.strikes, 0);
});
