/**
 * lib/tmp.ts — rmd's own temp-dir hygiene (W1-T115).
 *
 * LIVE INCIDENT (2026-07-19 ops sweep): 26,711 leaked dirs accumulated under
 * `/tmp/claude-502` — `/System/Volumes/Data` dropped to 526Mi free of 228Gi,
 * ENOSPC-corrupting validation runs and breaking the Bash tool. The
 * self-reinforcing mechanism was every `mkdtempSync(join(tmpdir(), "rmd-…-"))`
 * call site rolling its own cleanup (or, at the `rmd-review-` site, none at
 * all) with no shared discipline and no backstop. This module is the fix:
 *
 *   (i)   ONE prefix ({@link RMD_TMP_PREFIX}) every rmd-owned temp dir uses,
 *         so a sweep can tell "ours" apart from unrelated tmp dirs.
 *   (ii)  ONE creation helper ({@link withTempDir}) that ALWAYS removes what
 *         it creates — success, thrown error, rejected promise, anything —
 *         so no call site can repeat the `rmd-review-` leak (a dir created
 *         and never removed on any path, including the error path).
 *   (iii) A boot-time sweep ({@link sweepStaleTempDirs}) that reaps any
 *         rmd-owned dir old enough that it cannot belong to an invocation
 *         still running — the backstop for whatever (i)/(ii) miss (a crash
 *         mid-invocation, a future call site that forgets the helper).
 *
 * Ledger reads were investigated as part of this task's rationale ("every
 * invocation copies the ledger into a temp dir") and found to already be
 * copy-free: `status.ts`'s `readLedgerLines` reads `ledger.ndjson` directly
 * via `readFileSync`, no temp copy involved. That part of the rationale
 * does not match the code; the regression test below pins the actually-true
 * invariant instead of the described-but-nonexistent one.
 */

// Default-export import (a plain, mutable object), not named bindings — the same
// reason status.ts imports `node:fs` this way (see its import comment): named ESM
// exports off `node:fs` are non-configurable, so `mock.method`/`defineProperty`
// against them throws instead of intercepting. Every call below is a property
// access AT CALL TIME (`fs.mkdtempSync(...)`, never destructured to a local const),
// so an external spy on the real module — e.g. a test proving "a completed
// invocation creates/removes exactly the dirs it should" without this module's
// own fixtures — can actually observe create/remove calls instead of the mock
// setup itself throwing.
import childProcess from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "./clock.js";

/** Every temp dir rmd creates is named `rmd-<kind>-<random>` under the OS tmp
 * root — the single shared prefix {@link sweepStaleTempDirs} keys on. */
export const RMD_TMP_PREFIX = "rmd-";

/** Create an rmd-owned temp dir named `rmd-<kind>-<random>`. Callers that need
 * the dir across an async boundary should prefer {@link withTempDir}, which
 * guarantees removal; use this directly only when the caller itself owns
 * a try/finally (e.g. because the dir must outlive a single function call). */
