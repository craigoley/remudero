import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { commitGeneratorOutputViaGit, fixRungScopeStandDownReason, runFixRung, scopeGuardOutOfScopeFiles } from "#test/helpers/run-task-test.js";

const TASK = "W1-T16734";
const BRANCH = `run-${TASK}-1`;
const DECLARED = "src/declared.ts";
const OUTSIDE = "src/outside edit.ts";
const ARTIFACT = "docs/docs-index.json";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };

function put(repo: GitRepo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}

function seed(t: TestContext): GitRepo {
  const repo = gitRepo({ scope: t, branch: BRANCH });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  put(repo, DECLARED, "base\n");
  put(repo, ARTIFACT, "{}\n");
  repo.git("add", "--", DECLARED, ARTIFACT);
  repo.git("commit", "-m", "seed generator inputs");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return repo;
}

function changedPaths(repo: GitRepo, head: string): string[] {
  return repo.git("diff", "--name-only", "origin/main", head).split("\n").filter(Boolean);
}

async function runGeneratorRound(repo: GitRepo, output: string, content = '{"generated":true}\n') {
  const head = repo.git("rev-parse", "HEAD");
  const pushes: string[] = [];
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const scripts: string[] = [];
  const ordinaryWorker = new Error("ordinary worker reached");
  let fellThrough = false;
  await runFixRung({
    taskId: TASK, runId: "generator-scope", task: { id: TASK, title: "regenerate the docs index", files: [DECLARED] },
    prUrl: "https://github.com/craigoley/remudero/pull/1", branch: BRANCH, worktreePath: repo.dir,
    initialSessionId: "", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 10, strikeCap: 1,
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    initialReview: { state: "failure", criteria: [], testTheater: false, summary: "ci-log dispatch", floorDegraded: false,
      capped: false, keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "sweep-reconstructed-ci-log" },
    ciFailures: [{ name: "docs-index-check", logTail: "Run 'npm run docs-index' and commit the result." }],
    requiredContexts: ["ci-gate"],
    deps: {
      spawn: async () => { throw ordinaryWorker; },
      runReview: async () => assert.fail("generator round should use CI"),
      waitForCiGreen: async () => "green",
      fetchCiFailures: async () => [],
      fetchPrDiffFiles: async () => changedPaths(repo, pushes.at(-1) ?? head),
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readRemoteBranchHead: async () => pushes.at(-1) ?? head,
      push: (_cwd, _branch, sha) => { assert.ok(sha); pushes.push(sha); },
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => [],
      log: (step, extra) => rows.push({ step, extra }),
      say: () => {}, account: (result) => result,
      packageScripts: { "docs-index": "node scripts/docs-index.mjs", "docs-index:check": "node scripts/docs-index.mjs --check" },
      runGeneratorScript: async (script) => {
        scripts.push(script);
        if (script === "docs-index") put(repo, output, content);
        return { status: 0, stdout: "", stderr: "" };
      },
      commitGeneratorOutput: commitGeneratorOutputViaGit,
    },
  }).catch((error: unknown) => {
    if (error !== ordinaryWorker) throw error;
    fellThrough = true;
  });
  assert.deepEqual(scripts, ["docs-index", "docs-index:check"]);
  return { head, pushes, rows, fellThrough };
}

test("a generator-fix commit staging an undeclared path is refused before any commit is made", (t) => {
  const repo = seed(t);
  const head = repo.git("rev-parse", "HEAD");
  put(repo, OUTSIDE, "unexpected generator output\n");
  const commands: string[] = [];
  assert.throws(() => commitGeneratorOutputViaGit({
    cwd: repo.dir, message: "regenerate",
    git: (_cwd, args) => {
      commands.push(args[0]!);
      return repo.git(...args);
    },
    scopeJudge: (paths) => scopeGuardOutOfScopeFiles(paths, [DECLARED]),
  }), /staged paths outside the declared scope: src\/outside edit\.ts/);
  assert.ok(!commands.includes("commit"));
  assert.equal(repo.git("rev-parse", "HEAD"), head);
});

test("the generator rung does not push a commit the scope judge refused", async (t) => {
  const repo = seed(t);
  const { head, pushes, rows, fellThrough } = await runGeneratorRound(repo, OUTSIDE);
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  const refusals = rows.filter(({ step, extra }) => step === "fix.commit_refused" && extra?.site === "rung.generator_fix");
  assert.equal(refusals.length, 1);
  assert.match(String(refusals[0]?.extra?.reason), /src\/outside edit\.ts/);
  assert.equal(fellThrough, true);

  // Recreate the former commit in the fixture and observe what the next invocation would inherit.
  put(repo, OUTSIDE, '{"generated":true}\n');
  const legacy = commitGeneratorOutputViaGit({ cwd: repo.dir, message: "unguarded regeneration" });
  const inherited = changedPaths(repo, legacy.sha);
  assert.deepEqual(inherited, [OUTSIDE]);
  assert.deepEqual(fixRungScopeStandDownReason(inherited, [], [DECLARED])?.newOutOfScopePaths, [OUTSIDE]);
  assert.equal(fixRungScopeStandDownReason(inherited, inherited, [DECLARED]), undefined);
});

