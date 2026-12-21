import "#test/setup/tmp-hygiene.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { removeOwnedTree } from "#src/lib/tmp.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function forceRepair(t: TestContext, dir: string) {
  const rm = fs.rmSync;
  let firstAttempt = true;
  return t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    if (path === dir && firstAttempt) {
      firstAttempt = false;
      throw Object.assign(new Error("first removal failed"), { code: "ENOTEMPTY" });
    }
    rm(path, options);
  });
}

test("W1-T13942 criterion 1: a stale directory check never lets repair chmod a symlink target", t => {
  const { dir: root } = ownedFixtureDir(t, "owned-tree-symlink-test");
  const owned = join(root, "owned");
  const outside = join(root, "outside");
  const link = join(owned, "entry");
  const seed = join(outside, "seed");
  fs.mkdirSync(owned);
  fs.mkdirSync(outside);
  fs.writeFileSync(seed, "outside content\n");
  fs.symlinkSync(outside, link, "dir");

  fs.chmodSync(outside, 0o555);
  try {
    const directoryStat = fs.lstatSync(outside);
    const lstat = fs.lstatSync;
    assert.ok(lstat(link).isSymbolicLink());
    const checked = t.mock.method(fs, "lstatSync", (path: fs.PathLike) =>
      path === link ? directoryStat : lstat(path));
    assert.ok(checked(link).isDirectory(), "the stale check reports the already-swapped link as a directory");
    const remove = forceRepair(t, owned);
    const open = fs.openSync;
    const opened = t.mock.method(fs, "openSync", (path: fs.PathLike, flags: string | number, mode?: fs.Mode) =>
      open(path, flags, mode));

    assert.deepEqual(removeOwnedTree(owned), { ok: true });
    assert.equal(remove.mock.callCount(), 2);
    assert.equal(checked.mock.calls.filter(call => call.arguments[0] === link).length, 1);
    const linkOpen = opened.mock.calls.find(call => call.arguments[0] === link);
    assert.ok(linkOpen, "repair attempts to open the swapped-in link as a directory");
    assert.equal(Number(linkOpen.arguments[1]) & fs.constants.O_NOFOLLOW, fs.constants.O_NOFOLLOW);
    assert.equal(fs.existsSync(owned), false);
    assert.equal(fs.statSync(outside).mode, directoryStat.mode);
    assert.deepEqual(fs.readdirSync(outside), ["seed"]);
    assert.equal(fs.readFileSync(seed, "utf8"), "outside content\n");
  } finally {
    fs.chmodSync(outside, 0o755);
  }
});

test("W1-T13942 criterion 2: repair still makes a three-deep read-only tree writable and removes it", t => {
  const { dir: root } = ownedFixtureDir(t, "owned-tree-readonly-test");
  const owned = join(root, "owned");
  const dirs = [owned, join(owned, "a"), join(owned, "a", "b"), join(owned, "a", "b", "c")];
  try {
    for (const dir of dirs) {
      fs.mkdirSync(dir);
      const seed = join(dir, "seed");
      fs.writeFileSync(seed, "immutable seed\n");
      fs.chmodSync(seed, 0o444);
    }
    for (const dir of dirs) fs.chmodSync(dir, 0o555);

    const remove = forceRepair(t, owned);
    const chmod = t.mock.method(fs, "fchmodSync");
    assert.deepEqual(removeOwnedTree(owned), { ok: true });
    assert.equal(remove.mock.callCount(), 2);
    assert.deepEqual(chmod.mock.calls.map(call => Number(call.arguments[1]) & 0o777), dirs.map(() => 0o755));
    assert.equal(fs.existsSync(owned), false);
  } finally {
    for (const dir of dirs) if (fs.existsSync(dir)) fs.chmodSync(dir, 0o755);
  }
});

test("repair reports an unexpected directory-open error without retrying removal", t => {
  const { dir } = ownedFixtureDir(t, "owned-tree-open-error-test");
  const remove = forceRepair(t, dir);
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
    if (path === dir) throw Object.assign(new Error("directory open failed"), { code: "EIO" });
    return open(path, flags, mode);
  });

  assert.deepEqual(removeOwnedTree(dir), { ok: false, reason: `${dir}: EIO: directory open failed` });
  assert.equal(remove.mock.callCount(), 1);
});
