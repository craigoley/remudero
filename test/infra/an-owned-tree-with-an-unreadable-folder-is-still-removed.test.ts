import "#test/setup/tmp-hygiene.js";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { removeOwnedTree } from "#src/lib/tmp.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T17220: makeWritable opens each folder with O_RDONLY before it changes the mode, and an owner without read
// permission on the folder cannot do that open (EACCES). Mode bits do not bind root, so the tests below make the
// open answer as it does for an owner: a folder whose mode lacks owner read refuses a reading open with EACCES.
// The no-read fallback opens with O_PATH on Linux (Node names no constant for it) and never takes a reading open.
const O_PATH = 0o10000000;

function isReadingOpen(flags: string | number): boolean {
  return process.platform !== "linux" || (Number(flags) & O_PATH) === 0;
}

function eacces(path: fs.PathLike): Error {
  return Object.assign(new Error(`EACCES: permission denied, open '${String(path)}'`), { code: "EACCES" });
}

/** The first removal of `dir` fails as it does for an owner, so the repair runs even under root. */
function forceRepair(t: TestContext, dir: string) {
  const rm = fs.rmSync;
  let firstAttempt = true;
  return t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    if (path === dir && firstAttempt) {
      firstAttempt = false;
      throw Object.assign(new Error("first removal failed"), { code: "EACCES" });
    }
    rm(path, options);
  });
}

/** A reading open of a folder its owner cannot read fails with EACCES, for root too. */
function ownerOpenSemantics(t: TestContext, before?: (path: fs.PathLike) => void) {
  const open = fs.openSync;
  const lstat = fs.lstatSync;
  return t.mock.method(fs, "openSync", (path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
    if (isReadingOpen(flags)) {
      before?.(path);
      const st = lstat(path, { throwIfNoEntry: false });
      if (st?.isDirectory() && (st.mode & 0o400) === 0) throw eacces(path);
    }
    return open(path, flags, mode);
  });
}

test("W1-T17220 criterion 1: an owned tree with an unreadable folder is still removed", t => {
  for (const mode of [0o000, 0o100, 0o311]) {
    const { dir: root } = ownedFixtureDir(t, `owned-tree-unreadable-${mode.toString(8)}`);
    const owned = join(root, "owned");
    const folder = join(owned, "a", "unreadable");
    fs.mkdirSync(join(folder, "inner"), { recursive: true });
    fs.writeFileSync(join(folder, "inner", "seed"), "seed\n");
    fs.chmodSync(folder, mode);
    try {
      const remove = forceRepair(t, owned);
      const opened = ownerOpenSemantics(t);
      assert.deepEqual(removeOwnedTree(owned), { ok: true }, `mode ${mode.toString(8)}`);
      assert.equal(remove.mock.callCount(), 2);
      assert.ok(opened.mock.calls.some(call => call.arguments[0] === folder), "the repair reached the unreadable folder");
      assert.equal(fs.existsSync(owned), false, `mode ${mode.toString(8)}`);
    } finally {
      t.mock.restoreAll();
      if (fs.existsSync(folder)) fs.chmodSync(folder, 0o755);
    }
  }
});

test("W1-T17220 criterion 2: a link swapped in for an unreadable folder leaves its target's mode alone", t => {
  const { dir: root } = ownedFixtureDir(t, "owned-tree-unreadable-swap");
  const owned = join(root, "owned");
  const folder = join(owned, "unreadable");
  const outside = join(root, "outside");
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, "seed"), "outside content\n");
  fs.chmodSync(folder, 0o000);
  fs.chmodSync(outside, 0o500);
  const targetMode = fs.statSync(outside).mode;
  try {
    const remove = forceRepair(t, owned);
    let swapped = false;
    // The reading open of the folder fails, and in that window the folder is replaced by a link to `outside`.
    ownerOpenSemantics(t, path => {
      if (path !== folder || swapped) return;
      swapped = true;
      fs.chmodSync(folder, 0o700);
      fs.rmdirSync(folder);
      fs.symlinkSync(outside, folder, "dir");
      // The open that follows sees the folder as it was found: unreadable.
      throw eacces(path);
    });

    assert.deepEqual(removeOwnedTree(owned), { ok: true });
    assert.ok(swapped, "the link was swapped in between the failed open and the mode change");
    assert.equal(remove.mock.callCount(), 2);
    assert.equal(fs.existsSync(owned), false);
    assert.equal(fs.statSync(outside).mode, targetMode, "the link's target keeps its mode");
    assert.deepEqual(fs.readdirSync(outside), ["seed"]);
  } finally {
    t.mock.restoreAll();
    fs.chmodSync(outside, 0o755);
  }
});

