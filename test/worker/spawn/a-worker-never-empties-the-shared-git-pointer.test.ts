/** A worker's write rules name `.git/commondir` of the shared checkout. The worker sandbox guards a path that is missing by
 *  creating an EMPTY file there on the host, and git refuses an empty `commondir`, so every git call in that checkout failed. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { keepCommonDirPointer } from "#src/lib/common-dir-pointer.js";
import type { Config } from "#src/lib/config.js";
import { withInstanceRegistryRuntime } from "#src/lib/instance-registry-selection.js";
import { openWeightAllowancePath } from "#src/lib/worker-provider.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

/** What the sandbox does on the host before a command: an empty stand-in for each protected path that is missing. */
function standIns(denyWrite: readonly string[]): string[] {
  const missing = denyWrite.filter((path) => path.startsWith("/") && !path.includes("*") && !existsSync(path) && existsSync(dirname(path)));
  for (const path of missing) writeFileSync(path, "");
  return missing;
}

/** A Claude build in a linked worktree of a managed checkout, in a daemon that holds a selected registry. */
function build(t: TestContext) {
  const home = realpathSync(ownedFixtureDir(t, "shared-git-pointer").dir);
  const root = join(home, "fleet"), cwd = join(root, "worktrees", "build"), TMPDIR = join(home, "tmp");
  for (const dir of [dirname(cwd), TMPDIR, join(home, "private")]) mkdirSync(dir, { recursive: true });
  const repo = gitRepo({ scope: t, kind: "shared-git-pointer" });
  const linked = repo.addWorktree(cwd, "build");
  writeFileSync(`${cwd}.base`, `gitdir: ${realpathSync(linked.git("rev-parse", "--absolute-git-dir"))}\n`);
  const registry = join(home, "private", "instances.yaml");
  writeFileSync(registry, "instances:\n  worker:\n    github_repo: owner/repo\n    mode: shadow\n");
  const now = Date.now();
  const config: Config = { root, claudeBin: "/unused", dailyCapUsd: 25, workerProviders: { enabled: ["claude"] } };
  mkdirSync(dirname(openWeightAllowancePath(config)), { recursive: true });
  const denied: string[][] = [];
  const args: SpawnWorkerArgs = {
    cwd, permissionMode: "bypassPermissions", settingsFile: join(REPO_ROOT, "settings", "worker.json"), config, model: "haiku", effort: "low",
    tools: ["Read", "Write", "Edit", "Bash"], egress: { mode: "off" }, env: { TMPDIR }, mountProvider: "claude", prompt: "Build it.",
    providerRouting: {
      now: () => now, writeStatus: () => {},
      readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: now }),
      readClaude: async () => ({ provider: "claude", readable: false, windows: [], detail: "fixture" }),
    },
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: {
      env: { RMD_CLAUDE_BIN: "/fixture/claude" }, home, exists: () => true, which: () => "/fixture/claude", canExecute: () => true, locations: [],
    } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({
      claudeAiOauth: { accessToken: "fixture-only", expiresAt: now + 3_600_000 },
    }) },
    queryFn: ((call: { options: { settings: string } }) => {
      const policy = JSON.parse(readFileSync(call.options.settings, "utf8")) as { sandbox: { filesystem: { denyWrite: string[] } } };
      denied.push(policy.sandbox.filesystem.denyWrite);
      return (async function* () {
        yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
      })();
    }) as unknown as SpawnWorkerArgs["queryFn"],
  };
  return { repo, linked, denied, run: () => withInstanceRegistryRuntime(() => spawnWorker(args), { envPath: registry }) };
}

test("git works in the shared checkout while a worker's sandbox guards its files", async (t) => {
  const b = build(t);
  const pointer = join(realpathSync(b.repo.dir), ".git", "commondir");
  assert.equal(existsSync(pointer), false, "positive control: a main checkout starts with no such file");
  await b.run();
  assert.equal(b.denied.length, 1);
  assert.ok(b.denied[0]!.includes(pointer), "the worker still may not write the pointer");
  const made = standIns(b.denied[0]!);
  assert.ok(made.length > 0, "positive control: the sandbox stands in for some missing path");
  assert.equal(made.includes(pointer), false, "the pointer is a real file, so nothing stands in for it");
  assert.equal(b.repo.git("rev-parse", "--show-toplevel").trim(), realpathSync(b.repo.dir));
  assert.match(b.repo.git("show", "--stat", "HEAD"), /commit/);
  writeFileSync(join(b.linked.dir, "built.txt"), "built\n");
  b.linked.git("add", "built.txt");
  b.linked.git("commit", "-q", "-m", "feat: built");
  assert.equal(b.repo.git("log", "-1", "--format=%s", "build").trim(), "feat: built", "a build still commits to the shared store");
});

test("an empty pointer left by a killed worker is replaced, and any other content is kept", (t) => {
  const repo = gitRepo({ scope: t, kind: "left-behind-pointer" });
  const gitDir = join(repo.dir, ".git"), pointer = join(gitDir, "commondir");
  writeFileSync(pointer, "");
  assert.throws(() => repo.git("rev-parse", "--show-toplevel"), /failed to read .*commondir/, "positive control: git refuses the empty file");
  keepCommonDirPointer(gitDir);
  assert.equal(repo.git("rev-parse", "--show-toplevel").trim(), realpathSync(repo.dir));
  writeFileSync(pointer, "../.git\n");
  keepCommonDirPointer(gitDir);
  assert.equal(readFileSync(pointer, "utf8"), "../.git\n");
});

test("a folder that is no git directory gets no pointer, and an unreadable pointer is an error", (t) => {
  const { dir } = ownedFixtureDir(t, "no-git-directory");
  keepCommonDirPointer(join(dir, ".git"));
  keepCommonDirPointer(dir);
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
  mkdirSync(join(dir, "commondir"));
  assert.throws(() => keepCommonDirPointer(dir), /EISDIR/);
});

test("a daemon starts on a checkout whose pointer a killed worker left empty", async (t) => {
  const home = ownedFixtureDir(t, "pointer-at-boot").dir, root = join(home, "instance"), oldHome = process.env.HOME;
  for (const dir of [join(root, "state"), join(root, "repos"), join(home, ".config", "remudero")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  process.env.HOME = home;
  t.after(() => { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome; });
  const self = originWithClone(join(home, "self"), { scope: t, seed: { "plan/tasks.yaml": "[]\n" } });
  const target = originWithClone(join(root, "repos", "managed-project"), { scope: t, seed: { "plan/tasks.yaml": "[]\n" } });
  writeFileSync(join(target.clone.dir, ".git", "commondir"), "");
  let started = false;
  assert.equal(await daemonCommand(["--repo", "example/managed-project", "--max", "0"], {
    repoRoot: self.clone.dir, buildSweepHook: () => async () => {}, reviewCommand: async () => 0,
    runDaemon: async () => {
      started = true;
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  }), 0);
  assert.ok(started);
  assert.equal(target.clone.git("rev-parse", "--show-toplevel").trim(), realpathSync(target.clone.dir));
});
