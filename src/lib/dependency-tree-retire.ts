/**
 * W1-T15920: retire the lockfile-keyed dependency trees that `provisionDependencyTree` (worker.ts) installs at
 * `<config.root>/deps/<package>/<hash>/`. Nothing removed one before: on 2026-12-03 the Azure host held 14 console trees and
 * 7 site trees of about 460 MB each, one linked. After a new install of a package, each other tree of that package is
 * removed when no symlink anywhere under `<config.root>` points at or into it and it has gone unused for
 * {@link DEPS_TREE_IDLE_MS}. Never by count. Modelled on engine-tree.ts's pruneEngineTrees.
 */
import { readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, type Dirent } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { systemClock, type Clock } from "./clock.js";

/** The unused window. It covers a reuse whose link another process is still writing; a linked tree is never retired. */
export const DEPS_TREE_IDLE_MS = 6 * 60 * 60 * 1000;

/** A reuse stamps the tree's directory, so its mtime reads as the last time a worktree took it. Advisory: a tree that
 *  cannot be stamped only looks older, and a linked tree is kept by its link either way. */
export function stampDependencyTreeUse(tree: string, nowMs: number, utimes: typeof utimesSync = utimesSync): void {
  try {
    utimes(tree, nowMs / 1000, nowMs / 1000);
  } catch {
    // see above: the link, not the stamp, is what keeps a tree in use
  }
}

/** The filesystem and clock seams, each defaulting to the real one. */
export interface RetireIo {
  clock: Clock;
  log: (step: string, fields: Record<string, unknown>) => void;
  readdir: (dir: string) => Dirent[];
  readlink: (path: string) => string;
  mtimeMs: (path: string) => number;
  rename: (from: string, to: string) => void;
  remove: (dir: string) => void;
  bytes: (dir: string) => number;
  /** Take an install lock: create the file exclusively, failing EEXIST while an install holds it. */
  takeLock: (path: string) => void;
  /** Write the package folder's scan marker, so its mtime reads as the last reuse-time retirement. */
  stampScan: (path: string) => void;
}

const realIo: RetireIo = {
  clock: systemClock,
  log: () => {},
  readdir: (dir) => readdirSync(dir, { withFileTypes: true }),
  readlink: (path) => readlinkSync(path),
  mtimeMs: (path) => statSync(path).mtimeMs,
  rename: renameSync,
  remove: (dir) => rmSync(dir, { recursive: true, force: true }),
  bytes: () => 0,
  takeLock: (path) => writeFileSync(path, String(process.pid), { flag: "wx" }),
  stampScan: (path) => writeFileSync(path, ""),
};

const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

/** Every symlink target under `root`, as an absolute path, skipping `skip` (the deps root), `.git` and real `node_modules`
 *  directories. `undefined` when a folder or link cannot be read: then no tree may be judged unlinked that pass. */
export function linkTargetsUnder(root: string, skip: string, io: Pick<RetireIo, "readdir" | "readlink"> = realIo): Set<string> | undefined {
  const targets = new Set<string>();
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = io.readdir(dir);
    } catch (e) {
      if (errno(e) === "ENOENT") continue; // a folder that vanished mid-walk holds no link
      return undefined; // undefined, not an empty set: an unread folder may hold a link, so the caller keeps every tree
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          targets.add(resolve(dir, io.readlink(path)));
        } catch (e) {
          // a link removed mid-walk names nothing; any other failure leaves the scan undecided (undefined keeps every tree)
          if (errno(e) !== "ENOENT") return undefined;
        }
      } else if (entry.isDirectory() && path !== skip && entry.name !== ".git" && entry.name !== "node_modules") {
        stack.push(path);
      }
    }
  }
  return targets;
}

/** A tree already staged for removal: `.retired-<hash>-<pid>-<uuid>`. */
const STAGED_TREE = /^\.retired-([0-9a-f]{64})-/;

/** Finish each removal whose process stopped between the rename and the end of the delete. Nothing else looks at a staged
 *  name, so such a tree would stay for good. The staging already decided that the tree is unlinked and unused, and no
 *  link names a staged path, so neither is judged again. A removal still running elsewhere only ends sooner. */
function finishStagedRetirements(pkgDir: string, packageName: string, keepHash: string, io: RetireIo): void {
  for (const entry of io.readdir(pkgDir)) {
    const hash = STAGED_TREE.exec(entry.name)?.[1];
    if (!hash || !entry.isDirectory()) continue;
    const staged = join(pkgDir, entry.name);
    try {
      const bytes = io.bytes(join(staged, "node_modules"));
      io.remove(staged);
      io.log("deps.retired", { package: packageName, hash, size_bytes: bytes, kept: keepHash, resumed: true });
    } catch (e) {
      // one tree that cannot be removed is ledgered and stays for the next pass; the others still get their turn
      io.log("deps.retire_failed", { package: packageName, hash, resumed: true, reason: String((e as Error)?.message ?? e) });
    }
  }
}

