/** @not-a-rule-suite: exercises generator commits and the ratchet repair in disposable fixtures. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { isRmdError } from "#src/lib/errors.js";
import type { Plan } from "#src/lib/plan.js";
import { DEFAULT_SWEEP_POLICY, readBaselineRatchetWorktreeState, type OpenPrView } from "#src/lib/sweep.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildSweepEffects, commitGeneratorOutputViaGit } from "#test/helpers/run-task-test.js";

const GENERATED = "baseline[1].json";
const CARRIED = "baseline1.json";
const MESSAGE = "chore(ci): record baseline";

function seedBaseline(scope: TestContext) {
  const repo = gitRepo({ scope, seedCommit: false });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  repo.git("config", "diff.renames", "true");
  writeFileSync(join(repo.dir, GENERATED), "old baseline\n");
  writeFileSync(join(repo.dir, CARRIED), "old source\n");
  repo.git("add", "--", GENERATED, CARRIED);
  repo.git("commit", "-m", "chore: seed baseline and source");
  return repo;
}

test("a generator commit with paths stages only those paths and leaves a carried edit out", (t) => {
  const repo = seedBaseline(t);
  writeFileSync(join(repo.dir, CARRIED), "carried edit\n");
  writeFileSync(join(repo.dir, GENERATED), "new baseline\n");
  const opts = { cwd: repo.dir, message: MESSAGE, paths: [GENERATED] };

  const committed = commitGeneratorOutputViaGit(opts);
  assert.deepEqual(committed, { sha: repo.git("rev-parse", "HEAD"), changed: true });
  assert.equal(repo.git("show", "--format=", "--name-only", "HEAD"), GENERATED);
  assert.equal(repo.git("diff", "--name-only"), CARRIED);
  assert.equal(repo.git("diff", "--cached", "--name-only"), "");

  assert.deepEqual(commitGeneratorOutputViaGit(opts), { sha: "", changed: false });
  assert.equal(repo.git("rev-parse", "HEAD"), committed.sha);
});

test("a generator commit with an empty paths list stages nothing rather than everything", (t) => {
  const repo = seedBaseline(t);
  writeFileSync(join(repo.dir, GENERATED), "new baseline\n");
  const head = repo.git("rev-parse", "HEAD");

  assert.deepEqual(commitGeneratorOutputViaGit({ cwd: repo.dir, message: MESSAGE, paths: [] }), { sha: "", changed: false });
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(repo.git("diff", "--cached", "--name-only"), "");
  assert.equal(repo.git("diff", "--name-only"), GENERATED);
});

test("a generator commit refuses foreign staged content before it stages anything", (t) => {
  const repo = seedBaseline(t);
  const renamed = "other-baseline.json";
  repo.git("mv", "--", CARRIED, renamed);
  writeFileSync(join(repo.dir, GENERATED), "new baseline\n");
  const head = repo.git("rev-parse", "HEAD");
  const index = repo.git("write-tree");
  assert.equal(repo.git("diff", "--cached", "--name-only"), renamed);

  assert.throws(
    () => commitGeneratorOutputViaGit({ cwd: repo.dir, message: MESSAGE, paths: [GENERATED, renamed] }),
    (error: unknown) => {
      assert.ok(isRmdError(error));
      assert.equal(error.kind, "git");
      assert.deepEqual(error.details?.paths, [CARRIED]);
      return true;
    },
  );
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(repo.git("write-tree"), index);
  assert.equal(repo.git("diff", "--name-only"), GENERATED);
});

test("the baseline reader names both sides of a rename so a source deletion is never missed", (t) => {
  const repo = seedBaseline(t);
  const renamed = "other-baseline.json";
  repo.git("mv", "--", CARRIED, renamed);
  assert.equal(repo.git("diff", "--name-only", "HEAD"), renamed);

  assert.deepEqual(readBaselineRatchetWorktreeState(repo.dir), {
    headSha: repo.git("rev-parse", "HEAD"),
    changedPaths: [CARRIED, renamed],
  });
});

const COMMENT_BASELINE = "scripts/comment-load-baseline.json";
const SIZE_BASELINE = "scripts/source-size-baseline.json";
const HEAD = "a".repeat(40);
const COMMIT = "b".repeat(40);
const BRANCH = "run-W1-T16736-1798394034034";

function ratchetRepair(scope: TestContext, changedPaths: string[]) {
  const { dir: root } = ownedFixtureDir(scope, "ratchet-commit");
  mkdirSync(join(root, "state", "inflight"), { recursive: true });
  const task = { id: "W1-T16736", title: "ratchet repair", risk: "high", acceptance: [], files: [], status: "queued" };
  const pr = {
    prNumber: 16736,
    prUrl: "https://github.com/craigoley/remudero/pull/16736",
    taskId: task.id,
    headSha: HEAD,
    headRefName: BRANCH,
  } as OpenPrView;
  const states = [{ headSha: HEAD, changedPaths: [] }, { headSha: HEAD, changedPaths }];
  const operations: unknown[] = [];
  const effects = buildSweepEffects({
    owner: "craigoley",
    repo: "remudero",
    repoRoot: REPO_ROOT,
    localRepoName: "remudero",
    config: { root, claudeBin: "/bin/true" } as Config,
    ledgerPath: join(root, "state", "ledger.ndjson"),
    runId: "SWEEP-W1-T16736",
    plan: { tasks: [task], byId: new Map([[task.id, task]]) } as unknown as Plan,
    log: () => {},
    policy: DEFAULT_SWEEP_POLICY,
    reviewRunner: async () => 0,
    ghJsonImpl: () => ({ headRefName: BRANCH, headRefOid: HEAD, body: `Remudero-Task: ${task.id}\n` }),
    registeredWorktreeOwnerImpl: () => undefined,
    createFixRungWorktreeImpl: () => {},
    readBaselineRatchetWorktreeStateImpl: () => states.shift(),
    readPackageScriptsImpl: () => ({
      "comment-load-ratchet": "generator",
      "comment-load-signal": "signal",
      "source-size-baseline:legacy": "generator",
      "source-size-signal": "signal",
    }),
    runNpmScriptImpl: (script: string) => {
      operations.push(script);
      return { status: 0 };
    },
    commitGeneratorOutputImpl: (opts: Parameters<typeof commitGeneratorOutputViaGit>[0]) => {
      operations.push({ commitPaths: opts.paths });
      return { changed: true, sha: COMMIT };
    },
    gitPushRunBranchImpl: (_cwd: string, opts) => {
      operations.push({ push: opts });
    },
    worktreeRemoveImpl: () => {},
  });

  return {
    operations,
    run: () => effects.repairRecordableRatchet!(pr, ["comment-load-ratchet", "source-size-baseline:legacy"]),
  };
}

test("the ratchet repair hands the commit exactly the one baseline its generator changed", async (t) => {
  const repair = ratchetRepair(t, [COMMENT_BASELINE]);
  assert.equal(await repair.run(), true);
  assert.deepEqual(repair.operations[4], { commitPaths: [COMMENT_BASELINE] });
});

test("the ratchet repair keeps one guarded push while the commit names its admitted paths", async (t) => {
  const repair = ratchetRepair(t, [COMMENT_BASELINE, SIZE_BASELINE]);
  assert.equal(await repair.run(), true);
  assert.deepEqual(repair.operations, [
    "comment-load-ratchet",
    "comment-load-signal",
    "source-size-baseline:legacy",
    "source-size-signal",
    { commitPaths: [COMMENT_BASELINE, SIZE_BASELINE] },
    { push: { stdio: "ignore", expectedHeadSha: COMMIT } },
  ]);
});
