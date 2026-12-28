// W1-T15434: the retro creates one file per proposal under plan/proposals.d/, so its Claude and cash surfaces carry `Write`,
// limited to that directory by the shared scope check. No other lane gains a tool or a write scope.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Options } from "@anthropic-ai/claude-agent-sdk";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import * as cashProvider from "#src/lib/worker-provider.js";
import { openWeightWritablePath, spawnOpenWeightWorker } from "#src/lib/worker-provider.js";
import { writeFixedClaudeTable } from "#test/helpers/claude-ladder.js";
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

test("W1-T19047 criterion 8: writeScopeRefusal admits a record under plan/proposals.d and refuses MASTER-PLAN.md", async (t) => {
  const { cwd, outside } = worktree(t);
  const options = await sdkOptions(t, { cwd, tools: [...resolveDispatchLaneToolBound("retro")], ...dispatchLaneWriteFields("retro") });
  assert.ok((options.tools as string[]).includes("Write"), "the retro is offered Write");

  assert.equal(writeScopeRefusal(cwd, ["plan/proposals.d"], "plan/proposals.d/P999-new.yaml"), undefined);
  const refusal = "Write is limited to plan/proposals.d/ in this worktree (W1-T15434); change an existing file elsewhere with Edit";
  assert.equal(writeScopeRefusal(cwd, ["plan/proposals.d"], "MASTER-PLAN.md"), refusal);
  assert.equal(await denial(options, "Write", "MASTER-PLAN.md"), refusal);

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
  assert.equal(cashDivertToolsForLane("retro")?.includes("Write"), true);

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


const CASH_ENV = {
  RMD_OPENWEIGHT_API_KEY: "fixture-only-key",
  RMD_FOUNDRY_CLAUDE_API_KEY: "fixture-only-key",
  RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.test/anthropic",
};
const PROPOSAL = "plan/proposals.d/nested/P999-new.yaml";
const RECORD = "id: P999\ntitle: bounded proposal\n";

function cashConfig(root: string): Config {
  return { root, claudeBin: "/unused", dailyCapUsd: 25,
    workerProviders: { enabled: ["claude", "codex", "cash"], cashFallbackWhenBlocked: true,
      cashEndpoint: "https://openai.example.test/" } };
}

/** Two provider dialects, with the real tool result fed into the next request. */
function writeConversation(model: string, paths: string[]) {
  const foundry = model.startsWith("claude-");
  const requests: Array<{ tools: Array<{ name?: string; function?: { name: string } }>; messages: Array<{
    role: string; content: string | Array<{ type: string; content: string }>;
  }> }> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const path = paths[requests.length - 1];
    const payload = foundry
      ? { id: `msg-${requests.length}`, stop_reason: path ? "tool_use" : "end_turn",
        content: path ? [{ type: "tool_use", id: `write-${requests.length}`, name: "write_file", input: { path, content: RECORD } }]
          : [{ type: "text", text: "proposal handled" }], usage: { input_tokens: 100, output_tokens: 20 } }
      : { id: `chat-${requests.length}`, choices: [{ message: path ? { tool_calls: [{ id: `write-${requests.length}`,
        type: "function", function: { name: "write_file", arguments: JSON.stringify({ path, content: RECORD }) } }] }
        : { content: "proposal handled" }, finish_reason: path ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 20 } };
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  const toolResult = (turn: number): unknown => {
    const message = requests[turn]!.messages.at(-1)!;
    if (typeof message.content === "string") return JSON.parse(message.content);
    assert.equal(message.content[0]!.type, "tool_result");
    return JSON.parse(message.content[0]!.content);
  };
  return { requests, fetchImpl, toolResult };
}

async function cashWrites(t: TestContext, model: string, paths: string[]) {
  const { cwd } = worktree(t);
  const conversation = writeConversation(model, paths);
  const result = await spawnOpenWeightWorker({ cwd, workerHome: join(cwd, "home"), prompt: "create a proposal record",
    tools: [...cashDivertToolsForLane("retro")!], ...dispatchLaneWriteFields("retro"),
    maxTurns: paths.length + 1, cashSqueezed: true, env: CASH_ENV, fetchImpl: conversation.fetchImpl,
  }, cashConfig(cwd), { model, effort: "low" });
  assert.equal(result.isError, false, result.stderr);
  assert.equal(result.text, "proposal handled");
  assert.equal(result.numTurns, paths.length + 1);
  assert.equal(conversation.requests.length, paths.length + 1);
  return { cwd, ...conversation };
}

test("W1-T19047 criterion 2: the diverted retro's first request declares write_file", async (t) => {
  const root = ownedFixtureDir(t, "t19047-cash-routing").dir;
  writeFixedClaudeTable(root);
  let diverted = 0;
  await driveRetro(t, async (args) => {
    if (diverted > 0) return;
    const before = readFileSync(join(args.cwd, "MASTER-PLAN.md"), "utf8");
    const conversation = writeConversation("claude-opus-5-5", ["MASTER-PLAN.md", PROPOSAL]);
    const now = Date.now();
    const result = await spawnWorker({ ...args, config: cashConfig(root), env: CASH_ENV, maxTurns: 3,
      providerRouting: {
        now: () => now, writeStatus: () => {},
        readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: now }),
        readClaude: async () => ({ provider: "claude", readable: false, windows: [], detail: "fixture blocked" }),
        readCodex: async () => ({ provider: "codex", readable: false, windows: [], detail: "fixture blocked" }),
        spawnOpenWeight: async (cashArgs, config, selection) => {
          diverted++;
          assert.deepEqual(cashArgs.writeScope, ["plan/proposals.d"]);
          assert.equal(cashArgs.tools?.includes("Write"), true);
          return spawnOpenWeightWorker({ ...cashArgs, workerEnv: {}, env: CASH_ENV, fetchImpl: conversation.fetchImpl }, config, selection);
        },
      },
    });
    assert.equal(result.isError, false, result.stderr);
    assert.equal(readFileSync(join(args.cwd, "MASTER-PLAN.md"), "utf8"), before);
    assert.ok(conversation.requests[0]!.tools.some((tool) => tool.name === "write_file"));
    assert.deepEqual(conversation.toolResult(1), { refused: writeScopeRefusal(args.cwd, ["plan/proposals.d"], "MASTER-PLAN.md") });
    assert.deepEqual(conversation.toolResult(2), { written: PROPOSAL });
    assert.equal(readFileSync(join(args.cwd, PROPOSAL), "utf8"), RECORD);
  });
  assert.equal(diverted, 1, "the real retro spawn went through the blocked-auction cash fallback");
});

test("W1-T19047 criterion 3: a cash write outside plan/proposals.d returns a refusal and writes nothing", async (t) => {
  for (const model of ["gpt-oss-120b", "claude-opus-5-5"]) {
    const { cwd, toolResult } = await cashWrites(t, model, ["forbidden/nested/new.yaml", PROPOSAL]);
    const refused = toolResult(1) as { refused: string };
    assert.match(refused.refused, /Write is limited to plan\/proposals\.d\//);
    assert.deepEqual(refused, { refused: writeScopeRefusal(cwd, ["plan/proposals.d"], "forbidden/nested/new.yaml") });
    assert.equal(existsSync(join(cwd, "forbidden")), false, "even the parent directory is not created");
    assert.deepEqual(toolResult(2), { written: PROPOSAL });
    assert.equal(readFileSync(join(cwd, PROPOSAL), "utf8"), RECORD, "a refused write permits a successful retry");
  }
});

test("W1-T19047 criterion 4: a cash write under plan/proposals.d lands", async (t) => {
  for (const model of ["gpt-oss-120b", "claude-opus-5-5"]) {
    const { cwd, toolResult } = await cashWrites(t, model, [PROPOSAL]);
    assert.deepEqual(toolResult(1), { written: PROPOSAL });
    assert.equal(readFileSync(join(cwd, PROPOSAL), "utf8"), RECORD);
  }
});

function writeTool(cwd: string, path: string, writeScope?: readonly string[]) {
  return cashProvider.executeOpenWeightTool("write_file", { path, content: RECORD }, cwd, {}, cwd, undefined,
    { config: cashConfig(cwd), clock: fixedClock(Date.now()) }, false, writeScope);
}

test("W1-T19047 criterion 5: openWeightWritablePath still refuses an escaping path and the .git entry", async (t) => {
  const { cwd, outside } = worktree(t);
  const gitEntry = "gitdir: /harness/owned/git/worktrees/retro\n";
  writeFileSync(join(cwd, ".git"), gitEntry);
  symlinkSync(outside, join(cwd, "plan/proposals.d/escape"));
  for (const path of [join(outside, "new.yaml"), "plan/proposals.d/escape/new.yaml", ".git"]) {
    assert.throws(() => openWeightWritablePath(cwd, path), /escapes the worker cwd|worktree's \.git entry/);
    await assert.rejects(() => writeTool(cwd, path), /escapes the worker cwd|worktree's \.git entry/);
    const scoped = await writeTool(cwd, path, ["plan/proposals.d"]) as { refused: string };
    assert.match(scoped.refused, /Write is limited to plan\/proposals\.d\//);
  }
  assert.equal(existsSync(join(outside, "new.yaml")), false);
  assert.equal(readFileSync(join(cwd, ".git"), "utf8"), gitEntry);
});

test("W1-T19047 criterion 6: openWeightWritablePath admits a new nested path under the worktree", async (t) => {
  const { cwd } = worktree(t);
  const path = "src/new/nested/file.ts";
  assert.equal(openWeightWritablePath(cwd, path), join(cwd, path));
  assert.deepEqual(await writeTool(cwd, path), { written: path });
  assert.equal(readFileSync(join(cwd, path), "utf8"), RECORD);
});
