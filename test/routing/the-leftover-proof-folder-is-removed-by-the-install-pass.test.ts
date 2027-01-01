import assert from "node:assert/strict";
import { existsSync, lstatSync, lutimesSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { CODEX_LOGIN_LEFTOVER_MS, installCodexLogins } from "#src/lib/codex-fleet-login.js";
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
  return { root, scratchRoot, old, folder, stale, install };
}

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
