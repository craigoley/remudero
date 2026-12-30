/** W1-T16452 — on macOS a worker's sandbox may bind unix sockets under its own TMPDIR, and nowhere else. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withInstanceRegistryRuntime } from "#src/lib/instance-registry-selection.js";
import { WorkerSettingsError, validateWorkerSettings } from "#src/lib/settings.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { createClaudeExecutableCache, renderWorkerSettings, spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { claudeScratchRoot } from "#src/lib/worker-scratch.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TEMPLATE = join(REPO_ROOT, "settings", "worker.json");
const HOOKS = join(REPO_ROOT, "hooks");
const BASE = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false };

interface Rendered { sandbox: { network: Record<string, unknown> } }

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16452-`)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function render(dir: string, name: string, templatePath = TEMPLATE, workerTmpdir?: string, platform?: NodeJS.Platform): string {
  return renderWorkerSettings({ templatePath, hooksDir: HOOKS, outPath: join(dir, name), workerTmpdir, platform });
}

const withNetwork = (network: unknown) => ({ sandbox: { ...BASE, network } });

interface Spawned { settings: Rendered; fileSettings: Rendered; tmpBase: string | undefined; tmpBaseLived: boolean }

/** What a real `spawnWorker` hands the CLI for the committed template's render, with a fake SDK and no keychain read. */
async function spawned(dir: string, platform: NodeJS.Platform, env: Record<string, string> = {}): Promise<Spawned> {
  const priorHome = process.env.HOME;
  process.env.HOME = dir;
  let seen: Spawned | undefined;
  try {
    await spawnWorker({
      cwd: dir, settingsFile: render(dir, "rendered.json"), permissionMode: "bypassPermissions", prompt: "fixture",
      mountProvider: "claude", env,
      config: { root: dir, claudeBin: "/unused", workerHomeRoot: join(dir, "worker-home") },
      egress: { mode: "off", checkVersion: () => "fixture" },
      claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: {}, which: () => "/fake/claude", exists: () => true, canExecute: () => true } },
      keychain: {
        platform, envToken: "sk-ant-" + "oat01-fixture", exists: () => false, accountId: "fixture",
        readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4102444800000 } }),
      },
      queryFn: ((params: { options: { settings: Rendered; env: NodeJS.ProcessEnv } }) => {
        const tmpBase = params.options.env.CLAUDE_CODE_TMPDIR;
        const spawnFile = readdirSync(dir).find((name) => name.startsWith("rendered.json.") && name.endsWith(".json"));
        const fileSettings = spawnFile === undefined ? JSON.parse(readFileSync(join(dir, "rendered.json"), "utf8")) as Rendered
          : JSON.parse(readFileSync(join(dir, spawnFile), "utf8")) as Rendered;
        seen = { settings: params.options.settings, fileSettings, tmpBase, tmpBaseLived: tmpBase !== undefined && existsSync(tmpBase) };
        return (async function* () {
          yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "fixture", total_cost_usd: 0, num_turns: 1 };
        })();
      }) as unknown as SpawnWorkerArgs["queryFn"],
    } as SpawnWorkerArgs);
  } finally {
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
  }
  return seen!;
}

/** The CLI's per-uid directory below a CLAUDE_CODE_TMPDIR: the TMPDIR its sandboxed commands get. */
const sandboxTmpdir = (base: string) => join(base, `claude-${process.getuid!()}`);

function siblingSocketDir(tmpBase: string): string {
  return sandboxTmpdir(tmpBase);
}

