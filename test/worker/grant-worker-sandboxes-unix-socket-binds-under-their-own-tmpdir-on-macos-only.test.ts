/** W1-T16452 — on macOS a worker's sandbox may bind unix sockets under its own TMPDIR, and nowhere else. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function render(dir: string, name: string, opts: { templatePath?: string; workerTmpdir?: string; platform?: NodeJS.Platform }): string {
  return readFileSync(renderWorkerSettings({ templatePath: TEMPLATE, hooksDir: HOOKS, outPath: join(dir, name), ...opts }), "utf8");
}

const withNetwork = (network: unknown) => ({ sandbox: { ...BASE, network } });

test("a darwin render grants unix-socket binds under the worker TMPDIR only", (t) => {
  const dir = scratch(t);
  const workerTmpdir = join(dir, "claude-501");
  const plain = render(dir, "plain.json", { platform: "linux" });
  const granted = JSON.parse(render(dir, "darwin.json", { platform: "darwin", workerTmpdir })) as Rendered;

  assert.deepEqual(granted.sandbox.network.allowUnixSockets, [workerTmpdir]);
  assert.equal("allowAllUnixSockets" in granted.sandbox.network, false);
  const { allowUnixSockets: _grant, ...network } = granted.sandbox.network;
  assert.deepEqual({ ...granted, sandbox: { ...granted.sandbox, network } }, JSON.parse(plain), "nothing else moves");
  assert.doesNotThrow(() => validateWorkerSettings(granted));

  assert.equal(render(dir, "linux.json", { platform: "linux", workerTmpdir }), plain, "linux writes no unix-socket key");
  // No caller in src passes `workerTmpdir`: the default is what a production render grants.
  const untold = JSON.parse(render(dir, "untold.json", { platform: "darwin" })) as Rendered;
  assert.deepEqual(untold.sandbox.network.allowUnixSockets, [claudeScratchRoot({ platform: "darwin" })]);
});

/** The settings the SDK is handed by a real `spawnWorker`, with a fake SDK and no keychain read. */
async function settingsHandedToCli(t: TestContext, platform: NodeJS.Platform): Promise<{ settings: Rendered; base: string }> {
  const dir = scratch(t);
  const settingsFile = join(dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: BASE }));
  const priorHome = process.env.HOME;
  process.env.HOME = dir;
  let seen: unknown;
  try {
    await spawnWorker({
      cwd: dir, settingsFile, permissionMode: "bypassPermissions", prompt: "fixture", mountProvider: "claude",
      env: { CLAUDE_CODE_TMPDIR: dir },
      config: { root: dir, claudeBin: "/unused", workerHomeRoot: join(dir, "worker-home") },
      egress: { mode: "off", checkVersion: () => "fixture" },
      claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: {}, which: () => "/fake/claude", exists: () => true, canExecute: () => true } },
      keychain: {
        platform, envToken: "sk-ant-oat01-fixture", exists: () => false, accountId: "fixture",
        readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4102444800000 } }),
      },
      queryFn: ((params: { options: { settings: unknown } }) => {
        seen = params.options.settings;
        return (async function* () {
          yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "fixture", total_cost_usd: 0, num_turns: 1 };
        })();
      }) as unknown as SpawnWorkerArgs["queryFn"],
    } as SpawnWorkerArgs);
  } finally {
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
  }
  return { settings: seen as Rendered, base: dir };
}

test("a darwin spawn hands the CLI a unix-socket grant for its own sandbox TMPDIR, and a linux spawn none", async (t) => {
  const darwin = await settingsHandedToCli(t, "darwin");
  assert.deepEqual(darwin.settings.sandbox.network?.allowUnixSockets, [join(darwin.base, `claude-${process.getuid!()}`)]);

  const linux = await settingsHandedToCli(t, "linux");
  assert.equal(linux.settings.sandbox.network?.allowUnixSockets, undefined);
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
  for (const platform of ["darwin", "linux"] as const) {
    const rendered = JSON.parse(render(dir, `${platform}.json`, { platform, workerTmpdir: dir })) as Rendered;
    assert.notEqual(rendered.sandbox.network.allowAllUnixSockets, true, platform);

    const templatePath = join(dir, "open-template.json");
    writeFileSync(templatePath, JSON.stringify(withNetwork({ allowAllUnixSockets: true })));
    const out = `open-${platform}.json`;
    assert.throws(() => render(dir, out, { templatePath, platform, workerTmpdir: dir }), WorkerSettingsError);
    assert.equal(existsSync(join(dir, out)), false, "a refused template leaves no settings file behind");
  }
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
