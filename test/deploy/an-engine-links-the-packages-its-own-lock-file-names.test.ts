// OBSERVED 2026-12-30: main's lock file moved, and from then on no engine was cut for it. A build ran from the engine before it, that
// engine linked the older packages, and the next engine was refused for not matching them, so every later child ran the older code too.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { ENGINE_RECORD, ensureEngineTree, newestCurrentEngine } from "#src/lib/engine-tree.js";
import { hashInstallInputs, installHashMarkerPath, installHoldsLockedPackages, lockedPackagesHash } from "#src/lib/install-hash.js";
import { childIdentity, RUN_CHILD_SCHEMA, writeSpec, writeStatus } from "#src/lib/run-child-contract.js";
import { storedDependencyTree, worktreeAddAsync } from "#src/lib/worker.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HASH = "b".repeat(64);
const [OLD, NEW] = ["7.0.2", "7.1.2"];
const lock = (version: string): string =>
  JSON.stringify({ name: "remudero", lockfileVersion: 3, packages: { "node_modules/typescript": { version } } });

/** What `npm ci` leaves in `dir` for `version`: the packages, and the lock npm keeps beside them. */
function install(dir: string, version: string): void {
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".package-lock.json"), lock(version));
}

/** A checkout whose packages are the old ones, and a main whose lock file asks for the new ones. */
function movedLock(t: TestContext) {
  const root = realpathSync(ownedFixtureDir(t, "engine-packages").dir);
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(dirname(repoDir));
  const { clone } = originWithClone(repoDir, { scope: t });
  const commit = (version: string): string => {
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "remudero", version: "1.0.0" }));
    writeFileSync(join(repoDir, "package-lock.json"), lock(version));
    clone.git("add", "package.json", "package-lock.json");
    clone.git("commit", "-q", "-m", `typescript ${version}`);
    return clone.git("rev-parse", "HEAD").trim();
  };
  const before = commit(OLD);
  install(repoDir, OLD);
  writeFileSync(installHashMarkerPath(repoDir), hashInstallInputs(repoDir));
  const sha = commit(NEW);
  clone.git("push", "-q", "origin", "HEAD:main");
  clone.git("reset", "-q", "--hard", before);

  const rows: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  const log = (step: string, fields?: Record<string, unknown>): void => { rows.push({ step, fields }); };
  const state = join(root, "state");
  const cut = () => ensureEngineTree(state, sha, HASH, {
    repoDir, storeRoot: join(root, "store"), materialize: () => ({ outcome: "hit", hash: HASH }), log,
  });
  /** A build's worktree of the new main, which installs the new packages as their own set. */
  const build = async (): Promise<string> => {
    const tree = join(root, "worktrees", "build");
    await worktreeAddAsync(repoDir, tree, "run-build", "origin/main", {
      refuseSamePackageLockfileMismatch: true, warn: () => {}, log, installDependencies: (dir) => { install(dir, NEW); },
    });
    return join(root, "deps", "remudero", lockedPackagesHash(tree), "node_modules");
  };
  const newest = () => newestCurrentEngine(state, sha, { repoDir, log, isCurrent: () => true });
  /** The checkout takes the new main and its packages stay the old ones. */
  const pull = (): void => { clone.git("reset", "-q", "--hard", "origin/main"); };
  return { root, repoDir, state, sha, rows, cut, build, newest, pull };
}

const packagesOf = (engine: string): string => readlinkSync(join(engine, "node_modules"));

test("an engine links the set a build installed for its lock file when the shared packages are older", async (t) => {
  const f = movedLock(t);
  const early = await f.cut();
  assert.deepEqual(early, { kind: "failed", reason: "node-modules-linked-lockfile-mismatch" }, "no set is installed yet");

  const set = await f.build();
  const built = await f.cut();
  assert.ok(built.kind === "built", JSON.stringify(built));
  assert.equal(packagesOf(built.root), set);
  const record = JSON.parse(readFileSync(join(built.root, ENGINE_RECORD), "utf8")) as { nodeModulesTarget?: string };
  assert.equal(record.nodeModulesTarget, set, "the record names the packages the engine really links");
  assert.equal((await f.newest())?.sha, f.sha, "a launch takes it");
});

