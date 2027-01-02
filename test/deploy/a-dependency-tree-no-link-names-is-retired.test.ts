/**
 * W1-T15920: provisionDependencyTree installs `<config.root>/deps/<package>/<hash>/` per lockfile and nothing removed one;
 * on 2026-12-03 the Azure host held 14 console trees and 7 site trees of about 460 MB, one linked. After a new install of a
 * package, each other tree of it that no link under `<config.root>` names and that has gone unused for DEPS_TREE_IDLE_MS is
 * retired; a linked, recently used, locked or unreadable-to-judge tree stays.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { hashInstallInputs } from "#src/lib/install-hash.js";
import { worktreeAdd } from "#src/lib/worker.js";
import { DEPS_RETIRE_SCAN_MARKER, DEPS_TREE_IDLE_MS, linkTargetsUnder, retireUnlinkedDependencyTrees, retireUnlinkedDependencyTreesAfterReuse, stampDependencyTreeUse } from "#src/lib/dependency-tree-retire.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type LogLine = { step: string } & Record<string, unknown>;
const HOUR = 3600_000;
const hex = (c: string) => c.repeat(64);

function newRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t15920-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** An installed tree at `<root>/deps/<pkg>/<hash>` last used `ageMs` ago. */
function tree(root: string, pkg: string, hash: string, ageMs: number): string {
  const dir = join(root, "deps", pkg, hash);
  mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  const at = new Date(Date.now() - ageMs);
  utimesSync(dir, at, at);
  return dir;
}

function satelliteUnderRoot(root: string, name: string): string {
  const seed = gitRepo({ kind: "w1-t15920-seed" });
  const deps = { next: "^15.0.0" };
  writeFileSync(join(seed.dir, "package.json"), JSON.stringify({ name, version: "0.0.0", dependencies: deps }, null, 2) + "\n");
  writeFileSync(join(seed.dir, "package-lock.json"), JSON.stringify({ name, version: "0.0.0", lockfileVersion: 3, requires: true,
    packages: { "": { name, version: "0.0.0", dependencies: deps }, "node_modules/next": { version: "15.0.0" } } }, null, 2) + "\n");
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  const origin = gitRepo({ bare: true, kind: "w1-t15920-origin" });
  seed.addRemote("origin", origin.dir);
  seed.git("push", "-q", "origin", "main");
  const repoDir = join(root, "repos", name);
  mkdirSync(join(root, "repos"), { recursive: true });
  renameSync(gitRepo({ cloneFrom: origin.dir, kind: "w1-t15920-clone" }).dir, repoDir);
  return repoDir;
}

test("W1-T15920 criterion 1: a new install retires each older tree of its package that no link names and that has gone unused", (t) => {
  const root = newRoot(t);
  const repoDir = satelliteUnderRoot(root, "remudero-site");
  const unlinked = tree(root, "remudero-site", hex("a"), 3 * 24 * HOUR);
  const linkedFromWorktree = tree(root, "remudero-site", hex("b"), 3 * 24 * HOUR);
  const linkedFromState = tree(root, "remudero-site", hex("c"), 3 * 24 * HOUR);
  const recent = tree(root, "remudero-site", hex("d"), HOUR);
  const otherPackage = tree(root, "remudero-console", hex("e"), 3 * 24 * HOUR);
  mkdirSync(join(root, "worktrees", "held"), { recursive: true });
  symlinkSync(join(linkedFromWorktree, "node_modules"), join(root, "worktrees", "held", "node_modules"));
  // a link anywhere under <config.root> keeps its tree, like a preserved hand continuation's original link
  mkdirSync(join(root, "state", "hand-continuations", "approve-1"), { recursive: true });
  symlinkSync(linkedFromState, join(root, "state", "hand-continuations", "approve-1", "original-shared-dependency-link"));

  const logs: LogLine[] = [];
  const wt = join(root, "worktrees", "new");
  worktreeAdd(repoDir, wt, "run-new", "origin/main", {
    log: (step, x) => logs.push({ step, ...(x ?? {}) }),
    installDependencies: (dir) => mkdirSync(join(dir, "node_modules", "next"), { recursive: true }),
  });
  const fresh = hashInstallInputs(wt);
  assert.equal(readlinkSync(join(wt, "node_modules")), join(root, "deps", "remudero-site", fresh, "node_modules"));
  assert.equal(existsSync(unlinked), false, "the unlinked, unused tree is retired");
  for (const kept of [linkedFromWorktree, linkedFromState, recent, otherPackage]) assert.equal(existsSync(kept), true, `${kept} stays`);
  assert.deepEqual(readdirSync(join(root, "deps", "remudero-site")).sort(), [hex("b"), hex("c"), hex("d"), fresh].sort(),
    "no staged copy or lock is left behind");
  const retired = logs.filter((l) => l.step === "deps.retired");
  assert.deepEqual(retired.map((l) => l.hash), [hex("a")]);
  assert.equal(retired[0]?.kept, fresh);
  assert.ok(Number(retired[0]?.size_bytes) > 0, "the retired bytes are recorded");

  // a later reuse stamps the tree it hands out, so it reads as recently used
  const before = statSync(join(root, "deps", "remudero-site", fresh)).mtimeMs;
  utimesSync(join(root, "deps", "remudero-site", fresh), new Date(Date.now() - 3 * 24 * HOUR), new Date(Date.now() - 3 * 24 * HOUR));
  worktreeAdd(repoDir, join(root, "worktrees", "again"), "run-again", "origin/main", { log: () => {} });
  assert.ok(statSync(join(root, "deps", "remudero-site", fresh)).mtimeMs >= before, "the reuse stamped the tree");
});