export function makeTempDir(kind: string): string {
  return fs.mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${kind}-`));
}

/** Linux's O_PATH, which Node's fs.constants does not name: the descriptor finds a folder without opening it for
 * reading, so an owner who lacks read permission on the folder can still take it. */
const LINUX_O_PATH = 0o10000000;

/**
 * W1-T17220 — give an owned folder its owner's rwx when the owner cannot read it (mode 000, 100, 311: the reading
 * open in removeOwnedTree fails EACCES). INVARIANT no-link-followed: the mode change reaches the folder found at
 * `path`, never the target of a link put in its place. Linux takes an O_PATH | O_NOFOLLOW | O_DIRECTORY descriptor
 * and changes the mode through /proc/self/fd. Elsewhere `cause` is rethrown and the folder is reported: Node has no
 * fchmodat, its lchmodSync opens O_WRONLY (EISDIR on a folder), and a spawn here would block serve; on macOS a caller
 * that can await goes on to {@link removeOwnedTreeOnMac}. Returns false when a link or non-folder is found there
 * (left alone).
 */
function makeUnreadableFolderWritable(path: string, cause: unknown): boolean {
  if (process.platform === "linux") {
    let fd: number;
    try {
      // The mode is ignored without O_CREAT; it is passed, as the reading open below passes it, so the open is never
      // read as one that could create a file other users can reach (CodeQL js/insecure-temporary-file).
      fd = fs.openSync(path, LINUX_O_PATH | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW, 0o700);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOTDIR") return false;
      throw error;
    }
    try {
      fs.chmodSync(`/proc/self/fd/${fd}`, fs.fstatSync(fd).mode | 0o700);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  }
  throw cause;
}

type OwnedTreeRemoval = { ok: true } | { ok: false; reason: string };

function failureReason(dir: string, error: unknown): string {
  const err = error as NodeJS.ErrnoException;
  return `${dir}: ${err?.code || "UNKNOWN"}: ${err?.message ?? String(error)}`.replace(/[\r\n]+/g, " ");
}

export function removeOwnedTree(dir: string): OwnedTreeRemoval {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM" && code !== "ENOTEMPTY") return { ok: false, reason: failureReason(dir, error) };
  }
  try {
    const makeWritable = (path: string): void => {
      let fd: number;
      try {
        fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW, 0o700);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ELOOP" || code === "ENOTDIR") return;
        if (code !== "EACCES") throw error;
        if (!makeUnreadableFolderWritable(path, error)) return;
        for (const name of fs.readdirSync(path)) makeWritable(join(path, name));
        return;
      }
      try {
        fs.fchmodSync(fd, fs.fstatSync(fd).mode | 0o700);
      } finally {
        fs.closeSync(fd);
      }
      for (const name of fs.readdirSync(path)) makeWritable(join(path, name));
    };
    makeWritable(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: failureReason(dir, error) };
  }
}

/**
 * Remove a gate's throwaway folder. The gate's answer never depends on it: a folder that stays is a warning, and the
 * stale temp sweep takes it later. A bare `rmSync` in a `finally` replaced the answer, so a passed gate ended its build.
 */
export function dropGateHome(dir: string): void {
  const removal = removeOwnedTree(dir);
  if (!removal.ok) process.emitWarning(`a gate's temporary folder stays behind: ${removal.reason}`);
}

/**
 * W1-T17603 — give each folder under `path` that lacks its owner's rwx that access, spawning /bin/chmod asynchronously so
 * no serve request or daemon tick waits on it. INVARIANT no-link-followed: only what lstat finds to be a folder is
 * changed, -h keeps a link put there since from reaching its target, and such a link is not walked into afterwards.
 * `--` precedes the mode because BSD getopt stops at the mode and would read a later `--` as a file name.
 */
async function makeOwnedFoldersWritableOnMac(path: string): Promise<void> {
  let st = await fs.promises.lstat(path);
  if (!st.isDirectory()) return;
  if ((st.mode & 0o700) !== 0o700) {
    await new Promise<void>((done, fail) => {
      childProcess.execFile("/bin/chmod", ["-h", "--", "u+rwx", path], (error) => (error ? fail(error) : done()));
    });
    st = await fs.promises.lstat(path);
    if (!st.isDirectory()) return;
  }
  for (const name of await fs.promises.readdir(path)) await makeOwnedFoldersWritableOnMac(join(path, name));
}

/** The awaited macOS removal of a tree an earlier removal could not take. Never rejects. */
async function removeOwnedTreeOnMac(dir: string, rm: typeof fs.promises.rm = fs.promises.rm): Promise<OwnedTreeRemoval> {
  try {
    await makeOwnedFoldersWritableOnMac(dir);
    await rm(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: failureReason(dir, error) };
  }
}

/**
 * Create an rmd-owned temp dir, run `fn` with its path, and ALWAYS remove it
 * afterward — the dir never survives past this call, on any path (return,
 * throw, or a rejected promise from an async `fn`). This is the fix for the
 * `rmd-review-` leak (a reviewer worker's throwaway cwd, created on every PR
 * review and never removed): callers should route ALL new rmd-owned temp
 * dirs through this helper rather than pairing `mkdtempSync` with a
 * hand-rolled `finally` at each call site.
 */
