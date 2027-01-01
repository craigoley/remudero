import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createCodexLoginDir, installCodexLogins, readCodexInstallReceipt, requestCodexInstall, type CodexInstallPorts,
} from "#src/lib/codex-fleet-login.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const account = { key: "staged-account", label: "staged" };

function signIn(owner: string, refresh: string): Buffer {
  return Buffer.from(JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { id_token: "id", access_token: "access", refresh_token: refresh, login_owner_id: owner },
  }, null, 2) + "\n");
}

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "w1-t20531");
  const realHome = join(root, "home");
  const codexHome = join(root, "fleet");
  const scratchRoot = join(root, "scratch");
  mkdirSync(join(realHome, ".claude", "fleet-auth"), { recursive: true, mode: 0o700 });
  mkdirSync(codexHome);
  mkdirSync(scratchRoot);
  const file = join(codexHome, "auth.json");
  const before = signIn("old", "original");
  const staged = signIn("new", "staged");
  writeFileSync(file, before, { mode: 0o600 });

  async function install(ports: Pick<CodexInstallPorts, "readAccount" | "afterInstall">) {
    const dir = createCodexLoginDir(realHome);
    writeFileSync(join(dir, "auth.json"), staged, { mode: 0o600 });
    requestCodexInstall(dir, { expiresAtMs: Date.now() + 60_000, account: account.key });
    await installCodexLogins({ realHome, codexHome, scratchRoot, report: () => undefined, ...ports });
    return readCodexInstallReceipt(dir);
  }

  return { codexHome, scratchRoot, file, before, staged, install };
}

test("W1-T20531 criterion 1: the fleet's sign-in is still the old bytes while the account read runs", async (t) => {
  const f = fixture(t);
  let during: Buffer | undefined;
  assert.deepEqual(await f.install({ readAccount: async () => {
    during = readFileSync(f.file);
    return account;
  } }), { outcome: "installed" });
  assert.deepEqual(during, f.before);
});

test("W1-T20531 criterion 2: the account read's CODEX_HOME holds the staged bytes and is not the fleet's folder", async (t) => {
  const f = fixture(t);
  let home: string | undefined;
  let bytes: Buffer | undefined;
  let mode: number | undefined;
  assert.deepEqual(await f.install({ readAccount: async ({ env }) => {
    home = env.CODEX_HOME!;
    const auth = join(home, "auth.json");
    bytes = readFileSync(auth);
    mode = statSync(auth).mode & 0o777;
    return account;
  } }), { outcome: "installed" });
  assert.notEqual(home, f.codexHome);
  assert.deepEqual(bytes, f.staged);
  assert.equal(mode, 0o600);
});

test("W1-T20531 criterion 3: the scratch folder is under scratchRoot and is gone after an installed and a refused login", async (t) => {
  const f = fixture(t);
  for (const outcome of ["installed", "refused"] as const) {
    let home = "";
    let mode: number | undefined;
    const receipt = await f.install({ readAccount: async ({ env }) => {
      home = env.CODEX_HOME!;
      mode = statSync(home).mode & 0o777;
      return outcome === "installed" ? account : undefined;
    } });
    assert.equal(receipt?.outcome, outcome);
    assert.equal(dirname(home), f.scratchRoot);
    assert.match(basename(home), /^rmd-codex-proof-/);
    assert.equal(mode, 0o700);
    assert.equal(existsSync(home), false);
    assert.deepEqual(readdirSync(f.scratchRoot), []);
  }
});

test("W1-T20531 criterion 4: the scratch folder holds the fleet's config.toml and no other file from the fleet folder", async (t) => {
  const f = fixture(t);
  const config = Buffer.from('model = "test-model"\n');
  writeFileSync(join(f.codexHome, "config.toml"), config);
  writeFileSync(join(f.codexHome, "history.jsonl"), "fleet history\n");
  mkdirSync(join(f.codexHome, "sessions"));
  let entries: string[] | undefined;
  let copied: Buffer | undefined;
  assert.deepEqual(await f.install({ readAccount: async ({ env }) => {
    entries = readdirSync(env.CODEX_HOME!).sort();
    copied = readFileSync(join(env.CODEX_HOME!, "config.toml"));
    return account;
  } }), { outcome: "installed" });
  assert.deepEqual(entries, ["auth.json", "config.toml"]);
  assert.deepEqual(copied, config);
});