/** A deps root with one old unlinked tree, for the guard arms. */
function oneOld(t: TestContext): { root: string; pkgDir: string; old: string; logs: LogLine[]; log: (s: string, f: Record<string, unknown>) => void } {
  const root = newRoot(t);
  const old = tree(root, "pkg", hex("a"), 3 * 24 * HOUR);
  tree(root, "pkg", hex("f"), 0);
  const logs: LogLine[] = [];
  return { root, pkgDir: join(root, "deps", "pkg"), old, logs, log: (step, f) => logs.push({ step, ...f }) };
}

test("W1-T15920 criterion 2: a held install lock, an unreadable folder or link, a failed rename and a fresh stamp each keep the tree", (t) => {
  const lockHeld = oneOld(t);
  writeFileSync(join(lockHeld.pkgDir, `${hex("a")}.lock`), "123");
  assert.deepEqual(retireUnlinkedDependencyTrees(lockHeld.pkgDir, "pkg", hex("f"), { log: lockHeld.log }), []);
  assert.equal(existsSync(lockHeld.old), true);
  assert.equal(lockHeld.logs[0]?.reason, "its install lock is held");
  // a lock that fails for another reason says so, rather than claiming an install holds it
  const lockRefused = oneOld(t);
  const refusedLock = (): void => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); };
  assert.deepEqual(retireUnlinkedDependencyTrees(lockRefused.pkgDir, "pkg", hex("f"), { log: lockRefused.log, takeLock: refusedLock }), []);
  assert.equal(existsSync(lockRefused.old), true);
  assert.deepEqual(lockRefused.logs.map((l) => [l.step, l.reason]),
    [["deps.retire_deferred", "its install lock could not be taken (EACCES)"]]);

  const unreadable = oneOld(t);
  const denied = (dir: string): Dirent[] => {
    if (dir === unreadable.root) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return readdirSync(dir, { withFileTypes: true });
  };
  assert.deepEqual(retireUnlinkedDependencyTrees(unreadable.pkgDir, "pkg", hex("f"), { log: unreadable.log, readdir: denied }), []);
  assert.equal(existsSync(unreadable.old), true);
  assert.equal(unreadable.logs[0]?.step, "deps.retire_deferred");

  const badLink = oneOld(t);
  symlinkSync("/nowhere", join(badLink.root, "a-link"));
  const refused = () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
  assert.deepEqual(retireUnlinkedDependencyTrees(badLink.pkgDir, "pkg", hex("f"), { log: badLink.log, readlink: refused }), []);
  assert.equal(badLink.logs[0]?.step, "deps.retire_deferred");

  const renameFails = oneOld(t);
  const noRename = () => { throw new Error("EBUSY: rename refused"); };
  assert.deepEqual(retireUnlinkedDependencyTrees(renameFails.pkgDir, "pkg", hex("f"), { log: renameFails.log, rename: noRename }), []);
  assert.equal(existsSync(renameFails.old), true);
  assert.match(String(renameFails.logs[0]?.reason), /rename refused/);
  assert.equal(existsSync(join(renameFails.pkgDir, `${hex("a")}.lock`)), false, "the lock is released");

  // a reuse that stamps the tree after the scan wins: the stamp is read again under the lock
  const stamped = oneOld(t);
  let reads = 0;
  const mtimeMs = (p: string) => (p.endsWith(hex("a")) && ++reads > 1 ? Date.now() : statSync(p).mtimeMs);
  assert.deepEqual(retireUnlinkedDependencyTrees(stamped.pkgDir, "pkg", hex("f"), { log: stamped.log, mtimeMs }), []);
  assert.equal(existsSync(stamped.old), true);
  assert.deepEqual(stamped.logs.map((l) => [l.step, l.reason]), [["deps.retire_deferred", "it was used since the scan"]],
    "a reuse that wins the race is ledgered, not silent");

  const vanished = oneOld(t);
  const gone = () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); };
  assert.deepEqual(retireUnlinkedDependencyTrees(vanished.pkgDir, "pkg", hex("f"), { log: vanished.log, readdir: gone }), []);
  assert.equal(vanished.logs[0]?.step, "deps.retire_failed", "an unreadable package folder is ledgered, never thrown");
});

