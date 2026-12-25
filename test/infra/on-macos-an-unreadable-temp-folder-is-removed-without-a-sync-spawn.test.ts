import "#test/setup/tmp-hygiene.js";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { sweepStaleTempDirsAsync, withTempDir } from "#src/lib/tmp.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T17603: these run on Linux with process.platform reading "darwin". Mode bits do not bind root, so the first removal
// and the reading open are made to refuse the tree as they do for an owner. GNU chmod before 9.5 has no -h, so
// /bin/chmod is stood in for by a fake that honours it.

const SYNC_SPAWNS = ["execFileSync", "spawnSync", "execSync"] as const;
const UNREADABLE_MODES = [0o000, 0o100, 0o311];
/** A link target's mode: lacking owner write, so u+rwx would show. It is compared, never relied on to deny anything. */
const TARGET_MODE = 0o500;

function eacces(path: fs.PathLike): Error {
  return Object.assign(new Error(`EACCES: permission denied, rmdir '${String(path)}'`), { code: "EACCES" });
}

async function onMac<T>(fn: () => Promise<T>): Promise<T> {
  const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...saved, value: "darwin" });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", saved);
  }
}

/** Stands in for /bin/chmod: with -h a link is left alone, without it the link's target is changed. */
function fakeChmod(t: TestContext, before?: (path: string) => void, failure?: Error) {
  return t.mock.method(childProcess, "execFile", ((file: string, args: string[], done: (error: Error | null) => void) => {
    const path = args.at(-1)!;
    before?.(path);
    if (!failure && !(args.includes("-h") && fs.lstatSync(path).isSymbolicLink())) {
      fs.chmodSync(path, fs.statSync(path).mode | 0o700);
    }
    setImmediate(done, failure ?? null);
  }) as never);
}

/** Every synchronous spawn is recorded, whether it was imported by name or reached through the module. */
function watchSyncSpawns(t: TestContext) {
  const watched = SYNC_SPAWNS.map((name) => t.mock.method(childProcess, name));
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());
  return () => watched.reduce((calls, spawn) => calls + spawn.mock.callCount(), 0);
}

/** The first synchronous removal of each `rmd-macos-` temp dir, and each reading open of a folder its owner cannot
 * read, fail as they do for an owner, root included. */
function actAsOwner(t: TestContext) {
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
    const st = fs.lstatSync(path, { throwIfNoEntry: false });
    if (st?.isDirectory() && (st.mode & 0o400) === 0) throw eacces(path);
    return open(path, flags, mode);
  });
  const rm = fs.rmSync;
  const refused = new Set<string>();
  t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    if (basename(String(path)).startsWith("rmd-macos-") && !refused.has(String(path))) {
      refused.add(String(path));
      throw eacces(path);
    }
    rm(path, options);
  });
}

function seed(dir: string, mode: number): string {
  const folder = join(dir, "a", "unreadable");
  fs.mkdirSync(join(folder, "inner"), { recursive: true });
  fs.writeFileSync(join(folder, "inner", "seed"), "seed\n");
  fs.chmodSync(folder, mode);
  return folder;
}

function restore(...paths: string[]): void {
  for (const path of paths) if (fs.lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) fs.chmodSync(path, 0o755);
}

/** The sweep's fs surface, whose first removal refuses the tree. */
function refusingSweepFs() {
  let refused = false;
  const rm = async (path: fs.PathLike, options?: fs.RmOptions): Promise<void> => {
    if (!refused) {
      refused = true;
      throw eacces(path);
    }
    await fs.promises.rm(path, options);
  };
  return { readdir: fs.promises.readdir, stat: fs.promises.stat, rm };
}

const TWO_DAYS_ON = () => Date.now() + 2 * 24 * 60 * 60 * 1000;

test("on macOS an owned tree with an unreadable folder is removed without a sync spawn", async (t) => {
  for (const mode of UNREADABLE_MODES) {
    const label = `mode ${mode.toString(8)}`;
    const { dir: root } = ownedFixtureDir(t, `mac-unreadable-sweep-${mode.toString(8)}`);
    const owned = join(root, "rmd-macos-owned");
    const swept = seed(owned, mode);
    let scoped = "";
    let folder = "";
    try {
      const syncSpawns = watchSyncSpawns(t);
      const chmod = fakeChmod(t);
      actAsOwner(t);

      await onMac(() => withTempDir("macos-unreadable", (dir) => {
        scoped = dir;
        folder = seed(dir, mode);
      }));
      assert.equal(fs.existsSync(scoped), false, `${label}: withTempDir removed its tree`);

      const summary = await onMac(() => sweepStaleTempDirsAsync({ root, now: TWO_DAYS_ON, fsAsync: refusingSweepFs() }));
      assert.deepEqual(summary.removed, ["rmd-macos-owned"], `${label}: the sweep removed the stale tree`);
      assert.equal(fs.existsSync(owned), false, label);

      assert.deepEqual(
        chmod.mock.calls.map((call) => call.arguments.slice(0, 2)),
        [folder, swept].map((path) => ["/bin/chmod", ["-h", "--", "u+rwx", path]]),
        `${label}: one asynchronous chmod for each unreadable folder, and none for the others`,
      );
      assert.equal(syncSpawns(), 0, `${label}: no synchronous spawn`);
    } finally {
      t.mock.restoreAll();
      restore(folder, swept);
    }
  }
});

