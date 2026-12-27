// src/lib/child-entry-store.ts — W1-T8776. Decision record: docs/adr/0006-precompiled-daemon-child-entries.md.
//
// A fresh worktree has no dist/, so W1-T7729's precompiled child entries were current only where a build had
// run. sourceHash never includes the absolute path, so every worktree holding one source shares one key: this
// store keeps one build per key at `<config.root>/child-entries/<sourceHash>/`, the daemon fills it once per
// main revision (buildIntoStore, a child process), and childEntryArgv copies a stored build into a tree that has
// no current bundle (materializeFromStore). Every stored and staged payload is judged by
// scripts/build-child-entries.mjs's own childEntryIsCurrent, never by a second guard here.
import { execFileRouted } from "./spawn-helper.js";
import {
  constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, utimesSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { systemClock, type Clock } from "./clock.js";

interface Currency { current: boolean; reason: string; bundle?: string }
interface StoredManifest { sourceHash?: unknown; entries?: unknown; workers?: unknown }
interface BuildScript {
  OUT_DIR: string;
  MANIFEST_NAME: string;
  MAIN_OFF_NAME: string;
  sourceHash(root: string): string;
  mainEntrySource(root: string): { hash: string; signature: string };
  readChildEntryManifest(root: string, outDir?: string): unknown;
  childEntryIsCurrent(root: string, name: string, opts?: { outDir?: string; treeHash?: string }): Currency;
  workerBundle(root: string, module: string, opts?: { outDir?: string; treeHash?: string }): Currency;
}
/** Loaded on demand for the reason child-entry-argv.ts gives: a tree may carry src/ but not scripts/. */
const loadBuildScript = (): BuildScript => createRequire(import.meta.url)("../../scripts/build-child-entries.mjs") as BuildScript;

export type StoreLog = (step: string, extra?: Record<string, unknown>) => void;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const BUILD_SCRIPT = join("scripts", "build-child-entries.mjs");
/** Reflink when the filesystem can, an ordinary copy when it cannot; never onto an existing file. Never a hardlink. */
export const MATERIALIZE_COPY_MODE = constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL;
/**
 * Retention window: a stored hash nothing used for this long, and no live worktree runs, is dropped. A build is about
 * 105 MB and each instance stores its own, so a day of merges held 20.7 GiB on the host on 2026-12-22, when the window
 * was 24 hours. A dropped build costs one rebuild if its revision is asked for again.
 */
export const STORE_IDLE_MS = 3 * 60 * 60 * 1000;
/**
 * The shorter windows while the store's disk is short: below each free share, the window beside it. The first one covers
 * every disk above the goal of scripts/disk-relief.mjs, or its cleanup would pass over the builds that filled the disk:
 * 90 merges in six hours took 4.5 GiB on 2026-12-23, while the hour's window waited for 20% free. A burst of merges
 * fills the store with builds minutes old, so the last step is minutes too. The engine a build is made for copies it
 * within a minute or so.
 */
export const STORE_SHORT_DISK_IDLE: readonly { freeBelow: number; idleMs: number }[] = [
  { freeBelow: 0.05, idleMs: 15 * 60 * 1000 },
  { freeBelow: 0.25, idleMs: 60 * 60 * 1000 },
];

/** The free share, 0 to 1, of the disk that holds `path`. */
export type FreeShare = (path: string) => number;
const freeShare: FreeShare = (path) => {
  const { bavail, blocks } = statfsSync(path);
  return bavail / blocks;
};
/** The retention window for the store at `storeRoot` now. A share that is not a number (a disk of no blocks) is not short. */
export function storeIdleMs(storeRoot: string, free: FreeShare = freeShare): number {
  const share = free(storeRoot);
  return STORE_SHORT_DISK_IDLE.find(({ freeBelow }) => share < freeBelow)?.idleMs ?? STORE_IDLE_MS;
}

const errorText = (err: unknown): string => String((err as NodeJS.ErrnoException)?.code ?? (err as Error)?.message ?? err).slice(0, 120);

/** The store under an instance's state root. */
export const childEntryStoreRoot = (configRoot: string): string => join(configRoot, "child-entries");

/**
 * The store of the instance this process runs as, read without side effects: `root` from
 * ~/.config/remudero/config.json when it is an absolute path, `~/Remudero` otherwise (loadConfig's default).
 */
export function defaultChildEntryStoreRoot(home: string = homedir()): string {
  return childEntryStoreRoot(configuredRoot(home) ?? join(home, "Remudero"));
}

/** The config's absolute `root`, or undefined when there is no config yet. An unparseable config throws to the caller. */
function configuredRoot(home: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(join(home, ".config", "remudero", "config.json"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw err;
  }
  const parsed = JSON.parse(raw) as { root?: unknown } | null;
  return typeof parsed?.root === "string" && isAbsolute(parsed.root) ? parsed.root : undefined;
}

/**
 * Why the build in `dir` cannot be trusted for a tree whose source hash is `treeHash`, or null when every entry
 * its manifest names is current. Each entry goes through childEntryIsCurrent with `outDir` = `dir`: the same
 * manifest, path, size and digest checks W1-T8775 applies to a tree's own bundle.
 */
function storedBuildRefusal(script: BuildScript, dir: string, treeRoot: string, treeHash: string): string | null {
  const manifest = script.readChildEntryManifest(dir, ".") as StoredManifest | null;
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.entries) || manifest.entries.length === 0) return "manifest-invalid";
  if (manifest.sourceHash !== treeHash) return "hash-mismatch";
  for (const entry of manifest.entries as { name?: unknown }[]) {
    const verdict = script.childEntryIsCurrent(treeRoot, String(entry?.name), { outDir: dir, treeHash });
    if (!verdict.current) return verdict.reason;
  }
  // W1-T8777: a build's worker bundles are judged as its entries are, so a materialized copy never lacks one.
  for (const worker of storedWorkers(manifest)) {
    const verdict = script.workerBundle(treeRoot, String(worker?.module), { outDir: dir, treeHash });
    if (!verdict.current) return `worker ${String(worker?.module)}: ${verdict.reason}`;
  }
  return null;
}