/** Run `fn` with process.platform reading `platform`. */
function asPlatform(platform: string, fn: () => void): void {
  const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...saved, value: platform });
  try {
    fn();
  } finally {
    Object.defineProperty(process, "platform", saved);
  }
}

test("on macOS the unreadable folder's mode changes by chmod -h, and a link found there is left alone", t => {
  const { dir: root } = ownedFixtureDir(t, "owned-tree-unreadable-darwin");
  const owned = join(root, "owned");
  const folder = join(owned, "unreadable");
  const outside = join(root, "outside");
  const link = join(owned, "linked");
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, link, "dir");
  fs.chmodSync(folder, 0o000);
  const onMac = process.platform === "darwin";
  try {
    forceRepair(t, owned);
    // A reading open of the link is made to fail as the folder's does, so both reach the no-read fallback.
    const open = fs.openSync;
    const lstat = fs.lstatSync;
    t.mock.method(fs, "openSync", (path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
      const st = lstat(path, { throwIfNoEntry: false });
      if (path === link || (st?.isDirectory() && (st.mode & 0o400) === 0)) throw eacces(path);
      return open(path, flags, mode);
    });
    // On a Mac the real /bin/chmod runs. Elsewhere it is stood in for by its documented effect: `-h` changes the
    // entry at the path (fchmodat with AT_SYMLINK_NOFOLLOW), and a link is never passed to it here.
    const exec = childProcess.execFileSync;
    const spawned = t.mock.method(childProcess, "execFileSync", ((file: string, args: readonly string[], options: unknown) => {
      if (onMac) return exec(file, args, options as childProcess.ExecFileSyncOptions);
      const target = args[args.length - 1];
      assert.equal(lstat(target).isSymbolicLink(), false);
      fs.chmodSync(target, lstat(target).mode | 0o700);
      return Buffer.alloc(0);
    }) as typeof childProcess.execFileSync);
    asPlatform("darwin", () => {
      assert.deepEqual(removeOwnedTree(owned), { ok: true });
    });
    assert.deepEqual(spawned.mock.calls.map(call => [call.arguments[0], call.arguments[1]]),
      [["/bin/chmod", ["-h", "u+rwx", "--", folder]]]);
    assert.equal(fs.existsSync(owned), false);
  } finally {
    t.mock.restoreAll();
    if (fs.existsSync(folder)) fs.chmodSync(folder, 0o755);
  }
});

test("where no no-read mode change exists, an unreadable folder is reported, not followed", t => {
  const { dir: root } = ownedFixtureDir(t, "owned-tree-unreadable-other");
  const owned = join(root, "owned");
  const folder = join(owned, "unreadable");
  fs.mkdirSync(folder, { recursive: true });
  fs.chmodSync(folder, 0o000);
  try {
    forceRepair(t, owned);
    ownerOpenSemantics(t);
    let result: ReturnType<typeof removeOwnedTree> | undefined;
    asPlatform("freebsd", () => {
      result = removeOwnedTree(owned);
    });
    assert.equal(result?.ok, false);
    assert.match(result && !result.ok ? result.reason : "", /EACCES/);
  } finally {
    t.mock.restoreAll();
    fs.chmodSync(folder, 0o755);
  }
});
