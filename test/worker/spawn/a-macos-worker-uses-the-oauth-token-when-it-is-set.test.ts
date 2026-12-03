import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureWorkerKeychain, WorkerKeychainError, workerKeychainPaths } from "#src/lib/worker-home.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const LOCKED = "security: SecKeychainSearchCopyNext: User interaction is not allowed.";

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15917-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: string[][] = [];
  // A login keychain locked the way an ssh session finds it: every read is refused.
  const runner = (argv: string[]): string => {
    calls.push(argv);
    throw new Error(LOCKED);
  };
  return { opts: { ...workerKeychainPaths(dir), loginKeychainPath: join(dir, "login.keychain-db"), runner, exists: () => false }, calls };
}

test("W1-T15917 criterion 1: a macos worker with the oauth token set skips login keychain provisioning", (t) => {
  const { opts, calls } = fixture(t);
  const summary = ensureWorkerKeychain({ ...opts, envToken: "sk-ant-oat01-fixture" });
  assert.equal(summary.credential, "oauth-token");
  assert.equal(summary.provisioned, false);
  assert.deepEqual(calls, [], "the locked login keychain is never read");

  // The spawn path passes no envToken: the default reads the process environment, as the CLI does.
  const prior = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  t.after(() => { if (prior === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = prior; });
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-fixture";
  assert.equal(ensureWorkerKeychain(opts).credential, "oauth-token");
  assert.deepEqual(calls, []);
});

test("W1-T15917 criterion 2: a macos worker with no token and a locked keychain still refuses to spawn", (t) => {
  for (const envToken of [undefined, "", "   "]) {
    const { opts, calls } = fixture(t);
    assert.throws(() => ensureWorkerKeychain({ ...opts, envToken }), (err: unknown) =>
      err instanceof WorkerKeychainError && err.reasonClass === "login-keychain-locked");
    assert.ok(calls.length > 0, "with no token the login keychain is read, as before");
  }
});