test("W1-T15920 criterion 3: the link scan skips the deps root, .git and real node_modules, and tolerates a link or folder that vanished", (t) => {
  const root = newRoot(t);
  for (const d of ["deps/pkg", ".git", "node_modules", "a"]) mkdirSync(join(root, d), { recursive: true });
  symlinkSync("/from-deps", join(root, "deps", "pkg", "l"));
  symlinkSync("/from-git", join(root, ".git", "l"));
  symlinkSync("/from-node-modules", join(root, "node_modules", "l"));
  symlinkSync("../target", join(root, "a", "l"));
  symlinkSync("/vanished", join(root, "a", "v"));
  const readlink = (p: string) => {
    if (p.endsWith("/v")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return readlinkSync(p);
  };
  const readdir = (dir: string): Dirent[] => {
    if (dir === join(root, "a")) return [...readdirSync(dir, { withFileTypes: true }), Object.assign(Object.create(null), {
      name: "gone", isSymbolicLink: () => false, isDirectory: () => true }) as Dirent];
    if (dir === join(root, "a", "gone")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return readdirSync(dir, { withFileTypes: true });
  };
  assert.deepEqual([...(linkTargetsUnder(root, join(root, "deps"), { readdir, readlink }) ?? [])], [join(root, "target")]);
  assert.equal(DEPS_TREE_IDLE_MS, 6 * HOUR);

  // stamping is advisory: a refused utimes never throws
  stampDependencyTreeUse(root, Date.now(), () => { throw new Error("EPERM"); });
});

test("W1-T16223 criterion 1: a reuse retires each older unlinked, unused tree of its package, with no new install", (t) => {
  const root = newRoot(t);
  const repoDir = satelliteUnderRoot(root, "remudero-site");
  const first = join(root, "worktrees", "first");
  worktreeAdd(repoDir, first, "run-first", "origin/main", {
    log: () => {}, installDependencies: (dir) => mkdirSync(join(dir, "node_modules", "next"), { recursive: true }),
  });
  const current = hashInstallInputs(first);
  rmSync(first, { recursive: true, force: true });
  rmSync(join(root, "deps", "remudero-site", DEPS_RETIRE_SCAN_MARKER), { force: true });
  const unlinked = tree(root, "remudero-site", hex("a"), 3 * 24 * HOUR);
  const linked = tree(root, "remudero-site", hex("b"), 3 * 24 * HOUR);
  mkdirSync(join(root, "worktrees", "held"), { recursive: true });
  symlinkSync(join(linked, "node_modules"), join(root, "worktrees", "held", "node_modules"));

  const logs: LogLine[] = [];
  const install = (): void => { throw new Error("a reuse must not install"); };
  worktreeAdd(repoDir, join(root, "worktrees", "reuse"), "run-reuse", "origin/main", { log: (step, x) => logs.push({ step, ...(x ?? {}) }), installDependencies: install });
  assert.deepEqual(logs.filter((l) => l.step.startsWith("deps.")).map((l) => l.step), ["deps.reused", "deps.retired"]);
  assert.equal(existsSync(unlinked), false, "the unlinked, unused tree is retired on reuse");
  assert.equal(existsSync(linked), true, "a linked tree stays");
  assert.equal(logs.find((l) => l.step === "deps.retired")?.kept, current);
});

test("W1-T16223 criterion 2: reuse-time retirement runs at most once per idle window, and an unreadable or unwritable marker keeps every tree", (t) => {
  const recent = oneOld(t);
  writeFileSync(join(recent.pkgDir, DEPS_RETIRE_SCAN_MARKER), "");
  assert.deepEqual(retireUnlinkedDependencyTreesAfterReuse(recent.pkgDir, "pkg", hex("f"), { log: recent.log }), []);
  assert.equal(existsSync(recent.old), true, "a scan inside the window is skipped");
  assert.deepEqual(recent.logs, []);

  const stale = oneOld(t);
  const marker = join(stale.pkgDir, DEPS_RETIRE_SCAN_MARKER);
  writeFileSync(marker, "");
  const old = new Date(Date.now() - DEPS_TREE_IDLE_MS - HOUR);
  utimesSync(marker, old, old);
  assert.deepEqual(retireUnlinkedDependencyTreesAfterReuse(stale.pkgDir, "pkg", hex("f"), { log: stale.log }), [hex("a")]);
  assert.ok(Date.now() - statSync(marker).mtimeMs < HOUR, "the marker is stamped");

  const unreadable = oneOld(t);
  const mtimeMs = (p: string): number => {
    if (p.endsWith(DEPS_RETIRE_SCAN_MARKER)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return statSync(p).mtimeMs;
  };
  assert.deepEqual(retireUnlinkedDependencyTreesAfterReuse(unreadable.pkgDir, "pkg", hex("f"), { log: unreadable.log, mtimeMs }), []);
  assert.equal(existsSync(unreadable.old), true);
  assert.deepEqual(unreadable.logs.map((l) => [l.step, l.reason]), [["deps.retire_deferred", "its scan marker could not be read (EACCES)"]]);

  const unwritable = oneOld(t);
  const stampScan = (): void => { throw Object.assign(new Error("EROFS"), { code: "EROFS" }); };
  assert.deepEqual(retireUnlinkedDependencyTreesAfterReuse(unwritable.pkgDir, "pkg", hex("f"), { log: unwritable.log, stampScan }), []);
  assert.equal(existsSync(unwritable.old), true);
  assert.deepEqual(unwritable.logs.map((l) => [l.step, l.reason]), [["deps.retire_deferred", "its scan marker could not be written (EROFS)"]]);
});

test("a removal that stopped after its rename is finished by the next pass, even when no other tree is due", (t) => {
  const f = oneOld(t);
  const stop = (): void => { throw new Error("the process was stopped"); };
  assert.deepEqual(retireUnlinkedDependencyTrees(f.pkgDir, "pkg", hex("f"), { remove: stop }), []);
  const staged = readdirSync(f.pkgDir).filter((name) => name.startsWith(".retired-"));
  assert.equal(staged.length, 1, "the tree is staged and its delete never ran");

  // a tree that still cannot be removed is ledgered and stays
  assert.deepEqual(retireUnlinkedDependencyTrees(f.pkgDir, "pkg", hex("f"), { log: f.log, remove: stop }), []);
  assert.deepEqual(f.logs.map((l) => [l.step, l.hash, l.resumed]), [["deps.retire_failed", hex("a"), true]]);
  assert.equal(existsSync(join(f.pkgDir, staged[0]!)), true);

  f.logs.length = 0;
  assert.deepEqual(retireUnlinkedDependencyTrees(f.pkgDir, "pkg", hex("f"), { log: f.log, bytes: () => 7 }), []);
  assert.equal(existsSync(join(f.pkgDir, staged[0]!)), false, "the staged tree is gone");
  assert.deepEqual(f.logs, [{ step: "deps.retired", package: "pkg", hash: hex("a"), size_bytes: 7, kept: hex("f"), resumed: true }]);
});

test("finishing interrupted removals leaves the tree in use and every folder that is no staged tree", (t) => {
  const f = oneOld(t);
  const staged = join(f.pkgDir, `.retired-${hex("b")}-1-x`);
  const kept = [".retired-notes", `.retired-${"b".repeat(63)}-1-x`, `.tmp-${hex("b")}-1-x`, hex("f")].map((name) => join(f.pkgDir, name));
  for (const dir of [staged, ...kept]) mkdirSync(dir, { recursive: true });
  retireUnlinkedDependencyTrees(f.pkgDir, "pkg", hex("f"), { log: f.log });
  assert.equal(existsSync(staged), false, "the staged tree is finished");
  for (const dir of kept) assert.equal(existsSync(dir), true, `${dir} stays`);
});
