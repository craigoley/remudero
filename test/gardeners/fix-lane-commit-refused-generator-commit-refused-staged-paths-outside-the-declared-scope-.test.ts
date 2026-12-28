import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
// @ts-expect-error The executable generator has no TypeScript declaration.
import { applyMutations, planMutations } from "#scripts/learnings-assert-check.mjs";
import type { Config } from "#src/lib/config.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { commitGeneratorOutputViaGit, runFixRung } from "#test/helpers/run-task-test.js";

const TASK = "W1-T19649";
const BRANCH = `run-${TASK}-1`;
const DECLARED = "src/declared.ts";
const LEARNING = "learnings/testing.yaml";
const OTHER = "learnings/github.yaml";
const PLAN = "plan/tasks.yaml";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };

async function generatorRound(t: TestContext, outputs: string[], conflictingIdentity = false) {
  const repo = gitRepo({ scope: t, branch: BRANCH });
  const remote = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put(DECLARED, "base\n");
  const initial = new Map([LEARNING, OTHER].map(path => [path,
    `- id: ${path === LEARNING ? "testing" : "github"}-assertion\n  lifecycle: active\n  assertion: "test -f ${outputs.includes(path) ? "src/removed.ts" : DECLARED}"\n`]));
  for (const [path, text] of initial) put(path, text);
  put(PLAN, `- id: ${TASK}\n  files: [${DECLARED}]\n`);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "HEAD:refs/heads/main");
  const head = repo.git("rev-parse", "HEAD");
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const amendments: Array<{ sha: string; files: string[] }> = [];
  const workerReached = new Error("ordinary worker reached");
  let workers = 0;
  let issues = 0;
  const result = await runFixRung({
    taskId: TASK, runId: "learning-generator-scope", task: { id: TASK, title: "repair CI", files: [DECLARED] },
    prUrl: "https://github.com/acme/repo/pull/1", branch: BRANCH, worktreePath: repo.dir,
    initialSessionId: "", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 10, strikeCap: 1,
    reviewBase: { owner: "acme", repo: "repo", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    initialReview: { state: "failure", criteria: [], testTheater: false, summary: "ci-log dispatch", floorDegraded: false,
      capped: false, keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "sweep-reconstructed-ci-log" },
    ciFailures: [{ name: "learnings-assert-check", logTail: "Run 'npm run learnings-assert' and commit the result." }],
    requiredContexts: ["ci-gate"],
    deps: {
      spawn: async () => { workers++; throw workerReached; },
      runReview: async () => assert.fail("the round should use CI"),
      waitForCiGreen: async () => assert.fail("implementation waits for reviewed scope"),
      fetchPrDiffFiles: async () => [DECLARED],
      fetchPrBody: async () => `Remudero-Task: ${conflictingIdentity ? "W1-T1" : TASK}`,
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readRemoteBranchHead: async () => head,
      push: () => assert.fail("refused generator output must not be pushed"),
      issues: { create: () => { issues++; return "https://github.com/acme/repo/issues/1"; }, listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, ".git", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, ...fields }), say: () => {}, account: (r) => r,
      packageScripts: { "learnings-assert": "node scripts/learnings-assert-check.mjs", "learnings-assert:check": "node scripts/learnings-assert-check.mjs --check" },
      runGeneratorScript: async (script) => {
        const dir = join(repo.dir, "learnings");
        const { mutations } = planMutations(dir, repo.dir);
        if (script === "learnings-assert") applyMutations(dir, mutations);
        else assert.deepEqual(mutations, [], "the real learning lifecycle check passes after regeneration");
        return { status: 0, stdout: "", stderr: "" };
      },
      commitGeneratorOutput: commitGeneratorOutputViaGit,
      scopeAmendmentPortsIo: {
        gitPushFn: (_path, _branch, sha) => {
          amendments.push({ sha, files: parse(repo.git("show", `${sha}:${PLAN}`))[0].files });
        },
        probeExistingPlanPrFn: () => undefined,
        assertLiveWriteAllowedFn: () => {},
        createPlanPrRestFn: () => ({ prUrl: "https://github.com/acme/repo/pull/99", prNumber: 99 }),
      },
    },
  }).catch((error: unknown) => {
    if (error !== workerReached) throw error;
    return undefined;
  });
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  for (const [path, text] of initial) assert.equal(readFileSync(join(repo.dir, path), "utf8"), text);
  assert.equal(issues, 0);
  assert.equal(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  return { repo, head, result, rows, amendments, workers };
}

test("W1-T19649: fix-lane-commit-refused-generator-commit-refused-staged-paths-outside-the-declared-scope- clears without a person", async (t) => {
  const { repo, result, rows, amendments, workers } = await generatorRound(t, [LEARNING]);
  assert.ok(result);
  assert.equal(result.reason, "awaiting scope amendment merge");
  assert.equal(result.strikes, 0);
  assert.equal(workers, 0);
  assert.equal(amendments.length, 1);
  assert.deepEqual(amendments[0]!.files, [DECLARED, LEARNING]);
  assert.equal(repo.git("show", "--format=", "--name-only", amendments[0]!.sha), PLAN);
  assert.ok(rows.some(row => row.step === "fix.scope_amendment" && row.outcome === "created"));
  assert.equal(rows.filter(row => row.step === "fix.done").at(-1)?.subtype, "scope_amendment_pending");
});

test("W1-T19649: fix-lane-commit-refused-generator-commit-refused-staged-paths-outside-the-declared-scope- leaves other blockers held", async (t) => {
  for (const outputs of [[OTHER], [LEARNING, OTHER]]) {
    const { amendments, workers, rows } = await generatorRound(t, outputs);
    assert.deepEqual(amendments, []);
    assert.equal(workers, 1);
    assert.match(String(rows.find(row => row.step === "fix.commit_refused")?.reason), /learnings\/github.yaml/);
  }
  const denied = await generatorRound(t, [LEARNING], true);
  assert.deepEqual(denied.amendments, []);
  assert.equal(denied.workers, 1);
  assert.ok(denied.rows.some(row => row.step === "fix.scope_amendment" && row.reason === "no-task-trailer"));
});