/** Remove each tree of `pkgDir` other than `keepHash` that is unused for {@link DEPS_TREE_IDLE_MS} and that no link under
 *  the deps root's parent names. Each removal holds the tree's install lock (`<hash>.lock`, the one an install takes),
 *  re-reads the stamp under it, and stages through a rename. Never throws: a failure is ledgered and the tree stays.
 *  First finishes the removals an earlier process left staged. Returns the hashes of the trees it retired itself. */
export function retireUnlinkedDependencyTrees(pkgDir: string, packageName: string, keepHash: string, seams: Partial<RetireIo> = {}): string[] {
  const io: RetireIo = { ...realIo, ...seams };
  const nowMs = io.clock.now();
  const removed: string[] = [];
  const idle = (tree: string): boolean => nowMs - io.mtimeMs(tree) >= DEPS_TREE_IDLE_MS;
  try {
    finishStagedRetirements(pkgDir, packageName, keepHash, io);
    const depsRoot = dirname(pkgDir);
    const candidates = io.readdir(pkgDir)
      .filter((e) => e.isDirectory() && /^[0-9a-f]{64}$/.test(e.name) && e.name !== keepHash)
      .map((e) => e.name)
      .filter((hash) => idle(join(pkgDir, hash)));
    if (!candidates.length) return removed;
    const targets = linkTargetsUnder(dirname(depsRoot), depsRoot, io);
    if (targets === undefined) {
      io.log("deps.retire_deferred", { package: packageName, reason: `a folder or link under ${dirname(depsRoot)} could not be read` });
      return removed;
    }
    const realPkgDir = realpathSync(pkgDir);
    const named = (tree: string): boolean => [...targets].some((t) => t === tree || t.startsWith(`${tree}${sep}`));
    for (const hash of candidates) {
      const tree = join(pkgDir, hash);
      if (named(tree) || named(join(realPkgDir, hash))) continue;
      const lockPath = join(pkgDir, `${hash}.lock`);
      try {
        io.takeLock(lockPath);
      } catch (e) {
        const reason = errno(e) === "EEXIST" ? "its install lock is held" : `its install lock could not be taken (${errno(e) ?? String(e)})`;
        io.log("deps.retire_deferred", { package: packageName, hash, reason });
        continue;
      }
      try {
        // A reuse stamps the tree before its caller links it: one that landed since the scan keeps the tree.
        if (!idle(tree)) {
          io.log("deps.retire_deferred", { package: packageName, hash, reason: "it was used since the scan" });
          continue;
        }
        const bytes = io.bytes(join(tree, "node_modules"));
        const staged = join(pkgDir, `.retired-${hash}-${process.pid}-${randomUUID()}`);
        io.rename(tree, staged);
        io.remove(staged);
        removed.push(hash);
        io.log("deps.retired", { package: packageName, hash, size_bytes: bytes, kept: keepHash });
      } catch (e) {
        io.log("deps.retire_failed", { package: packageName, hash, reason: String((e as Error)?.message ?? e) });
      } finally {
        rmSync(lockPath, { force: true });
      }
    }
  } catch (e) {
    io.log("deps.retire_failed", { package: packageName, reason: String((e as Error)?.message ?? e) });
  }
  return removed;
}

/** W1-T16223: the file a reuse-time retirement writes in a package folder. Its mtime is when the last one ran. */
export const DEPS_RETIRE_SCAN_MARKER = ".retire-scan";

/** Retirement after a REUSE. An install is the only other trigger, and a package whose lockfile does not change never
 *  installs: on 2026-12-06 the Azure host had written no deps.retired row in three days while six site trees from 11-19 to
 *  11-23 (about 2.8 GB) waited. Runs at most once per {@link DEPS_TREE_IDLE_MS} per package, so the link scan does not
 *  follow every reuse. A marker that cannot be read or written is ledgered and the trees stay. Returns the hashes removed. */
export function retireUnlinkedDependencyTreesAfterReuse(pkgDir: string, packageName: string, keepHash: string, seams: Partial<RetireIo> = {}): string[] {
  const io: RetireIo = { ...realIo, ...seams };
  const marker = join(pkgDir, DEPS_RETIRE_SCAN_MARKER);
  try {
    if (io.clock.now() - io.mtimeMs(marker) < DEPS_TREE_IDLE_MS) return [];
  } catch (e) {
    if (errno(e) !== "ENOENT") {
      io.log("deps.retire_deferred", { package: packageName, reason: `its scan marker could not be read (${errno(e) ?? String(e)})` });
      return [];
    }
  }
  try {
    io.stampScan(marker);
  } catch (e) {
    io.log("deps.retire_deferred", { package: packageName, reason: `its scan marker could not be written (${errno(e) ?? String(e)})` });
    return [];
  }
  return retireUnlinkedDependencyTrees(pkgDir, packageName, keepHash, seams);
}
