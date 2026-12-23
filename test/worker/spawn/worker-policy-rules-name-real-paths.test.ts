/** W1-T18166 — a worker policy's `~`-relative rules reach the CLI as the absolute paths they stand for. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexManagedDenyReadPaths, underManagedDenyRead } from "#src/lib/codex-prompt-only-cwd.js";
import { serviceTokensPath } from "#src/lib/serve.js";
import { WorkerSettingsError, validateWorkerSettings } from "#src/lib/settings.js";
import { resolveWorkerPolicyPaths } from "#src/lib/worker-policy-paths.js";
import { createClaudeExecutableCache, renderWorkerSettings, spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

interface Policy { permissions: { deny: string[] }; sandbox: { filesystem: { denyRead: string[]; denyWrite: string[] } } }
const TEMPLATE = join(REPO_ROOT, "settings", "worker.json");
const template = (): Policy => JSON.parse(readFileSync(TEMPLATE, "utf8")) as Policy;

/** The absolute paths the committed template's read rules stand for. */
function protectedPaths(root: string, operator: string): string[] {
  return [serviceTokensPath(root), ...[".ssh", ".aws", ".config/remudero", ".config/gh"].map((dir) => `${join(operator, dir)}/**`)];
}

async function policyHandedToCli(home: "inside config.root" | "elsewhere", egress: "off" | "observe"): Promise<{ policy: Policy; root: string; operator: string }> {
  const operator = realpathSync(mkdtempSync(join(tmpdir(), "rmd-policy-paths-")));
  const root = join(operator, "Remudero"), cwd = join(root, "worktrees", "run-1"), settingsFile = join(root, "worker.json");
  mkdirSync(cwd, { recursive: true });
  renderWorkerSettings({ templatePath: TEMPLATE, hooksDir: join(REPO_ROOT, "hooks"), outPath: settingsFile });
  const priorHome = process.env.HOME;
  let seen: unknown;
  process.env.HOME = operator;
  try {
    await spawnWorker({
      cwd, settingsFile, permissionMode: "bypassPermissions", prompt: "fixture", mountProvider: "claude",
      config: { root, claudeBin: "/unused", workerHomeRoot: join(home === "elsewhere" ? join(operator, "disk", "homes") : root, "worker-home") },
      egress: { mode: egress, checkVersion: () => "fixture" },
      claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: {}, which: () => "/fake/claude", exists: () => true, canExecute: () => true } },
      keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4102444800000 } }) },
      queryFn: ((params: { options: { settings: unknown } }) => {
        seen = params.options.settings;
        return (async function* () {
          yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "fixture", total_cost_usd: 0, num_turns: 1 };
        })();
      }) as unknown as SpawnWorkerArgs["queryFn"],
    } as SpawnWorkerArgs);
  } finally {
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
    rmSync(operator, { recursive: true, force: true });
  }
  return { policy: seen as Policy, root, operator };
}

async function assertRealPaths(home: "inside config.root" | "elsewhere"): Promise<void> {
  for (const egress of ["off", "observe"] as const) {
    const { policy, root, operator } = await policyHandedToCli(home, egress);
    const expected = protectedPaths(root, operator);
    assert.deepEqual([...policy.sandbox.filesystem.denyRead].sort(), [...expected].sort(), `the sandbox, egress ${egress}`);
    assert.deepEqual([...policy.permissions.deny].sort(), expected.map((path) => `Read(/${path})`).sort(), `the file tools, egress ${egress}`);
    assert.ok(policy.sandbox.filesystem.denyWrite.includes(join(root, "repos/*/.git/config")));
    assert.ok(policy.sandbox.filesystem.denyWrite.every((path) => path.startsWith(`${root}/repos/`)), "every write rule names a managed checkout");
    assert.doesNotThrow(() => validateWorkerSettings(policy));
  }
}

test("a Claude worker whose home is inside config.root is handed the real path of every protected target", async () => {
  await assertRealPaths("inside config.root");
});

test("a Claude worker whose home is elsewhere is handed the real path of every protected target", async () => {
  await assertRealPaths("elsewhere");
});

test("resolving a policy leaves no rule that climbs out of the worker's home and does not change its input", () => {
  const before = template();
  const resolved = resolveWorkerPolicyPaths(before, { root: "/fixture/op/Remudero", operatorHome: "/fixture/op" });
  const { $comment: _comment, ...rules } = resolved as Record<string, unknown>;
  assert.equal(JSON.stringify(rules).includes("~/.."), false);
  assert.deepEqual(before, template());
});

test("the operator home is the one supplied, not the parent of config.root", () => {
  const { sandbox } = resolveWorkerPolicyPaths(template(), { root: "/data/fleet", operatorHome: "/fixture/op" }) as unknown as Policy;
  assert.deepEqual([...sandbox.filesystem.denyRead].sort(), protectedPaths("/data/fleet", "/fixture/op").sort());
});

test("a target reached through a symlink is named by both of its paths", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rmd-policy-link-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "disk", "state"), { recursive: true });
  mkdirSync(join(dir, "op", ".config"), { recursive: true });
  mkdirSync(join(dir, "elsewhere"));
  writeFileSync(join(dir, "disk", "state", "service-tokens.json"), "{}");
  symlinkSync(join(dir, "disk"), join(dir, "root"));
  symlinkSync(join(dir, "elsewhere"), join(dir, "op", ".config", "remudero"));
  const { sandbox, permissions } = resolveWorkerPolicyPaths(template(), { root: join(dir, "root"), operatorHome: join(dir, "op") }) as unknown as Policy;
  for (const path of ["root/state/service-tokens.json", "disk/state/service-tokens.json", "op/.config/remudero/**", "elsewhere/**"]) {
    assert.ok(sandbox.filesystem.denyRead.includes(join(dir, path)), path);
    assert.ok(permissions.deny.includes(`Read(/${join(dir, path)})`), path);
  }
});

test("other rules and lists pass through unchanged, and a policy without lists resolves to itself", () => {
  const at = { root: "/r", operatorHome: "/o" };
  const policy = { permissions: { deny: ["Bash(rm *)", "Read(~/notes)", "WebFetch"], ask: [7] }, sandbox: { enabled: true, filesystem: { denyRead: ["~/x", "/abs"], flag: true } } };
  assert.deepEqual(resolveWorkerPolicyPaths(policy, at), policy);
  assert.deepEqual(resolveWorkerPolicyPaths({ sandbox: { enabled: true } }, at), { sandbox: { enabled: true } });
});

test("a directory name that a path rule cannot carry is refused, never written as a rule that matches nothing", () => {
  for (const [root, operatorHome] of [["/data/fleet(1)", "/o"], ["/r", "/home/a*b"]] as const) {
    assert.throws(() => resolveWorkerPolicyPaths(template(), { root, operatorHome }), WorkerSettingsError);
  }
});

test("the image's Codex policy denies every target the Claude policy does", () => {
  const managed = codexManagedDenyReadPaths(join(REPO_ROOT, "deploy", "codex-requirements.toml"));
  for (const path of protectedPaths("/home/node/Remudero", "/home/node")) {
    assert.ok(underManagedDenyRead(path.replace(/\/\*\*$/, ""), managed), path);
  }
});
