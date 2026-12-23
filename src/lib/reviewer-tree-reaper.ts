/**
 * src/lib/reviewer-tree-reaper.ts — removes retired reviewer trees (W1-T14148) from every directory a reviewer
 * tree is cut in (W1-T14886): the worktrees directory beside a code checkout, which {@link reviewerTreeCutRoot}
 * names for the cut site too, and the legacy `<state>/engines/worktrees`. A daemon runs from the main checkout after a
 * cold start and from a daemon slot after a handoff, so {@link reviewerTreeCutRoots} names both, whichever runs now.
 *
 * Every stale-code review cuts `reviewer-<sha12>` (or a per-attempt `reviewer-<sha12>-<pid>-<8hex>`)
 * at the origin/main sha of that moment, and nothing else removes it. Keep rules only: keep the tree
 * at the registering repository's origin/main, keep a leased tree, keep a tree touched within
 * {@link RETIRED_REVIEWER_TREE_GRACE_MS}, keep a tree a process still works in (a review child outlives the daemon that
 * leased its tree), and remove the rest under the tree's own lease. An approval's checkout, left by a daemon that stopped
 * in the middle, goes by the same rules once it holds no work that main lacks (W1-T17986).
 */
import { execFile } from "node:child_process";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { systemClock, type Clock } from "./clock.js";
import type { Config } from "./config.js";
import { daemonSlotsDir } from "./daemon-handoff.js";
import { engineTreesRoot } from "./engine-paths.js";
import { boundChildByLoopTime } from "./loop-bounded-child.js";
import { pathIsAtOrBelow, readBoundedProcessCwdCensus, type ProcessCwdCensus } from "./process-cwd-census.js";
import { removeUnderReviewerLease } from "./reviewer-worktree-lease.js";
import { worktreeRemoveAsync, worktreesDir } from "./worker.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/**
 * W1-T17932: how long a tree of a past main commit is kept after it was last touched. No new review picks it: a review
 * asks for the tree of the main commit it just read. So this covers only the moment between the cut and the lease, and
 * the bundle build a review starts in its tree and does not wait for, which its runner ends after 10 minutes
 * (runBuildScriptInChild in child-entry-store.ts). It was the 30-minute builder-worktree grace, which covers a quiet
 * run; a quiet review holds its lease instead. On 2026-12-22 that kept 9 trees, 2.66 GiB, on a disk with 3 GiB free.
 */
export const RETIRED_REVIEWER_TREE_GRACE_MS = 10 * 60_000;

/** W1-T17986: one approval's own checkout, `perAttemptTreePath("approve")` in run-task.ts. */
const APPROVE_TREE_NAME = /^approve-([0-9a-f]{12})-\d+-[0-9a-f]{8}$/;
const REVIEWER_TREE_NAME = /^reviewer-([0-9a-f]{12})(-\d+-[0-9a-f]{8})?$/;

export type ReviewerTreeKeepReason = "unregistered" | "main-unreadable" | "current-main" | "recent-activity"
  | "leased" | "lease-unknown" | "live-cwd" | "cwd-unknown"
  | "unfinished-work" | "work-unknown" | "removal-failed";

export interface ReviewerTreeReapSummary {
  /** Every directory this pass walked, the cut site's first. */
  roots: string[];
  /** W1-T14886: a root that exists but cannot be listed is reported here, never skipped silently. */
  unreadable_roots: { root: string; error: string }[];
  removed: { name: string; bytes: number }[];
  bytes_freed: number;
  kept: { name: string; reason: ReviewerTreeKeepReason }[];
}

/**
 * W1-T14886: the directory a stale-code review cuts its `reviewer-<sha12>` tree in: `worktrees` beside the code
 * checkout. On a slot deploy that is `<state>/daemon-slots/worktrees`. run-task.ts's reviewer seam and this reaper both
 * read it here, so the cut site and the reaper name one directory.
 */
export function reviewerTreeCutRoot(codeRoot: string): string {
  return join(codeRoot, "..", "worktrees");
}