test("W1-T19965 criterion 2: a darwin spawn's socket grant names only its own claude-uid directory", async (t) => {
  const dir = scratch(t);
  const one = await spawned(dir, "darwin");
  const two = await spawned(dir, "darwin");
  const shared = claudeScratchRoot({ env: {}, platform: "darwin" })!;

  for (const [worker, sibling] of [[one, two], [two, one]]) {
    const { settings, fileSettings, tmpBase, tmpBaseLived } = worker;
    assert.ok(tmpBase !== undefined && tmpBaseLived, "the spawn's own temp base exists while the worker runs");
    assert.ok(sibling.tmpBase !== undefined);
    assert.equal(dirname(tmpBase), shared);
    assert.deepEqual(settings.sandbox.network.allowUnixSockets, [sandboxTmpdir(tmpBase)]);
    assert.deepEqual(fileSettings.sandbox.network.allowUnixSockets, [sandboxTmpdir(tmpBase)]);
    for (const policy of [settings, fileSettings]) {
      const grants = policy.sandbox.network.allowUnixSockets;
      assert.ok(Array.isArray(grants));
      assert.equal(grants.includes(siblingSocketDir(sibling.tmpBase)), false, "the sibling's socket directory is excluded");
    }
    assert.equal("allowAllUnixSockets" in settings.sandbox.network, false);
    assert.doesNotThrow(() => validateWorkerSettings(settings));
    assert.equal(existsSync(tmpBase), false, "reaped with the spawn");
  }
  assert.notEqual(one.tmpBase, two.tmpBase, "no two workers are granted the same directory");

  const linux = await spawned(dir, "linux");
  assert.equal(linux.tmpBase, undefined, "linux keeps the CLI's default temp base");
  assert.equal("allowUnixSockets" in linux.settings.sandbox.network, false);
  assert.equal("allowUnixSockets" in linux.fileSettings.sandbox.network, false);
});

test("a darwin spawn whose caller set CLAUDE_CODE_TMPDIR is granted that one and it is left in place", async (t) => {
  const dir = scratch(t);
  const own = scratch(t);
  const { settings, fileSettings, tmpBase } = await spawned(dir, "darwin", { CLAUDE_CODE_TMPDIR: own });
  assert.equal(tmpBase, own);
  assert.deepEqual(settings.sandbox.network.allowUnixSockets, [sandboxTmpdir(own)]);
  assert.deepEqual(fileSettings.sandbox.network.allowUnixSockets, [sandboxTmpdir(own)]);
  assert.equal(existsSync(own), true, "the caller's directory is the caller's to remove");
});

interface SelectedSpawn { policyFile: unknown; policy: Rendered; tmpBase: string | undefined }

/** A real `spawnWorker` under a selected instance registry, whose policy reaches the SDK as a private file, not the render. */
async function spawnedSelected(dir: string, platform: NodeJS.Platform): Promise<SelectedSpawn> {
  const selected = join(dir, "private.yaml"), cwd = join(dir, "checkout"), publicTmp = join(dir, "public-tmp");
  const settingsFile = join(dir, "settings.json");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(publicTmp, { recursive: true });
  writeFileSync(selected, "instances:\n  worker:\n    github_repo: owner/repo\n    mode: shadow\n");
  writeFileSync(settingsFile, JSON.stringify(withNetwork({ allowedDomains: ["api.github.com"] })));
  const priorHome = process.env.HOME;
  process.env.HOME = dir;
  let seen: SelectedSpawn | undefined;
  try {
    await withInstanceRegistryRuntime(() => spawnWorker({
      cwd, settingsFile, permissionMode: "bypassPermissions", prompt: "fixture", mountProvider: "claude", env: { TMPDIR: publicTmp },
      config: { root: dir, claudeBin: "/unused", workerHomeRoot: join(dir, "worker-home") },
      egress: { mode: "off", checkVersion: () => "fixture" },
      claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: {}, which: () => "/fake/claude", exists: () => true, canExecute: () => true } },
      keychain: {
        platform, envToken: "sk-ant-" + "oat01-fixture", exists: () => false, accountId: "fixture",
        readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4102444800000 } }),
      },
      queryFn: ((params: { options: { settings: unknown; env: NodeJS.ProcessEnv } }) => {
        const policyFile = params.options.settings;
        const policy = JSON.parse(readFileSync(policyFile as string, "utf8")) as Rendered;
        seen = { policyFile, policy, tmpBase: params.options.env.CLAUDE_CODE_TMPDIR };
        return (async function* () {
          yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "fixture", total_cost_usd: 0, num_turns: 1 };
        })();
      }) as unknown as SpawnWorkerArgs["queryFn"],
    } as SpawnWorkerArgs), { envPath: selected });
  } finally {
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
  }
  return seen!;
}

