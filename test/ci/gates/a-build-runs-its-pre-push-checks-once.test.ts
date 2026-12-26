/**
 * W1-T18858: A BUILD RUNS ITS PRE-PUSH CHECKS ONCE.
 *
 * The checks passed before the pull request opened, and ran again at the push: main had moved, although no check reads main's
 * tip. Then the task trailer made a new head of the same tree, and they ran a third time. The first tests use real worktrees, a
 * real remote and a harness hook that counts its runs. The last ones drive whole builds through `runTask`.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { gitPushRunBranchAsync, PUSH_GATE_RAN_STEP, PUSH_GATE_REUSED_STEP, runPushGate, worktreePushExecAsync, type PushGateVerdicts } from "#src/lib/git-push.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { fixedClock } from "#src/lib/clock.js";
import type { WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { worktreeAdd } from "#src/lib/worker.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runTask } from "#test/helpers/run-task-test.js";

const TASK_ID = "W1-T991858";
const TRAILER = `Remudero-Task: ${TASK_ID}`;

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A run worktree one commit ahead of main, and a harness hook that counts its runs. `git` runs in the worktree, `moveMain` lands
 *  a commit on main that the branch does not hold. */
function lane(t: TestContext) {
  const root = ownedFixtureDir(t, "rmd-w18858-").dir;
  const hooks = join(root, "harness-hooks");
  const count = join(root, "runs");
  put(hooks, "pre-push", `#!/bin/sh\ncat >/dev/null; echo run >> '${count}'\n`);
  chmodSync(join(hooks, "pre-push"), 0o755);
  const saved = process.env.RMD_HARNESS_HOOKS_DIR;
  process.env.RMD_HARNESS_HOOKS_DIR = hooks;
  t.after(() => { if (saved === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR; else process.env.RMD_HARNESS_HOOKS_DIR = saved; });

  const seed = gitRepo({ kind: "push-once-seed", scope: t });
  seed.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  seed.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  seed.addRemote("origin", gitRepo({ bare: true, kind: "push-once-remote", scope: t }).dir);
  const land = (path: string) => {
    put(seed.dir, path, `${path}\n`);
    seed.git("add", "-A");
    seed.git("commit", "-q", "-m", `chore: ${path}`);
    seed.git("push", "-q", "origin", "main");
  };
  land("seed.txt");
  const wt = join(root, "wt");
  worktreeAdd(seed.dir, wt, `run-${TASK_ID}-1`, "origin/main", { readRemoteHead: () => seed.git("rev-parse", "HEAD"), warn: () => {} });
  const git = (...args: string[]) => seed.git("-C", wt, "-c", "core.hooksPath=/dev/null", ...args);
  put(wt, "a.txt", "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "feat: a");

  const rows: { step: string; extra: Record<string, unknown> }[] = [];
  const verdicts: PushGateVerdicts = { dir: join(root, "store"), log: (step, extra) => rows.push({ step, extra }), recipe: () => "commit:one", audit: () => false, clock: fixedClock(1_000) };
  return {
    git, rows,
    ask: () => runPushGate(wt, { verdicts }),
    push: () => withLiveWritesAllowed(() => gitPushRunBranchAsync(wt, { stdio: "ignore", exec: worktreePushExecAsync(wt, { verdicts }) })),
    runs: () => (existsSync(count) ? readFileSync(count, "utf8").trim().split("\n").length : 0),
    moveMain: () => land("later.txt"),
  };
}

test("W1-T18858 criterion 1: the push reuses the pre-push checks that passed before main moved", async (t) => {
  const { git, rows, ask, push, runs, moveMain } = lane(t);
  const fork = git("rev-parse", "origin/main");
  const asked = await ask();
  assert.deepEqual([asked.kind, asked.key?.base, runs()], ["pass", fork, 1]);
  moveMain();
  assert.notEqual(git("rev-parse", "origin/main"), fork, "main did move");
  await push();
  assert.equal(runs(), 1, "the checks compare with the merge base, and that did not change");
  assert.deepEqual(rows.map((row) => row.step), [PUSH_GATE_RAN_STEP, PUSH_GATE_REUSED_STEP]);
});

test("W1-T18858 criterion 2: a branch that takes main in is checked again", async (t) => {
  const { git, ask, push, runs, moveMain } = lane(t);
  const before = await ask();
  moveMain();
  git("merge", "-q", "--no-edit", "origin/main");
  const after = await ask();
  assert.equal(runs(), 2);
  assert.notEqual(after.key?.base, before.key?.base);
  // The same head and tree against another merge base: only the base differs, and that alone runs the checks.
  git("update-ref", "refs/remotes/origin/main", before.key!.base);
  const rebased = await ask();
  assert.deepEqual([rebased.key?.head, rebased.key?.tree, runs()], [after.key?.head, after.key?.tree, 3]);
  await push();
  assert.equal(runs(), 3);
});

test("W1-T18858 criterion 2: a branch with no commit in common with main is not recorded and not reused", async (t) => {
  const { git, ask } = lane(t);
  git("update-ref", "refs/remotes/origin/main", git("commit-tree", "-m", "chore: other", git("rev-parse", "HEAD^{tree}")));
  const asked = await ask();
  assert.equal(asked.kind, "skipped");
  assert.match(asked.kind === "skipped" ? asked.reason : "", /^the key is unreadable/);
});

function worker(text: string): WorkerResult {
  return { sessionId: "fixture", costUsd: 0.01, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

/** One build. `gates` answers each pre-open gate; `published` makes the worker commit and push its own branch, without a trailer.
 *  `reported` are trailer lines in the worker's report. */
async function build(t: TestContext, { gates = ["pass"], published = false, reported = [] }: { gates?: ("pass" | "fail")[]; published?: boolean; reported?: string[] } = {}) {
  const root = ownedFixtureDir(t, "rmd-w18858-run-").dir;
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, [`- id: ${TASK_ID}`, "  title: add the value", "  repo: remudero", "  type: implement", "  verify: auto",
    "  risk: high", "  files: [src/value.ts]", "  origin: test", "  status: queued", "  acceptance:",
    "    - claim: the value is there", "      proof: \"grep: THE_VALUE in src/value.ts\"", ""].join("\n"));
  const origin = gitRepo({ bare: true, kind: "push-once-origin", scope: t });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "push-once-plan", scope: t });
  const hooks = join(root, "no-hooks");
  mkdirSync(hooks);
  seed.git("config", "core.hooksPath", hooks);
  put(seed.dir, "plan/tasks.yaml", readFileSync(planPath, "utf8"));
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  const repoDir = join(root, "repos", "remudero");
  seed.git("clone", "-q", origin.dir, repoDir);
  for (const [key, value] of [["core.hooksPath", hooks], ["user.email", "fixture@remudero.invalid"], ["user.name", "fixture"]]) {
    seed.git("-C", repoDir, "config", key!, value!);
  }
  const head = (cwd: string) => ({ sha: seed.git("-C", cwd, "rev-parse", "HEAD"), message: seed.git("-C", cwd, "log", "-1", "--format=%B").trim() });
  const gated: ReturnType<typeof head>[] = [];
  const pushes: (ReturnType<typeof head> & { force: boolean })[] = [];
  let calls = 0;
  const spawn = async (args: { cwd: string }) => {
    calls += 1;
    if (calls === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    put(args.cwd, "src/value.ts", `export const THE_VALUE = ${calls};\n`);
    if (published) {
      seed.git("-C", args.cwd, "add", "-A");
      seed.git("-C", args.cwd, "commit", "-q", "-m", "feat(lib): add the value");
      seed.git("-C", args.cwd, "push", "-q", "origin", "HEAD");
    }
    return worker(["REPORT", "COMMIT_MESSAGE: feat(lib): add the value", ...reported, ""].join("\n"));
  };
  await withLiveWritesAllowed(() => runTask(TASK_ID, {
    skipGitSync: true, owner: "acme", planPath,
    config: { claudeBin: "/bin/true", root, installRoot: process.cwd(), workerProviders: { harnessCommitsImplement: true } },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    spawn: spawn as typeof spawnWorker,
    implementPush: async (cwd: string, options: { force?: boolean } = {}) => { pushes.push({ ...head(cwd), force: options.force === true }); },
    containmentExec: async (token: string) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    otherOpenPrReader: async () => [],
    preopenGate: async (cwd: string) => {
      const kind = gates[gated.length] ?? "pass";
      gated.push(head(cwd));
      return kind === "pass" ? { kind, durationMs: 1 } : { kind, failedSteps: ["typecheck"], durationMs: 1 };
    },
    prOpenProofRunner: async () => ({ status: 0, stdout: "verdict:    pass" }),
    prOpenRefusalIssues: { create: () => "", list: () => [] },
    prCreateExec: () => "",
  } as unknown as Parameters<typeof runTask>[1]));
  return { gated, pushes };
}

test("W1-T18858 criterion 3: a build pushes the head its checks judged, with its trailer, and pushes it once", async (t) => {
  const { gated, pushes } = await build(t);
  assert.equal(gated.length, 1);
  assert.ok(gated[0]!.message.endsWith(TRAILER), gated[0]!.message);
  assert.deepEqual(pushes, [{ ...gated[0]!, force: false }]);
});

test("W1-T18858 criterion 3: a repaired build pushes the head its second gate judged, once", async (t) => {
  const { gated, pushes } = await build(t, { gates: ["fail", "pass"] });
  assert.equal(gated.length, 2);
  assert.notEqual(gated[0]!.sha, gated[1]!.sha, "the repair is a new head");
  assert.deepEqual(pushes, [{ ...gated[1]!, force: false }]);
  assert.ok(gated[1]!.message.endsWith(TRAILER), gated[1]!.message);
});

test("W1-T18858 criterion 3: the build's trailer is there once and last, and a reported one of another task stays", async (t) => {
  const { gated, pushes } = await build(t, { reported: [TRAILER, "Remudero-Task: W1-T991859"] });
  assert.deepEqual(gated[0]!.message.match(/^Remudero-Task: .*$/gm), ["Remudero-Task: W1-T991859", TRAILER]);
  assert.deepEqual(pushes, [{ ...gated[0]!, force: false }]);
});

test("W1-T18858 criterion 4: a branch that is already on origin gets its trailer by the push that replaces its tip", async (t) => {
  const { gated, pushes } = await build(t, { published: true });
  assert.ok(!gated[0]!.message.includes(TRAILER), "an amend here would leave origin with another head than the checks judged");
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0]!.force, true);
  assert.ok(pushes[0]!.message.endsWith(TRAILER), pushes[0]!.message);
});