/**
 * Every directory a reviewer tree of this daemon is cut in, the running code's own first. The other one still holds the
 * trees an earlier daemon cut: on 2026-12-22 a cold start left a slot's tree unread for hours, with no row to say so.
 */
export function reviewerTreeCutRoots(config: Config, codeRoot: string): string[] {
  return [...new Set([reviewerTreeCutRoot(codeRoot), worktreesDir(config),
    reviewerTreeCutRoot(join(daemonSlotsDir(join(config.root, "state")), "a"))].map((root) => resolve(root)))];
}

export interface ReviewerTreeReapOptions {
  listEntries?: (dir: string) => Promise<string[] | { unreadable: string }>;
  /** The registering repository's origin/main sha; `undefined` when it cannot be read. */
  readOriginMain?: (repoDir: string) => Promise<string | undefined>;
  removeWorktree?: (repoDir: string, worktreePath: string) => Promise<void>;
  /** Which processes work in the tree, by its real path. */
  processCwdCensus?: (path: string) => ProcessCwdCensus | Promise<ProcessCwdCensus>;
  /** The code checkout whose reviews cut trees beside it; defaults to this install's own root. */
  codeRoot?: string;
  clock?: Clock;
  graceMs?: number;
}

/** A bound on one `lsof` run. The listing walks no directory, so only a host in trouble gets near it. */
const LSOF_CWD_TIMEOUT_MS = 10_000;