test("a darwin spawn under a selected registry hands the SDK a policy file granting only its own TMPDIR", async (t) => {
  const darwin = await spawnedSelected(scratch(t), "darwin");
  assert.equal(typeof darwin.policyFile, "string", "a selected registry's policy reaches the SDK as a file");
  assert.ok(darwin.tmpBase !== undefined);
  assert.equal(dirname(darwin.tmpBase), claudeScratchRoot({ env: {}, platform: "darwin" })!);
  assert.deepEqual(darwin.policy.sandbox.network.allowUnixSockets, [sandboxTmpdir(darwin.tmpBase)]);
  assert.equal("allowAllUnixSockets" in darwin.policy.sandbox.network, false);
  assert.deepEqual(darwin.policy.sandbox.network.allowedDomains, ["api.github.com"], "the rest of the network policy is kept");

  const linux = await spawnedSelected(scratch(t), "linux");
  assert.equal(typeof linux.policyFile, "string");
  assert.equal("allowUnixSockets" in linux.policy.sandbox.network, false, "linux gets no unix-socket key");
});

test("validateWorkerSettings refuses allowAllUnixSockets true", () => {
  assert.throws(() => validateWorkerSettings(withNetwork({ allowAllUnixSockets: true })), /allowAllUnixSockets/);
  assert.doesNotThrow(() => validateWorkerSettings(withNetwork({ allowAllUnixSockets: false })));
});

test("validateWorkerSettings refuses a relative allowUnixSockets entry", () => {
  for (const sockets of [["tmp/s.sock"], ["/tmp/ok", "./s.sock"], ["~/s.sock"], [""], [7], "/tmp/not-a-list"]) {
    assert.throws(() => validateWorkerSettings(withNetwork({ allowUnixSockets: sockets })), /allowUnixSockets/, JSON.stringify(sockets));
  }
  assert.doesNotThrow(() => validateWorkerSettings(withNetwork({ allowUnixSockets: ["/private/tmp/claude-501"] })));
});

test("no worker settings render carries allowAllUnixSockets true", (t) => {
  const dir = scratch(t);
  const rendered = JSON.parse(readFileSync(render(dir, "committed.json"), "utf8")) as Rendered;
  assert.notEqual(rendered.sandbox.network.allowAllUnixSockets, true);

  const templatePath = join(dir, "open-template.json");
  writeFileSync(templatePath, JSON.stringify(withNetwork({ allowAllUnixSockets: true })));
  assert.throws(() => render(dir, "open.json", templatePath), WorkerSettingsError);
  assert.equal(existsSync(join(dir, "open.json")), false, "a refused template leaves no settings file behind");
});

test("a render grants only its explicit darwin worker TMPDIR", (t) => {
  const dir = scratch(t);
  const own = join(dir, "own");
  const rendered = JSON.parse(readFileSync(render(dir, "darwin.json", TEMPLATE, own, "darwin"), "utf8")) as Rendered;
  assert.deepEqual(rendered.sandbox.network.allowUnixSockets, [own]);
  const linux = JSON.parse(readFileSync(render(dir, "linux.json", TEMPLATE, own, "linux"), "utf8")) as Rendered;
  assert.equal("allowUnixSockets" in linux.sandbox.network, false);
});

test("validateWorkerSettings still refuses every sandbox input it refused before", () => {
  const sandbox = (extra: Record<string, unknown>) => ({ sandbox: { ...BASE, ...extra } });
  const refused: unknown[] = [
    null, [], {}, { sandbox: "on" },
    sandbox({ notARealKey: true }), sandbox({ allowedDomains: [] }),
    sandbox({ enabled: false }), sandbox({ failIfUnavailable: false }),
    sandbox({ allowUnsandboxedCommands: true }), sandbox({ allowUnsandboxedCommands: undefined }),
    sandbox({ allowNestedUserNamespaces: true }), sandbox({ allowNewRepositories: true }), sandbox({ limits: "network" }),
    sandbox({ network: "open" }), sandbox({ network: { notARealKey: true } }),
    sandbox({ network: { allowedDomains: ["example.invalid"] } }),
    sandbox({ filesystem: "open" }), sandbox({ filesystem: { notARealKey: true } }),
    sandbox({ excludedCommands: ["gh *"] }),
    { sandbox: BASE, permissions: { ask: ["Bash"] } },
    // The additions: the refused set only grows.
    sandbox({ network: { allowAllUnixSockets: true } }), sandbox({ network: { allowUnixSockets: ["s.sock"] } }),
  ];
  for (const input of refused) {
    assert.throws(() => validateWorkerSettings(input), WorkerSettingsError, JSON.stringify(input));
  }
  assert.doesNotThrow(() => validateWorkerSettings(sandbox({})));
});