const storedWorkers = (manifest: StoredManifest): Array<{ module?: unknown; bundle?: unknown }> =>
  Array.isArray(manifest.workers) ? manifest.workers as Array<{ module?: unknown; bundle?: unknown }> : [];

const bundleNames = (script: BuildScript, dir: string): string[] => {
  const manifest = script.readChildEntryManifest(dir, ".") as StoredManifest;
  return [...(manifest.entries as { bundle: string }[]), ...storedWorkers(manifest)].map((e) => String(e.bundle));
};

/**
 * Copy the build in `from` into the directory `to`. bundlemain: each bundle's linked map travels with it (a recipe-5 build
 * writes one), so a main started from a copied bundle keeps its source maps. A build without maps has none to copy.
 */
function copyBuild(script: BuildScript, from: string, to: string): void {
  const bundles = bundleNames(script, from);
  const maps = bundles.map((bundle) => `${bundle}.map`).filter((file) => existsSync(join(from, file)));
  for (const file of [...bundles, script.MANIFEST_NAME, ...maps]) copyFileSync(join(from, file), join(to, file), MATERIALIZE_COPY_MODE);
}

function touch(path: string): void {
  const now = systemClock.date();
  utimesSync(path, now, now);
}

/**
 * Rename `from` onto `to`. An occupied `to` is moved aside first. A peer that publishes between the two renames makes
 * the second one throw, which the callers read as a miss (tsx) or a failed build: never a half-published directory.
 */
function publishDir(from: string, to: string, aside: string): void {
  try {
    renameSync(from, to);
    return;
  } catch (err) {
    if (!["ENOTEMPTY", "EEXIST"].includes(String((err as NodeJS.ErrnoException)?.code))) throw err;
  }
  renameSync(to, aside);
  try {
    renameSync(from, to);
  } finally {
    rmSync(aside, { recursive: true, force: true });
  }
}

export type StoreLookup = { outcome: "hit"; hash: string } | { outcome: "miss"; reason: string; hash?: string };