test("an engine is not published on shared packages that fell behind the lock file beside them", async (t) => {
  const f = movedLock(t);
  f.pull();
  const early = await f.cut();
  assert.ok(early.kind === "failed");
  assert.equal(early.reason, `node-modules-of-another-lock: typescript is ${OLD} and the lock file asks for ${NEW}`);

  assert.equal(await f.newest(), undefined);

  const set = await f.build();
  const built = await f.cut();
  assert.ok(built.kind === "built", JSON.stringify(built));
  assert.equal(packagesOf(built.root), set);
});

test("a published engine left on other packages is cut again once its own set is there, unless a live run names it", async (t) => {
  const f = movedLock(t);
  const set = await f.build();
  const first = await f.cut();
  assert.ok(first.kind === "built", JSON.stringify(first));
  // The set it links now holds other packages, as a reinstall in place leaves them.
  install(dirname(set), OLD);
  assert.equal(await f.newest(), undefined, "no launch takes it");
  assert.equal((await f.cut()).kind, "present", "with nothing better to link it stays as it is");

  // The engine is re-pointed at the old shared packages, and its own set is whole again.
  rmSync(join(first.root, "node_modules"));
  const shared = join(f.repoDir, "node_modules");
  symlinkSync(shared, join(first.root, "node_modules"), "dir");
  const recordPath = join(first.root, ENGINE_RECORD);
  writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, "utf8")), nodeModulesTarget: shared }));
  install(dirname(set), NEW);

  const run = join(f.state, "runs", "run-live");
  mkdirSync(run, { recursive: true });
  const identity = childIdentity(process.pid);
  assert.ok(identity);
  writeStatus(run, {
    schema: RUN_CHILD_SCHEMA, runId: "run-live", identity, engineSha: f.sha, entryKind: "bundle", phase: "implement",
    heartbeatAt: Date.now(), state: "running",
  });
  writeSpec(run, {
    schema: RUN_CHILD_SCHEMA, runId: "run-live", taskId: "W1-T1", instance: "test", engine: { sourceHash: HASH, sha: f.sha },
    planSnapshotPath: "plan.yaml", reservationId: "fixture", options: {},
  });
  assert.deepEqual(await f.cut(), { kind: "failed", reason: "node-modules-of-another-lock: held; named by a live run" });
  assert.equal(packagesOf(first.root), shared, "a live run keeps its engine");

  rmSync(run, { recursive: true });
  const again = await f.cut();
  assert.ok(again.kind === "built", JSON.stringify(again));
  assert.equal(packagesOf(again.root), set);
  assert.match(String(f.rows.at(-1)?.fields?.replaced_unsafe_reason), /^node-modules-of-another-lock: typescript is 7\.0\.2/);
  assert.equal((await f.newest())?.sha, f.sha);
});

test("a stored package set is offered only for a named package whose exact packages it holds", async (t) => {
  const f = movedLock(t);
  const set = await f.build();
  const [deps, tree] = [join(f.root, "deps"), join(f.root, "worktrees", "build")];
  assert.equal(storedDependencyTree(deps, tree, 0), set);
  assert.equal(storedDependencyTree(deps, f.repoDir, 0), undefined, "nothing was installed for the old lock file");
  install(dirname(set), OLD);
  assert.equal(storedDependencyTree(deps, tree, 0), undefined, "the set no longer holds its packages");
  writeFileSync(join(tree, "package.json"), "{}");
  assert.equal(storedDependencyTree(deps, tree, 0), undefined, "a tree without a package name has no set");
});

