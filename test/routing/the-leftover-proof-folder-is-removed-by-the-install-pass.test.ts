import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, lutimesSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  CODEX_LOGIN_LEFTOVER_MS, createCodexLoginDir, installCodexLogins, readCodexInstallReceipt, requestCodexInstall,
} from "#src/lib/codex-fleet-login.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "w1-t20532");
  const scratchRoot = join(root, "scratch");
  mkdirSync(scratchRoot);
  const now = Math.floor(Date.now() / 1_000) * 1_000;
  const old = new Date(now - CODEX_LOGIN_LEFTOVER_MS * 100);
  function folder(name: string, ageMs = CODEX_LOGIN_LEFTOVER_MS + 1_000) {
    const dir = join(scratchRoot, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "auth.json"), "test sign-in", { mode: 0o600 });
    const modified = new Date(now - ageMs);
    utimesSync(dir, modified, modified);
    return dir;
  }
  const stale = folder("rmd-codex-proof-stale");
  const install = () => installCodexLogins({
    realHome: join(root, "home"), codexHome: join(root, "fleet"), scratchRoot, clock: fixedClock(now),
  });
  return { root, scratchRoot, now, old, folder, stale, install };
}

test("W1-T20696 criterion 1: the cleanup failure line names no test path and says stale folders wait for the next pass", async (t) => {
  const f = fixture(t);
  const lines: string[] = [];
  await installCodexLogins({
    realHome: join(f.root, "home"), codexHome: join(f.root, "fleet"),
    scratchRoot: join(f.stale, "auth.json"), clock: fixedClock(f.now),
    report: (line) => { lines.push(line); },
  });
  assert.deepEqual(lines, ["codex-login: scratch cleanup failed; stale folders wait until the next install pass"]);
});

test("W1-T20696 criterion 3: a cleanup failure is reported once and the installs still complete" +
  " (W1-T20573 criterion 1: a scratch cleanup error does not prevent pending login requests from installing)", async (t) => {
  for (const operation of ["readdirSync", "lstatSync", "rmSync"] as const) {
    await t.test(operation, async (t) => {
      const f = fixture(t);
      const realHome = join(f.root, "home");
      const codexHome = join(f.root, "fleet");
      mkdirSync(join(realHome, ".claude", "fleet-auth"), { recursive: true, mode: 0o700 });
      mkdirSync(codexHome);
      const staged = JSON.stringify({ auth_mode: "chatgpt", tokens: {
        id_token: "id", access_token: "access", refresh_token: "refresh",
      } });
      const requests = Array.from({ length: 2 }, () => {
        const dir = createCodexLoginDir(realHome);
        writeFileSync(join(dir, "auth.json"), staged, { mode: 0o600 });
        requestCodexInstall(dir, { expiresAtMs: f.now + 60_000, account: "staged-account" });
        return dir;
      });
      const original = fs[operation];
      const target = operation === "readdirSync" ? f.scratchRoot : f.stale;
      let failures = 0;
      const fault = t.mock.method(fs, operation, ((path: fs.PathLike, ...args: unknown[]) => {
        if (path === target) {
          failures++;
          throw Object.assign(new Error(`EACCES: ${target} private sign-in`), { code: "EACCES" });
        }
        return Reflect.apply(original, fs, [path, ...args]);
      }) as typeof original);
      syncBuiltinESMExports();
      const lines: string[] = [];
      const report = (line: string) => { lines.push(line); };
      t.mock.method(console, "error", report);
      let reads = 0;
      try {
        await installCodexLogins({
          realHome, codexHome, scratchRoot: f.scratchRoot, clock: fixedClock(f.now),
          report: operation === "readdirSync" ? undefined : report,
          readAccount: async ({ env }) => {
            reads++;
            assert.equal(readFileSync(join(env.CODEX_HOME!, "auth.json"), "utf8"), staged);
            return { key: "staged-account", label: "staged" };
          },
        });
      } finally {
        fault.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(failures, 1, "the stale scratch sweep encountered the filesystem error");
      assert.equal(reads, requests.length);
      for (const dir of requests) {
        assert.deepEqual(readCodexInstallReceipt(dir), { outcome: "installed" });
        assert.equal(existsSync(`${dir}.request`), false);
        assert.equal(existsSync(`${dir}.claimed`), false);
      }
      assert.equal(readFileSync(join(codexHome, "auth.json"), "utf8"), staged);
      assert.deepEqual(lines, [
        "codex-login: scratch cleanup failed; stale folders wait until the next install pass",
        "codex-login: installed", "codex-login: installed",
      ]);
      assert.equal(existsSync(f.stale), true);
      await f.install();
      assert.equal(existsSync(f.stale), false, "a later pass retries stale scratch cleanup");
    });
  }
});

test("W1-T20712 criterion 1: a cleanup error does not skip later stale proof folders", async (t) => {
  const f = fixture(t);
  f.folder("rmd-codex-proof-another");
  const original = fs.rmSync;
  let failedPath: fs.PathLike | undefined;
  const fault = t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    if (failedPath === undefined) {
      failedPath = path;
      throw Object.assign(new Error("EACCES: stale proof folder"), { code: "EACCES" });
    }
    original(path, options);
  });
  syncBuiltinESMExports();
  try {
    await f.install();
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(f.scratchRoot).map((name) => join(f.scratchRoot, name)), [failedPath]);
});

