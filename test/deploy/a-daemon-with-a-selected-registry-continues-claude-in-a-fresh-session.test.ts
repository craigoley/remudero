import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { withInstanceRegistryRuntime } from "#src/lib/instance-registry-selection.js";
import { openWeightAllowancePath } from "#src/lib/worker-provider.js";
import { createClaudeExecutableCache, spawnWorker, workerContinuation, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TASK = "Task: offer Mistral as a sixth AI. Only edit lib/ai-targets.ts.";
const ACTION = "The check before the pull request failed. Repair it.";
const REPORT = "The sixth card is built; one check is red.";
const BUILD_TOOLS = ["Read", "Write", "Edit", "Bash"];
type Policy = { permissions?: { deny?: string[] }; sandbox: { filesystem?: { denyRead?: string[]; allowRead?: string[]; allowWrite?: string[] } } };

/** A finished Claude turn that the harness wants to continue, in a daemon that may hold a selected registry. */
function continuedBuild(t: TestContext) {
  const home = ownedFixtureDir(t, "selected-registry-continuation").dir;
  const root = join(home, "fleet");
  const cwd = join(root, "worktrees", "build");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(home, "private"));
  const TMPDIR = join(home, "tmp"); // the worker's temporary folder may not hold the private list
  mkdirSync(TMPDIR);
  const registry = join(home, "private", "instances.yaml");
  writeFileSync(registry, "instances:\n  worker:\n    github_repo: owner/repo\n    mode: shadow\n");
  const settingsFile = join(home, "private", "worker.json");
  writeFileSync(settingsFile, readFileSync(join(REPO_ROOT, "settings/worker.json"), "utf8"));
  const now = Date.now();
  const config: Config = { root, claudeBin: "/unused", dailyCapUsd: 25, workerProviders: { enabled: ["claude"] } };
  mkdirSync(dirname(openWeightAllowancePath(config)), { recursive: true });
  const calls: Array<{ prompt: string; resume?: string; policy: Policy }> = [];
  const args: SpawnWorkerArgs = {
    cwd, permissionMode: "bypassPermissions", settingsFile, config, model: "haiku", effort: "low", tools: BUILD_TOOLS,
    egress: { mode: "off" }, env: { TMPDIR }, mountProvider: "claude", prompt: ACTION, resumeSessionId: "saved-session",
    continuation: workerContinuation({ provider: "claude", text: REPORT, blocks: [] }, TASK, cwd),
    providerRouting: {
      now: () => now, writeStatus: () => {},
      readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: now }),
      readClaude: async () => ({ provider: "claude", readable: false, windows: [], detail: "fixture" }),
    },
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: {
      env: { RMD_CLAUDE_BIN: "/fixture/claude" }, home, exists: () => true,
      which: () => "/fixture/claude", canExecute: () => true, locations: [],
    } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({
      claudeAiOauth: { accessToken: "fixture-only", expiresAt: now + 3_600_000 },
    }) },
    queryFn: ((call: { prompt: string; options: { resume?: string; settings: Policy | string } }) => {
      const { resume, settings } = call.options;
      calls.push({ prompt: call.prompt, resume, policy: typeof settings === "string" ? JSON.parse(readFileSync(settings, "utf8")) : settings });
      return (async function* () {
        yield { type: "result", subtype: "success", is_error: false, result: "done",
          session_id: "new-session", total_cost_usd: 0, num_turns: 1 };
      })();
    }) as SpawnWorkerArgs["queryFn"],
  };
  const inDaemon = <T>(operation: () => T | Promise<T>) => withInstanceRegistryRuntime(operation, { envPath: registry });
  return { args, calls, registry, settingsFile, inDaemon };
}

test("W1-T18741 criterion 1: a finished Claude build goes on in a fresh session that carries its task, report and next step", async t => {
  const build = continuedBuild(t);
  const result = await build.inDaemon(() => spawnWorker(build.args));
  assert.equal(result.isError, false);
  assert.equal(build.calls.length, 1, "the build is continued, not lost");
  const [call] = build.calls;
  assert.equal(call!.resume, undefined, "the saved session is never opened again");
  for (const part of [TASK, REPORT, ACTION]) assert.ok(call!.prompt.includes(part), `the fresh session reads: ${part}`);
  assert.deepEqual(result.continuation, { mode: "fresh-handoff", reason: "private-registry-fresh-only", from: "claude", to: "claude" });
});

test("W1-T18741 criterion 2: the fresh session gets the permissions the repository has now", async t => {
  const build = continuedBuild(t);
  const now = JSON.parse(readFileSync(build.settingsFile, "utf8")) as Policy;
  now.permissions = { ...now.permissions, deny: [...now.permissions?.deny ?? [], "Bash(added-since-the-first-session:*)"] };
  writeFileSync(build.settingsFile, JSON.stringify(now));
  await build.inDaemon(() => spawnWorker(build.args));
  const { policy, resume } = build.calls[0]!;
  assert.equal(resume, undefined);
  assert.ok(policy.permissions?.deny?.includes("Bash(added-since-the-first-session:*)"), "a rule added after the first session holds");
  const { denyRead = [], allowRead = [], allowWrite = [] } = policy.sandbox.filesystem ?? {};
  const covers = (folder: string) => build.registry === folder || build.registry.startsWith(folder.replace(/\/?$/, "/"));
  assert.ok(denyRead.some(covers), "reads are closed by default");
  assert.ok(allowRead.length > 0 && allowWrite.length > 0, "the session got its own folders");
  assert.deepEqual([...allowRead, ...allowWrite].filter(covers), [], "no folder it may use holds the private list");
});

test("W1-T18741 criterion 3: a resume with no hand-over text is refused before any call", async t => {
  const build = continuedBuild(t);
  const bare = { ...build.args, continuation: undefined };
  await assert.rejects(build.inDaemon(() => spawnWorker(bare)), /worker_resume_not_qualified/);
  const blank = { ...build.args, continuation: { provider: "claude" as const, contextPrompt: " " } };
  await assert.rejects(build.inDaemon(() => spawnWorker(blank)), /worker_resume_not_qualified/);
  assert.equal(build.calls.length, 0);
});

test("W1-T18741 criterion 4: with no selected registry a Claude session is resumed as before", async t => {
  const build = continuedBuild(t);
  const result = await spawnWorker(build.args);
  assert.equal(build.calls[0]?.resume, "saved-session");
  assert.equal(build.calls[0]?.prompt.includes(TASK), false, "a real resume repeats nothing");
  assert.equal(result.continuation?.mode, "resumed");
});