/** W1-T11152: materialize before bin/rmd starts, carrying the source witness to its own entry judgement. */
export function materializeMainEntryFromStore(treeRoot: string, storeRoot?: string): {
  lookup: StoreLookup | { outcome: "current" }; source?: { hash: string; signature: string };
} {
  let source: { hash: string; signature: string } | undefined;
  try {
    const script = loadBuildScript();
    source = script.mainEntrySource(treeRoot);
    if (existsSync(join(treeRoot, script.OUT_DIR, script.MAIN_OFF_NAME))) return { source, lookup: { outcome: "miss", reason: "switched-off" } };
    if (script.childEntryIsCurrent(treeRoot, "run-task", { treeHash: source.hash }).current) return { source, lookup: { outcome: "current" } };
    return { source, lookup: materializeFromStore(treeRoot, storeRoot ?? defaultChildEntryStoreRoot(), source.hash) };
  } catch (err) {
    return { source, lookup: { outcome: "miss", reason: `store-error: ${errorText(err)}` } };
  }
}

/** Whether the store holds any build at all: an empty or absent store misses without hashing the tree. */
function holdsAnyBuild(storeRoot: string): boolean {
  try {
    return readdirSync(storeRoot).some((name) => SHA256_HEX.test(name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Copy the stored build for `treeRoot`'s source hash into `<treeRoot>/dist/child-entries/`. The files are copied
 * (MATERIALIZE_COPY_MODE) into a private staging directory beside it, the STAGED copy is validated, and only then
 * is it renamed into place, so no reader ever sees a half-copied directory and no write to one tree reaches the
 * store or another tree. A hit means "published"; the caller still re-checks childEntryIsCurrent before running it.
 */
export function materializeFromStore(
  treeRoot: string, storeRoot: string, treeHash?: string, hashSource?: (root: string) => string, expectedHash?: string,
): StoreLookup {
  try {
    if (!holdsAnyBuild(storeRoot)) return { outcome: "miss", reason: "store-empty" };
    const script = loadBuildScript();
    const hash = treeHash ?? (hashSource ?? script.sourceHash)(treeRoot);
    // A caller that holds a bundle for one hash (an engine advancing in place) names it: a tree that now hashes
    // elsewhere is refused BEFORE anything is published, so another hash's stored build never replaces the
    // caller's own bundle (#16735 review, 2026-11-04).
    if (expectedHash !== undefined && hash !== expectedHash) return { outcome: "miss", reason: "source-moved", hash };
    const stored = join(storeRoot, hash);
    if (!existsSync(stored)) return { outcome: "miss", reason: "no-stored-build", hash };
    const storedRefusal = storedBuildRefusal(script, stored, treeRoot, hash);
    if (storedRefusal) return { outcome: "miss", reason: `stored-${storedRefusal}`, hash };
    const target = resolve(treeRoot, script.OUT_DIR);
    const parent = resolve(target, "..");
    mkdirSync(parent, { recursive: true });
    const stage = mkdtempSync(join(parent, ".child-entries-stage-"));
    try {
      copyBuild(script, stored, stage);
      const stagedRefusal = storedBuildRefusal(script, stage, treeRoot, hash);
      if (stagedRefusal) return { outcome: "miss", reason: `staged-${stagedRefusal}`, hash };
      publishDir(stage, target, `${stage}-old`);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    touch(stored);
    return { outcome: "hit", hash };
  } catch (err) {
    return { outcome: "miss", reason: `store-error: ${errorText(err)}` };
  }
}

export type StoreBuildResult =
  | { kind: "built"; hash: string; ms: number; bytes: number }
  | { kind: "present"; hash: string }
  | { kind: "skipped"; reason: string }
  | { kind: "failed"; reason: string; hash?: string };

/** Runs `node <script> ...args` in a CHILD process and resolves its stdout; rejects on a non-zero exit. */
export type RunBuildScript = (script: string, args: readonly string[], cwd: string) => Promise<string>;
export const runBuildScriptInChild: RunBuildScript = (script, args, cwd) =>
  execFileRouted(process.execPath, [script, ...args], { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 10 * 60 * 1000 }).then(
    ({ stdout }) => stdout,
    // The script's own stderr names why it failed; the spawn error's message is only the command line.
    (err: { stderr?: unknown; message: string }) => { throw new Error(String(err.stderr ?? "").trim().slice(-400) || err.message); },
  );

export interface BuildIntoStoreOptions {
  storeRoot: string;
  log?: StoreLog;
  /** Trees whose current bundle retention must keep (the registered worktrees). */
  liveTrees?: () => readonly string[];
  /** Seam for the child process; the default spawns plain node on the tree's own build script. */
  runScript?: RunBuildScript;
  clock?: Clock;
  /** Seam for the free share of the store's disk, which sets the retention window. */
  freeShare?: FreeShare;
}

/**
 * W1-T14399: who is building into a `.build-` directory. A killed builder never runs the finally that removes its
 * directory, so each one names its builder: pid, the process start time from /proc, and the host (a pid means
 * nothing in another container's pid namespace). `procStat` reads `/proc/<pid>/stat`: null when no such process
 * entry exists, undefined when it cannot be read for another reason.
 */
export type ProcStatRead = (pid: number) => string | null | undefined;
export const readProcStat: ProcStatRead = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    // Reason: no entry (ENOENT) means the process is gone; any other read error leaves its state unknown.
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? null : undefined;
  }
};
/** Field 22 of /proc/<pid>/stat (starttime, in clock ticks since boot); the comm field may hold spaces. */
export function processStart(stat: string | null | undefined): string | undefined {
  if (!stat) return undefined;
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const start = stat.slice(close + 2).split(" ")[19];
  return start && /^\d+$/.test(start) ? start : undefined;
}
const hostTag = (): string => hostname().replace(/[^A-Za-z0-9_.]/g, "_").slice(0, 64) || "unknown";
/** `p<pid>-s<start>-h<host>` for this process, or undefined when its start time cannot be read. */
export function builderTag(procStat: ProcStatRead = readProcStat, pid: number = process.pid, host: string = hostTag()): string | undefined {
  const start = processStart(procStat(pid));
  return start ? `p${pid}-s${start}-h${host}` : undefined;
}
const BUILDER_NAME = /^\.build-[0-9a-f]{12}-p(\d+)-s(\d+)-h([A-Za-z0-9_.]+)-/;
/** "gone" when the named builder no longer runs (no such pid, or a different start); "running" when it does;
 *  undefined when the name carries no builder, the builder is on another host, or its state cannot be read. */
export function builderState(name: string, procStat: ProcStatRead = readProcStat, host: string = hostTag()): "gone" | "running" | undefined {
  const m = BUILDER_NAME.exec(name);
  if (!m || m[3] !== host) return undefined;
  // A missing entry means "gone" only where this process's own entry reads (Linux, /proc mounted).
  if (processStart(procStat(process.pid)) === undefined) return undefined;
  const stat = procStat(Number(m[1]));
  if (stat === null) return "gone";
  if (stat === undefined) return undefined;
  const start = processStart(stat);
  if (start === undefined) return undefined;
  return start === m[2] ? "running" : "gone";
}

/** The bytes under `path`; a file removed while counting counts as zero. */
function treeBytes(path: string): number {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return 0;
  if (!st.isDirectory()) return st.size;
  return readdirSync(path).reduce((sum, name) => sum + treeBytes(join(path, name)), 0);
}

const sourceHashFrom = (stdout: string): string | undefined => /^source hash ([0-9a-f]{64})$/m.exec(stdout)?.[1];

function dirBytes(dir: string): number {
  return readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
}

/**
 * W1-T18727: a worktree being edited moves src/ under a build of its own tree (14 of the 20 failed builds of the
 * trailing window). The build is rerun FROM THE HASH, because the tree it now builds is another source: either the
 * script's own "src/ changed" refusal or a build that printed another hash than the one asked for. Any other failure,
 * and a tree still moving after SOURCE_CHANGED_RERUNS, reaches the caller and is ledgered as store_build_failed.
 */
function buildIntoStoreUnlogged(treeRoot: string, opts: BuildIntoStoreOptions, rerun = 0): Promise<StoreBuildResult> {
  const again = (): Promise<StoreBuildResult> => buildIntoStoreUnlogged(treeRoot, opts, rerun + 1);
  const spent = rerun >= SOURCE_CHANGED_RERUNS;
  return hashAndBuild(treeRoot, opts)
    .catch((err: unknown) => {
      const moved = String((err as Error)?.message ?? err).includes(SOURCE_CHANGED_DURING_BUILD);
      if (!moved || spent) throw err;
      return "moved" as const;
    })
    .then((result) => (result === "moved" || (!spent && result.kind === "failed" && result.reason.startsWith("source-moved-during-build")) ? again() : result));
}

async function hashAndBuild(treeRoot: string, opts: BuildIntoStoreOptions): Promise<StoreBuildResult> {
  const script = join(treeRoot, BUILD_SCRIPT);
  if (!existsSync(script)) return { kind: "skipped", reason: "tree-has-no-build-script" };
  const run = opts.runScript ?? runBuildScriptInChild;
  const clock = opts.clock ?? systemClock;
  const started = clock.now();
  // The tree's OWN script: sourceHash covers it, so only its recipe can produce a bundle the key vouches for.
  const hash = sourceHashFrom(await run(script, ["--root", treeRoot, "--hash"], treeRoot));
  if (!hash) return { kind: "failed", reason: "hash-unreadable" };
  const validator = loadBuildScript();
  const stored = join(opts.storeRoot, hash);
  if (existsSync(stored) && storedBuildRefusal(validator, stored, treeRoot, hash) === null) {
    touch(stored);
    return { kind: "present", hash };
  }
  // W1-T18553: another tree of the same source is being built into this store: its build serves this tree too.
  const key = `${resolve(opts.storeRoot)}\0${hash}`;
  const running = hashBuilds.get(key);
  if (running) {
    const result = await running;
    return result.kind === "built" ? { kind: "present", hash } : result;
  }
  const pass = buildAndPublish(script, run, validator, treeRoot, hash, stored, opts.storeRoot, () => clock.now() - started);
  hashBuilds.set(key, pass);
  try {
    return await pass;
  } finally {
    hashBuilds.delete(key);
  }
}

/** Per (store, source hash): the build of any tree now running in this process. */
const hashBuilds = new Map<string, Promise<StoreBuildResult>>();

/** What scripts/build-child-entries.mjs throws when the tree's src/ changed under its own build; it asks for a rerun. */
export const SOURCE_CHANGED_DURING_BUILD = "src/ changed while the child entries were being built";
/** W1-T18727: reruns allowed after a moved source; a tree still moving after them fails as before, ledgered. */
export const SOURCE_CHANGED_RERUNS = 2;

/** A private directory in the store for a build of `hash`, named after its builder. */
function buildDir(storeRoot: string, hash: string): string {
  mkdirSync(storeRoot, { recursive: true });
  const tag = builderTag();
  return mkdtempSync(join(storeRoot, `.build-${hash.slice(0, 12)}-${tag ? `${tag}-` : ""}`));
}

async function buildAndPublish(
  script: string, run: RunBuildScript, validator: BuildScript, treeRoot: string, hash: string, stored: string, storeRoot: string, elapsedMs: () => number,
): Promise<StoreBuildResult> {
  const temp = buildDir(storeRoot, hash);
  try {
    const built = sourceHashFrom(await run(script, ["--root", treeRoot, "--out", temp], treeRoot));
    if (built !== hash) return { kind: "failed", reason: `source-moved-during-build (${built ?? "no hash"})`, hash };
    const refusal = storedBuildRefusal(validator, temp, treeRoot, hash);
    if (refusal) return { kind: "failed", reason: `built-${refusal}`, hash };
    try {
      publishStored(validator, temp, stored, treeRoot, hash);
    } catch (err) {
      return { kind: "failed", reason: `publish-failed: ${String((err as Error)?.message ?? errorText(err)).slice(0, 200)}`, hash };
    }
    return { kind: "built", hash, ms: elapsedMs(), bytes: dirBytes(stored) };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The occupied-destination errors of a directory rename. */
const isOccupied = (err: unknown): boolean => ["ENOTEMPTY", "EEXIST"].includes(String((err as NodeJS.ErrnoException)?.code));
/** W1-T18054: how often a publisher re-judges a destination a peer keeps changing before it gives up with a typed failure. */
export const PUBLISH_ATTEMPTS = 5;

/**
 * Publish `temp` as `stored`, never replacing a completed VALID build a peer published: an invalid one is replaced. The
 * destination can change between judging it and moving it, so the directory actually moved aside is judged again, and a
 * valid one is put back where it was found (the same inode). A destination that keeps changing throws, which the caller
 * reports as a typed failure.
 */
function publishStored(script: BuildScript, temp: string, stored: string, treeRoot: string, hash: string): void {
  const valid = (dir: string): boolean => storedBuildRefusal(script, dir, treeRoot, hash) === null;
  for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
    try {
      renameSync(temp, stored);
      return;
    } catch (err) {
      if (!isOccupied(err)) throw err;
    }
    if (valid(stored)) return;
    const aside = `${temp}-aside-${attempt}`;
    try {
      renameSync(stored, aside);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw err;
    }
    try {
      if (valid(aside)) {
        try {
          renameSync(aside, stored);
          return;
        } catch (err) {
          if (!isOccupied(err)) throw err;
        }
      }
    } finally {
      rmSync(aside, { recursive: true, force: true });
    }
  }
  throw new Error(`publish-contended: ${hash.slice(0, 12)} changed under ${PUBLISH_ATTEMPTS} attempts`);
}

/**
 * W1-T19327: leave the build in `<treeRoot>/dist/child-entries/` in the store, for the next tree with this source. A serve
 * slot that found no stored build has just built one; the container that replaces serve then copies it. The copy is judged
 * like any stored build and published whole. Never throws: a failure costs only the sharing.
 */
export function storeTreeBuild(treeRoot: string, storeRoot: string): StoreBuildResult {
  let temp: string | undefined;
  try {
    const script = loadBuildScript();
    const hash = script.sourceHash(treeRoot);
    const started = performance.now();
    const stored = join(storeRoot, hash);
    if (existsSync(stored) && storedBuildRefusal(script, stored, treeRoot, hash) === null) {
      touch(stored);
      return { kind: "present", hash };
    }
    temp = buildDir(storeRoot, hash);
    copyBuild(script, resolve(treeRoot, script.OUT_DIR), temp);
    const refusal = storedBuildRefusal(script, temp, treeRoot, hash);
    if (refusal) return { kind: "failed", reason: `own-${refusal}`, hash };
    publishStored(script, temp, stored, treeRoot, hash);
    return { kind: "built", hash, ms: Math.round(performance.now() - started), bytes: dirBytes(stored) };
  } catch (err) {
    return { kind: "failed", reason: `store-error: ${errorText(err)}` };
  } finally {
    if (temp !== undefined) rmSync(temp, { recursive: true, force: true });
  }
}

/** Retention after a build; a failure to prune is ledgered and changes nothing else. */
function prune(opts: BuildIntoStoreOptions, log: StoreLog): void {
  try {
    const bytes = { removed: 0 };
    const idleMs = storeIdleMs(opts.storeRoot, opts.freeShare);
    const removed = pruneChildEntryStore(opts.storeRoot, { liveTrees: opts.liveTrees?.() ?? [], now: (opts.clock ?? systemClock).now(), idleMs, bytes });
    // The bytes are named when any were counted; a pass that removed only empty leftovers keeps its old shape.
    if (removed.length) log("child_entry.store_pruned", { removed, idle_ms: idleMs, ...(bytes.removed > 0 ? { bytes: bytes.removed } : {}) });
  } catch (err) {
    log("child_entry.store_prune_failed", { reason: errorText(err) });
  }
}

const inFlight = new Map<string, Promise<StoreBuildResult>>();

/**
 * Build `treeRoot`'s child entries into the store, keyed by its source hash, off the caller's event loop: both the
 * hash and the build run in a child process, into a temporary directory renamed into place. A hash already stored
 * and valid is a no-op (`present`); a concurrent call for the same tree joins the one in flight. Never rejects:
 * any failure is a typed `failed`, ledgered as `child_entry.store_build_failed`, and children keep running tsx.
 * Retention runs after every build.
 */
export function buildIntoStore(treeRoot: string, opts: BuildIntoStoreOptions): Promise<StoreBuildResult> {
  const key = `${resolve(opts.storeRoot)}\0${resolve(treeRoot)}`;
  const running = inFlight.get(key);
  if (running) return running;
  const log = opts.log ?? (() => {});
  const pass = buildIntoStoreUnlogged(resolve(treeRoot), opts)
    .catch((err: unknown): StoreBuildResult => ({ kind: "failed", reason: String((err as Error)?.message ?? err).slice(0, 400) }))
    .then((result) => {
      if (result.kind === "built") log("child_entry.store_built", { reason: "new-build", hash: result.hash, ms: result.ms, bytes: result.bytes });
      if (result.kind === "present") log("child_entry.store_present", { reason: "source-hash-already-present", hash: result.hash });
      if (result.kind === "skipped") log("child_entry.store_build_skipped", { reason: result.reason });
      if (result.kind === "failed") log("child_entry.store_build_failed", { reason: result.reason, hash: result.hash });
      if (result.kind !== "skipped") prune(opts, log);
      return result;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, pass);
  return pass;
}

/**
 * W1-T9601: what one request to fill the store for a tree answered. `requested` started a build, `joined` found one
 * running for the same hash, and `already-tried` found one this process already finished for it.
 */
export type OwnTreeFill = "requested" | "joined" | "already-tried";

export interface OwnTreeFillOptions extends Omit<BuildIntoStoreOptions, "liveTrees"> {
  /** Who asked, ledgered as `source` on child_entry.store_build_requested. */
  source: string;
  /** The build. Default: {@link buildIntoStore}, which never rejects. */
  build?: (treeRoot: string, opts: BuildIntoStoreOptions) => Promise<StoreBuildResult>;
}

/** Per (store, tree, source hash): the build still running, or `settled` once it finished, whatever its outcome. */
const ownTreeFills = new Map<string, Promise<StoreBuildResult> | "settled">();

/**
 * W1-T9601: build `treeRoot` into the store at most once per (store, tree, source hash) in this process, unawaited.
 * `hash` is what the missed lookup computed. A `store-empty` miss computed none, so it keys on the tree alone until
 * the build reports a hash, and that hash is then marked too. A finished build is never retried at its hash, even
 * a failed one: only a miss at a different hash asks again. Retention after it keeps the hash the tree runs (`liveTrees`).
 */
export function fillStoreForOwnTree(treeRoot: string, hash: string | undefined, opts: OwnTreeFillOptions): OwnTreeFill {
  return requestOwnTreeFill(treeRoot, hash, opts).answer;
}

/** {@link fillStoreForOwnTree}, with the build a caller may wait for; none once it finished. */
function requestOwnTreeFill(treeRoot: string, hash: string | undefined, opts: OwnTreeFillOptions): { answer: OwnTreeFill; build?: Promise<StoreBuildResult> } {
  const tree = resolve(treeRoot);
  const base = `${resolve(opts.storeRoot)}\0${tree}\0`;
  const key = base + (hash ?? "");
  const seen = ownTreeFills.get(key);
  if (seen !== undefined) return seen === "settled" ? { answer: "already-tried" } : { answer: "joined", build: seen };
  opts.log?.("child_entry.store_build_requested", { source: opts.source, tree, hash: hash ?? null });
  const build = opts.build ?? buildIntoStore;
  const buildOpts: BuildIntoStoreOptions = { storeRoot: opts.storeRoot, log: opts.log, runScript: opts.runScript, clock: opts.clock, liveTrees: () => [tree] };
  const pass = build(tree, buildOpts).then((result) => {
    ownTreeFills.set(key, "settled");
    if ("hash" in result && result.hash !== undefined) ownTreeFills.set(base + result.hash, "settled");
    return result;
  });
  ownTreeFills.set(key, pass);
  return { answer: "requested", build: pass };
}

/** The build of the tree at `treeRoot` that runs now, asked for through this module. It reads the tree until it ends. */
export function runningTreeBuild(treeRoot: string): Promise<unknown> | undefined {
  const tree = `\0${resolve(treeRoot)}\0`;
  for (const [key, build] of ownTreeFills) if (build !== "settled" && key.includes(tree)) return build;
  return undefined;
}

/** The misses a build answers, meaning the store holds none of this tree's source yet. A refused stored build is not one. */
export const FILLABLE_MISSES: ReadonlySet<string> = new Set(["no-stored-build", "store-empty"]);
/**
 * bound kind: calibrated — how long a start waits for a missing build. Core's 89 builds of 2026-12-23 took 49 s in the
 * median and 121 s at the 90th percentile, so nine in ten end within it.
 */
export const STORE_BUILD_WAIT_MS = 120_000;
/** What {@link materializeMainEntryFromStore} answered, and how long the caller waited for a missing build. */
export type PreparedMainEntry = ReturnType<typeof materializeMainEntryFromStore> & { waitedMs?: number };

/**
 * W1-T18553: {@link materializeMainEntryFromStore} for a caller that can wait. When the store has no build of this
 * source, one is built and the caller waits for it, because starting beside that build from source compiles every file
 * again and holds 0.5 GiB more for the whole run. Callers for one source share one build. The wait always ends: a
 * build that fails, or that is not there after `waitMs`, answers with the miss, and the caller starts from source as
 * before. A build that outlasts the wait goes on, for the next start.
 */
export async function awaitMainEntryFromStore(
  treeRoot: string, opts: Omit<OwnTreeFillOptions, "storeRoot"> & { storeRoot?: string; waitMs?: number },
): Promise<PreparedMainEntry> {
  const { waitMs = STORE_BUILD_WAIT_MS, ...fill } = opts;
  const prepared = materializeMainEntryFromStore(treeRoot, opts.storeRoot);
  if (prepared.lookup.outcome !== "miss" || !FILLABLE_MISSES.has(prepared.lookup.reason)) return prepared;
  const storeRoot = opts.storeRoot ?? defaultChildEntryStoreRoot();
  const { build } = requestOwnTreeFill(treeRoot, prepared.lookup.hash ?? prepared.source?.hash, { ...fill, storeRoot });
  if (build === undefined) return prepared;
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((done) => { timer = setTimeout(() => done("late"), waitMs); });
  const result = await Promise.race([build, late]);
  clearTimeout(timer);
  const waitedMs = Math.round(performance.now() - started);
  const ready = result === "late" ? undefined : result.kind;
  opts.log?.("child_entry.store_build_awaited", { source: opts.source, outcome: ready ?? "late", waited_ms: waitedMs, hash: prepared.source?.hash ?? null });
  return ready === "built" || ready === "present" ? { ...materializeMainEntryFromStore(treeRoot, storeRoot), waitedMs } : { ...prepared, waitedMs };
}

/** The source hash a tree's own published manifest names, if any: what that live tree runs, read without hashing. */
function liveTreeHash(tree: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(tree, "dist", "child-entries", "manifest.json"), "utf8")) as StoredManifest;
    return typeof manifest.sourceHash === "string" ? manifest.sourceHash : undefined;
  } catch (err) {
    // No manifest, or one childEntryIsCurrent would refuse too: that tree runs tsx, so it holds no stored hash in use.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT" || err instanceof SyntaxError) return undefined;
    throw err;
  }
}

/**
 * Drop each stored hash that nothing used within the window and no live worktree runs: its directory's mtime
 * is refreshed whenever the daemon confirms it for main (`built`/`present`) or a tree materializes it, so a stale
 * mtime means no main revision of the window holds it. Never a fixed count. Abandoned build and staging leftovers
 * older than the window go too. Returns the names removed.
 */
export function pruneChildEntryStore(
  storeRoot: string,
  { liveTrees = [], now = systemClock.now(), idleMs = STORE_IDLE_MS, procStat = readProcStat, bytes }: {
    liveTrees?: readonly string[]; now?: number; idleMs?: number;
    /** W1-T14399: reads a builder's /proc stat; a test seam. */
    procStat?: ProcStatRead;
    /** W1-T14399: receives the bytes removed. */
    bytes?: { removed: number };
  } = {},
): string[] {
  const keep = new Set(liveTrees.map(liveTreeHash).filter((h): h is string => h !== undefined));
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(storeRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return removed;
    throw err;
  }
  for (const name of names) {
    const ours = SHA256_HEX.test(name) || name.startsWith(".build-");
    if (!ours || keep.has(name)) continue;
    const path = join(storeRoot, name);
    // INVARIANT live-build-kept: a build whose named builder still runs is never removed. One whose builder is gone
    // goes now; one with no builder in its name, or whose builder cannot be read, keeps the idle window.
    const builder = name.startsWith(".build-") ? builderState(name, procStat) : undefined;
    if (builder === "running") continue;
    if (builder !== "gone" && now - statSync(path).mtimeMs <= idleMs) continue;
    if (bytes) bytes.removed += treeBytes(path);
    rmSync(path, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}