test("W1-T20531 criterion 5: a rewrite after the install is refused as old-sign-in and its bytes are left alone", async (t) => {
  const f = fixture(t);
  const renewed = signIn("old", "renewed");
  let installed: Buffer | undefined;
  assert.deepEqual(await f.install({
    readAccount: async () => account,
    afterInstall: (file) => {
      installed = readFileSync(file);
      writeFileSync(file, renewed);
    },
  }), { outcome: "refused", reason: "old-sign-in" });
  assert.deepEqual(installed, f.staged);
  assert.deepEqual(readFileSync(f.file), renewed);
});

test("W1-T20531 criterion 6: a staged sign-in the read names is installed byte for byte", async (t) => {
  const f = fixture(t);
  let proven: Buffer | undefined;
  let installedAfterProof: Buffer | undefined;
  assert.deepEqual(await f.install({
    readAccount: async ({ env }) => {
      proven = readFileSync(join(env.CODEX_HOME!, "auth.json"));
      return account;
    },
    afterInstall: (file) => {
      assert.deepEqual(readFileSync(file), proven);
      installedAfterProof = readFileSync(file);
    },
  }), { outcome: "installed" });
  assert.deepEqual(installedAfterProof, f.staged);
  assert.deepEqual(readFileSync(f.file), f.staged);
});

test("W1-T20531 criterion 7: a refused install leaves the fleet's sign-in and folder as they were", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.codexHome, "config.toml"), 'model = "test-model"\n');
  const entries = readdirSync(f.codexHome).sort();
  let during: Buffer | undefined;
  assert.deepEqual(await f.install({ readAccount: async () => {
    during = readFileSync(f.file);
    return { ...account, key: "different-account" };
  } }), { outcome: "refused", reason: "old-sign-in" });
  assert.deepEqual(during, f.before);
  assert.deepEqual(readFileSync(f.file), f.before);
  assert.deepEqual(readdirSync(f.codexHome).sort(), entries);
});

test("W1-T20531 criterion 8: an unread account is refused as account-unread and leaves the fleet's sign-in as it was", async (t) => {
  const f = fixture(t);
  let during: Buffer | undefined;
  assert.deepEqual(await f.install({ readAccount: async () => {
    during = readFileSync(f.file);
    return undefined;
  } }), { outcome: "refused", reason: "account-unread" });
  assert.deepEqual(during, f.before);
  assert.deepEqual(readFileSync(f.file), f.before);
});

test("a proof error removes the scratch folder and leaves the fleet sign-in alone", async (t) => {
  const f = fixture(t);
  let home = "";
  assert.deepEqual(await f.install({ readAccount: async ({ env }) => {
    home = env.CODEX_HOME!;
    throw new Error("account read failed");
  } }), { outcome: "refused", reason: "install-failed" });
  assert.equal(dirname(home), f.scratchRoot);
  assert.equal(existsSync(home), false);
  assert.deepEqual(readFileSync(f.file), f.before);
});

test("an error after the fleet write restores the sign-in present at write time", async (t) => {
  const f = fixture(t);
  const renewed = signIn("old", "renewed during proof");
  assert.deepEqual(await f.install({
    readAccount: async () => {
      writeFileSync(f.file, renewed);
      return account;
    },
    afterInstall: () => { throw new Error("post-write check failed"); },
  }), { outcome: "refused", reason: "install-failed" });
  assert.deepEqual(readFileSync(f.file), renewed);

  rmSync(f.file);
  assert.deepEqual(await f.install({
    readAccount: async () => account,
    afterInstall: () => { throw new Error("post-write check failed"); },
  }), { outcome: "refused", reason: "install-failed" });
  assert.equal(existsSync(f.file), false);
});
