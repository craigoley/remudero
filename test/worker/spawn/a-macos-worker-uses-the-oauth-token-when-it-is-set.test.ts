import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureWorkerKeychain, WorkerKeychainError, workerKeychainPaths } from "#src/lib/worker-home.js";
import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, spawnWorker } from "#src/lib/worker.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const LOCKED = "security: SecKeychainSearchCopyNext: User interaction is not allowed.";
const TOKEN = "sk-ant-" + "oat01-fixture";
const REACHED_SDK = "w1-t15917: the spawn reached the SDK";

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15917-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: string[][] = [];
  // A login keychain locked the way an ssh session finds it: every read is refused.
  const runner = (argv: string[]): string => {
    calls.push(argv);
    throw new Error(LOCKED);
  };
  return { dir, runner, opts: { ...workerKeychainPaths(dir), loginKeychainPath: join(dir, "login.keychain-db"), runner, exists: () => false }, calls };
}

function withExportedToken(t: { after: (fn: () => void) => void }) {
  const prior = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  t.after(() => { if (prior === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = prior; });
  process.env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
}

// A darwin spawn with fake keychain seams and a fake SDK: reaching queryFn means the keychain gate let the spawn through.
function spawnOnDarwin(dir: string, keychain: Record<string, unknown>) {
  const settingsFile = join(dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  return spawnWorker({
    cwd: dir,
    permissionMode: "bypassPermissions",
    settingsFile,
    prompt: "unreachable: the fake SDK throws first",
    config: { claudeBin: "/unused", root: dir },
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: join(dir, "claude") }, home: dir, exists: () => true, canExecute: () => true, locations: [] },
    },
    keychain: { platform: "darwin", exists: () => false, ...keychain },
    queryFn: (() => { throw new Error(REACHED_SDK); }) as never,
  } as Parameters<typeof spawnWorker>[0]);
}

test("W1-T15917 criterion 1: a macos worker with the oauth token set skips login keychain provisioning", async (t) => {
  const { opts, calls, dir, runner } = fixture(t);
  const summary = ensureWorkerKeychain({ ...opts, envToken: TOKEN });
  assert.equal(summary.credential, "oauth-token");
  assert.equal(summary.provisioned, false);
  assert.deepEqual(calls, [], "the locked login keychain is never read");

  // The spawn path hands the token to the keychain gate: the spawn gets past it to the SDK, and no keychain read happens.
  await assert.rejects(() => spawnOnDarwin(dir, { runner, envToken: TOKEN }), (err: unknown) =>
    err instanceof Error && err.message.includes(REACHED_SDK));
  assert.deepEqual(calls, [], "the spawn never read the locked login keychain");

  // Hermetic: an exported token reaches only the spawn path. A direct call that names no token (the boot rung, the recovery
  // drill, the keychain suites) still provisions from the keychain, as does a spawn whose keychain seam names none.
  withExportedToken(t);
  assert.throws(() => ensureWorkerKeychain(opts), WorkerKeychainError);
  const readsBefore = calls.length;
  assert.ok(readsBefore > 0, "with no token passed, an exported one is not picked up");
  await assert.rejects(() => spawnOnDarwin(dir, { runner }), WorkerKeychainError);
  assert.ok(calls.length > readsBefore, "a faked keychain seam with no envToken ignores the exported token");
});

test("W1-T15917 criterion 2: a macos worker with no token and a locked keychain still refuses to spawn", (t) => {
  for (const envToken of [undefined, "", "   "]) {
    const { opts, calls } = fixture(t);
    assert.throws(() => ensureWorkerKeychain({ ...opts, envToken }), (err: unknown) =>
      err instanceof WorkerKeychainError && err.reasonClass === "login-keychain-locked");
    assert.ok(calls.length > 0, "with no token the login keychain is read, as before");
  }
});
