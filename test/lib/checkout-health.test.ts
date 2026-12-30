import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { readCheckoutHealth } from "#src/lib/checkout-health.js";
import { doctorCommand } from "#src/lib/report-commands.js";
import type { Check } from "#src/lib/doctor.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-02-02T12:00:00Z");
const TRACKING = "refs/remotes/origin/main";

function commitAt(repo: GitRepo, date: string) {
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  execFileSync("git", ["-c", "maintenance.auto=false", "-c", "commit.gpgsign=false", "-C", repo.dir, "commit", "-qm", date], {
    env: { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  return repo.git("rev-parse", "HEAD");
}

function snapshot(path: string): unknown {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isDirectory()) return [stat.mtimeMs, readdirSync(path).sort().map((name) => [name, snapshot(join(path, name))])];
  if (stat.isSymbolicLink()) return realpathSync(path);
  return [stat.mtimeMs, readFileSync(path)];
}

async function report(root: string, repoRoot: string, nowMs = NOW, json = true) {
  const output: string[] = [];
  await doctorCommand(json ? ["--json"] : [], {
    repoRoot,
    loadConfig: () => ({ root, claudeBin: "unused" }),
    nowMs,
    readLedgerLines: () => [{ ts: new Date(nowMs).toISOString() }],
    liveInflightRuns: () => [],
    readLockFiles: () => ({ locks: [] }),
    readMemInfo: () => ({}),
    readWorkerProcesses: () => ({ count: 0, processes: [] }),
    readTestSlotHolds: () => ({ records: [] }),
    launchd: { platform: "linux" },
    out: (line) => output.push(line),
  });
  return output.join("\n");
}

function warnings(output: string): Check[] {
  return (JSON.parse(output).checks as Check[]).filter((check) =>
    /^checkout-(index|alternate|update-blocked)$/.test(check.name) && check.verdict === "WARN");
}

test("W1-T17606 criterion 1: test/lib/checkout-health.test.ts reports current checkout evidence through Doctor without modifying it", async (t) => {
  const root = realpathSync(ownedFixtureDir(t, "checkout-health").dir);
  const home = join(root, "account");
  const operatorRepos = join(home, "Remudero", "repos");
  mkdirSync(operatorRepos, { recursive: true });
  mkdirSync(join(root, "repos"));
  mkdirSync(join(root, "worktrees"));
  const clone = (name: string) => originWithClone(join(root, "repos", name), {
    scope: t, seed: { "edited.txt": "original", "unrelated.txt": "base" },
  }).clone;
  const main = clone("main");
  const base = main.git("rev-parse", "HEAD");
  const worktree = (name: string) => main.addWorktree(join(root, "worktrees", name), name, base);
  const missing = worktree("missing-index");
  const empty = worktree("zero-index");
  const unknown = worktree("unknown-index");
  const blocked = worktree("blocked");
  const staged = worktree("staged-block");
  const untracked = worktree("untracked");
  const clean = worktree("plain-lag");
  const unrelated = worktree("unrelated-dirt");
  const diverged = worktree("diverged");
  const registry = main.addWorktree(join(main.dir, ".git", "operator-plan-workspaces", "registered"), "registered", base);
  const indexPath = (repo: GitRepo) => repo.git("rev-parse", "--path-format=absolute", "--git-path", "index");
  unlinkSync(indexPath(missing));
  unlinkSync(indexPath(registry));
  empty.git("read-tree", "--empty");
  writeFileSync(indexPath(unknown), "not an index");
  writeFileSync(join(blocked.dir, "edited.txt"), "preserve this edit");
  writeFileSync(join(staged.dir, "edited.txt"), "staged local work");
  staged.git("add", "edited.txt");
  blocked.git("update-index", "--split-index");
  const sharedIndex = blocked.git("rev-parse", "--shared-index-path");
  const stamp = new Date(NOW - 7 * 86400_000);
  utimesSync(resolve(blocked.dir, sharedIndex), stamp, stamp);
  writeFileSync(join(untracked.dir, "incoming.txt"), "local untracked work");
  writeFileSync(join(unrelated.dir, "unrelated.txt"), "unrelated edit");
  writeFileSync(join(diverged.dir, "edited.txt"), "local commit");
  diverged.git("add", "edited.txt");
  diverged.git("commit", "-qm", "diverged");
  writeFileSync(join(diverged.dir, "edited.txt"), "dirty too");
  writeFileSync(join(main.dir, "edited.txt"), "incoming edit");
  writeFileSync(join(main.dir, "incoming.txt"), "incoming addition");
  main.git("add", ".");
  const oldest = commitAt(main, "2026-02-01T12:00:00Z");
  writeFileSync(join(main.dir, "tip.txt"), "recent tip");
  main.git("add", "tip.txt");
  main.git("update-ref", TRACKING, commitAt(main, "2026-02-02T11:00:00Z"));

  const external = gitRepo({ scope: t });
  const outside = join(realpathSync(external.dir), ".git", "objects");
  const borrower = join(operatorRepos, "external-alternates");
  external.git("clone", "--quiet", "--shared", external.dir, borrower);
  const alternates = join(borrower, ".git", "objects", "info", "alternates");
  const alias = join(root, "lender link");
  symlinkSync(outside, alias);
  writeFileSync(alternates, `${relative(dirname(dirname(alternates)), outside)}\n${JSON.stringify(alias)}\n${join(root, "vanished")}\n`);
  assert.equal(external.git("-C", borrower, "cat-file", "-t", "HEAD"), "commit");
  const approved = clone("approved-lender");
  writeFileSync(join(approved.dir, ".git", "objects", "info", "alternates"), join(main.dir, ".git", "objects") + "\n");
  const emptyHead = clone("empty-head");
  emptyHead.git("rm", "-q", "edited.txt", "unrelated.txt");
  emptyHead.git("commit", "-qm", "empty tree");
  unlinkSync(indexPath(emptyHead));
  const noRef = clone("unknown-tracking");
  noRef.git("update-ref", "-d", TRACKING);
  writeFileSync(join(noRef.dir, "edited.txt"), "dirty without a usable ref");
  const unborn = gitRepo({ scope: t, seedCommit: false });
  const bare = gitRepo({ scope: t, bare: true });

  const before = [snapshot(root), snapshot(outside)];
  const bin = join(ownedFixtureDir(t, "checkout-git-audit").dir, "bin");
  mkdirSync(bin);
  const native = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const calls = join(bin, "calls");
  writeFileSync(join(bin, "git"), `#!/bin/sh
printf '%s\\n' "$*" >> "${calls}"
exec "${native}" "$@"
`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  const previousHome = process.env.HOME;
  process.env.PATH = bin + ":" + previousPath;
  process.env.HOME = home;
  try {
    const findings = warnings(await report(root, main.dir, NOW + 1000));
    const named = (name: string, repo: GitRepo) => findings.filter((f) =>
      f.name === "checkout-" + name && f.measured.startsWith(repo.dir + ":"));
    assert.match(named("index", missing)[0]?.measured ?? "", /index is missing with a populated HEAD/);
    assert.match(named("index", empty)[0]?.measured ?? "", /index has zero entries with a populated HEAD/);
    assert.match(named("index", registry)[0]?.detail ?? "", /tracked edits.*index-only reset to HEAD/);
    const lenders = findings.filter((f) => f.name === "checkout-alternate" && f.measured.startsWith(borrower + ":"));
    assert.equal(lenders.length, 3);
    assert.equal(lenders.filter((f) => f.measured.includes(outside) && f.measured.includes("outside the approved")).length, 2);
    assert.match(lenders[2]!.measured, /vanished.*unreadable/);
    assert.match(lenders[0]!.detail ?? "", /repack -a.*only after verifying local connectivity independently/);
    const block = named("update-blocked", blocked)[0];
    assert.ok(block, JSON.stringify(findings));
    assert.ok(block.measured.includes(oldest));
    assert.match(block.measured, /86401s.*predicted overwrite conflict.*edited\.txt/);
    assert.match(block.detail ?? "", /Preserve the local work.*before retrying/);
    assert.match(named("update-blocked", staged)[0]?.measured ?? "", /edited\.txt.*would be overwritten/);
    assert.match(named("update-blocked", untracked)[0]?.measured ?? "", /incoming\.txt.*would be overwritten/);
    assert.equal(findings.length, 9, JSON.stringify(findings));
    for (const repo of [main, clean, unrelated, unknown, diverged, approved, emptyHead, noRef]) {
      assert.ok(!findings.some((f) => f.measured.startsWith(repo.dir + ":")), repo.dir);
    }
    assert.ok(!warnings(await report(root, main.dir)).some((f) => f.name === "checkout-update-blocked"));
    for (const repo of [bare, unborn]) {
      const findings = warnings(await report(join(repo.dir, "empty-config"), repo.dir));
      assert.ok(!findings.some((f) => f.measured.startsWith(repo.dir + ":")));
    }
    const text = await report(root, main.dir, NOW + 1000, false);
    assert.ok(text.includes(blocked.dir));
    assert.match(text, /\[WARN\] checkout-update-blocked.*86401s/);
    assert.match(text, /Preserve the local work named above before retrying the update/);
    assert.doesNotMatch(readFileSync(calls, "utf8"), /(?:^| )(?:pull|fetch|reset|repack|update-index|update-ref)(?: |$)/m);
    assert.deepEqual([snapshot(root), snapshot(outside)], before);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

function isolatedCheckoutRoot(t: TestContext): string {
  const root = realpathSync(ownedFixtureDir(t, "checkout-health").dir);
  t.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return root;
}

function denied(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`cannot read ${path}`), { code: "EACCES", path });
}

test("Mac discovery reports an eligible Developer checkout and continues past unreadable scan directories", (t) => {
  const root = isolatedCheckoutRoot(t);
  t.mock.property(process, "platform", "darwin");
  const developer = join(root, "Developer");
  const eligible = join(developer, "remudero-operator");
  const unrelated = join(developer, "another-project");
  const unreadable = join(root, "worktrees", "unreadable");
  const hidden = join(unreadable, "hidden-checkout");
  const managed = join(root, "worktrees", "managed");
  mkdirSync(developer);
  mkdirSync(unreadable, { recursive: true });
  const { clone } = originWithClone(eligible, { scope: t, seed: { "tracked.txt": "base" } });
  for (const path of [unrelated, hidden, managed]) clone.git("clone", "-q", eligible, path);
  for (const path of [eligible, unrelated, hidden, managed]) unlinkSync(join(path, ".git", "index"));

  const openDirectory = fs.opendirSync;
  const inaccessible = new Set([unreadable]);
  t.mock.method(fs, "opendirSync", (path: string) => {
    if (inaccessible.has(path)) throw denied(path);
    return openDirectory(path);
  });
  syncBuiltinESMExports();

  const measurements = () => readCheckoutHealth(root, root, NOW).map((finding) => finding.measured).sort();
  const missing = (path: string) => `${path}: ${join(path, ".git", "index")} is missing with a populated HEAD`;
  assert.deepEqual(measurements(), [missing(eligible), missing(managed)]);
  inaccessible.add(developer);
  assert.deepEqual(measurements(), [missing(managed)]);
});

test("alternate warnings distinguish an unreadable store from unverified ownership", (t) => {
  const root = isolatedCheckoutRoot(t);
  const repo = gitRepo({ scope: t });
  const objects = join(realpathSync(repo.dir), ".git", "objects");
  const alternates = join(objects, "info", "alternates");
  const blockedStore = join(root, "inaccessible");
  const unverifiedOwner = join(root, "unverified");
  const unverifiedStore = join(unverifiedOwner, "objects");
  const approvedStore = join(root, "approved");
  for (const path of [blockedStore, unverifiedStore, approvedStore]) mkdirSync(path, { recursive: true });
  writeFileSync(alternates, `${blockedStore}\n${unverifiedStore}\n${approvedStore}\n`);

  const access = fs.accessSync;
  const stat = fs.statSync;
  t.mock.method(fs, "accessSync", (path: fs.PathLike, mode?: number) => {
    if (path === blockedStore) throw denied(blockedStore);
    access(path, mode);
  });
  t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
    if (args[0] === unverifiedOwner) throw denied(unverifiedOwner);
    return stat(...args);
  });
  syncBuiltinESMExports();

  const prefix = `${realpathSync(repo.dir)}: ${alternates} points to `;
  assert.deepEqual(readCheckoutHealth(repo.dir, root, NOW).map((finding) => finding.measured), [
    `${prefix}${blockedStore} (unreadable object directory)`,
    `${prefix}${unverifiedStore} outside the approved owner boundary`,
  ]);
});

test("checkout inspection skips a refused git directory and propagates an unexpected pinning throw", (t) => {
  const root = isolatedCheckoutRoot(t);
  const worktrees = join(root, "worktrees");
  const malformed = join(worktrees, "malformed");
  mkdirSync(malformed, { recursive: true });
  const marker = join(malformed, ".git");
  writeFileSync(marker, "not a gitdir pointer\n");
  const { clone } = originWithClone(join(worktrees, "valid"), { scope: t, seed: { "tracked.txt": "base" } });
  const index = join(clone.dir, ".git", "index");
  unlinkSync(index);
  assert.deepEqual(readCheckoutHealth(root, root, NOW).map((finding) => finding.measured), [
    `${clone.dir}: ${index} is missing with a populated HEAD`,
  ]);

  const { dev, ino } = lstatSync(marker);
  const stat = fs.fstatSync;
  const unexpected = Symbol("unexpected pinning failure");
  t.mock.method(fs, "fstatSync", (fd: number) => {
    const result = stat(fd);
    if (result.dev === dev && result.ino === ino) throw unexpected;
    return result;
  });
  syncBuiltinESMExports();
  assert.throws(() => readCheckoutHealth(root, root, NOW), (error) => error === unexpected);
});

test("the disposable update probe honors a linked worktree's sparse checkout rules", (t) => {
  const root = isolatedCheckoutRoot(t);
  const { clone } = originWithClone(join(root, "upstream"), { scope: t, seed: { "tracked.txt": "base" } });
  const worktree = clone.addWorktree(join(root, "operator"), "operator");
  writeFileSync(join(clone.dir, "incoming.txt"), "upstream addition");
  clone.git("add", "incoming.txt");
  clone.git("update-ref", TRACKING, commitAt(clone, "2026-01-31T12:00:00Z"));
  writeFileSync(join(worktree.dir, "incoming.txt"), "local work");

  const blocked = () => readCheckoutHealth(worktree.dir, root, NOW).filter((finding) => finding.name === "checkout-update-blocked");
  assert.equal(blocked().length, 1);
  assert.match(blocked()[0]!.measured, /predicted overwrite conflict.*incoming\.txt/);
  worktree.git("sparse-checkout", "set", "--no-cone", "/tracked.txt");
  const before = snapshot(root);
  assert.deepEqual(blocked(), []);
  assert.deepEqual(snapshot(root), before);
});
