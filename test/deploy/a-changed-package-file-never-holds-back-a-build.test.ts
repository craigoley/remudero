// W1-T7813: OBSERVED 2026-12-24. A merge changed one script line in core's package.json. The shared checkout could not be refreshed,
// because a retrospective still borrowed its packages, so core refused 14 builds in a row while up to 8 were allowed to run.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { hashInstallInputs, installHashMarkerPath, installHoldsLockedPackages } from "#src/lib/install-hash.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { worktreeAdd, worktreeAddAsync, WorktreeNodeModulesRefusedError } from "#src/lib/worker.js";
import { originWithClone } from "#test/helpers/git-repo.js";

type Packages = Record<string, Record<string, unknown>>;
const lock = (packages: Packages): string => JSON.stringify({ name: "remudero", lockfileVersion: 3, packages });
const typescript = (version: string): Packages => ({ "node_modules/typescript": { version } });
const manifest = (scripts: Record<string, string>): string => JSON.stringify({ name: "remudero", version: "1.0.0", scripts });

/** What `npm ci` leaves behind in `dir`: the packages, and the lock npm keeps beside them. */
function install(dir: string, packages: Packages): void {
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".package-lock.json"), lock(packages));
}

/** A checkout whose packages were installed for TypeScript 7.0.2, and a main that has since moved to `main`. */
function movedMain(t: TestContext, main: { scripts: Record<string, string>; typescript: string }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t7813-`)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "repos"));
  const repoDir = join(root, "repos", "remudero");
  const { clone } = originWithClone(repoDir, { scope: t });
  const commit = (scripts: Record<string, string>, version: string, message: string): void => {
    writeFileSync(join(repoDir, "package.json"), manifest(scripts));
    writeFileSync(join(repoDir, "package-lock.json"), lock(typescript(version)));
    clone.git("add", "package.json", "package-lock.json");
    clone.git("commit", "-q", "-m", message);
  };
  commit({}, "7.0.2", "before");
  const before = clone.git("rev-parse", "HEAD").trim();
  install(repoDir, typescript("7.0.2"));
  writeFileSync(installHashMarkerPath(repoDir), hashInstallInputs(repoDir));
  commit(main.scripts, main.typescript, "after");
  clone.git("push", "-q", "origin", "HEAD:main");
  clone.git("reset", "-q", "--hard", before);

  const rows: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  const installs: string[] = [];
  const deps = {
    refuseSamePackageLockfileMismatch: true, warn: () => {},
    log: (step: string, fields?: Record<string, unknown>) => { rows.push({ step, fields }); },
    installDependencies: (dir: string) => {
      installs.push(dir);
      install(dir, (JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")) as { packages: Packages }).packages);
    },
  };
  return { root, repoDir, shared: join(repoDir, "node_modules"), deps, rows, installs, tree: (name: string) => join(root, name) };
}

const linked = (worktree: string): string => realpathSync(join(worktree, "node_modules"));

test("W1-T7813: a build whose main changed only a script in package.json uses the shared packages", async (t) => {
  const f = movedMain(t, { scripts: { "census:new": "true" }, typescript: "7.0.2" });
  await worktreeAddAsync(f.repoDir, f.tree("build"), "run-build", "origin/main", f.deps);
  assert.notEqual(hashInstallInputs(f.tree("build")), readFileSync(installHashMarkerPath(f.repoDir), "utf8"), "the install inputs do differ");
  assert.equal(linked(f.tree("build")), f.shared);
  assert.deepEqual(f.installs, []);
});

test("W1-T7813: a build that needs other package versions gets its own set, installed once", async (t) => {
  const f = movedMain(t, { scripts: {}, typescript: "7.1.2" });
  await worktreeAddAsync(f.repoDir, f.tree("first"), "run-first", "origin/main", f.deps);
  const own = join(f.root, "deps", "remudero", hashInstallInputs(f.tree("first")), "node_modules");
  assert.equal(linked(f.tree("first")), own);
  assert.equal(installHoldsLockedPackages(f.tree("first"), own), true);
  assert.equal(installHoldsLockedPackages(f.repoDir, f.shared), true, "the shared packages are left as they are");

  worktreeAdd(f.repoDir, f.tree("second"), "run-second", "origin/main", f.deps);
  assert.equal(linked(f.tree("second")), own);
  assert.equal(f.installs.length, 1);
});

test("W1-T7813: a build whose own set cannot be installed is put off without a strike and links nothing", async (t) => {
  const f = movedMain(t, { scripts: {}, typescript: "7.1.2" });
  const failing = { ...f.deps, installDependencies: () => { throw new Error("ETIMEDOUT registry"); } };
  await assert.rejects(worktreeAddAsync(f.repoDir, f.tree("refused"), "run-refused", "origin/main", failing), (error: unknown) => {
    assert.ok(error instanceof WorktreeNodeModulesRefusedError);
    assert.equal(error.reasonClass, "blocked_toolchain");
    assert.match(error.message, /node_modules provisioning returned failed/);
    return true;
  });
  const failed = f.rows.find((row) => row.step === "deps.install_failed")?.fields;
  assert.equal(failed?.stage, "install");
  assert.match(String(failed?.reason), /ETIMEDOUT registry/);
  assert.throws(() => linked(f.tree("refused")), { code: "ENOENT" });
});

test("W1-T7813: an install counts as the locked one only with exactly those packages", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t7813-held-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const modules = join(root, "node_modules");
  const holds = (installed: Packages): boolean => { install(root, installed); return installHoldsLockedPackages(root, modules); };
  assert.equal(holds(typescript("7.0.2")), false, "no lock file to compare with");
  writeFileSync(join(root, "package-lock.json"), lock({ "": { version: "1.0.0" }, ...typescript("7.0.2") }));
  assert.equal(holds(typescript("7.0.2")), true);
  assert.equal(holds(typescript("7.1.2")), false);
  assert.equal(holds({}), false);
  assert.equal(holds({ ...typescript("7.0.2"), "node_modules/removed": { version: "1.0.0" } }), false);
  rmSync(join(modules, ".package-lock.json"));
  assert.equal(installHoldsLockedPackages(root, modules), false);
});
