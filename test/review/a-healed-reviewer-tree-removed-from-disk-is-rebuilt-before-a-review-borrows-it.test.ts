import assert from "node:assert/strict";
import { lstatSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildHealedReviewerTree, resetHealedReviewerTrees } from "#src/lib/reviewer-health.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function fixture(t: TestContext) {
  resetHealedReviewerTrees();
  t.after(resetHealedReviewerTrees);
  const origin = gitRepo({ scope: t, kind: "healed-presence-origin" });
  writeFileSync(join(origin.dir, "reviewer.txt"), "healthy\n");
  origin.git("add", "reviewer.txt");
  origin.git("commit", "-qm", "healthy reviewer");
  writeFileSync(join(origin.dir, "reviewer.txt"), "regressed\n");
  origin.git("commit", "-qam", "reviewer regression");
  const offending = origin.git("rev-parse", "HEAD");
  const daemon = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "healed-presence-daemon" });
  const root = ownedFixtureDir(t, "healed-presence-trees").dir;
  const cuts: string[] = [];
  const removals: string[] = [];
  const cut = (_prefix: string, sha: string) => {
    const path = join(root, `healed-${cuts.length}`);
    daemon.git("worktree", "add", "-q", "--detach", path, sha);
    cuts.push(path);
    return path;
  };
  const remove = async (path: string) => {
    removals.push(path);
    daemon.git("worktree", "remove", "--force", path);
  };
  const build = () => buildHealedReviewerTree(daemon.dir, offending, cut, remove);
  return { daemon, offending, root, cuts, removals, cut, remove, build };
}

for (const removal of ["worktree remove", "directory removal"] as const) {
  test(`a removed memoized healed tree is rebuilt after ${removal}`, async (t) => {
    const f = fixture(t);
    const first = await f.build();
    assert.equal(first.state, "ready");
    assert.ok(first.state === "ready");
    if (removal === "worktree remove") {
      f.daemon.git("worktree", "remove", "--force", first.path);
    } else {
      rmSync(first.path, { recursive: true });
    }
    assert.equal(lstatSync(first.path, { throwIfNoEntry: false }), undefined);
    const rebuilt = await f.build();
    assert.equal(rebuilt.state, "ready");
    assert.ok(rebuilt.state === "ready");
    assert.notEqual(rebuilt.path, first.path);
    assert.equal(lstatSync(rebuilt.path).isDirectory(), true);
    assert.equal(f.cuts.length, 2);
    assert.deepEqual(await f.build(), rebuilt, "the replacement is memoized");
    assert.equal(f.cuts.length, 2);
  });
}

test("a removed memoized healed tree is rebuilt when its path becomes a symlink", async (t) => {
  const f = fixture(t);
  const first = await f.build();
  assert.ok(first.state === "ready");
  const moved = join(f.root, "moved-tree");
  renameSync(first.path, moved);
  symlinkSync(moved, first.path, "dir");
  const rebuilt = await f.build();
  assert.ok(rebuilt.state === "ready");
  assert.notEqual(rebuilt.path, first.path);
  assert.equal(lstatSync(rebuilt.path).isDirectory(), true);
  assert.equal(f.cuts.length, 2);
});

for (const kind of ["missing", "file", "symlink"] as const) {
  test(`a healed tree that cannot be proven present is unavailable: ${kind}`, async (t) => {
    const f = fixture(t);
    const path = join(f.root, kind === "missing" ? "healed-0" : "unusable-tree");
    if (kind === "file") writeFileSync(path, "not a directory\n");
    if (kind === "symlink") symlinkSync(f.daemon.dir, path, "dir");
    let cuts = 0;
    const cut = (prefix: string, sha: string) => {
      cuts++;
      if (kind === "missing") {
        const tree = f.cut(prefix, sha);
        rmSync(tree, { recursive: true });
        return tree;
      }
      return path;
    };
    const removals: string[] = [];
    const remove = (tree: string) => {
      removals.push(tree);
      throw new Error("reaper already removed this tree");
    };
    const expected = {
      state: "unavailable",
      originMainSha: f.offending,
      reason: "healed tree missing after cut",
    };
    assert.deepEqual(await buildHealedReviewerTree(f.daemon.dir, f.offending, cut, remove), expected);
    assert.deepEqual(removals, [path], "cleanup is attempted even when it fails");
    assert.deepEqual(await buildHealedReviewerTree(f.daemon.dir, f.offending, cut, remove), expected);
    assert.equal(cuts, 2, "absence is not memoized as ready or as a patch conflict");
    assert.equal(f.daemon.git("rev-parse", "HEAD"), f.offending);
    assert.equal(f.daemon.git("status", "--porcelain"), "");
  });
}

test("W1-T16179 criterion 3: a present clean tree based on origin/main is reused without a cut", async (t) => {
  const f = fixture(t);
  const first = await f.build();
  assert.ok(first.state === "ready");
  assert.equal(lstatSync(first.path).isDirectory(), true);
  assert.equal(f.daemon.git("-C", first.path, "status", "--porcelain", "-uno"), "");
  assert.equal(f.daemon.git("-C", first.path, "rev-parse", "HEAD^1"), f.offending);
  assert.deepEqual(await f.build(), first);
  assert.deepEqual(f.cuts, [first.path]);
  assert.deepEqual(f.removals, []);
});
