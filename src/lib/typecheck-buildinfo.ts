/**
 * THE FLEET'S FULL TYPE-CHECK IS INCREMENTAL, PER WORKTREE, AND STARTS WARM. A cold check of src plus ~3,000 test files
 * peaked at 3.0–3.7 GB RSS in the daemon container (2026-10-09); against its own buildinfo it reports the identical
 * diagnostics — tsc keys every cached result by file hash and dependency graph — but peaks no lower (W1-T14153,
 * {@link TYPECHECK_WARM_PEAK_BYTES}). Measurements: the PR that added this module.
 *
 * WHERE THE BUILDINFO LIVES. In the checkout's own git directory (`.git/`, or `.git/worktrees/<name>/` for a linked
 * worktree): per worktree, invisible to `git status` and every `git ls-files` census, never committable, gone with the
 * worktree. A tree with no git directory runs the plain check.
 *
 * WHY A SEED NEEDS REBASING. tsc writes every buildinfo path relative to the buildinfo, resolving `node_modules` through
 * its symlink. A fleet worktree at `worktrees/<id>` links the canonical checkout's `node_modules`, so a verbatim seed's
 * `./node_modules/...` names nothing and the first check runs cold. Tree files keep their tree-relative path; a
 * package's file goes to the target's own `node_modules`; anything else outside the tree keeps its absolute location.
 *
 * A SEED CAN ONLY COST TIME, NEVER CHANGE A RESULT: tsc discards any cached entry whose hash, options or version differ.
 * Node builtins only, so it loads directly under Node's type stripping.
 */
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from "node:child_process";
import {
  appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { StaticWaitCauses } from "./test-slot.js";

/** The buildinfo's file name inside a checkout's git directory. */
export const TYPECHECK_BUILDINFO_NAME = "rmd-typecheck.tsbuildinfo";

/** The peak a COLD full check is expected to reach: the memory one typecheck slot asks the host for. An estimate of
 *  the run, not a limit. OPERATOR DECISION (ruling 2026-10-20), raised from 2.5 GiB: MEASURED 2026-10-20 on the fleet
 *  host, a cold full check of this repo with `declaration` off and {@link TYPECHECK_GOMEMLIMIT} peaked at 3.0–3.2 GB
 *  (RSS 3.0 GB, cgroup peak 3.15 GB); 2.5 GiB (from two 2026-10-10 worker runs at 2.4 and 2.2 GB) undercounted it.
 *  Measurements: PR 13113. */
export const TYPECHECK_COLD_PEAK_BYTES = 3.25 * 1024 ** 3;
/** A warm check's expected peak: the cold one. OBSERVED 2026-11-21 on the fleet host: warm checks in fix trees held
 *  1644–3789 MiB RSS each, as much as a cold check; 2026-10-20's 1.6–1.7 GB (`declaration` off) is history. An
 *  estimate, not a limit (W1-T14153). */
export const TYPECHECK_WARM_PEAK_BYTES = TYPECHECK_COLD_PEAK_BYTES;
/** The peak one tsc run names to its memory admission: the warm or the cold one. */
export function typecheckPeakBytes(warm: boolean): number {
  return warm ? TYPECHECK_WARM_PEAK_BYTES : TYPECHECK_COLD_PEAK_BYTES;
}

/** W1-T14145: the fewest measured warm rows a learned warm peak needs, and the most recent ones it reads. */
export const TYPECHECK_WARM_PEAK_MIN_ROWS = 50;
const TYPECHECK_WARM_PEAK_WINDOW = 200;
const TYPECHECK_PEAK_TAIL_BYTES = 8 * 1024 ** 2;

/** The recent warm peaks beside a ledger, one typecheck.peak row per line. A busy ledger's bounded tail covers minutes and
 *  holds a handful of checks, so a peak learned from it alone never reached {@link TYPECHECK_WARM_PEAK_MIN_ROWS}. */
export function typecheckWarmPeaksPath(ledgerPath: string): string {
  return join(dirname(ledgerPath), "cache", "typecheck-warm-peaks.ndjson");
}

/** The peak of a line that is one measured warm check, else undefined: a torn, foreign, cold or "unknown" row names none. */
function measuredWarmPeak(line: string): number | undefined {
  if (!line.includes('"typecheck.peak"')) return undefined;
  try {
    const row = JSON.parse(line) as Partial<TypecheckPeakRow>;
    const peak = row.peak_rss_bytes;
    return row.step === "typecheck.peak" && row.warm === true && typeof peak === "number" && Number.isSafeInteger(peak) && peak > 0
      ? peak : undefined;
  } catch {
    // A torn or foreign line names no peak; it is skipped like an "unknown" one.
    return undefined;
  }
}

/** Keep a measured warm check's row for the next checks to learn from. A failure costs the next check that row, never this one. */
export function keepTypecheckWarmPeak(ledgerPath: string, row: TypecheckPeakRow): void {
  const line = JSON.stringify({ step: row.step, entry: row.entry, warm: row.warm, peak_rss_bytes: row.peak_rss_bytes });
  if (measuredWarmPeak(line) === undefined) return;
  const path = typecheckWarmPeaksPath(ledgerPath);
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${line}\n`);
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    if (lines.length <= 2 * TYPECHECK_WARM_PEAK_WINDOW) return;
    const next = `${path}.${process.pid}.tmp`;
    writeFileSync(next, `${lines.slice(-TYPECHECK_WARM_PEAK_WINDOW).join("\n")}\n`);
    renameSync(next, path);
  } catch (error) {
    // The ledger already holds the row; only the learned peak waits for a later one.
    process.stderr.write(`typecheck: a warm peak could not be kept for later checks (${String(error)})\n`);
  }
}

/** The measured warm peaks in the last {@link TYPECHECK_PEAK_TAIL_BYTES} of `path`, oldest first; an absent or unreadable file has none. */
function warmPeaksIn(path: string): number[] {
  let text: string;
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size, length = Math.min(size, TYPECHECK_PEAK_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, size - length);
      text = buffer.subarray(0, read).toString("utf8");
      if (length < size) text = text.slice(text.indexOf("\n") + 1);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // No file yet is the common fresh-host case and names nothing; any other failure is said once per check.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(`typecheck: the warm peak could not be learned from ${basename(path)} (${String(error)})\n`);
    }
    return [];
  }
  return text.split("\n").map(measuredWarmPeak).filter((peak) => peak !== undefined);
}

/** The warm peak a warm check names to its headroom admission (W1-T14145): the p95 of the last
 *  {@link TYPECHECK_WARM_PEAK_WINDOW} measured warm typecheck.peak rows, from {@link typecheckWarmPeaksPath} or, while that
 *  holds too few, the ledger's bounded tail. With fewer than {@link TYPECHECK_WARM_PEAK_MIN_ROWS} in both, or neither
 *  readable, it is {@link TYPECHECK_COLD_PEAK_BYTES} (fail closed). */
export function learnedTypecheckWarmPeakBytes(ledgerPath: string): number {
  for (const path of [typecheckWarmPeaksPath(ledgerPath), ledgerPath]) {
    const recent = warmPeaksIn(path).slice(-TYPECHECK_WARM_PEAK_WINDOW).sort((a, b) => a - b);
    if (recent.length >= TYPECHECK_WARM_PEAK_MIN_ROWS) return recent[Math.ceil(0.95 * recent.length) - 1]!;
  }
  return TYPECHECK_COLD_PEAK_BYTES;
}

/**
 * OPERATOR DECISION (ruling 2026-10-20): the Go soft memory limit every tsc spawn runs under unless `GOMEMLIMIT` is
 * already set. TS 7's compiler is a Go program, so as its heap nears the limit the GC works harder instead of letting
 * the heap grow. MEASURED 2026-10-20 on the fleet host (tsc 7.0.2, a cold full check of this repo, each run alone in a
 * capped scope): memory demand (cgroup peak + swap) 6.2–6.8 GB by default, 4.4–5.2 GB under 3GiB; with `declaration`
 * off as well, 3.2 GB against 3.4–3.6 GB without the limit, at 12–15 s wall against 10 s. It is the effective knob:
 * {@link lowMemoryTypecheckArgs}'s fewer checkers buy only ~0.1–0.2 GB. PRIMARY CONTROL on a check's Go heap, and a
 * SOFT one, never a kill: a check that needs more still finishes, with more collections. `GOMEMLIMIT=off` opts one run
 * out. Measurements: PR 13113.
 */
export const TYPECHECK_GOMEMLIMIT = "3GiB";

/** Time for a stopped compiler to exit after SIGTERM or SIGINT before the observer sends SIGKILL. */
const TYPECHECK_STOP_GRACE_MS = 3_000;

/** `env` for a tsc child: {@link TYPECHECK_GOMEMLIMIT} unless a limit is set. `explicit` is the caller's own limit,
 *  `env`'s by default; a caller whose child env is an allowlist (which drops `GOMEMLIMIT`) passes its parent's. */
export function typecheckEnv<E extends Record<string, string | undefined>>(
  env: E,
  explicit: string | undefined = env.GOMEMLIMIT,
): E & { GOMEMLIMIT: string } {
  return { ...env, GOMEMLIMIT: explicit ?? TYPECHECK_GOMEMLIMIT };
}

/** tsc 7's own checker count when no `--checkers` is passed. */
export const TSC_DEFAULT_CHECKERS = 4;
/** The fewest checkers a tight check drops to: MEASURED 2026-10-10 (this repo, cold, 5 runs each), `--checkers 2` peaked
 *  7–10% below the default's Go heap while one checker and `--singleThreaded` peaked no lower; `GOGC=50` changed nothing. */
export const TSC_LOW_MEMORY_MIN_CHECKERS = 2;

/** Extra tsc argv for a check expected to peak at `peakBytes` with `headroom` bytes left: none while the headroom holds
 *  the peak (or reads nothing), else fewer checkers in proportion to the shortfall. Diagnostics are the same; a
 *  buildinfo stays warm across checker counts (tsc keys it by compiler options, which `--checkers` is not). */
export function lowMemoryTypecheckArgs(headroom: number | undefined, peakBytes: number): string[] {
  if (headroom === undefined || !Number.isFinite(headroom) || headroom >= peakBytes) return [];
  const checkers = Math.max(TSC_LOW_MEMORY_MIN_CHECKERS, Math.floor((TSC_DEFAULT_CHECKERS * Math.max(0, headroom)) / peakBytes));
  return checkers >= TSC_DEFAULT_CHECKERS ? [] : ["--checkers", String(checkers)];
}

/** Which part of a check that runs in parts (W1-T17963, lib/typecheck-parts.ts). */
export interface TypecheckPartNumber {
  index: number;
  count: number;
}

/** Where `part` keeps its incremental state, beside the whole check's. A whole check keeps `buildInfo` itself. */
export function partBuildInfo(buildInfo: string, part: TypecheckPartNumber | undefined): string {
  return part === undefined ? buildInfo : buildInfo.replace(/(?:\.tsbuildinfo)?$/, `.${part.index}of${part.count}.tsbuildinfo`);
}

/** The argv tail of the fleet's full type-check. `buildInfo` undefined is the plain, non-incremental check. */
export function typecheckArgs(buildInfo: string | undefined, config = "tsconfig.json"): string[] {
  const base = ["-p", config, "--noEmit"];
  return buildInfo === undefined ? base : [...base, "--incremental", "--tsBuildInfoFile", buildInfo];
}

/** `root`'s git directory: `.git` itself, or the target of a linked worktree's `gitdir:` file. */
export function gitDirOf(root: string): string | undefined {
  const dotGit = join(root, ".git");
  let text: string;
  try {
    text = readFileSync(dotGit, "utf8"); // one read, no stat-then-read race: a directory answers EISDIR
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EISDIR") return dotGit;
    // No readable `.git`: this tree has no git directory to keep a buildinfo in, so it runs the plain check.
    return undefined;
  }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (m === null) return undefined;
  const dir = resolve(root, m[1]!);
  return existsSync(dir) ? dir : undefined;
}

/** Where `root`'s own buildinfo lives, or undefined when `root` has no git directory. */
export function worktreeBuildInfoPath(root: string): string | undefined {
  const gitDir = gitDirOf(root);
  return gitDir === undefined ? undefined : join(gitDir, TYPECHECK_BUILDINFO_NAME);
}

/** The canonical checkout behind `root` and its buildinfo — the seed every worktree of it starts from. For a canonical
 *  checkout that is `root` itself. Undefined with no git directory, or a bare common directory (no tree to check). */
export function canonicalBuildInfo(root: string): { root: string; buildInfo: string } | undefined {
  const gitDir = gitDirOf(root);
  if (gitDir === undefined) return undefined;
  const commondir = join(gitDir, "commondir");
  if (!existsSync(commondir)) return basename(gitDir) === ".git" ? { root, buildInfo: join(gitDir, TYPECHECK_BUILDINFO_NAME) } : undefined;
  let common: string;
  try {
    common = resolve(gitDir, readFileSync(commondir, "utf8").trim());
  } catch {
    // An unreadable commondir names no canonical checkout, so there is no seed to look for.
    return undefined;
  }
  if (basename(common) !== ".git") return undefined;
  return { root: dirname(common), buildInfo: join(common, TYPECHECK_BUILDINFO_NAME) };
}

const within = (path: string, dir: string): boolean => path === dir || path.startsWith(dir + sep);

/** tsc's spelling of a path relative to the buildinfo: `./x` below it, `../x` above it. */
function tscRelative(fromDir: string, abs: string): string {
  const rel = relative(fromDir, abs).split(sep).join("/");
  if (rel === "") return ".";
  return rel.startsWith("../") || rel === ".." ? rel : `./${rel}`;
}

type Site = { root: string; dir: string };

/** Rebase a path that lies in its own tree, `node_modules` included; any other keeps its place. */
function rebaseTreePath(abs: string, from: Site, to: Site): string {
  return tscRelative(to.dir, within(abs, from.root) ? join(to.root, relative(from.root, abs)) : abs);
}

const PACKAGES = `${sep}node_modules${sep}`;

/** Where `abs` lies in its `node_modules`, or undefined outside one. */
function inPackages(abs: string): string | undefined {
  const at = abs.indexOf(PACKAGES);
  return at < 0 ? undefined : abs.slice(at + PACKAGES.length);
}

/**
 * Rebase one buildinfo path. A bare name (`lib.es5.d.ts`) is tsc's bundled lib and has no location.
 *
 * A PACKAGE'S FILE IS WHERE THE TARGET'S OWN `node_modules` HOLDS IT. tsc names it by its real path; the `typescript`
 * package's it names through the tree, since src/lib/typescript-scanner.ts imports it by a relative path. Under any
 * other name the file reads as removed, and tsc checks again whatever used it: everything, when its names are global.
 * Only the place is corrected: tsc still compares the hash recorded here with the file it finds, so another version of
 * a package is a change.
 */
function rebasePath(p: string, from: Site, to: Site): string {
  if (p !== "." && p !== ".." && !p.startsWith("./") && !p.startsWith("../") && !isAbsolute(p)) return p;
  const abs = resolve(from.dir, p), packaged = inPackages(abs);
  if (packaged === undefined) return within(abs, join(from.root, ".git")) ? tscRelative(to.dir, abs) : rebaseTreePath(abs, from, to);
  const packages = join(to.root, "node_modules"), target = join(packages, packaged);
  if (!existsSync(packages)) return tscRelative(to.dir, abs);
  // `missingPackageJsons` names files that exist nowhere, spelled as tsc looked for them.
  if (packaged.startsWith(`typescript${sep}`) || !existsSync(target)) return rebaseTreePath(abs, from, to);
  return tscRelative(to.dir, realpathSync(target));
}

const PATH_LIST_FIELDS = ["fileNames", "packageJsons", "missingPackageJsons"] as const;

/**
 * Rewrite a buildinfo written for `from` (its tree root and the buildinfo's own path) so it reads correctly at `to`.
 * Returns undefined when the text is not a buildinfo for `tsVersion` — tsc would discard it anyway.
 */
export function rebaseBuildInfo(
  text: string,
  from: { root: string; buildInfo: string },
  to: { root: string; buildInfo: string },
  tsVersion: string,
): string | undefined {
  let info: Record<string, unknown>;
  try {
    info = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Not JSON: not a buildinfo tsc could use either, so there is nothing to seed from.
    return undefined;
  }
  if (info === null || typeof info !== "object" || info.version !== tsVersion) return undefined;
  const src = { root: resolve(from.root), dir: dirname(resolve(from.buildInfo)) };
  const dst = { root: resolve(to.root), dir: dirname(resolve(to.buildInfo)) };
  for (const field of PATH_LIST_FIELDS) {
    const list = info[field];
    if (Array.isArray(list)) info[field] = list.map((p) => (typeof p === "string" ? rebasePath(p, src, dst) : p));
  }
  const options = info.options;
  if (options !== null && typeof options === "object" && !Array.isArray(options)) {
    const opts = options as Record<string, unknown>;
    for (const [key, value] of Object.entries(opts)) {
      if (typeof value === "string") opts[key] = rebasePath(value, src, dst);
      // A part's config names `typeRoots` through the tree (typecheck-parts.ts). Left at the donor's tree, it reads as a
      // changed setting and tsc keeps nothing.
      if (key === "typeRoots" && Array.isArray(value)) {
        opts[key] = value.map((p) => (typeof p === "string" ? rebaseTreePath(resolve(src.dir, p), src, dst) : p));
      }
    }
    if (typeof opts.tsBuildInfoFile === "string") opts.tsBuildInfoFile = tscRelative(dst.dir, resolve(to.buildInfo));
  }
  return JSON.stringify(info);
}

/** The TypeScript version installed for `root`, or undefined when there is none to read. */
export function installedTypescriptVersion(root: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "node_modules", "typescript", "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    // No readable typescript install: no version to match a seed against, so no seed is written.
    return undefined;
  }
}

export type SeedOutcome = "kept" | "seeded" | "published" | "no-seed" | "mismatch" | "unwritable";

export function hasUsableTypecheckBuildInfo(buildInfo: string | undefined, tsVersion: string | undefined): boolean {
  if (buildInfo === undefined || tsVersion === undefined || !existsSync(buildInfo)) return false;
  try {
    const info = JSON.parse(readFileSync(buildInfo, "utf8"));
    return info !== null && typeof info === "object" && info.version === tsVersion &&
      Array.isArray(info.fileNames) && info.fileNames.length > 0 && info.fileNames.every((name: unknown) => typeof name === "string") &&
      Array.isArray(info.fileInfos) && info.fileInfos.length === info.fileNames.length;
  } catch (error) {
    process.stderr.write(JSON.stringify({ step: "typecheck.buildinfo_unusable", buildInfo, reason: String(error) }) + "\n");
    return false;
  }
}

/**
 * Write `from`'s buildinfo, rebased, at `to.buildInfo` — replacing whatever is there. Via a temp file and rename, so a
 * concurrent check never reads half a buildinfo.
 */
export function publishBuildInfo(
  from: { root: string; buildInfo: string },
  to: { root: string; buildInfo: string },
  tsVersion: string | undefined,
): SeedOutcome {
  if (tsVersion === undefined || !existsSync(from.buildInfo)) return "no-seed";
  try {
    const rebased = rebaseBuildInfo(readFileSync(from.buildInfo, "utf8"), from, to, tsVersion);
    if (rebased === undefined) return "mismatch";
    const tmp = `${to.buildInfo}.${process.pid}.tmp`;
    writeFileSync(tmp, rebased);
    renameSync(tmp, to.buildInfo);
    return "published";
  } catch {
    // Distinct from "no-seed": the seed existed and could not be read or written. Either way the check runs cold —
    // a seed is an optimisation, never a precondition.
    return "unwritable";
  }
}

/**
 * Give `to.buildInfo` a warm start from `from` when it has none yet. An existing buildinfo is the target's own, newer
 * history and is kept.
 */
export function seedBuildInfo(
  from: { root: string; buildInfo: string },
  to: { root: string; buildInfo: string },
  tsVersion: string | undefined,
): SeedOutcome {
  if (existsSync(to.buildInfo)) return "kept";
  const outcome = publishBuildInfo(from, to, tsVersion);
  return outcome === "published" ? "seeded" : outcome;
}

/** The checkout that holds the install `root`'s `node_modules` resolves to — the fleet's install root — if any. */
export function modulesOwnerRoot(root: string): string | undefined {
  try {
    const real = realpathSync(join(root, "node_modules"));
    return basename(real) === "node_modules" ? dirname(real) : undefined;
  } catch {
    // No node_modules at all: no checkout's check ran against this tree's compiler.
    return undefined;
  }
}

/**
 * Refresh the seed of the canonical checkout behind `root` from the buildinfo of the checkout whose `node_modules`
 * `root` links, whenever that one is newer. WHY: the fleet cuts implement worktrees from `<config.root>/repos/<repo>`,
 * which runs no check of its own, while the checks that write a buildinfo (the sweep's merge probe, whose worktrees hang
 * off the install root) all write the install root's — so `repos/<repo>` never had a seed and every worker's first
 * check ran cold (OBSERVED 2026-10-10). Run by the harness as it cuts a worktree, where that git dir is writable.
 */
export function refreshCanonicalSeed(root: string): SeedOutcome {
  const canonical = canonicalBuildInfo(root);
  const owner = modulesOwnerRoot(root);
  const donor = owner === undefined ? undefined : worktreeBuildInfoPath(owner);
  if (canonical === undefined || owner === undefined || donor === undefined || resolve(donor) === resolve(canonical.buildInfo)) return "no-seed";
  const version = installedTypescriptVersion(root), donorDir = dirname(donor), seedDir = dirname(canonical.buildInfo);
  const outcomes = [basename(donor), ...partBuildInfoNames(donorDir)].map((name) =>
    refreshSeed({ root: owner, buildInfo: join(donorDir, name) }, { root: canonical.root, buildInfo: join(seedDir, name) }, version));
  return outcomes.find((outcome) => outcome === "mismatch" || outcome === "unwritable")
    ?? outcomes.find((outcome) => outcome === "published" || outcome === "kept") ?? "no-seed";
}

/** The buildinfos of a check that runs in parts, in one git directory (W1-T17963). */
function partBuildInfoNames(gitDir: string): string[] {
  const names = existsSync(gitDir) ? readdirSync(gitDir) : [];
  return names.filter((name) => /^rmd-typecheck\.\d+of\d+\.tsbuildinfo$/.test(name)).sort();
}

function refreshSeed(donor: { root: string; buildInfo: string }, seed: { root: string; buildInfo: string }, version: string | undefined): SeedOutcome {
  try {
    if (statSync(seed.buildInfo).mtimeMs >= statSync(donor.buildInfo).mtimeMs) return "kept";
  } catch {
    // One side is absent: a missing seed is published below, a missing donor answers "no-seed" there.
  }
  return publishBuildInfo(donor, seed, version);
}

/** What {@link startFromShared} reads of a tsc 7 buildinfo; a file's id is its place in `fileNames`, from 1. */
interface BuildInfoGraph {
  names: string[];
  hash: Map<string, string>;
  /** The hash of what a file declares to its importers. tsc works it out only for a file it checked again. */
  shape: Map<string, string>;
  globals: Set<string>;
  importers: Map<string, string[]>;
}

/** Throws on anything but a tsc buildinfo of `tsVersion`: both callers then leave the check as it was. */
function readBuildInfoGraph(path: string, tsVersion: string): BuildInfoGraph {
  const info = JSON.parse(readFileSync(path, "utf8")) as {
    version: unknown; fileNames: string[]; fileInfos: Array<string | { version: string; signature?: string; affectsGlobalScope?: boolean }>;
    fileIdsList?: number[][]; referencedMap?: Array<[number, number]>;
  };
  if (info.version !== tsVersion) throw new Error(`written by another compiler (${String(info.version)})`);
  // Resolved, so two buildinfos of one tree name a file alike wherever they lie. A bare name is tsc's own lib.
  const names = info.fileNames.map((name) => (name.startsWith(".") || isAbsolute(name) ? resolve(dirname(path), name) : name));
  const hash = new Map<string, string>(), shape = new Map<string, string>(), globals = new Set<string>(), importers = new Map<string, string[]>();
  info.fileInfos.forEach((file, i) => {
    hash.set(names[i]!, typeof file === "string" ? file : file.version);
    if (typeof file !== "string" && file.signature !== undefined) shape.set(names[i]!, file.signature);
    if (typeof file !== "string" && file.affectsGlobalScope) globals.add(names[i]!);
  });
  for (const [file, list] of info.referencedMap ?? []) {
    for (const imported of info.fileIdsList?.[list - 1] ?? []) {
      const known = importers.get(names[imported - 1]!);
      if (known) known.push(names[file - 1]!);
      else importers.set(names[imported - 1]!, [names[file - 1]!]);
    }
  }
  return { names, hash, shape, globals, importers };
}

/**
 * The packages' declaration files with global names that the test parts of the last check at `buildInfo` loaded, where
 * `root`'s own `node_modules` holds them. The shared part loads them too, since tsc keeps no result across a new global.
 *
 * The shared part's own list is left out, or a package that the tests dropped would stay for ever. A missing name costs
 * time: the test part that loads it is checked in full. A name that the tests dropped goes with the check after that one.
 *
 * Undefined when no test part has a result there. That is not the same as tests that load no such file: only the first
 * may be answered from another checkout.
 */
export function globalPackageFiles(buildInfo: string | undefined, tsVersion: string | undefined, root: string): string[] | undefined {
  if (buildInfo === undefined || tsVersion === undefined || !existsSync(dirname(buildInfo))) return undefined;
  const dir = dirname(buildInfo), stem = basename(buildInfo).replace(/\.tsbuildinfo$/, ".");
  const parts = readdirSync(dir).flatMap((name) => {
    const [, index, count] = name.startsWith(stem) ? /^(\d+)of(\d+)\.tsbuildinfo$/.exec(name.slice(stem.length)) ?? [] : [];
    const written = index === undefined ? undefined : statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs;
    return written === undefined ? [] : [{ name, index: Number(index), count, written }];
  }).sort((a, b) => b.written - a.written);
  // Results of another part count are of an older tree.
  const tests = parts.filter((part) => part.index > 1 && part.count === parts[0]!.count);
  if (tests.length === 0) return undefined;
  const found = new Set<string>();
  for (const { name } of tests) {
    try {
      for (const file of readBuildInfoGraph(join(dir, name), tsVersion).globals) {
        const packaged = inPackages(file), here = packaged === undefined ? "" : join(root, "node_modules", packaged);
        if (/\.d\.[cm]?ts$/.test(here) && existsSync(here)) found.add(realpathSync(here));
      }
    } catch (error) {
      process.stderr.write(`typecheck: no hint from ${name}: ${String(error).slice(0, 200)}\n`);
    }
  }
  return [...found].sort();
}

/**
 * Where a test part starts: its OWN last result, or the SHARED part's, which this same check has just written over the
 * same files. Own is better when little of `src` changed, since the untouched tests stay done. Shared is better when much
 * did, since `src` is then not checked again. The one with fewer bytes to check wins.
 *
 * ONLY TIME AND MEMORY DEPEND ON THIS. tsc hashes every file of the part, whichever result it starts from, and checks
 * again whatever differs, so an unreadable, stale or foreign buildinfo costs a full check, never a passed one.
 */
export function startFromShared(root: string, shared: string, own: string, tsVersion: string | undefined): "own" | "shared" {
  if (tsVersion === undefined) return "own";
  let from: BuildInfoGraph, mine: BuildInfoGraph | undefined;
  try {
    from = readBuildInfoGraph(shared, tsVersion);
    mine = hasUsableTypecheckBuildInfo(own, tsVersion) ? readBuildInfoGraph(own, tsVersion) : undefined;
  } catch (error) {
    process.stderr.write(`typecheck: no shared result to start from: ${String(error).slice(0, 200)}\n`);
    return "own";
  }
  if (mine !== undefined) {
    const { names, hash, shape, globals, importers } = mine;
    // tsc drops every result when a global file is new, so the shared one would save nothing.
    if ([...globals].some((file) => !from.hash.has(file))) return "own";
    const changed = names.filter((file) => from.hash.has(file) && from.hash.get(file) !== hash.get(file));
    // A changed file that declares to its importers what it did before leaves them done. One whose shape is not known on
    // both sides does not, and neither does any file that imports it.
    const reshaped = changed.filter((file) => globals.has(file) || !shape.has(file) || shape.get(file) !== from.shape.get(file));
    const stale = new Set(reshaped.some((file) => globals.has(file)) ? names : reshaped);
    for (const file of stale) for (const importer of importers.get(file) ?? []) stale.add(importer);
    for (const file of changed) stale.add(file);
    const bytes = (files: Iterable<string>): number => {
      let sum = 0;
      for (const file of files) if (isAbsolute(file) && inPackages(file) === undefined) sum += statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      return sum;
    };
    if (bytes(stale) <= bytes(names.filter((file) => !from.hash.has(file)))) return "own";
  }
  return publishBuildInfo({ root, buildInfo: shared }, { root, buildInfo: own }, tsVersion) === "published" ? "shared" : "own";
}

/**
 * Seed `buildInfo` — the check of the tree at `root` — from the canonical checkout behind `root`, when it has none yet.
 * The canonical checkout's own check needs no seed: its buildinfo IS the seed.
 */
export function seedFromCanonical(root: string, buildInfo: string, part?: TypecheckPartNumber): SeedOutcome {
  const canonical = canonicalBuildInfo(root);
  const seed = canonical && { root: canonical.root, buildInfo: partBuildInfo(canonical.buildInfo, part) };
  if (seed === undefined || resolve(seed.buildInfo) === resolve(buildInfo)) return "no-seed";
  return seedBuildInfo(seed, { root, buildInfo }, installedTypescriptVersion(root));
}

/**
 * The full incremental check's argv tail for the checkout at `root`, seeding its buildinfo from the canonical
 * checkout's on first use. A tree with no git directory gets the plain check.
 */
export function prepareWorktreeTypecheck(root: string): { args: string[]; buildInfo?: string; seed: SeedOutcome } {
  const buildInfo = worktreeBuildInfoPath(root);
  if (buildInfo === undefined) return { args: typecheckArgs(undefined), seed: "no-seed" };
  return { args: typecheckArgs(buildInfo), buildInfo, seed: seedFromCanonical(root, buildInfo) };
}

interface SavedResult { settings: Map<string, string>; hashes: Map<string, string>; globals: Set<string>; uses: Map<string, string[]> }

/** A buildinfo's settings and files, by their real places; undefined when there is none to read. */
function savedResult(buildInfo: string): SavedResult | undefined {
  try {
    const info = JSON.parse(readFileSync(buildInfo, "utf8")) as {
      fileNames: string[]; fileInfos: Array<string | { version: string; affectsGlobalScope?: boolean }>; options?: Record<string, unknown>;
      referencedMap?: Array<[number, number]>; fileIdsList?: number[][];
    };
    const names = info.fileNames.map((name) => /^\.\.?\/|^\//.test(name) ? resolve(dirname(buildInfo), name) : name);
    const hashes = new Map<string, string>(), globals = new Set<string>();
    info.fileInfos.forEach((file, i) => {
      const name = names[i]!;
      hashes.set(name, typeof file === "string" ? file : file.version);
      if (typeof file !== "string" && file.affectsGlobalScope) globals.add(name);
    });
    // Ids in a buildinfo count from 1.
    const uses = new Map((info.referencedMap ?? []).map(([file, list]) => [names[file - 1]!, info.fileIdsList![list - 1]!.map((id) => names[id - 1]!)]));
    const settings = Object.entries(info.options ?? {}).filter(([key]) => key !== "tsBuildInfoFile");
    return { settings: new Map(settings.map(([key, value]) => [key, JSON.stringify(value)])), hashes, globals, uses };
  } catch (error) {
    // No saved result, or not one: a cold check has nothing to lose. Only an unreadable file is worth a word.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") process.stderr.write(`typecheck: reuse not measured: ${String(error).slice(0, 200)}\n`);
    return undefined;
  }
}

/** A package file's package, or `source` for a file of the tree. Bounded, for a ledger row. */
function reuseLabel(file: string): string {
  const [scope = "", name = ""] = (inPackages(file) ?? "source").split(sep);
  return (scope.startsWith("@") ? `${scope}/${name}` : scope).slice(0, 40);
}

/**
 * Compares the saved result a check starts from with the one it leaves: call before the compiler, and the answer after
 * it. WHY: from 2026-12-22 to 12-26 every seeded check ran in full, its rows still said `warm`, and nobody saw it.
 */
export function watchTypecheckReuse(buildInfo: string | undefined): () => TypecheckReuse | undefined {
  const before = buildInfo === undefined ? undefined : savedResult(buildInfo);
  return () => {
    const after = before === undefined ? undefined : savedResult(buildInfo!);
    if (before === undefined || after === undefined) return undefined;
    const setting = [...new Set([...before.settings.keys(), ...after.settings.keys()])]
      .find((key) => before.settings.get(key) !== after.settings.get(key));
    const differs = (file: string): boolean => before.hashes.get(file) !== after.hashes.get(file);
    const global = [...before.globals, ...after.globals].find(differs);
    // An unchanged file that now uses another package file, by its text or its place, is checked again for that alone.
    // One that no unchanged file used or uses came or went with a changed source, and is no loss.
    const packaged = [...after.hashes.keys()].filter((file) => !differs(file))
      .flatMap((file) => {
        const was = before.uses.get(file) ?? [], is = after.uses.get(file) ?? [];
        return [...is.filter((used) => differs(used) || !was.includes(used)), ...was.filter((used) => !is.includes(used))];
      }).find((used) => inPackages(used) !== undefined);
    const lost = setting !== undefined ? `settings:${setting.slice(0, 40)}`
      : global !== undefined ? `globals:${reuseLabel(global)}`
        : packaged !== undefined ? `packages:${reuseLabel(packaged)}` : undefined;
    const changed = [...after.hashes.keys()].filter((file) => isAbsolute(file) && inPackages(file) === undefined && differs(file)).length;
    return { ...(lost === undefined ? {} : { lost }), changed };
  };
}

export type TypecheckEntry = "npm" | "preflight" | "merge-probe" | "bwrap";

/** What a check that started from a saved result had to do again, read from the buildinfo before and after it. */
export interface TypecheckReuse {
  /** Why more than the changed sources was checked again, as `<kind>:<name>`. `settings` and `globals`: tsc kept nothing.
   *  `packages`: it checked again whatever uses that package. */
  lost?: string;
  /** Files of the tree that are new or changed since the saved result. */
  changed: number;
}

export interface TypecheckObservation {
  compilerMemoryLimit?: string;
  peak?: number;
  rechecked?: number;
  reuse?: TypecheckReuse;
  killedAfterGraceMs?: number;
}

export interface TypecheckPeakRow {
  step: "typecheck.peak";
  entry: TypecheckEntry;
  warm: boolean;
  peak_rss_bytes: number | "unknown";
  compiler_memory_limit?: string;
  rechecked_files?: number;
  /** W1-T19055: {@link TypecheckReuse} of a warm check: `reuse_lost` only when more than its changed files was checked again. */
  reuse_lost?: string;
  changed_files?: number;
  /** W1-T14145: how long the check's memory admission waited before tsc started. */
  waited_ms?: number;
  /** What that wait was for, in milliseconds per cause ({@link StaticWaitCauses}); absent for a check that did not wait. */
  waited_on?: StaticWaitCauses;
  /** W1-T17963: how many parts the check ran in; absent for one whole program. */
  parts?: number;
}

const RECHECKED_FILES = /^(?:Files rechecked|Rechecked files):[ \t]*(\d+)[ \t]*\r?$/im;
const TYPECHECK_PEAK_MARKER = "\nrmd-typecheck-observation:";

export function recordTypecheckPeak(
  write: (row: TypecheckPeakRow) => void, entry: TypecheckEntry, warm: boolean,
  observation?: TypecheckObservation, output = "", waitedMs?: number, parts = 1,
  waitedOn?: StaticWaitCauses,
): void {
  const peak = observation?.peak;
  const rechecked = observation?.rechecked ?? Number(RECHECKED_FILES.exec(output)?.[1]);
  const waited = waitedMs === undefined ? NaN : Math.round(waitedMs);
  const row: TypecheckPeakRow = {
    step: "typecheck.peak", entry, warm,
    ...(observation?.compilerMemoryLimit ? { compiler_memory_limit: observation.compilerMemoryLimit } : {}),
    peak_rss_bytes: peak !== undefined && Number.isSafeInteger(peak) && peak > 0 ? peak : "unknown",
    ...(Number.isSafeInteger(rechecked) && rechecked >= 0 ? { rechecked_files: rechecked } : {}),
    ...(warm && observation?.reuse ? {
      changed_files: observation.reuse.changed, ...(observation.reuse.lost ? { reuse_lost: observation.reuse.lost } : {}),
    } : {}),
    ...(Number.isSafeInteger(waited) && waited >= 0 ? { waited_ms: waited } : {}),
    ...(waitedOn === undefined ? {} : { waited_on: Object.fromEntries(Object.entries(waitedOn).map(([cause, ms]) => [cause, Math.round(ms)])) }),
    ...(parts > 1 ? { parts } : {}),
  };
  try {
    write(row);
  } catch (error) {
    process.stderr.write(`typecheck: could not record peak: ${String(error)}\n`);
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (entry !== "bwrap" && (code === "EACCES" || code === "EPERM" || code === "EROFS")) {
      // A Codex command has a read-only state mount. Its provider can record the bounded sample from command output.
      process.stderr.write(`\nrmd-typecheck-peak:${JSON.stringify(row)}\n`);
    }
  }
}

// The observer also walks through the fleet's .bin/tsc shim to find the native compiler.
function findTypecheckProcess<T>(
  pid: number, read: (path: string, encoding: "utf8") => string, match: (pid: number, status: string) => T | undefined,
): T | undefined {
  const pending = [pid];
  while (pending.length > 0) {
    const current = pending.pop()!;
    try {
      const status = read(`/proc/${current}/status`, "utf8");
      if (/^Name:\s+tsc\s*$/m.test(status)) {
        const result = match(current, status);
        if (result !== undefined) return result;
      }
      const children = read(`/proc/${current}/task/${current}/children`, "utf8").match(/\d+/g) ?? [];
      for (const child of children) pending.push(Number(child));
    } catch {
      // The process exited between reads, or procfs is hidden.
    }
  }
  return undefined;
}

function sampleTypecheckRss(_pid: number, status: string): number | undefined {
  const bytes = Number(/^VmHWM:[ \t]+(\d+) kB$/m.exec(status)?.[1]) * 1024;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export function readTypecheckRss(pid: number, read: (path: string, encoding: "utf8") => string): number | undefined {
  return findTypecheckProcess(pid, read, sampleTypecheckRss);
}

export function watchTypecheckRss(pid: number | undefined): () => number | undefined {
  if (process.platform !== "linux" || pid === undefined) return () => undefined;
  let peak: number | undefined;
  const timer = setInterval(() => { peak = readTypecheckRss(pid, readFileSync) ?? peak; }, 20);
  return () => {
    clearInterval(timer);
    return peak;
  };
}

/**
 * W1-T15169: how often a check holding its worktree's typecheck lock refreshes the lock's mtime, and how many missed
 * beats make the lock stale. PRIMARY CONTROL for taking over a silent holder: a pid in another pid namespace (each
 * Codex sandbox command has its own) cannot be probed from here, so the beat is the one liveness signal every waiter
 * can read; a SIGKILLed holder stops beating and is taken over after the miss window.
 */
export const WORKTREE_LOCK_BEAT_MS = 2_000;
export const WORKTREE_LOCK_MISSED_BEATS = 5;

/** The observer's argv flag naming the lock it beats while tsc runs. */
const HEARTBEAT_FLAG = "--rmd-heartbeat";

const TYPECHECK_OBSERVER = String.raw`
const { spawn } = require("node:child_process");
const { readFileSync, utimesSync, writeSync } = require("node:fs");
const { constants } = require("node:os");
const findTypecheckProcess = (${findTypecheckProcess.toString()});
const sampleTypecheckRss = (${sampleTypecheckRss.toString()});
let argv = process.argv.slice(1);
const beatPath = argv[0] === ${JSON.stringify(HEARTBEAT_FLAG)} ? argv[1] : undefined;
if (beatPath !== undefined) argv = argv.slice(2);
const [mode, file, ...args] = argv;
const beat = () => {
  try {
    const now = new Date();
    utimesSync(beatPath, now, now);
  } catch {
    // A lock already released or taken over has no holder left to keep alive here.
  }
};
if (beatPath !== undefined) beat();
const beats = beatPath === undefined ? undefined : setInterval(beat, ${WORKTREE_LOCK_BEAT_MS});
const child = spawn(file, args, { stdio: [0, mode === "stream" ? "pipe" : 1, 2] });
let peak, tail = "";
child.stdout?.on("data", chunk => { tail = (tail + chunk.toString()).slice(-16384); });
child.stdout?.pipe(process.stdout);
const timer = process.platform === "linux" && child.pid !== undefined
  ? setInterval(() => { peak = findTypecheckProcess(child.pid, readFileSync, sampleTypecheckRss) ?? peak; }, 20)
  : undefined;
const signalCompilerBelowLauncher = signal => {
  if (process.platform !== "linux" || child.pid === undefined) return false;
  const pid = findTypecheckProcess(child.pid, readFileSync, (pid, status) =>
    pid !== child.pid && !/^State:\s+Z\b/m.test(status) ? pid : undefined);
  if (pid === undefined) return false;
  try {
    return process.kill(pid, signal);
  } catch (error) {
    // A compiler that exited or belongs to a sandbox falls back to signalling the launcher.
    if (error.code === "ESRCH" || error.code === "EPERM") return false;
    throw error;
  }
};
let stopTimer, killedAfterGraceMs;
const forwardStop = signal => {
  if (stopTimer !== undefined || child.exitCode !== null || child.signalCode !== null) return;
  // The synchronous launcher must stay alive to reap the native compiler during the grace period.
  if (!signalCompilerBelowLauncher(signal)) child.kill(signal);
  stopTimer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (signalCompilerBelowLauncher("SIGKILL") || child.kill("SIGKILL")) killedAfterGraceMs = ${TYPECHECK_STOP_GRACE_MS};
  }, ${TYPECHECK_STOP_GRACE_MS});
};
const forwardTerm = () => forwardStop("SIGTERM");
const forwardInt = () => forwardStop("SIGINT");
process.on("SIGTERM", forwardTerm);
process.on("SIGINT", forwardInt);
let error;
child.on("error", err => { error = err.message; });
child.on("close", (status, signal) => {
  clearTimeout(stopTimer);
  clearInterval(timer);
  clearInterval(beats);
  const rechecked = Number(${RECHECKED_FILES}.exec(tail)?.[1]);
  try {
    writeSync(mode === "sandbox" ? 2 : 3, ${JSON.stringify(TYPECHECK_PEAK_MARKER)} +
      JSON.stringify({ peak, compilerMemoryLimit: process.env.GOMEMLIMIT, rechecked: Number.isSafeInteger(rechecked) ? rechecked : undefined, error, killedAfterGraceMs }) + "\n");
  } catch {
    // Losing the telemetry channel cannot change tsc's result.
  }
  process.off("SIGTERM", forwardTerm);
  process.off("SIGINT", forwardInt);
  const exitSignal = killedAfterGraceMs === undefined ? signal : "SIGKILL";
  if (exitSignal) {
    process.exitCode = 128 + constants.signals[exitSignal];
    process.kill(process.pid, exitSignal);
  } else process.exitCode = status ?? 127;
});
`;

/** `heartbeat` names a lock whose mtime the observer refreshes every {@link WORKTREE_LOCK_BEAT_MS} while tsc runs. */
export function measuredTypecheckArgs(
  mode: "stream" | "capture" | "sandbox", file: string, args: readonly string[], heartbeat?: string,
): string[] {
  return ["--input-type=commonjs", "-e", TYPECHECK_OBSERVER, "--", ...(heartbeat === undefined ? [] : [HEARTBEAT_FLAG, heartbeat]), mode, file, ...args];
}

export function takeTypecheckObservation(stderr: string): {
  stderr: string; observation?: TypecheckObservation & { error?: string };
} {
  const start = stderr.lastIndexOf(TYPECHECK_PEAK_MARKER);
  if (start < 0 || !stderr.endsWith("\n")) return { stderr };
  try {
    const observation: unknown = JSON.parse(stderr.slice(start + TYPECHECK_PEAK_MARKER.length));
    if (observation === null || typeof observation !== "object" || Array.isArray(observation)) return { stderr };
    return { stderr: stderr.slice(0, start), observation };
  } catch {
    // A killed observer can leave a partial report. Preserve the original diagnostics.
    return { stderr };
  }
}

export function measuredTypecheckInvocation(
  file: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding, stream = false, heartbeat?: string,
): { file: string; args: string[]; options: SpawnSyncOptionsWithStringEncoding } {
  const env = { ...options.env, RMD_TSC_ENTRY: "1" } as NodeJS.ProcessEnv;
  // The observer pipes stdout to collect the summary. Carry the terminal's default color behavior.
  if (stream && process.stdout.isTTY && env.TERM !== "dumb" && env.NO_COLOR === undefined && env.FORCE_COLOR === undefined) {
    env.FORCE_COLOR = "1";
  }
  return {
    file: process.execPath,
    args: measuredTypecheckArgs(stream ? "stream" : "capture", file, args, heartbeat),
    options: {
      ...options, env,
      stdio: stream ? ["inherit", "inherit", "inherit", "pipe"] : ["pipe", "pipe", "pipe", "pipe"],
    },
  };
}

export function measuredTypecheckResult(result: SpawnSyncReturns<string>) {
  const { observation } = takeTypecheckObservation(result.output?.[3] ?? "");
  const error = observation?.error ? new Error(observation.error) : result.error;
  return { ...result, status: error ? null : result.status, error, observation };
}