/** A core-shaped checkout: a workspace of its own, and one dependency npm can install without a network. */
function workspaceCheckout(t: TestContext) {
  const root = realpathSync(ownedFixtureDir(t, "engine-workspace").dir);
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(dirname(repoDir));
  const { clone } = originWithClone(repoDir, { scope: t });
  // The lock file names each tarball by the same relative path, from the checkout and from the stored set.
  for (const version of ["1.0.0", "2.0.0"]) {
    const [source, tarball] = [join(root, `dep-${version}`), join(root, `dep-${version}.tgz`)];
    mkdirSync(join(source, "package"), { recursive: true });
    writeFileSync(join(source, "package", "package.json"), JSON.stringify({ name: "dep", version }));
    execFileSync("tar", ["-czf", tarball, "-C", source, "package"]);
    mkdirSync(join(root, "deps"), { recursive: true });
    copyFileSync(tarball, join(root, "deps", `dep-${version}.tgz`));
  }
  const commit = (version: string, scripts: Record<string, string> = {}): string => {
    const spec = `file:../../dep-${version}.tgz`;
    const manifest = { name: "remudero", version: "1.0.0", workspaces: ["packages/*"], dependencies: { dep: spec } };
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ ...manifest, scripts }));
    writeFileSync(join(repoDir, "package-lock.json"), JSON.stringify({ name: "remudero", version: "1.0.0", lockfileVersion: 3, requires: true, packages: {
      "": manifest,
      "node_modules/@remudero/client": { resolved: "packages/client", link: true },
      "node_modules/dep": { version, resolved: spec },
      "packages/client": { name: "@remudero/client", version: "0.1.0" },
    } }));
    mkdirSync(join(repoDir, "packages", "client"), { recursive: true });
    writeFileSync(join(repoDir, "packages", "client", "package.json"), JSON.stringify({ name: "@remudero/client", version: "0.1.0" }));
    clone.git("add", "package.json", "package-lock.json", "packages");
    clone.git("commit", "-q", "-m", `dep ${version}`);
    return clone.git("rev-parse", "HEAD").trim();
  };
  const publish = (): void => { clone.git("push", "-q", "origin", "HEAD:main"); };
  const npmCi = (): void => {
    execFileSync("npm", ["ci", "--offline", "--no-audit", "--no-fund"], { cwd: repoDir, stdio: "pipe" });
    writeFileSync(installHashMarkerPath(repoDir), hashInstallInputs(repoDir));
  };
  return { root, repoDir, clone, commit, publish, npmCi };
}

test("an engine links a set npm really installed for a repository that has workspaces", async (t) => {
  const f = workspaceCheckout(t);
  const before = f.commit("1.0.0");
  f.npmCi();
  f.commit("2.0.0");
  f.publish();
  f.clone.git("reset", "-q", "--hard", before);

  const tree = join(f.root, "worktrees", "build");
  await worktreeAddAsync(f.repoDir, tree, "run-build", "origin/main", { refuseSamePackageLockfileMismatch: true, warn: () => {} });
  const set = join(f.root, "deps", "remudero", lockedPackagesHash(tree), "node_modules");
  assert.equal(realpathSync(join(tree, "node_modules")), set, "the build installed its own set");
  const recorded = JSON.parse(readFileSync(join(set, ".package-lock.json"), "utf8")) as { packages: Record<string, unknown> };
  assert.deepEqual(Object.keys(recorded.packages), ["node_modules/dep"], "npm records no workspace in it");
  assert.equal(existsSync(join(set, "@remudero", "client", "package.json")), true, "its workspace is linked in beside them");

  const cut = (sha: string, hash: string) => ensureEngineTree(join(f.root, "state"), sha, hash, {
    repoDir: f.repoDir, storeRoot: join(f.root, "store"), materialize: () => ({ outcome: "hit", hash }),
  });
  const first = await cut(f.clone.git("rev-parse", "origin/main").trim(), HASH);
  assert.ok(first.kind === "built", JSON.stringify(first));
  assert.equal(packagesOf(first.root), set);

  // The next merge changes only a script: the same packages, so the same set, though the package files beside it differ.
  f.clone.git("reset", "-q", "--hard", "origin/main");
  const next = f.commit("2.0.0", { census: "true" });
  f.clone.git("reset", "-q", "--hard", before);
  const second = await cut(next, "c".repeat(64));
  assert.ok(second.kind === "built", JSON.stringify(second));
  assert.equal(packagesOf(second.root), set);

  const linkedClient = join(set, "@remudero", "client");
  rmSync(linkedClient);
  assert.equal(installHoldsLockedPackages(tree, set), false, "a workspace nothing links to is missing");
  symlinkSync(join(f.root, "gone"), linkedClient, "dir");
  assert.equal(installHoldsLockedPackages(tree, set), false, "and so is one whose link leads nowhere");
});
