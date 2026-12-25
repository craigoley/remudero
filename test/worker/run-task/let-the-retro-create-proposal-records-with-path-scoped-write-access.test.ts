// W1-T15434: the retro creates one file per proposal under plan/proposals.d/, so its Claude surface carries `Write`,
// limited to that directory by a PreToolUse hook on the spawn. No other lane gains a tool or a write scope.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Options } from "@anthropic-ai/claude-agent-sdk";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import {
  CLAUDE_BIN_ENV_OVERRIDE,
  cashDivertToolsForLane,
  createClaudeExecutableCache,
  DISPATCH_LANE_TOOL_BOUNDS,
  DISPATCH_LANE_WRITE_SCOPES,
  dispatchLaneWriteFields,
  resolveDispatchLaneToolBound,
  spawnWorker,
  workerExecutionForProvider,
  writeScopeRefusal,
  type DispatchLane,
  type SpawnWorkerArgs,
  type WorkerResult,
} from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { retroCommand } from "#test/helpers/run-task-test.js";
import { offlineGithub } from "#test/setup/offline-github.js";

const REACHED_SDK = "fixture: reached the SDK";

/** Run the real spawnWorker up to the SDK call and return the options it would have handed the SDK. */
async function sdkOptions(t: TestContext, spawn: Partial<SpawnWorkerArgs> & { cwd: string }): Promise<Options> {
  const dir = ownedFixtureDir(t, "t15434-spawn").dir;
  const settingsFile = join(dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  let options: Options | undefined;
  await assert.rejects(() => spawnWorker({
    permissionMode: "bypassPermissions",
    prompt: "unreachable: the fake SDK throws first",
    ...spawn,
    settingsFile,
    config: { claudeBin: "/unused", root: dir },
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: join(dir, "claude") }, home: dir, exists: () => true, canExecute: () => true, locations: [] },
    },
    // A usable-looking fixture credential, so the spawn reads no host credential file.
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: {
      accessToken: "fixture", refreshToken: "fixture", expiresAt: Date.now() + 86_400_000 } }) },
    queryFn: ((request: { options: Options }) => {
      options = request.options;
      throw new Error(REACHED_SDK);
    }) as never,
  }), new RegExp(REACHED_SDK));
  assert.ok(options, "the spawn reached the SDK");
  return options;
}

/** What the spawn's PreToolUse hooks answer for one tool call: the denial reason, or undefined when none denies. */
async function denial(options: Options, toolName: string, filePath: unknown): Promise<string | undefined> {
  for (const matcher of options.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks) {
      const out = await hook(
        { hook_event_name: "PreToolUse", tool_name: toolName, tool_input: { file_path: filePath } } as never,
        undefined,
        { signal: new AbortController().signal },
      ) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
      if (out.hookSpecificOutput?.permissionDecision === "deny") return out.hookSpecificOutput.permissionDecisionReason;
    }
  }
  return undefined;
}

/** A worktree-shaped directory with the proposal store and the places a `Write` must not reach. */
function worktree(t: TestContext): { cwd: string; outside: string } {
  const cwd = realpathSync(ownedFixtureDir(t, "t15434-worktree").dir);
  const outside = realpathSync(ownedFixtureDir(t, "t15434-outside").dir);
  for (const dir of ["plan/proposals.d", "src", "test"]) mkdirSync(join(cwd, dir), { recursive: true });
  return { cwd, outside };
}