export async function withTempDir<T>(kind: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = makeTempDir(kind);
  try {
    return await fn(dir);
  } finally {
    // Cleanup never replaces the result: neither removal throws, and a dir they cannot remove
    // is reported once and left for sweepStaleTempDirs rather than masking fn's value or error.
    let removal = removeOwnedTree(dir);
    if (!removal.ok && process.platform === "darwin") removal = await removeOwnedTreeOnMac(dir);
    if (!removal.ok) process.emitWarning(`withTempDir kept its temp dir for sweepStaleTempDirs: ${removal.reason}`);
  }
}

/** What a sweep did, by dir name (not full path — the root is implicit).
 *
 * W1-T320: `oldestKeptAgeMs` — the largest `now() - mtime` among everything still on disk
 * after this sweep (both deliberately-fresh kept dirs and any removal that hit a permission
 * hiccup) — exists so `daemon.tmp_sweep` can distinguish "kept nothing because nothing
 * qualified" (kept: 0) from "kept a population that is quietly aging toward the ceiling"
 * (kept: N, oldestKeptAgeMs approaching maxAgeMs) — the boot-only-cadence health line that
 * logged 'removed: 0, kept: 49979' ten times straight carried no signal to tell those apart.
 * `null` iff nothing was kept. */
export interface TempSweepSummary {
  removed: string[];
  kept: string[];
  oldestKeptAgeMs: number | null;
  /** W1-T7808: set only when the sweep declined to run. Names why, so a caller logging
   *  `removed`/`kept` does not mistake a refusal for "nothing stale". Absent on every real sweep. */
  refused?: string;
}

export interface TempSweepOpts {
  /** Age ceiling (ms) — an rmd-owned dir older than this is reaped. Default 24h:
   * generous relative to any single rmd invocation (`withTempDir`-scoped dirs
   * live for one function call), so nothing still legitimately in flight is
   * ever mid-sweep collateral. */
  maxAgeMs?: number;
  /** Injectable clock (tests). Defaults to Date.now. */
  now?: () => number;
  /** Root to scan (tests). Defaults to `os.tmpdir()`. */
  root?: string;
  /** {@link sweepStaleTempDirsAsync} only: the awaited fs surface (tests). Defaults to `fs.promises`. */
  fsAsync?: Pick<typeof fs.promises, "readdir" | "stat" | "rm">;
}

/**
 * W1-T3065 — the fleet's PRE-W1-T2786 temp prefix, still written by every callsite
 * `hooks/mkdtemp-allowlist.txt` has not yet migrated (W1-T2775 owns that half). Without it
 * {@link sweepStaleTempDirs} fails these names on the FIRST test in its loop, so they are never
 * aged and never removed: MEASURED 138 dirs and 11 GiB on the operator's Mac, which reached 100%
 * of a 228 GiB volume.
 *
 * ⚠ ONE EXPLICIT PREFIX, NEVER A DERIVED SET, AND THE MEASUREMENT IS THE REASON.
 * `hooks/mkdtemp-allowlist.txt` is the instinctive registry to derive from — one list, not two.
 * It carries 860 entries over 795 distinct prefixes and the shortest are `acc-` and `kick-`;
 * sweeping those would delete any day-old `/tmp/acc-*` on the machine, whoever created it. Any
 * future member must be fleet-owned and unambiguous, and {@link MIN_LEGACY_TMP_PREFIX_LENGTH}
 * refuses a short one loudly rather than trusting that rule to be remembered.
 */
export const LEGACY_TMP_PREFIXES: readonly string[] = ["remudero-"];

/** The shortest prefix {@link LEGACY_TMP_PREFIXES} may carry. A BACKSTOP, not a bound-shaped
 *  constant to tune: it exists so a careless `acc-` addition fails a test instead of a bystander's
 *  directory. Derived from the shortest member actually shipped. */
export const MIN_LEGACY_TMP_PREFIX_LENGTH = 9;