/** Every process's working directory as `lsof -F pn` prints it, or `undefined` when it did not finish cleanly. */
function listCwdsWithLsof(): Promise<string | undefined> {
  return new Promise((done) => {
    const child = execFile("lsof", ["-n", "-P", "-w", "-a", "-d", "cwd", "-F", "pn"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => { bound.cancel(); done(error === null && !bound.timedOut ? stdout : undefined); });
    const bound = boundChildByLoopTime(child, LSOF_CWD_TIMEOUT_MS, { escalateAfterMs: 2_000 });
  });
}

/**
 * Which process works in a tree: `/proc` where the host has one, `lsof` where it has none (macOS). The answer is `clear`
 * only when the listing names this process too, so a listing that saw nothing never reads as an empty tree.
 */
export async function reviewerTreeCwdCensus(path: string, listCwds: () => Promise<string | undefined> = listCwdsWithLsof): Promise<ProcessCwdCensus> {
  const census = readBoundedProcessCwdCensus(path, { skipNamespaceInit: true });
  if (census.state !== "unknown" || census.reason !== "proc_absent") return census;
  // lsof escapes other characters, so a path that holds one cannot be compared.
  const listing = /^[\x20-\x5b\x5d-\x7e]+$/.test(path) ? await listCwds() : undefined;
  if (listing === undefined) return census;
  const pids = new Set<number>();
  let pid = 0;
  for (const line of listing.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (!line.startsWith("n")) continue;
    pids.add(pid);
    if (pathIsAtOrBelow(line.slice(1), path)) return { state: "occupied", scanned: pids.size, pid };
  }
  return pids.has(process.pid) ? { state: "clear", scanned: pids.size } : census;
}

const QUIET_REASONS: ReadonlySet<ReviewerTreeKeepReason> = new Set(["current-main", "leased", "live-cwd", "recent-activity"]);
/** The kept trees and unreadable roots of the last row, so a pass that finds the same again adds no second row. */
let lastKept = "";
let inFlight: Promise<ReviewerTreeReapSummary> | undefined;

/** One pass at a time in a process: a second caller gets the pass already running. */
export function reapRetiredReviewerTreesAsync(config: Config, log: (step: string, extra?: Record<string, unknown>) => void,
  opts: ReviewerTreeReapOptions = {}): Promise<ReviewerTreeReapSummary> {
  inFlight ??= reapPass(config, log, opts).finally(() => { inFlight = undefined; });
  return inFlight;
}

/**
 * W1-T18105: start a pass and return at once. The daemon's heartbeat calls this: a pass can
 * take minutes, and a tick that waits for it is late. On 2026-12-23 a pass over 32 trees held one for 821 s.
 */
export function startReviewerTreeReap(config: Config, log: (step: string, extra?: Record<string, unknown>) => void,
  opts: ReviewerTreeReapOptions = {}): void {
  if (inFlight) return;
  void reapRetiredReviewerTreesAsync(config, log, opts)
    .catch((error: unknown) => log("daemon.review_worktree_sweep.error", { error: String((error as Error)?.message ?? error) }));
}

async function reapPass(config: Config, log: (step: string, extra?: Record<string, unknown>) => void,
  opts: ReviewerTreeReapOptions): Promise<ReviewerTreeReapSummary> {
  const cutRoots = reviewerTreeCutRoots(config, opts.codeRoot ?? installRootDir());
  const roots = [...new Set([...cutRoots,
    resolve(join(engineTreesRoot(join(config.root, "state")), "worktrees"))])];
  const listEntries = opts.listEntries ?? listRootEntries;
  const readOriginMain = opts.readOriginMain ?? defaultReadOriginMain;
  const removeWorktree = opts.removeWorktree ?? worktreeRemoveAsync;
  const cwdCensus = opts.processCwdCensus ?? reviewerTreeCwdCensus;
  const clock = opts.clock ?? systemClock;
  const graceMs = opts.graceMs ?? RETIRED_REVIEWER_TREE_GRACE_MS;
  const summary: ReviewerTreeReapSummary = { roots, unreadable_roots: [], removed: [], bytes_freed: 0, kept: [] };
  const mains = new Map<string, Promise<string | undefined>>();
  for (const root of roots) await reapRoot(root);
  const loud = summary.kept.filter((k) => !QUIET_REASONS.has(k.reason));
  const kept = loud.length + summary.unreadable_roots.length === 0 ? "" : JSON.stringify([config.root, summary.unreadable_roots, loud]);
  const changed = kept !== "" && kept !== lastKept;
  lastKept = kept;
  // The removals have their own rows, so this one names only what stayed.
  if (changed) log("reviewer_tree.reaped", { ...summary, removed: [], bytes_freed: 0 });
  return summary;

  async function reapRoot(root: string): Promise<void> {
    const keep = (name: string, reason: ReviewerTreeKeepReason): void => { summary.kept.push({ name, reason }); };
    const listed = await listEntries(root);
    if (!Array.isArray(listed)) { summary.unreadable_roots.push({ root, error: listed.unreadable }); return; }
    // The general worktree cleanup owns an approval checkout in the main worktrees directory; none is cut in the legacy one.
    const approvals = cutRoots.includes(root) && root !== resolve(worktreesDir(config));
    for (const name of listed) {
      const approval = approvals ? APPROVE_TREE_NAME.exec(name) : null;
      const match = approval ?? REVIEWER_TREE_NAME.exec(name);
      if (!match) continue;
      const tree = join(root, name);
      const stat = await readOrUnreadable(() => lstat(tree));
      if ("unreadable" in stat || !stat.isDirectory()) continue;
      const repoDir = await registeringRepo(tree);
      if (repoDir === undefined) { keep(name, "unregistered"); continue; }
      if (!mains.has(repoDir)) mains.set(repoDir, readOriginMain(repoDir));
      const main = await mains.get(repoDir);
      if (main === undefined) { keep(name, "main-unreadable"); continue; }
      if (!approval && main.slice(0, 12) === match[1]) { keep(name, "current-main"); continue; }
      if (stat.mtimeMs > clock.now() - graceMs) { keep(name, "recent-activity"); continue; }
      let bytes = 0;
      let removing = false;
      const startedAtMs = clock.now();
      try {
        const census = await cwdCensus(await realpath(tree));
        if (census.state === "occupied") { keep(name, "live-cwd"); continue; }
        if (census.state === "unknown") { keep(name, "cwd-unknown"); continue; }
        if (approval) {
          const work = await unfinishedWork(tree, main);
          if (work !== "none") { keep(name, work); continue; }
        }
        const outcome = await removeUnderReviewerLease(tree, async () => {
          removing = true;
          bytes = await treeBytes(tree);
          await removeWorktree(repoDir, tree);
        });
        if (outcome === "leased") { keep(name, "leased"); continue; }
        summary.removed.push({ name, bytes });
        summary.bytes_freed += bytes;
      } catch (error) {
        // A throw before the removal began is the lease or the path itself: unknown or corrupt, so the tree stays.
        keep(name, removing ? "removal-failed" : "lease-unknown");
        console.error(`reviewer-tree-reaper: kept ${name} (${String((error as Error)?.message ?? error)})`);
        continue;
      }
      // W1-T18105: written here, not when the pass ends: a pass can take minutes, and a restart would lose what it did.
      log("reviewer_tree.reaped", { roots: [root], removed: [{ name, bytes }], bytes_freed: bytes, took_ms: clock.now() - startedAtMs });
    }
  }
}

/** This rmd install's own root, derived as src/lib/worker.ts and src/lib/policy.ts derive it from a src/lib module. */
function installRootDir(): string {
  return join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
}

/** A missing root is an empty pass; any other unlistable root is returned as unreadable, never thrown into the tick. */
async function listRootEntries(dir: string): Promise<string[] | { unreadable: string }> {
  try { return await readdir(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return { unreadable: String((error as Error)?.message ?? error) };
  }
}

/** The repository whose `.git/worktrees/<name>` registers the tree, from the tree's own `.git` pointer. */
async function registeringRepo(tree: string): Promise<string | undefined> {
  const raw = await readOrUnreadable(() => readFile(join(tree, ".git"), "utf8"));
  const pointer = typeof raw === "string" ? raw.match(/^gitdir:\s*(.+?)\s*$/m)?.[1] : undefined;
  if (pointer === undefined) return undefined;
  const gitdir = isAbsolute(pointer) ? pointer : resolve(tree, pointer);
  const stat = await readOrUnreadable(() => lstat(gitdir));
  if ("unreadable" in stat || !stat.isDirectory()) return undefined;
  const common = dirname(dirname(gitdir));
  return basename(common) === ".git" ? dirname(common) : common;
}

/** A read whose failure is a kept shape, not a throw: a tree that cannot be read is never a candidate. */
async function readOrUnreadable<T>(read: () => Promise<T>): Promise<T | { unreadable: string }> {
  try { return await read(); }
  catch (error) { return { unreadable: String((error as Error)?.message ?? error) }; }
}

async function defaultReadOriginMain(repoDir: string): Promise<string | undefined> {
  try {
    const sha = (await hostWorktreeGitAsync(repoDir, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}"])).trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
  } catch (error) {
    console.error(`reviewer-tree-reaper: could not read origin/main in ${repoDir} (${String((error as Error)?.message ?? error)})`);
    return undefined;
  }
}

/** W1-T17986: whether an approval checkout holds an edit, or a commit that `main` does not contain. Unread keeps it. */
async function unfinishedWork(tree: string, main: string): Promise<"none" | "unfinished-work" | "work-unknown"> {
  try {
    if ((await hostWorktreeGitAsync(tree, ["status", "--porcelain", "--untracked-files=normal"])).trim() !== "") return "unfinished-work";
    const ahead = (await hostWorktreeGitAsync(tree, ["rev-list", "--count", "HEAD", "--not", main])).trim();
    return ahead === "0" ? "none" : "unfinished-work";
  } catch (error) {
    console.error(`reviewer-tree-reaper: could not read the work in ${tree} (${String((error as Error)?.message ?? error)})`);
    return "work-unknown";
  }
}

/** Allocated bytes under `dir`, by lstat; a symlink (the node_modules link) counts as itself, never its target. */
async function treeBytes(dir: string): Promise<number> {
  let total = 0;
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const stat = await lstat(current);
    total += stat.blocks * 512;
    if (stat.isDirectory()) for (const entry of await readdir(current)) pending.push(join(current, entry));
  }
  return total;
}
