import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { commitWorkerEdits, worktreeHasUncommittedChanges, runTask } from "#test/helpers/run-task-test.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

import { restoreBoundaryCheckpoint, runTaskCommandHelpers, type RunTaskCommandHost } from "#src/cli/commands/run-task-verb.js";

const { commitAndPushRestartCheckpoint } = runTaskCommandHelpers({
  commitWorkerEdits, worktreeHasUncommittedChanges, execFilePromise: promisify(execFile),
} as unknown as RunTaskCommandHost);
const ID = "W1-T16380";
const branch = `run-${ID}-1`;

function fixture(t: TestContext, mode: "clean" | "current" | "ancestor" | "conflict" | "superseded" = "clean") {
  const origin = gitRepo({ bare: true });
  const work = gitRepo();
  t.after(() => { work.cleanup(); origin.cleanup(); });
  work.addRemote("origin", origin.dir);
  writeFileSync(join(work.dir, "shared.txt"), "base\n");
  work.git("add", ".");
  work.git("commit", "-qm", "base");
  const base = work.git("rev-parse", "HEAD");
  work.git("checkout", "-qb", branch);
  writeFileSync(join(work.dir, mode === "conflict" ? "shared.txt" : "worker.txt"), "worker\n");
  work.git("add", ".");
  work.git("commit", "-qm", "checkpoint");
  const headSha = work.git("rev-parse", "HEAD");
  work.git("push", "-q", "origin", branch);
  work.git("checkout", "-q", "main");
  if (mode === "ancestor") work.git("merge", "--ff-only", branch);
  else if (mode !== "current") {
    writeFileSync(join(work.dir, mode === "conflict" ? "shared.txt" : mode === "superseded" ? "worker.txt" : "main.txt"), mode === "superseded" ? "worker\n" : "main\n");
    work.git("add", ".");
    work.git("commit", "-qm", "advance main");
  }
  const mainSha = work.git("rev-parse", "HEAD");
  work.git("checkout", "-qb", `run-${ID}-2`);
  return { work, origin, base, mainSha, checkpoint: { branch, headSha } };
}

const restore = (fx: ReturnType<typeof fixture>) =>
  restoreBoundaryCheckpoint(fx.checkpoint, ID, async (args) => fx.work.git(...args));

function typecheckScript(work: GitRepo, exit: number) {
  writeFileSync(join(work.dir, "package.json"), JSON.stringify({ scripts: {
    typecheck: `node -e "require('node:fs').writeFileSync('checked.txt', process.cwd()); process.exit(${exit})"`,
  } }));
}

test("a clean reconcile of a restored checkpoint reports the merge it created", async (t) => {
  const fx = fixture(t);
  const result = await restore(fx);
  assert.deepEqual(result, { base: "main", headSha: fx.work.git("rev-parse", "HEAD"), merged: true, mainSha: fx.mainSha });
  assert.deepEqual(fx.work.git("show", "-s", "--format=%P", result.headSha).split(" "), [fx.checkpoint.headSha, fx.mainSha]);
});

test("a reconciled restored checkpoint is typechecked before its checkpoint push", async (t) => {
  const fx = fixture(t);
  const restored = await restore(fx);
  assert.equal(restored.merged, true);
  const events: string[] = [];
  await commitAndPushRestartCheckpoint(fx.work.dir, {}, ID, "worker", {
    mergedMainSha: restored.merged ? restored.mainSha : undefined,
    hasUncommittedChanges: () => false,
    typecheck: async (cwd) => { assert.equal(cwd, fx.work.dir); events.push("typecheck"); },
    push: async () => { events.push("push"); },
  });
  assert.deepEqual(events, ["typecheck", "push"]);
});

test("a failing typecheck on a reconciled checkpoint refuses the push and names the merged main sha", async (t) => {
  const fx = fixture(t);
  const restored = await restore(fx);
  assert.equal(restored.merged, true);
  typecheckScript(fx.work, 1);
  let pushes = 0;
  await assert.rejects(commitAndPushRestartCheckpoint(fx.work.dir, {}, ID, "worker", {
    mergedMainSha: restored.merged ? restored.mainSha : undefined,
    hasUncommittedChanges: () => false,
    push: async () => { pushes++; },
  }), (error: Error) => {
    assert.ok(error.message.includes(`restart checkpoint refused: typecheck failed after merging main ${fx.mainSha}`));
    return true;
  });
  assert.equal(pushes, 0);
});

test("a restart checkpoint push still passes prGates false", async (t) => {
  const fx = fixture(t);
  const restored = await restore(fx);
  assert.equal(restored.merged, true);
  typecheckScript(fx.work, 0);
  let pushes = 0;
  await commitAndPushRestartCheckpoint(fx.work.dir, {}, ID, "worker", {
    mergedMainSha: restored.merged ? restored.mainSha : undefined,
    hasUncommittedChanges: () => false,
    push: async (cwd, options) => {
      assert.equal(cwd, fx.work.dir);
      assert.deepEqual(options, { prGates: false });
      assert.equal(fx.work.git("status", "--porcelain", "checked.txt"), "?? checked.txt");
      pushes++;
    },
  });
  assert.equal(pushes, 1);
});