test("retro proposal creation is granted only for plan/proposals.d and other paths remain refused", async (t) => {
  const { cwd, outside } = worktree(t);
  const options = await sdkOptions(t, { cwd, tools: [...resolveDispatchLaneToolBound("retro")], ...dispatchLaneWriteFields("retro") });
  assert.ok((options.tools as string[]).includes("Write"), "the retro is offered Write");

  const record = join(cwd, "plan", "proposals.d", "P999-new.yaml");
  assert.equal(await denial(options, "Write", record), undefined, "a new record is permitted");
  assert.equal(await denial(options, "Write", "plan/proposals.d/P999-new.yaml"), undefined, "so is its relative spelling");
  assert.equal(await denial(options, "Write", join(cwd, "plan", "proposals.d", "nested", "P1.yaml")), undefined);

  symlinkSync(outside, join(cwd, "plan", "proposals.d", "elsewhere"));
  symlinkSync(join(cwd, "src", "absent.ts"), join(cwd, "plan", "proposals.d", "dangling.yaml"));
  writeFileSync(join(cwd, "MASTER-PLAN.md"), "# plan\n");
  const refused: unknown[] = [
    join(cwd, "MASTER-PLAN.md"),
    join(cwd, "src", "new.ts"),
    join(cwd, "test", "new.test.ts"),
    join(cwd, "plan", "tasks.yaml"),
    join(cwd, "plan", "proposals.d"),
    join(cwd, "plan", "proposals.d-other", "P1.yaml"),
    `${cwd}/plan/proposals.d/../tasks.yaml`,
    join(cwd, "plan", "proposals.d", "elsewhere", "P1.yaml"),
    join(cwd, "plan", "proposals.d", "dangling.yaml"),
    join(outside, "plan", "proposals.d", "P1.yaml"),
    "",
    undefined,
  ];
  for (const path of refused) {
    assert.match(await denial(options, "Write", path) ?? "permitted", /Write is limited to plan\/proposals\.d\//, String(path));
  }
  // Edit keeps its existing reach: the retro's MASTER-PLAN.md edit is not a Write.
  assert.equal(await denial(options, "Edit", join(cwd, "MASTER-PLAN.md")), undefined);
});

test("a worktree that cannot be resolved refuses the write and names why", () => {
  const reason = writeScopeRefusal("/nonexistent-t15434-worktree", ["plan/proposals.d"], "plan/proposals.d/P1.yaml");
  assert.match(reason ?? "permitted", /Write is limited to plan\/proposals\.d\/.*ENOENT/);
});

test("non-retro dispatch lanes retain their current tool grants without proposal Write access", async (t) => {
  const others = Object.fromEntries(Object.entries(DISPATCH_LANE_TOOL_BOUNDS).filter(([lane]) => lane !== "retro"));
  assert.deepEqual(others, {
    recon: { claude: ["Read", "Grep", "Glob", "Bash"], openweight: ["Read", "Grep", "Glob", "RunCheck"] },
    diagnose: { claude: ["Read", "Grep", "Glob", "Bash"], openweight: ["Read", "Grep", "Glob", "RunCheck"] },
    review: { claude: ["Read", "Grep", "Glob", "Bash"], openweight: ["Read", "Grep", "Glob", "RunCheck"] },
    alert_fix: { claude: resolveDispatchLaneToolBound("alert_fix") },
  });
  assert.deepEqual(Object.keys(DISPATCH_LANE_WRITE_SCOPES), ["retro"]);
  const { cwd } = worktree(t);
  for (const lane of Object.keys(others) as DispatchLane[]) {
    assert.deepEqual(dispatchLaneWriteFields(lane), {}, `${lane} carries no write scope`);
    const options = await sdkOptions(t, { cwd, tools: [...resolveDispatchLaneToolBound(lane)], ...dispatchLaneWriteFields(lane) });
    assert.equal(options.hooks, undefined, `${lane}'s spawn gains no hook`);
  }
});

/** Drive the real retro command and hand each Architect spawn's own arguments to `inspect` while its worktree exists. */
async function driveRetro(t: TestContext, inspect: (args: SpawnWorkerArgs) => Promise<void>): Promise<void> {
  const home = ownedFixtureDir(t, "t15434-home").dir;
  const root = realpathSync(ownedFixtureDir(t, "t15434-root").dir);
  mkdirSync(join(root, "repos"), { recursive: true });
  const { origin, clone } = originWithClone(join(root, "repos", "remudero"), { scope: t, seed: {
    "MASTER-PLAN.md": "# MASTER-PLAN\n\n## 1. Intro\n\nfixture.\n", "plan/tasks.yaml": "[]\n",
    ".remudero/mounts.yaml": readFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), "utf8") } });
  clone.git("config", "user.email", "t@t");
  clone.git("config", "user.name", "t");
  const seed = gitRepo({ cloneFrom: origin.dir, scope: t, kind: "t15434-gather" }).dir;
  const gh = ghShim([{ when: "pulls?state=open", stdout: "[]" }, { when: "pulls?head=", stdout: "[]" }, { when: "", exit: 1 }]);
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  process.env.HOME = home;
  process.env.PATH = `${gh.dir}:${savedPath}`;
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root, installRoot: REPO_ROOT }));
  const spawn = async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
    await inspect(args);
    if (!args.resumeSessionId) {
      writeFileSync(join(args.cwd, "MASTER-PLAN.md"), "# MASTER-PLAN\n\n## 1. Intro\n\nsynced.\n");
      const git = (...argv: string[]) => execFileSync("git", ["-C", args.cwd, ...argv], { stdio: "pipe" });
      git("add", "MASTER-PLAN.md");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "chore(plan): retro");
    }
    // The repair's receipt comes from the production resume policy, which the retro checks before it goes on.
    const resumed = args.resumeSessionId ? { continuation: workerExecutionForProvider(args, "claude").receipt } : {};
    return { ...resumed, sessionId: "s-t15434", costUsd: 0.01, numTurns: 1, text: "REPORT\n", blocks: [], stderr: "", subtype: "success",
      isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], provider: "claude", model: "opus",
      effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
      qualitySuspect: false };
  };
  try {
    await withLiveWritesAllowed(() => retroCommand([], { repoRoot: seed, spawn: spawn as typeof spawnWorker, github: offlineGithub(),
      prepublishPreflight: async (preflight) => {
        await preflight.repair("bounded fixture evidence");
        return { ok: false, attempts: 2, suiteCount: 0, repaired: false };
      } }));
  } finally {
    process.env.HOME = savedHome;
    process.env.PATH = savedPath;
  }
}

test("retro proposal write access stays path scoped to the retro lane", async (t) => {
  // The cash diversion gets no Write at all: its adapter has no directory limit to enforce.
  assert.equal(cashDivertToolsForLane("retro")?.includes("Write"), false);

  const spawns: Array<{ resumed: boolean; record: string | undefined; source: string | undefined }> = [];
  await driveRetro(t, async (args) => {
    assert.ok(args.tools?.includes("Write"), "the retro command offers Write to its own spawn");
    const options = await sdkOptions(t, { cwd: args.cwd, tools: args.tools, writeScope: args.writeScope });
    spawns.push({
      resumed: args.resumeSessionId !== undefined,
      record: await denial(options, "Write", join(args.cwd, "plan", "proposals.d", "P999-new.yaml")),
      source: await denial(options, "Write", join(args.cwd, "src", "new.ts")),
    });
  });
  assert.deepEqual(spawns.map((spawn) => spawn.resumed), [false, true], "both the synthesis and its repair spawned");
  for (const spawn of spawns) {
    assert.equal(spawn.record, undefined, "the record is permitted");
    assert.match(spawn.source ?? "permitted", /Write is limited to plan\/proposals\.d\//);
  }
});