test("a registered regenerable artifact still commits under the pre-commit scope judge", async (t) => {
  const repo = seed(t);
  const { pushes } = await runGeneratorRound(repo, ARTIFACT);
  const sha = repo.git("rev-parse", "HEAD");
  assert.deepEqual(pushes, [sha]);
  assert.deepEqual(changedPaths(repo, sha), [ARTIFACT]);
  assert.deepEqual(commitGeneratorOutputViaGit({
    cwd: repo.dir, message: "already regenerated",
    scopeJudge: () => assert.fail("there is no staged output to judge"),
  }), { sha: "", changed: false });
});

test("the generator scope judge admits an additive registration from the staged diff", async (t) => {
  const repo = seed(t);
  const path = "src/lib/ledger.ts";
  const before = 'export const DECISION_RELEVANT_LEDGER_STEPS = new Set([\n  "existing",\n]);\n';
  put(repo, path, before);
  repo.git("add", "--", path);
  repo.git("commit", "-m", "seed registration");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const after = before.replace("]);", '  "added",\n]);');
  const { pushes } = await runGeneratorRound(repo, path, after);
  const sha = repo.git("rev-parse", "HEAD");
  assert.deepEqual(pushes, [sha]);
  assert.deepEqual(changedPaths(repo, sha), [path]);
});

test("the generator scope judge admits a verb row backed by the pull request's command registry", async (t) => {
  const repo = seed(t);
  const commands = "src/run-task.ts";
  const guide = "docs/operator-guide.md";
  const before = "| Command | What it does |\n|---|---|\n| `rmd old-verb` | Existing command. |\n";
  const commandRegistry = 'const COMMANDS = [\n  { name: "old-verb" },\n];\n';
  put(repo, commands, commandRegistry);
  put(repo, guide, before);
  repo.git("add", "--", commands, guide);
  repo.git("commit", "-m", "seed command registry and guide");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  put(repo, commands, commandRegistry.replace("];", '  { name: "new-verb" },\n];'));
  repo.git("add", "--", commands);
  repo.git("commit", "-m", "add the pull request's verb");
  const { head, pushes } = await runGeneratorRound(repo, guide, before + "| `rmd new-verb` | New command. |\n");
  const sha = repo.git("rev-parse", "HEAD");
  assert.deepEqual(pushes, [sha]);
  assert.equal(repo.git("diff", "--name-only", head, sha), guide);

  repo.git("rm", "--", commands);
  repo.git("commit", "-m", "remove the command registry");
  const refused = await runGeneratorRound(repo, guide, before + "| `rmd another-verb` | Another command. |\n");
  assert.deepEqual(refused.pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), refused.head);
  assert.ok(refused.rows.some(({ step, extra }) =>
    step === "fix.commit_refused" && String(extra?.reason).includes(guide)));
});

test("a carried source edit stays out of a scope-judged generator commit", async (t) => {
  const repo = seed(t);
  put(repo, OUTSIDE, "carried source edit\n");
  const { pushes } = await runGeneratorRound(repo, ARTIFACT);
  const sha = repo.git("rev-parse", "HEAD");
  assert.deepEqual(pushes, [sha]);
  assert.deepEqual(changedPaths(repo, sha), [ARTIFACT]);
  assert.equal(repo.git("diff", "--cached", "--name-only"), "");
  assert.equal(readFileSync(join(repo.dir, OUTSIDE), "utf8"), "carried source edit\n");
});

test("a refused generator-fix commit leaves HEAD, the index and the working tree as found", (t) => {
  const repo = seed(t);
  put(repo, DECLARED, "already staged\n");
  repo.git("add", "--", DECLARED);
  put(repo, DECLARED, "unstaged version\n");
  put(repo, OUTSIDE, "unexpected generator output\n");
  const head = repo.git("rev-parse", "HEAD");
  const index = repo.git("write-tree");
  const status = repo.git("status", "--porcelain");
  assert.throws(() => commitGeneratorOutputViaGit({
    cwd: repo.dir, message: "regenerate", scopeJudge: (paths) => scopeGuardOutOfScopeFiles(paths, [DECLARED]),
  }), /outside the declared scope/);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(repo.git("write-tree"), index);
  assert.equal(repo.git("status", "--porcelain"), status);
  assert.equal(readFileSync(join(repo.dir, DECLARED), "utf8"), "unstaged version\n");
  assert.equal(readFileSync(join(repo.dir, OUTSIDE), "utf8"), "unexpected generator output\n");
});

test("a generator commit with no scope judge commits every changed path as before", (t) => {
  const repo = seed(t);
  put(repo, ARTIFACT, '{"generated":true}\n');
  put(repo, OUTSIDE, "unexpected generator output\n");
  const result = commitGeneratorOutputViaGit({ cwd: repo.dir, message: "regenerate" });
  assert.equal(result.changed, true);
  assert.deepEqual(changedPaths(repo, result.sha), [ARTIFACT, OUTSIDE]);
  assert.equal(repo.git("status", "--porcelain"), "");
});

test("a scope-judged generator commit cannot stage without a rollback snapshot", (t) => {
  const repo = seed(t);
  const snapshotError = new Error("index snapshot unavailable");
  put(repo, OUTSIDE, "unexpected generator output\n");
  assert.throws(() => commitGeneratorOutputViaGit({
    cwd: repo.dir, message: "regenerate",
    git: (_cwd, args) => {
      if (args[0] === "write-tree") throw snapshotError;
      return repo.git(...args);
    },
    scopeJudge: () => assert.fail("scope judge ran without a rollback snapshot"),
  }), (error) => error === snapshotError);
  assert.equal(repo.git("diff", "--cached", "--name-only"), "");
  assert.deepEqual(changedPaths(repo, "HEAD"), []);
});