test("on macOS a link swapped in for an unreadable folder leaves its target's mode alone", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "mac-unreadable-swap");
  const outside = join(root, "outside");
  const nested = join(outside, "nested");
  fs.mkdirSync(nested, { recursive: true });
  fs.chmodSync(nested, TARGET_MODE);
  fs.chmodSync(outside, TARGET_MODE);
  const modes = () => [fs.statSync(outside).mode, fs.statSync(nested).mode];
  const before = modes();
  let folder = "";
  let scoped = "";
  try {
    actAsOwner(t);
    let swapped = false;
    // lstat has found a folder; before chmod reaches it, the folder is replaced by a link to `outside`.
    fakeChmod(t, (path) => {
      if (path !== folder || swapped) return;
      swapped = true;
      fs.chmodSync(folder, 0o700);
      fs.rmSync(folder, { recursive: true });
      fs.symlinkSync(outside, folder, "dir");
    });

    await onMac(() => withTempDir("macos-swap", (dir) => {
      scoped = dir;
      folder = seed(dir, 0o000);
      fs.symlinkSync(outside, join(dir, "found-as-a-link"), "dir");
    }));

    assert.ok(swapped, "the link was swapped in between the lstat and the mode change");
    assert.equal(fs.existsSync(scoped), false);
    assert.deepEqual(modes(), before, "the links' target keeps its modes");
    assert.deepEqual(fs.readdirSync(outside), ["nested"]);
  } finally {
    t.mock.restoreAll();
    restore(folder, outside, nested);
  }
});

test("on macOS a failed chmod keeps the tree and reports why", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "mac-unreadable-chmod-fails");
  const owned = join(root, "rmd-macos-owned");
  const swept = seed(owned, 0o000);
  let folder = "";
  try {
    fakeChmod(t, undefined, new Error("chmod refused"));
    actAsOwner(t);
    const warned = t.mock.method(process, "emitWarning", () => {});

    const value = await onMac(() => withTempDir("macos-chmod-fails", (dir) => {
      folder = seed(dir, 0o000);
      return "kept result";
    }));
    assert.equal(value, "kept result");
    assert.equal(fs.existsSync(folder), true);
    assert.match(String(warned.mock.calls.at(-1)?.arguments[0]), /kept its temp dir.*chmod refused/);

    const summary = await onMac(() => sweepStaleTempDirsAsync({ root, now: TWO_DAYS_ON, fsAsync: refusingSweepFs() }));
    assert.deepEqual(summary.kept, ["rmd-macos-owned"]);
    assert.deepEqual(summary.removed, []);
  } finally {
    t.mock.restoreAll();
    restore(folder, swept);
    if (folder) fs.rmSync(join(folder, "..", ".."), { recursive: true, force: true });
  }
});

test("on macOS the unfaked chmod child takes the arguments it is given", async (t) => {
  const { dir: probe } = ownedFixtureDir(t, "mac-chmod-probe");
  // POSIXLY_CORRECT makes GNU getopt stop at the first operand, as BSD's does.
  const saved = process.env.POSIXLY_CORRECT;
  process.env.POSIXLY_CORRECT = "1";
  let folder = "";
  let scoped = "";
  try {
    // A chmod without -h (coreutils before 9.5) refuses it: the removal then reports that and keeps the tree.
    const takesNoDereference = childProcess.spawnSync("/bin/chmod", ["-h", "--", "u+rwx", probe]).status === 0;
    actAsOwner(t);
    const warned = t.mock.method(process, "emitWarning", () => {});

    await onMac(() => withTempDir("macos-real-chmod", (dir) => {
      scoped = dir;
      folder = seed(dir, 0o000);
    }));

    assert.equal(fs.existsSync(scoped), !takesNoDereference);
    assert.equal(warned.mock.callCount(), takesNoDereference ? 0 : 1);
    if (!takesNoDereference) assert.match(String(warned.mock.calls[0]?.arguments[0]), /\/bin\/chmod/);
  } finally {
    t.mock.restoreAll();
    if (saved === undefined) delete process.env.POSIXLY_CORRECT;
    else process.env.POSIXLY_CORRECT = saved;
    restore(folder);
    if (scoped) fs.rmSync(scoped, { recursive: true, force: true });
  }
});
