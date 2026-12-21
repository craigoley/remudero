import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { anchoredFixOutcome, decideFixOutcomeAction } from "#src/lib/fix-outcome.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T17615X";
const kept = "src/kept.ts";
const tests = ["test/admitted.test.ts", "test/another.test.ts"];
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
type Row = Record<string, unknown> & { step: string };

async function round(t: TestContext, reports: string[], files = [kept], editOnDispatch = 0) {
  const repo = gitRepo({ scope: t, kind: "admitted-tests" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put(kept, "export const kept = 1;\n");
  for (const path of tests) put(path, "import { test } from 'node:test';\ntest('fixture', () => {});\n");
  put("plan/tasks.yaml", "[]\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  put(kept, "export const kept = 2;\n");
  repo.git("commit", "-qam", "initial PR edit");
  const initialHead = repo.git("rev-parse", "HEAD");
  const state = join(repo.dir, ".git", "state");
  mkdirSync(state);
  const rows: Row[] = [];
  const prompts: string[] = [];
  const pushes: string[] = [];
  const review = {
    state: "failure" as const, criteria: [{ claim: "repair the red", proof: "unit test: fixture", met: false,
      reason: "red", proof_exec: "not_executable" as const }], summary: "red", headSha: initialHead,
    reviewerOutcome: "failure", capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
  };
  const unexpectedWrite = () => assert.fail("scope writer must refuse before writing");
  const result = await runFixRung({
    taskId, runId: "admitted-tests", task: { id: taskId, title: "repair the red", files },
    prUrl: "https://github.com/acme/remudero/pull/7", branch: `run-${taskId}-1`, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: join(repo.dir, ".git"), workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async ({ prompt }) => {
        const text = reports[prompts.length];
        assert.ok(text, "unexpected worker dispatch");
        prompts.push(prompt);
        if (prompts.length === editOnDispatch) {
          for (const path of tests) put(path, "import { test } from 'node:test';\ntest('repaired', () => {});\n");
        }
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      scopeDeclaredAtCatalogMain: async (_id, paths) => ({ declared: [], undeclared: [...paths], commit: "main" }),
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => ({ path: `plan/tasks.d/${taskId}.yaml`, text: `- id: ${taskId}\n  files: [${files.join(", ")}]\n` }),
        lookupIdentity: () => undefined, probeExisting: unexpectedWrite, worktreePathFor: unexpectedWrite,
        worktreeAdd: unexpectedWrite, worktreeRemove: unexpectedWrite, writeFile: unexpectedWrite,
        gitAdd: unexpectedWrite, gitCommit: unexpectedWrite, gitPush: unexpectedWrite, createPr: unexpectedWrite,
        recordIdentity: unexpectedWrite, updateBranch: unexpectedWrite,
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [kept],
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"),
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      push: (_path, _ref, head) => { pushes.push(head ?? repo.git("rev-parse", "HEAD")); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? initialHead,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: pushes.at(-1) ?? initialHead }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(state, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: result => result,
    },
  });
  return { rows, prompts, pushes, result, repo };
}

test("W1-T17615 criterion 1: admitted test paths get a scope correction and the next worker edits them", async t => {
  for (const paths of [[tests[0]!], tests]) {
    const f = await round(t, [`FIX_OUTCOME: NEEDS_SCOPE ${paths.join(",")}`, "FIX_OUTCOME: FIXED"], [kept], 2);
    assert.deepEqual(f.rows.filter(row => row.step === "fix.scope_amendment").map(row => [row.outcome, row.paths]),
      [["tests-admitted", paths]], JSON.stringify(f.rows.filter(row => row.step === "fix.commit_refused")));
    assert.equal(f.prompts.length, 2);
    for (const path of paths) assert.ok(f.prompts[1]!.includes(path));
    assert.match(f.prompts[1]!, /admitted test paths.*in scope/);
    assert.match(f.prompts[1]!, /Edit them, do not report NEEDS_SCOPE for them/);
    assert.deepEqual(f.rows.filter(row => row.step === "fix.commit_refused"), []);
    assert.equal(f.pushes.length, 1);
    assert.match(f.repo.git("show", `HEAD:${paths[0]}`), /test\('repaired'/);
  }
});

test("W1-T17615 criterion 2: repeating admitted test paths after the correction ends with scope-needed", async t => {
  const f = await round(t, [`FIX_OUTCOME: NEEDS_SCOPE ${tests.join(",")}`, `FIX_OUTCOME: NEEDS_SCOPE ${[...tests].reverse().join(",")}`]);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.rows.filter(row => row.step === "fix.scope_amendment" && row.outcome === "tests-admitted").length, 1);
  assert.deepEqual(f.rows.find(row => row.step === "fix.scope_needed")?.paths, [...tests].reverse());
  assert.equal(f.rows.findLast(row => row.step === "fix.scope_amendment")?.reason, "test-path");
  assert.equal(f.result.outcome, "stood_down");
  assert.equal(f.result.reason, "non-test paths need scope");
  assert.deepEqual(f.pushes, []);
});

test("W1-T17615 criterion 3: other scope requests and FIXED with no edit keep their existing handling", async t => {
  const mixed = anchoredFixOutcome(`FIX_OUTCOME: NEEDS_SCOPE ${tests[0]},src/other.ts`);
  assert.deepEqual(decideFixOutcomeAction(mixed, { admitTests: true }),
    { kind: "scope-needed", testPaths: [tests[0]], paths: ["src/other.ts"] });
  assert.deepEqual(decideFixOutcomeAction(anchoredFixOutcome("FIX_OUTCOME: NEEDS_SCOPE src/other.ts"), { admitTests: true }),
    { kind: "scope-needed", testPaths: [], paths: ["src/other.ts"] });
  const notAdmitted = await round(t, [`FIX_OUTCOME: NEEDS_SCOPE ${tests[0]}`], ["plan/tasks.yaml"]);
  assert.equal(notAdmitted.prompts.length, 1);
  assert.deepEqual(notAdmitted.rows.find(row => row.step === "fix.scope_needed")?.paths, [tests[0]]);
  assert.equal(notAdmitted.rows.findLast(row => row.step === "fix.scope_amendment")?.reason, "test-path");
  const fixed = await round(t, ["FIX_OUTCOME: FIXED", "FIX_OUTCOME: FIXED"]);
  assert.equal(fixed.prompts.length, 2);
  assert.equal(fixed.rows.find(row => row.step === "fix.commit_refused")?.reason, "the worker changed nothing");
  assert.deepEqual(fixed.rows.filter(row => row.step === "fix.scope_amendment"), []);
  assert.deepEqual(decideFixOutcomeAction(anchoredFixOutcome(`FIX_OUTCOME: NEEDS_SCOPE ${tests[0]}`), { admitTests: true }),
    { kind: "commit" });
  for (const editOnDispatch of [1, 2]) {
    const report = `FIX_OUTCOME: NEEDS_SCOPE ${tests.join(",")}`;
    const edited = await round(t, Array(editOnDispatch).fill(report), [kept], editOnDispatch);
    assert.equal(edited.result.outcome, "fixed");
    assert.equal(edited.prompts.length, editOnDispatch);
    assert.equal(edited.rows.filter(row => row.step === "fix.scope_amendment" && row.outcome === "tests-admitted").length,
      editOnDispatch - 1);
    assert.deepEqual(edited.rows.filter(row => row.step === "fix.commit_refused"), []);
    assert.equal(edited.pushes.length, 1);
    for (const path of tests) assert.match(edited.repo.git("show", `HEAD:${path}`), /test\('repaired'/);
  }
});