/** Does this entry name belong to rmd — under the current prefix or a declared legacy one? */
export function isRmdOwnedTempName(name: string): boolean {
  return name.startsWith(RMD_TMP_PREFIX) || LEGACY_TMP_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * W1-T7808 — A TEST PROCESS NEVER SWEEPS THE MACHINE'S REAL TEMP ROOT.
 *
 * Every test that boots `daemonCommand` or `main()` reaches `sweepStaleTempDirs()` with no `root`, i.e.
 * on `tmpdir()`: the operator Mac's or the host's real temp root, holding other sessions' rmd-* dirs.
 * Under a clock that moves `Date.now` but not the file clock it also ages the test's OWN fixture past
 * the ceiling and deletes it (#10719). In a process that test/setup/tmp-hygiene.ts has marked as a test
 * process (the setup's global marker or NODE_TEST_CONTEXT inherited by a real CLI child), a sweep
 * that names no root therefore declines. Children must preserve that protection even without loading
 * the setup, or their boot sweep can delete another suite's deploy fixture. A sweep handed an
 * explicit `root` is a dir the caller chose and owns, so it runs exactly as in production.
 *
 * Returns the refusal text, or `undefined` when the sweep may proceed.
 */
export const TEST_PROCESS_MARKER = Symbol.for("rmd.test-process");

function testContextRefusal(opts: TempSweepOpts): string | undefined {
  if (opts.root !== undefined) return undefined;
  if ((globalThis as Record<symbol, unknown>)[TEST_PROCESS_MARKER] !== true && !process.env.NODE_TEST_CONTEXT) return undefined;
  return "refused: running in a test process with no explicit root, so the sweep would scan the real temp root";
}

/** Default age ceiling for {@link sweepStaleTempDirs}: 24 hours. */
export const DEFAULT_TEMP_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const stateTempUuid = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const stateTempName = new RegExp(`\\.json(?:\\.${stateTempUuid}\\.tmp|\\.tmp-\\d+(?:-${stateTempUuid})?)(?:\\.discarded)?(?![\\s\\S])`);

/** Reap day-old atomic JSON stages in state and its rotation-slice cache, without descending into other folders. */
export function sweepStaleStateTempFiles(stateDir: string): Pick<TempSweepSummary, "removed" | "kept"> {
  const removed: string[] = [], kept: string[] = [];
  const now = systemClock.now();
  for (const folder of ["", join("cache", "rotation-slices")]) {
    const root = join(stateDir, folder);
    let entries: string[];
    try {
      if (!fs.lstatSync(stateDir).isDirectory()) break;
      if (folder && (!fs.lstatSync(join(stateDir, "cache")).isDirectory() || !fs.lstatSync(root).isDirectory())) continue;
      entries = fs.readdirSync(root);
    } catch {
      // A missing or unreadable folder supplies no candidates; the other folder still gets its sweep.
      continue;
    }
    for (const name of entries) {
      if (!stateTempName.test(name)) continue;
      const path = join(root, name), relativeName = join(folder, name);
      try {
        const st = fs.lstatSync(path);
        if (!st.isFile() || now - st.mtimeMs < DEFAULT_TEMP_SWEEP_MAX_AGE_MS) {
          kept.push(relativeName);
          continue;
        }
        fs.unlinkSync(path);
        removed.push(relativeName);
      } catch {
        // An unreadable or unremovable entry is kept, just like a young stage; neither blocks boot or later entries.
        kept.push(relativeName);
      }
    }
  }
  return { removed, kept };
}

/**
 * Boot-time reap of stale rmd-owned temp dirs (design point (iii)) — the
 * structural backstop for the 26,711-dir ENOSPC incident. Only touches
 * entries directly under `root` whose name starts with {@link RMD_TMP_PREFIX}
 * AND whose mtime is older than `maxAgeMs`; everything else (unrelated tmp
 * dirs, or an rmd-owned dir a concurrent invocation is still using) is left
 * alone. No liveness/pid check is needed the way `worker.ts`'s
 * `pruneStaleRuns` needs one for worktrees: rmd-owned temp dirs are never
 * meant to be long-lived (they exist for the span of one `withTempDir` call),
 * so age alone — with a ceiling generous relative to that span — is
 * sufficient to distinguish debris from anything genuinely in flight.
 * Best-effort throughout: an unreadable root, a vanished entry (another
 * process's own cleanup beat this sweep to it), or a permission error on one
 * entry never throws or blocks the rest of the sweep.
 */
export function sweepStaleTempDirs(opts: TempSweepOpts = {}): TempSweepSummary {
  const refused = testContextRefusal(opts);
  if (refused !== undefined) return { removed: [], kept: [], oldestKeptAgeMs: null, refused };
  const root = opts.root ?? tmpdir();
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_TEMP_SWEEP_MAX_AGE_MS;
  const now = opts.now ?? (() => Date.now());
  const removed: string[] = [];
  const kept: string[] = [];
  let oldestKeptAgeMs: number | null = null;
  const noteKept = (name: string, ageMs: number) => {
    kept.push(name);
    if (oldestKeptAgeMs === null || ageMs > oldestKeptAgeMs) oldestKeptAgeMs = ageMs;
  };

  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return { removed, kept, oldestKeptAgeMs }; // unreadable tmp root — best-effort, never throws
  }

  for (const name of entries) {
    // W1-T3065: the current prefix OR a declared legacy one. WHICH NAMES are considered widened
    // here; WHEN one is removed did not — the directory-only test, the age ceiling and the
    // per-entry try/catch below all apply to a legacy name exactly as they do to an `rmd-` one.
    if (!isRmdOwnedTempName(name)) continue;
    const full = join(root, name);
    let mtimeMs: number;
    let isDir: boolean;
    try {
      const st = fs.statSync(full);
      isDir = st.isDirectory();
      mtimeMs = st.mtimeMs;
    } catch {
      continue; // vanished between readdir and stat — someone else's cleanup won the race
    }
    if (!isDir) continue; // never touch a file, only rmd's own mkdtempSync dirs
    const ageMs = now() - mtimeMs;
    if (ageMs <= maxAgeMs) {
      noteKept(name, ageMs);
      continue;
    }
    if (removeOwnedTree(full).ok) {
      removed.push(name);
    } else {
      noteKept(name, ageMs); // a permissions hiccup on one entry never blocks boot
    }
  }
  return { removed, kept, oldestKeptAgeMs };
}

/**
 * {@link sweepStaleTempDirs} OFF THE EVENT LOOP: the same predicate, entry for entry — prefix,
 * directory-only, age ceiling, per-entry best-effort — with every fs call awaited, so a large tmp
 * root never holds the daemon loop. Never rejects, exactly as the sync sweep never throws.
 * On macOS an entry `rm` refuses is retried through {@link removeOwnedTreeOnMac}.
 */
export async function sweepStaleTempDirsAsync(opts: TempSweepOpts = {}): Promise<TempSweepSummary> {
  const refused = testContextRefusal(opts);
  if (refused !== undefined) return { removed: [], kept: [], oldestKeptAgeMs: null, refused };
  const fsa = opts.fsAsync ?? fs.promises;
  const root = opts.root ?? tmpdir();
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_TEMP_SWEEP_MAX_AGE_MS;
  const now = opts.now ?? systemClock.now;
  const removed: string[] = [];
  const kept: string[] = [];
  let oldestKeptAgeMs: number | null = null;
  const noteKept = (name: string, ageMs: number) => {
    kept.push(name);
    if (oldestKeptAgeMs === null || ageMs > oldestKeptAgeMs) oldestKeptAgeMs = ageMs;
  };
  let entries: string[];
  try {
    entries = await fsa.readdir(root);
  } catch {
    return { removed, kept, oldestKeptAgeMs }; // unreadable tmp root, as the sync sweep answers
  }
  for (const name of entries) {
    if (!isRmdOwnedTempName(name)) continue;
    const full = join(root, name);
    let st: fs.Stats;
    try {
      st = await fsa.stat(full);
    } catch {
      continue; // vanished between readdir and stat, as the sync sweep skips it
    }
    if (!st.isDirectory()) continue;
    const ageMs = now() - st.mtimeMs;
    if (ageMs <= maxAgeMs) {
      noteKept(name, ageMs);
      continue;
    }
    try {
      await fsa.rm(full, { recursive: true, force: true });
      removed.push(name);
    } catch {
      if (process.platform === "darwin" && (await removeOwnedTreeOnMac(full, fsa.rm)).ok) removed.push(name);
      else noteKept(name, ageMs); // a failed removal is kept and aged, as the sync sweep records it
    }
  }
  return { removed, kept, oldestKeptAgeMs };
}
