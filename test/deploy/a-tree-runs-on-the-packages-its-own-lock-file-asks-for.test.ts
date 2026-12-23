// W1-T18437: OBSERVED 2026-12-23, after core moved from TypeScript 7.0 to 7.1. Review trees cut from the new code linked a daemon's older
// packages, and an engine cut from the old code linked newer ones. Every child started in either died at import.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ENGINE_RECORD, enginePath, newestCurrentEngine } from "#src/lib/engine-tree.js";
import { foreignPackage, hashInstallInputs } from "#src/lib/install-hash.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { matchTreePackages } from "#src/lib/worker.js";

type Packages = Record<string, Record<string, unknown>>;
const lock = (packages: Packages): string => JSON.stringify({ name: "remudero", lockfileVersion: 3, packages });
const typescript = (version: string): Packages => ({ "node_modules/typescript": { version } });

/** A package folder at `dir` whose lock file asks for `packages`. */
function tree(dir: string, packages: Packages): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"remudero","version":"1.0.0"}');
  writeFileSync(join(dir, "package-lock.json"), lock(packages));
  return dir;
}

/** What `npm ci` leaves behind: the packages, and the lock npm keeps beside them. */
function install(dir: string, packages: Packages): string {
  const modules = join(dir, "node_modules");
  mkdirSync(modules, { recursive: true });
  writeFileSync(join(modules, ".package-lock.json"), lock(packages));
  return modules;
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t18437-`)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = tree(join(root, "checkout"), typescript("7.0.2"));
  const installs: string[] = [];
  const rows: string[] = [];
  const deps = {
    depsRoot: join(root, "deps"), log: (step: string) => { rows.push(step); },
    installDependencies: (dir: string) => {
      installs.push(dir);
      install(dir, (JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")) as { packages: Packages }).packages);
    },
  };
  /** A review tree that asks for `version` and links the checkout's own packages. */
  const review = (name: string, version: string): string => {
    const dir = tree(join(root, name), typescript(version));
    symlinkSync(join(checkout, "node_modules"), join(dir, "node_modules"), "dir");
    return dir;
  };
  return { root, checkout, installs, rows, deps, review };
}

test("W1-T18437: a review tree gets the packages its own lock file asks for, installed once", (t) => {
  const f = fixture(t);
  const shared = install(f.checkout, typescript("7.0.2"));
  const first = f.review("first", "7.1.2");
  matchTreePackages(f.checkout, first, () => f.deps);
  assert.equal(foreignPackage(first), undefined);
  assert.equal(realpathSync(join(first, "node_modules")), join(f.deps.depsRoot, "remudero", hashInstallInputs(first), "node_modules"));
  assert.equal(foreignPackage(f.checkout), undefined, "the daemon's own packages are left as they are");
  assert.equal(realpathSync(join(f.checkout, "node_modules")), shared);

  const second = f.review("second", "7.1.2");
  matchTreePackages(f.checkout, second, () => f.deps);
  assert.equal(realpathSync(join(second, "node_modules")), realpathSync(join(first, "node_modules")));
  assert.equal(f.installs.length, 1, "the next tree with the same lock file reuses the set");
});

test("W1-T18437: a tree whose packages fit keeps the shared link and installs nothing", (t) => {
  const f = fixture(t);
  const shared = install(f.checkout, typescript("7.0.2"));
  const same = f.review("same", "7.0.2");
  writeFileSync(join(same, "package.json"), '{"name":"remudero","version":"1.0.0","scripts":{"new":"true"}}');
  matchTreePackages(f.checkout, same, () => f.deps);
  assert.equal(realpathSync(join(same, "node_modules")), shared);
  assert.deepEqual([f.installs, f.rows], [[], []]);
});

test("W1-T18437: a review tree whose packages cannot be installed is refused by name", (t) => {
  const f = fixture(t);
  install(f.checkout, typescript("7.0.2"));
  const dir = f.review("refused", "7.1.2");
  assert.throws(() => matchTreePackages(f.checkout, dir, () => ({ ...f.deps, installDependencies: () => { throw new Error("ETIMEDOUT registry"); } })),
    /typescript is 7\.0\.2 and the lock file asks for 7\.1\.2, and its own set could not be installed \(install\): .*ETIMEDOUT registry/);
});

test("W1-T18437: an engine is passed over while the installed packages are not its own", async (t) => {
  const f = fixture(t);
  const state = join(f.root, "state");
  const hash = "a".repeat(64);
  const sha = "b".repeat(40);
  const modules = install(f.checkout, typescript("7.1.2"));
  const engine = tree(enginePath(state, hash), typescript("7.0.2"));
  symlinkSync(modules, join(engine, "node_modules"), "dir");
  writeFileSync(join(engine, ENGINE_RECORD), JSON.stringify({ sha, sourceHash: hash, builtAt: 1, nodeModulesTarget: modules }));
  const skipped: unknown[] = [];
  const newest = () => newestCurrentEngine(state, sha, {
    repoDir: f.checkout, isCurrent: () => true, log: (step, extra) => { if (step === "engine.candidate_skipped") skipped.push(extra?.reason); },
  });
  assert.equal(await newest(), undefined);
  assert.deepEqual(skipped, ["node-modules-of-another-lock: typescript is 7.1.2 and the lock file asks for 7.0.2"]);

  install(f.checkout, typescript("7.0.2"));
  assert.equal((await newest())?.sourceHash, hash, "the same engine is used again once its packages are back");
});

test("W1-T18437: only a package that is really needed and really different counts", (t) => {
  const { checkout } = fixture(t);
  assert.equal(foreignPackage(checkout), undefined, "a tree with no install is not judged");
  install(checkout, typescript("7.0.2"));
  const ask = (packages: Packages) => { writeFileSync(join(checkout, "package-lock.json"), lock({ ...typescript("7.0.2"), ...packages })); return foreignPackage(checkout); };
  assert.equal(ask({ "": { version: "2.0.0" }, "node_modules/@x/win32": { version: "1.0.0", optional: true }, "node_modules/local": { link: true } }), undefined);
  assert.equal(ask({ "node_modules/added": { version: "1.0.0" } }), "added is missing and the lock file asks for 1.0.0");
  writeFileSync(join(checkout, "package-lock.json"), "{");
  assert.throws(() => foreignPackage(checkout), SyntaxError);
});