test("W1-T20532 criterion 1: a leftover proof folder past the leftover window is removed by the next install pass", async (t) => {
  const f = fixture(t);
  const another = f.folder("rmd-codex-proof-another");
  assert.equal(existsSync(join(f.stale, "auth.json")), true);
  await f.install();
  assert.equal(existsSync(f.stale), false);
  assert.equal(existsSync(another), false);
  assert.deepEqual(readdirSync(f.scratchRoot), []);
});

test("W1-T20532 criterion 2: an entry without the proof prefix in the scratch root is never removed, however old", async (t) => {
  const f = fixture(t);
  const unrelated = f.folder("unrelated", CODEX_LOGIN_LEFTOVER_MS * 100);
  const nested = join(unrelated, "rmd-codex-proof-nested");
  mkdirSync(nested);
  utimesSync(nested, f.old, f.old);
  utimesSync(unrelated, f.old, f.old);
  const file = join(f.scratchRoot, "unrelated-file");
  const prefixedFile = join(f.scratchRoot, "rmd-codex-proof-file");
  for (const path of [file, prefixedFile]) {
    writeFileSync(path, "keep");
    utimesSync(path, f.old, f.old);
  }
  const target = join(f.root, "target");
  mkdirSync(target);
  writeFileSync(join(target, "auth.json"), "keep");
  utimesSync(target, f.old, f.old);
  const link = join(f.scratchRoot, "rmd-codex-proof-link");
  const dangling = join(f.scratchRoot, "rmd-codex-proof-dangling");
  symlinkSync(target, link);
  symlinkSync(join(f.root, "absent"), dangling);
  for (const path of [link, dangling]) lutimesSync(path, f.old, f.old);

  await f.install();
  assert.equal(existsSync(f.stale), false);
  assert.equal(readFileSync(join(unrelated, "auth.json"), "utf8"), "test sign-in");
  assert.equal(existsSync(nested), true);
  for (const path of [file, prefixedFile]) assert.equal(readFileSync(path, "utf8"), "keep");
  for (const path of [link, dangling]) assert.equal(lstatSync(path).isSymbolicLink(), true);
  assert.equal(readFileSync(join(target, "auth.json"), "utf8"), "keep");
});

test("W1-T20532 criterion 3: a proof folder inside the leftover window is kept", async (t) => {
  const f = fixture(t);
  const kept = [0, CODEX_LOGIN_LEFTOVER_MS - 1, CODEX_LOGIN_LEFTOVER_MS].map((age, i) =>
    f.folder(`rmd-codex-proof-kept-${i}`, age));
  await f.install();
  assert.equal(existsSync(f.stale), false);
  for (const dir of kept) assert.equal(readFileSync(join(dir, "auth.json"), "utf8"), "test sign-in");
});