test("a checkpoint whose restore merged nothing runs no typecheck and pushes as before", async (t) => {
  const fx = fixture(t, "current");
  const restored = await restore(fx);
  assert.deepEqual(restored, { base: "main", headSha: fx.checkpoint.headSha });
  const pushes: unknown[] = [];
  assert.deepEqual(await commitAndPushRestartCheckpoint(fx.work.dir, {}, ID, "worker", {
    mergedMainSha: restored.merged ? restored.mainSha : undefined,
    hasUncommittedChanges: () => false,
    typecheck: async () => { assert.fail("unreconciled checkpoints skip typecheck"); },
    push: async (cwd, options) => { pushes.push([cwd, options]); },
  }), { undeclared: [] });
  assert.deepEqual(pushes, [[fx.work.dir, { prGates: false }]]);
});

test("restore outcomes other than a clean merge keep their exact result shape", async (t) => {
  for (const mode of ["current", "ancestor", "superseded", "conflict"] as const) {
    const fx = fixture(t, mode);
    const result = await restore(fx);
    const expected = mode === "current" ? { base: "main", headSha: fx.checkpoint.headSha }
      : mode === "conflict" ? { base: "main", headSha: fx.checkpoint.headSha, reconciled: "merge", mainSha: fx.mainSha, mainConflicts: ["shared.txt"] }
      : { base: "main", headSha: fx.mainSha, ...(mode === "superseded" ? { dropped: true } : {}) };
    assert.deepEqual(result, expected);
  }
  const fx = fixture(t, "ancestor");
  fx.origin.git("update-ref", "-d", `refs/heads/${branch}`);
  assert.deepEqual(await restore(fx), { base: "main", headSha: fx.mainSha, sourceBranchAbsent: true });
});


test("the run yield carries the clean restore's main sha into the real typecheck", async (t) => {
  const fx = fixture(t);
  const root = gitRepo();
  t.after(() => root.cleanup());
  const marker = join(root.dir, "typechecked");
  writeFileSync(join(fx.work.dir, "package.json"), JSON.stringify({ scripts: {
    typecheck: `node -e "require('node:fs').writeFileSync('${marker}', 'checked'); process.exit(1)"`,
  } }));
  fx.work.git("add", "package.json");
  fx.work.git("commit", "-qm", "add typecheck");
  fx.work.git("push", "-q", "origin", "HEAD:main");
  const mainSha = fx.work.git("rev-parse", "HEAD");
  const repo = gitRepo({ cloneFrom: fx.origin.dir });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root.dir, "repos"));
  renameSync(repo.dir, join(root.dir, "repos", "remudero"));
  const planPath = join(root.dir, "tasks.yaml");
  writeFileSync(planPath, `- id: ${ID}\n  title: checkpoint typecheck\n  repo: remudero\n  type: implement\n  risk: low\n  depends_on: []\n  verify: auto\n  status: queued\n  attempts: 0\n  files: [worker.txt]\n  origin: operator\n`);
  mkdirSync(join(root.dir, "state"));
  const ledgerPath = join(root.dir, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, JSON.stringify({ ts: new Date().toISOString(), step: "verdict", task_id: ID,
    verdict: "handed_off", reason: "freshness_yield", branch, head_sha: fx.checkpoint.headSha }) + "\n");
  const gh = ghShim([]);
  const priorPath = process.env.PATH;
  process.env.PATH = `${gh.dir}:${priorPath}`;
  t.after(() => { process.env.PATH = priorPath; });
  let pending = false;
  let spawns = 0;
  const worker = (text: string) => ({ sessionId: "fixture", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false }) as WorkerResult;
  const options = {
    config: { claudeBin: "/bin/true", root: root.dir, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    skipGitSync: true, planPath, owner: "acme",
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "checkpoint-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async (token: string) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    coveragePrecheckPorts: { changedFiles: () => [] }, otherOpenPrReader: async () => [],
    externalWaitRecycle: () => pending ? "container recycle" : undefined,
    spawn: async () => {
      if (++spawns === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
      pending = true;
      return worker("REPORT\nnothing to change\n");
    },
  };
  const outcome = await withLiveWritesAllowed(() => runTask(ID, options as unknown as Parameters<typeof runTask>[1]));
  assert.equal(existsSync(marker), true, "the production yield executes the worktree's typecheck");
  assert.equal(outcome.verdict, "no_pr");
  const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const refusal = rows.find((row) => row.reason === "restart_checkpoint_failed");
  assert.ok(refusal, JSON.stringify(rows.filter((row) => row.step === "verdict")));
  assert.ok(String(refusal.detail).includes(mainSha));
  assert.equal(fx.origin.git("for-each-ref", "--format=%(refname)", "refs/heads/run-*"), `refs/heads/${branch}`, "the new run branch was never published");
});
