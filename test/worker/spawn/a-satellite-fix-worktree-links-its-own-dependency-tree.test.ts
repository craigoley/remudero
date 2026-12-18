import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { hashInstallInputs } from "#src/lib/install-hash.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  DEPS_INSTALL_TIMEOUT_MS,
  linkWorktreeNodeModules,
  linkWorktreeToolchain,
  resolveNodeModulesSource,
  type worktreeAdd,
} from "#src/lib/worker.js";

type Row = { step: string } & Record<string, unknown>;
type Deps = NonNullable<Parameters<typeof worktreeAdd>[4]>;

function packageFiles(dir: string, name: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", dependencies: { next: "15.0.0" } }));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({
    name, version: "1.0.0", lockfileVersion: 3,
    packages: { "": { name, version: "1.0.0", dependencies: { next: "15.0.0" } }, "node_modules/next": { version: "15.0.0" } },
  }));
}

function fixture(t: TestContext, name = "remudero-site", ownModules = false) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t16844-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, "repos", name);
  const installRoot = join(root, "install");
  const worktree = join(root, "worktree");
  const baseline = join(root, "baseline");
  const depsRoot = join(root, "deps");
  packageFiles(installRoot, "remudero");
  packageFiles(worktree, name);
  packageFiles(baseline, name);
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(installRoot, "node_modules"));
  if (ownModules) {
    packageFiles(repoDir, name);
    mkdirSync(join(repoDir, "node_modules"));
  }
  const rows: Row[] = [];
  const warnings: string[] = [];
  const installs: { dir: string; timeout: number }[] = [];
  const deps: Deps = {
    resolveSource: (dir) => resolveNodeModulesSource(dir, installRoot),
    log: (step, fields) => rows.push({ step, ...fields }),
    warn: (message) => warnings.push(message),
    installDependencies: (dir, timeout) => {
      installs.push({ dir, timeout });
      mkdirSync(join(dir, "node_modules", "next"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "next", "package.json"), '{"name":"next","version":"15.0.0"}');
    },
  };
  return { root, repoDir, installRoot, worktree, baseline, depsRoot, rows, warnings, installs, deps };
}

test("W1-T16844 criterion 1: a satellite fix worktree links its own lockfile-keyed dependency tree", (t) => {
  const f = fixture(t);
  assert.equal(existsSync(join(f.repoDir, "node_modules")), false);
  assert.equal(linkWorktreeNodeModules(f.repoDir, f.baseline, f.deps), "linked-lockfile-mismatch");
  assert.equal(realpathSync(join(f.baseline, "node_modules")), realpathSync(join(f.installRoot, "node_modules")));

  assert.equal(linkWorktreeToolchain(f.repoDir, f.worktree, f.deps), "linked");
  const hash = hashInstallInputs(f.worktree);
  const tree = join(f.depsRoot, "remudero-site", hash, "node_modules");
  assert.equal(readlinkSync(join(f.worktree, "node_modules")), realpathSync(tree));
  assert.equal(hashInstallInputs(dirname(tree)), hash);
  assert.deepEqual(JSON.parse(readFileSync(join(tree, "next", "package.json"), "utf8")), { name: "next", version: "15.0.0" });
  assert.equal(f.installs.length, 1);
  assert.equal(dirname(f.installs[0]!.dir), join(f.depsRoot, "remudero-site"));
  assert.equal(f.installs[0]!.timeout, DEPS_INSTALL_TIMEOUT_MS);
  assert.equal(f.rows.filter((row) => row.step === "deps.installed").length, 1);

  const reused = join(f.root, "reused");
  packageFiles(reused, "remudero-site");
  assert.equal(linkWorktreeToolchain(f.repoDir, reused, f.deps), "linked");
  assert.equal(realpathSync(join(reused, "node_modules")), realpathSync(tree));
  assert.equal(f.installs.length, 1);
  assert.equal(f.rows.filter((row) => row.step === "deps.reused").length, 1);

  const defaultResolved = join(f.root, "default-resolved");
  packageFiles(defaultResolved, "remudero-site");
  assert.equal(linkWorktreeToolchain(f.repoDir, defaultResolved), "linked");
  assert.equal(realpathSync(join(defaultResolved, "node_modules")), realpathSync(tree));
});

test("W1-T16844 criterion 2: a failed satellite install keeps the core link and records both failure rows", (t) => {
  const f = fixture(t);
  let attempts = 0;
  f.deps.installDependencies = () => { attempts++; throw new Error("installer exited 1: ETARGET"); };
  assert.equal(linkWorktreeToolchain(f.repoDir, f.worktree, { ...f.deps, depsRoot: f.depsRoot }), "linked-lockfile-mismatch");
  const source = join(f.installRoot, "node_modules");
  assert.equal(realpathSync(join(f.worktree, "node_modules")), realpathSync(source));
  assert.equal(attempts, 1);
  assert.deepEqual(f.rows, [
    { step: "deps.install_failed", package: "remudero-site", worktreePath: f.worktree, stage: "install", reason: "installer exited 1: ETARGET", fallback: source },
    { step: "worktree.node_modules_cross_package", worktree_package: "remudero-site", worktreePath: f.worktree, node_modules_package: "remudero", node_modules_source: source },
  ]);
  assert.equal(existsSync(join(f.depsRoot, "remudero-site", hashInstallInputs(f.worktree), "node_modules")), false);
});

test("W1-T16844 criterion 3: core and clone-owned links preserve the original source and outcome without provisioning", (t) => {
  for (const [name, ownModules, mismatch] of [
    ["remudero", false, false],
    ["remudero", false, true],
    ["remudero-site", true, false],
    ["remudero-site", true, true],
  ] as const) {
    const f = fixture(t, name, ownModules);
    if (mismatch) {
      for (const dir of [f.worktree, f.baseline]) writeFileSync(join(dir, "package-lock.json"), "{}");
    }
    const original = linkWorktreeNodeModules(f.repoDir, f.baseline, f.deps);
    assert.equal(linkWorktreeToolchain(f.repoDir, f.worktree, f.deps), original);
    const source = realpathSync(join(ownModules ? f.repoDir : f.installRoot, "node_modules"));
    assert.equal(readlinkSync(join(f.baseline, "node_modules")), source);
    assert.equal(readlinkSync(join(f.worktree, "node_modules")), source);
    assert.equal(f.installs.length, 0);
    assert.deepEqual(f.rows, []);
    assert.equal(existsSync(f.depsRoot), false);
    assert.equal(linkWorktreeToolchain(f.repoDir, f.worktree, f.deps), "already-present");
  }
});
