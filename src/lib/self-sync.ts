import { execFile, execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants, hostname } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
// Why: a deliberate runtime (not type-only) import. treeFfSafe is deployer.ts's own dirty-vs-
// incoming predicate, reused here rather than re-derived, at the accepted cost of widening this
// module's (and so the whole CLI's) startup import graph. Falsifier: a second intersection of
// dirty-vs-incoming logic appearing in this file. docs/forensics/self-sync.md#imports.
import { treeFfSafe } from "./deployer.js";

/**
 * CLI self-freshness at entry (W1-T79) — the "stale-binary" class: keeps the CODE fresh the way
 * W1-T60 already keeps the dispatched PLAN fresh (see {@link syncPlanFromOrigin} in
 * ../run-task.ts). Nothing used to self-sync the CODE, so a stale checkout could run a command
 * it no longer matched (2026-07-16, `rmd correct`).
 *
 * Contract, checked in order before any verb dispatches: up-to-date (HEAD === origin/main) is a
 * no-op; clean+behind with a possible fast-forward merges (`git merge --ff-only origin/main`),
 * prints one line, and re-execs so the freshly pulled code actually runs; dirty or
 * clean-but-diverged never mutates and refuses with the exact remedy (`git pull --ff-only`) so
 * the caller exits non-zero; {@link SELF_SYNC_GUARD_ENV} = `"1"` skips the whole check, not even
 * a fetch, so a re-exec's child can never recurse into a second attempt.
 * A clean detached checkout can run across an immaterial advance without updating refs.
 *
 * Degraded, not refused, on a fetch/rev-parse failure: a network hiccup must never block a
 * best-effort UX check like `rmd --help`, unlike the fail-closed plan-dispatch gate
 * (`syncPlanOrRefuse`/`GitFetchError`) run-task/drain/daemon already enforce.
 *
 * Scope: CLI/daemon STARTUP only. A long-running daemon's in-process staleness is the
 * daemon-freshness sibling's remit; `src/lib/deployer.ts`'s self-deploy/supervisor mechanism is
 * separate again. Forensics for this file: docs/forensics/self-sync.md.
 */

/**
 * Set on a re-exec'd child's environment (and by any test that wants to bypass a check it isn't
 * exercising, e.g. test/wipe-test.test.ts's `callMain()`) to skip this check entirely — the only
 * thing standing between a real re-exec and an infinite loop.
 */
export const SELF_SYNC_GUARD_ENV = "RMD_SELF_SYNC_DONE";

/**
 * Injectable git invoker: `args` without `-C <repoDir>` — the real default (built inside
 * {@link checkCliFreshness}) adds it. Tests pass a closure over a throwaway git fixture, never a
 * hand-rolled double that could drift from real git's behavior.
 */
export { fetchOriginRetryingRefLock, type GitRunner } from "./git-fetch-retry.js";
import { blockingSleep, boundGitCall, fetchOriginRetryingRefLock, fetchOriginRetryingRefLockAsync, GATEWAY_FETCH_TIMEOUT_MS, killAfterGrace, type AsyncGitRunner, type GitRunner } from "./git-fetch-retry.js";
import { systemClock, type Clock } from "./clock.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { isHolderStale, readFileIfExists, reclaimStaleLock, writeAtomic } from "./fs-race-safe.js";
import { isTestRunner } from "./live-write-guard.js";
import { execFileRouted, spawnRoute } from "./spawn-helper.js";

/** W1-T13664: the error a direct `execFile` rejects with when its signal aborts, for a routed call that settles at it. */
function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR", cause: signal.reason });
}

/** W1-T13664: the options a routed git call hands the helper — the helper's own timer is the call's bound, which is
 *  how it stops a child that only a bound can stop. Kept apart from `asyncGit` because that function starts the child. */
function routedGitOptions(options: { maxBuffer?: number }, env: NodeJS.ProcessEnv | undefined, boundMs: number | undefined) {
  return { encoding: "utf8" as const, ...options, env, ...(boundMs === undefined ? {} : { timeout: boundMs }) };
}

/** The real {@link AsyncGitRunner}: `git -C <repoDir>` off the loop, killed (SIGTERM, then SIGKILL
 *  after grace) when its bound aborts. Exported for the retro trigger merged-commits read.
 *  W1-T13664: with a spawn helper installed, a call with no signal, or one that names its `boundMs`, forks through it
 *  (the helper stops the child at the bound, and the call settles at its abort as a direct one does). A signalled call
 *  with no bound keeps its direct child, which only its signal can stop. */
export function asyncGit(repoDir: string, options: { maxBuffer?: number } = {}): AsyncGitRunner {
  return (args, signal, env, boundMs) => {
    const argv = ["-C", repoDir, ...args];
    const routed = routedGitOptions(options, env, boundMs);
    if ((signal === undefined || boundMs !== undefined) && spawnRoute(routed).why === undefined) {
      if (signal?.aborted) return Promise.reject(abortError(signal));
      const run = execFileRouted("git", argv, routed).then(({ stdout }) => stdout);
      if (signal === undefined) return run;
      return new Promise((resolve, reject) => {
        const onAbort = (): void => reject(abortError(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        run.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
      });
    }
    return new Promise((resolve, reject) => {
      const child = execFile("git", argv, { encoding: "utf8", ...options, signal, env }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
      signal?.addEventListener("abort", () => killAfterGrace(child), { once: true });
    });
  };
}

const inFlightFreshnessFetches = new Map<string, Promise<void>>();

function fetchFreshnessMain(repoDir: string, deps: Pick<SelfSyncDeps, "gitAsync" | "fetchTimeoutMs">, options: { maxBuffer?: number } = {}): Promise<void> {
  const fetchMain = () => fetchOriginRetryingRefLockAsync(deps.gitAsync ?? asyncGit(repoDir, options), undefined, undefined, deps.fetchTimeoutMs, "main");
  if (deps.gitAsync) return fetchMain();
  const key = resolve(repoDir);
  const existing = inFlightFreshnessFetches.get(key);
  if (existing) return existing;
  const flight = fetchMain().finally(() => { inFlightFreshnessFetches.delete(key); });
  inFlightFreshnessFetches.set(key, flight);
  return flight;
}

export interface SelfSyncDeps {
  /** Defaults to a real `git -C <repoDir> <args>` via `execFileSync`. */
  git?: GitRunner;
  /** Prints the one-line `### rmd self-sync: <old>..<new>` notice. Defaults to `console.log`. */
  say?: (msg: string) => void;
  /** Prints the refusal + remedy. Defaults to `console.error`. */
  warn?: (msg: string) => void;
  /**
   * Re-invokes the CLI so the freshly-pulled code is what actually runs. Defaults to
   * {@link defaultReexec}, a real re-exec of this process's own invocation with the
   * loop-guard env added. Tests inject a spy that just records the call — never forking.
   */
  reexec?: () => void;
  ignoreReentrancyGuard?: boolean;
  gitAsync?: AsyncGitRunner;
  /** W1-T9687: explicit daemon boot identity; absent keeps checkout semantics, present-but-unavailable degrades. */
  loadedCodeSha?: string;
  fetchTimeoutMs?: number; // W1-T5282: the awaited fetch's bound; defaults to `GATEWAY_FETCH_TIMEOUT_MS`
  recentFetchFallback?: boolean; // W1-T6033: the reviewer opts in; the daemon's per-tick read would only wait twice
  clock?: Clock; // W1-T6033: the clock a recent-fetch ref's age is read against; defaults to `systemClock`
  /**
   * Ledger sink for refusals and detached admission, no-op by default.
   * Carries `reason` and both commit SHAs, plus a dirty-path `count`
   * for `reason: "dirty"` — never the paths themselves (can hold customer/credential material).
   * Why not a real ledger here: `loadConfig()` pulls in `resolveClaudeBin()`, which throws where
   * no claude binary exists. docs/forensics/self-sync.md#selfsyncdepslog.
   */
  log?: (step: string, extra?: Record<string, unknown>) => void;
}

export type SelfSyncResult =
  | { status: "guarded" }
  | { status: "degraded"; reason: string }
  | { status: "up-to-date" }
  | { status: "current" }
  | { status: "immaterial-detached" }
  | { status: "synced"; oldSha: string; newSha: string }
  | { status: "refused"; reason: "dirty" | "diverged" | "off-main"; message: string }
  /**
   * W1-T452: `repoDir` is a linked worktree, so self-sync declines to refuse or to mutate.
   *
   * A distinct state rather than `guarded`, deliberately: `guarded` means it skipped everything,
   * not even a fetch, and this returns after the fetch already ran. Why:
   * docs/forensics/self-sync.md#selfsyncresult-the-worktree-state.
   */
  | { status: "worktree"; gitDir: string };

/** Shared remedy fragment: the literal text must land in stderr for both refusal reasons, so
 *  operators get one command that either just works or fails loudly and cleanly. */
const REMEDY_COMMAND = "git pull --ff-only";

/** True in a CI / non-interactive runner. A CI job checks out a specific ref it owns, always
 *  "diverged" from origin/main, so auto-sync (an interactive-operator convenience) must never
 *  read that as a refusal that exits the command non-zero. */
export function isCiEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
  const truthy = (v: string | undefined): boolean =>
    v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
  return truthy(env.CI) || truthy(env.GITHUB_ACTIONS);
}

/**
 * Is THIS process already a self-sync re-exec child? Read from both the injected `env` and the
 * real `process.env`: {@link defaultReexec} sets {@link SELF_SYNC_GUARD_ENV} on the child's real
 * process environment, which it cannot inject into whatever object a later caller passes here —
 * re-entrancy is a property of the process, not of one call's argument. The injected argument
 * still wins when it carries the guard, so a test can still force the branch with a plain object.
 *
 * Trap (CLAUDE.md's Code traps section, #2237): reading only the injected argument once caused
 * an unbounded re-exec chain. docs/forensics/self-sync.md#alreadyselfsynced.
 */
function alreadySelfSynced(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
  return env[SELF_SYNC_GUARD_ENV] === "1" || process.env[SELF_SYNC_GUARD_ENV] === "1";
}

const OWN_CHECKOUT = fileURLToPath(new URL("../../", import.meta.url));
const canonicalPath = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path));

export function testRunnerOnItsOwnCheckout(repoDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return isTestRunner(env) && canonicalPath(repoDir) === canonicalPath(OWN_CHECKOUT);
}

/**
 * The W1-T79 entry-point freshness check. Compares local HEAD to `origin/main` in `repoDir`
 * and reacts per the contract above. Detached checks can fetch commit objects without moving refs.
 *
 * @param env   Injectable process environment (production passes `process.env`); the loop guard
 *              also reads the real `process.env` regardless — see {@link alreadySelfSynced}.
 * @param deps  Injectable git/say/warn/reexec/log, all defaulting to real implementations.
 */
export function checkCliFreshness(
  repoDir: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  deps: SelfSyncDeps = {},
): SelfSyncResult {
  if (alreadySelfSynced(env)) {
    // The loop guard: skip everything, not even a fetch — a re-exec's child must never be able
    // to talk itself into a second sync attempt.
    return { status: "guarded" };
  }
  if (isCiEnv(env)) {
    // A CI runner checks out a specific ref, which always reads as "diverged" from origin/main;
    // without this guard every CI invocation would exit 1 on its own normal PR checkout.
    return { status: "guarded" };
  }
  if (deps.git === undefined && testRunnerOnItsOwnCheckout(repoDir)) {
    return { status: "guarded" };
  }

  const git: GitRunner =
    deps.git ?? ((args) => execFileSync("git", ["-C", repoDir, ...args], {
      encoding: "utf8",
      ...(args[0] === "merge" ? { env: { ...process.env, LC_ALL: "C" }, stdio: "pipe" } : {}),
    }));
  const say = deps.say ?? ((msg: string) => console.log(msg));
  const warn = deps.warn ?? ((msg: string) => console.error(msg));
  const reexec = deps.reexec ?? (() => defaultReexec(env));
  const log = deps.log ?? (() => {});

  const started = performance.now();
  const initialBranch = currentBranch(git);
  const detached = initialBranch === null;
  let detachedOriginSha: string | undefined;
  try {
    if (detached) {
      detachedOriginSha = readDetachedOriginMain(git);
    } else {
      fetchOriginRetryingRefLock(git, undefined, undefined, "main-no-cleanup");
    }
  } catch (err) {
    return { status: "degraded", reason: `git fetch origin failed in ${repoDir}: ${String(err)}` };
  }

  let headSha: string;
  let originSha: string;
  try {
    headSha = git(["rev-parse", "HEAD"]).trim();
    originSha = detachedOriginSha ?? git(["rev-parse", "origin/main"]).trim();
  } catch (err) {
    return { status: "degraded", reason: `could not resolve HEAD/origin/main in ${repoDir}: ${String(err)}` };
  }

  if (headSha === originSha) {
    return { status: "up-to-date" };
  }

  // W1-T452: a linked worktree is SUPPOSED to have diverged, so it must clear both the
  // `diverged` and `off-main` refusals below, never just one — a refused worker's mid-task
  // commits previously landed on the daemon's checkout instead (measured, 14 of 15 runs).
  // Detection is git's own worktree definition (`--git-dir` vs `--git-common-dir`, resolved to
  // absolute paths — a raw string compare misclassifies a subdir of the main checkout).
  // Why: docs/forensics/self-sync.md#the-worktree-detection-block.
  let linkedWorktree: string | undefined;
  let commonGitDir: string | undefined;
  try {
    const [gitDir, commonDir] = git(["rev-parse", "--git-dir", "--git-common-dir"]).trim().split("\n");
    const resolvedGit = resolve(repoDir, (gitDir ?? "").trim());
    const resolvedCommon = resolve(repoDir, (commonDir ?? "").trim());
    if (resolvedGit !== resolvedCommon) linkedWorktree = resolvedGit;
    if (commonDir?.trim()) commonGitDir = resolvedCommon;
  } catch {
    // Not resolvable as a worktree question — fall through to the ordinary refusals unchanged.
  }
  if (linkedWorktree !== undefined) {
    return { status: "worktree", gitDir: linkedWorktree };
  }

  const assess = (head: string, origin: string, merge: () => SelfSyncResult): SelfSyncResult =>
    assessCliAdvance(git, detached, head, origin, warn, log, merge);
  const sync = () => syncCliMain(git, repoDir, commonGitDir, performance.now() - started, warn, assess);
  let result: SelfSyncResult;
  if (deps.git !== undefined) {
    // Injected runners own their merge behavior, including the CLI's assess-only stop at merge.
    result = assess(headSha, originSha, () => {
      git(["merge", "--ff-only", "origin/main"]);
      return { status: "synced", oldSha: headSha, newSha: git(["rev-parse", "HEAD"]).trim() };
    });
  } else {
    result = initialBranch === "main" ? sync() : assess(headSha, originSha, sync);
  }

  if (result.status === "synced") {
    say(`### rmd self-sync: ${shortSha(result.oldSha)}..${shortSha(result.newSha)}`);
    reexec();
  }
  return result;
}

function assessCliAdvance(
  git: GitRunner,
  detached: boolean,
  headSha: string,
  originSha: string,
  warn: NonNullable<SelfSyncDeps["warn"]>,
  log: NonNullable<SelfSyncDeps["log"]>,
  merge: () => SelfSyncResult,
): SelfSyncResult {
  // Read raw, not trimmed: porcelain's status column can start with a leading space, and
  // trimming the whole blob before splitting would shift every `slice(3)` path parse by one.
  const porcelainRaw = git(detached
    ? ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]
    : ["status", "--porcelain"]);
  const dirty = porcelainRaw.trim().length > 0;
  const detachedRange = `${headSha}..${originSha}`;
  if (dirty) {
    // W1-T446: scoped to the incoming diff, not every dirty path — a dirty file the incoming
    // fast-forward would never touch is not a hazard. Same intersect predicate (`treeFfSafe`)
    // the deploy supervisor already uses; the diff is read locally, no second fetch.
    // Why: docs/forensics/self-sync.md#the-dirty-tree-scope-check.
    const dirtyFiles = porcelainRaw
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
    const diff = detached
      ? readDetachedDiff(git, detachedRange) ?? ""
      : git(["diff", "--name-only", "HEAD..origin/main"]);
    const incomingFiles = diff
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const { ok, conflicting } = treeFfSafe({ dirtyFiles, incomingFiles });
    if (!ok) {
      const message =
        `rmd is behind origin/main (${shortSha(headSha)}..${shortSha(originSha)}) and the working ` +
        `tree has uncommitted changes the incoming fast-forward would also write -- refusing to ` +
        `auto-sync (never mutating uncommitted local state). Conflicting path(s): ` +
        `${conflicting.join(", ")}. Commit or stash your changes, then run \`${REMEDY_COMMAND}\` yourself.`;
      warn(message);
      // W1-T486: a COUNT, never the porcelain/conflicting paths themselves -- see the `log`
      // field's doc. The paths ARE named in `message` (stderr, operator-facing, acceptance
      // requires it) -- only the ledger row stays path-free.
      log("self_sync.refused", {
        reason: "dirty",
        old_sha: headSha,
        new_sha: originSha,
        count: conflicting.length,
      });
      return { status: "refused", reason: "dirty", message };
    }
    // Dirty, but nothing overlaps the incoming diff — not the hazard this guard exists to catch;
    // fall through to the remaining checks exactly as a clean tree would.
  }

  // Clean and not equal: is a fast-forward even possible? A non-zero exit from `merge-base
  // --is-ancestor` means local has unpublished commits, or the histories have genuinely
  // diverged — treated the same as "diverged" either way, since the contract is the same:
  // never mutate, never merge or rebase on the operator's behalf.
  let ffPossible = true;
  try {
    git(["merge-base", "--is-ancestor", ...(detached ? [headSha, originSha] : ["HEAD", "origin/main"])]);
  } catch {
    ffPossible = false;
  }

  if (!ffPossible) {
    const message =
      `rmd has diverged from origin/main (${shortSha(headSha)} vs ${shortSha(originSha)}) -- not a ` +
      `fast-forward, refusing to auto-sync (never merging or rebasing on your behalf). Run ` +
      `\`${REMEDY_COMMAND}\` yourself -- it will fail cleanly if a fast-forward truly isn't ` +
      `possible, and you can resolve the divergence from there.`;
    warn(message);
    // W1-T486: no path content on this branch -- only the two shas already in `message`.
    log("self_sync.refused", { reason: "diverged", old_sha: headSha, new_sha: originSha });
    return { status: "refused", reason: "diverged", message };
  }

  if (detached && !dirty) {
    // NUL delimiters preserve literal paths. Disable rename detection so a move out of src/
    // still reports the removed source path.
    const changedPaths = readDetachedDiff(git, detachedRange, [
      "--no-renames", "--ignore-submodules=none", "-z",
    ])?.replace(/\0$/, "").split("\0");
    if (changedPaths && !advanceIsMaterial(changedPaths) && !advanceMeetsCliClosureDomain(changedPaths)) {
      log("self_sync", { reason: "immaterial-detached", old_sha: headSha, new_sha: originSha });
      return { status: "immaterial-detached" };
    }
  }

  // W1-T445: only main can fast-forward. Recheck the branch before merging a named checkout.
  const branch = detached ? null : currentBranch(git);
  if (branch !== "main") {
    const where = branch == null ? "a DETACHED HEAD" : `branch \`${branch}\``;
    const message =
      `rmd is behind origin/main (${shortSha(headSha)}..${shortSha(originSha)}) but this checkout is ` +
      `on ${where}, not \`main\` -- refusing to auto-sync (never moving a ref that is not main). ` +
      `Self-sync exists to keep the operator's own \`main\` checkout fresh; fast-forwarding here ` +
      `would move your work's base out from under it. If you don't need this checkout synced, set ` +
      `\`${SELF_SYNC_GUARD_ENV}=1\` to skip this check without moving anything -- the read-only ` +
      `escape. Run \`${REMEDY_COMMAND}\` yourself only if you actually want to fast-forward this ` +
      `checkout to origin/main.`;
    warn(message);
    // W1-T486: no path content on this branch -- only the two shas already in `message`.
    log("self_sync.refused", { reason: "off-main", old_sha: headSha, new_sha: originSha });
    return { status: "refused", reason: "off-main", message };
  }

  return merge();
}

export const SELF_SYNC_LOCK_GRACE_MS = 2000;

function staleSelfSyncHolder(raw: string, lockPath: string): boolean {
  try {
    const holder = JSON.parse(raw);
    return Number.isSafeInteger(holder?.pid) && holder.pid > 0 &&
      typeof holder.host === "string" && typeof holder.startedAt === "string" &&
      isHolderStale(holder, { isPidAlive: defaultIsPidAlive });
  } catch (err) {
    // A contender can observe the exclusive file before its owner writes the holder.
    if (err instanceof SyntaxError) {
      try {
        return systemClock.now() - statSync(lockPath).mtimeMs > SELF_SYNC_LOCK_GRACE_MS;
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw statError;
      }
    }
    throw err;
  }
}

function claimSelfSyncLock(lockPath: string, wait: () => boolean): void {
  const holder = JSON.stringify({ pid: process.pid, host: hostname(), startedAt: systemClock.date().toISOString() });
  do {
    let fd: number;
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      reclaimStaleLock(lockPath, { parseHolder: raw => raw, isStale: raw => staleSelfSyncHolder(raw, lockPath) });
      continue;
    }
    try {
      writeFileSync(fd, holder);
    } catch (err) {
      unlinkSync(lockPath);
      throw err;
    } finally {
      closeSync(fd);
    }
    return;
  } while (wait());
  throw new Error(`self-sync lock timeout waiting for ${lockPath}`);
}

function syncCliMain(
  git: GitRunner,
  repoDir: string,
  commonGitDir: string | undefined,
  preparationMs: number,
  warn: NonNullable<SelfSyncDeps["warn"]>,
  assess: (head: string, origin: string, merge: () => SelfSyncResult) => SelfSyncResult,
): SelfSyncResult {
  let phase = "self-sync lock";
  try {
    if (!commonGitDir) throw new Error("git common directory is unavailable");
    const lockPath = resolve(commonGitDir, "rmd-self-sync.lock");
    const timingPath = resolve(commonGitDir, "rmd-self-sync-duration-ms");
    const measuredMs = Number(readFileIfExists(timingPath));
    // Allow for slower consecutive merges and scheduling. A new checkout has only this
    // invocation's measured Git preparation time to seed its first wait.
    const sampleMs = Number.isFinite(measuredMs) && measuredMs > 0 ? measuredMs : preparationMs;
    const budgetMs = sampleMs * 32;
    const deadline = performance.now() + budgetMs;
    const wait = () => {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      blockingSleep(Math.min(remaining, budgetMs / 8, 20));
      return performance.now() < deadline;
    };
    claimSelfSyncLock(lockPath, wait);
    try {
      const indexBusy = new Error("index lock is held");
      for (;;) {
        phase = "self-sync recheck";
        const head = git(["rev-parse", "HEAD"]).trim();
        const origin = git(["rev-parse", "origin/main"]).trim();
        if (head === origin) return { status: "current" };

        let indexLock = "";
        try {
          return assess(head, origin, () => {
            phase = "self-sync fast-forward";
            const indexPath = git(["rev-parse", "--git-path", "index"]).trim();
            indexLock = resolve(repoDir, indexPath) + ".lock";
            if (existsSync(indexLock)) throw indexBusy;
            const started = performance.now();
            try {
              git(["merge", "--ff-only", "origin/main"]);
            } catch (err) {
              const stderr = String((err as { stderr?: unknown })?.stderr ?? "");
              // Git may acquire the index lock after our existence check.
              if (stderr.includes(indexPath + ".lock'") && stderr.includes("File exists")) throw indexBusy;
              throw err;
            }
            const elapsed = performance.now() - started;
            try {
              writeAtomic(timingPath, String(elapsed));
            } catch (err) {
              // The merge already landed. Report the measurement failure and still re-exec.
              warn(`self-sync timing could not be recorded in ${repoDir}: ${String(err)}`);
            }
            return { status: "synced", oldSha: head, newSha: git(["rev-parse", "HEAD"]).trim() };
          });
        } catch (err) {
          if (err !== indexBusy) throw err;
          // Git's index lock has no owner record. Leave it to Git and reapply the guards after
          // waiting, since the other writer may have changed the branch, index or working tree.
          do {
            if (!wait()) throw new Error(`index.lock timeout waiting for ${indexLock}`);
          } while (existsSync(indexLock));
        }
      }
    } finally {
      try {
        unlinkSync(lockPath);
      } catch (err) {
        // Preserve the sync decision and report the lock that may need stale-holder recovery.
        warn(`self-sync lock could not be released in ${repoDir}: ${String(err)}`);
      }
    }
  } catch (err) {
    const reason = `${phase} failed in ${repoDir}: ${String(err)}`;
    warn(reason);
    return { status: "degraded", reason };
  }
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function readDetachedOriginMain(git: GitRunner): string {
  const remote = git(["ls-remote", "--exit-code", "origin", "refs/heads/main"]).trim();
  const match = /^([a-f0-9]{40}|[a-f0-9]{64})\trefs\/heads\/main$/.exec(remote);
  if (!match) throw new Error("ls-remote returned no unambiguous main ref");
  const sha = match[1];
  try {
    git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
  } catch {
    // Fetch only the advertised object and leave even the tracking ref and FETCH_HEAD alone.
    git(["fetch", "--quiet", "--no-tags", "--no-prune", "--no-prune-tags", "--no-recurse-submodules",
      "--no-auto-maintenance", "--no-write-fetch-head", "--refmap=", "origin", sha]);
  }
  return sha;
}

function readDetachedDiff(git: GitRunner, range: string, options: string[] = []): string | undefined {
  try {
    return git(["diff", "--name-only", ...options, range, "--"]);
  } catch {
    // An unreadable advance cannot qualify for detached admission.
    return undefined;
  }
}

/**
 * `symbolic-ref -q` exits 1 for detached HEAD. Keep an unreadable branch distinct so it cannot
 * qualify for detached admission or for a fast-forward (W1-T119).
 */
function currentBranch(git: GitRunner): string | null | undefined {
  try {
    return git(["symbolic-ref", "--short", "-q", "HEAD"]).trim();
  } catch (err) {
    return (err as { status?: number } | null)?.status === 1 ? null : undefined;
  }
}

/**
 * Real re-exec: replays this process's own invocation via `process.execArgv` (not
 * `process.argv` — tsx's loader flags live there, and a plain respawn would lose them and fail
 * to parse the `.ts` entry file), loop-guard env added, `stdio: "inherit"` so the child's output
 * and exit code are indistinguishable from a single un-re-exec'd run.
 */
const REEXEC_FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const satisfies readonly NodeJS.Signals[];

function exitCodeForSignal(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const signalNumber = (osConstants.signals as Record<string, number | undefined>)[signal];
  return signalNumber === undefined ? 1 : 128 + signalNumber;
}

export function reexecExitCode(status: number | null, signal: NodeJS.Signals | null): number {
  return status ?? exitCodeForSignal(signal);
}

interface ReexecChild {
  kill(signal: NodeJS.Signals): boolean;
  once(event: "error", listener: (err: Error) => void): this;
  once(event: "exit", listener: (status: number | null, signal: NodeJS.Signals | null) => void): this;
}

interface ReexecSignalSource {
  once(signal: NodeJS.Signals, listener: () => void): this;
  removeListener(signal: NodeJS.Signals, listener: () => void): this;
}

export interface ReexecChildSupervisorDeps {
  exit: (code: number) => void;
  reportError?: (message: string) => void;
  signalSource?: ReexecSignalSource;
  signals?: readonly NodeJS.Signals[];
}

export function superviseReexecChild(child: ReexecChild, deps: ReexecChildSupervisorDeps): void {
  const signalSource = deps.signalSource ?? process;
  const signals = deps.signals ?? REEXEC_FORWARDED_SIGNALS;
  const handlers = new Map<NodeJS.Signals, () => void>();
  let exitStarted = false;

  const exitOnce = (code: number): void => {
    if (exitStarted) return;
    exitStarted = true;
    for (const [signal, handler] of handlers) signalSource.removeListener(signal, handler);
    deps.exit(code);
  };

  for (const signal of signals) {
    const handler = () => {
      child.kill(signal);
    };
    handlers.set(signal, handler);
    signalSource.once(signal, handler);
  }

  child.once("error", (err) => {
    deps.reportError?.(`### rmd self-sync: re-exec failed: ${String(err)}`);
    exitOnce(1);
  });
  child.once("exit", (status, signal) => {
    exitOnce(reexecExitCode(status, signal));
  });
}

// diff-cov: process-boundary — re-execs process.execArgv and exits with the child's code; a real
// re-exec cannot carry a coverage hit without forking the suite (W1-T221, see docs/review-gate.md).
function defaultReexec(env: NodeJS.ProcessEnv | Record<string, string | undefined>): void {
  // Second, independent stop, at the spawn itself: alreadySelfSynced keeps a re-exec child from
  // deciding to sync, this keeps it from spawning even via some other route.
  if (process.env[SELF_SYNC_GUARD_ENV] === "1") return;
  const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    stdio: "inherit",
    env: { ...(env as NodeJS.ProcessEnv), [SELF_SYNC_GUARD_ENV]: "1" },
  });
  superviseReexecChild(child, {
    exit: (code) => process.exit(code),
    reportError: (message) => console.error(message),
  });
}

/**
 * A long-running service's freshness ASSESSMENT (`rmd daemon`, `rmd serve`) — W1-T255. Unlike
 * {@link checkCliFreshness}, a service must never exit-1 on tree state and never self-re-exec:
 * DIRT NEVER BLOCKS A SERVICE (the daemon writes its own working tree, so dirt is its normal
 * steady state); being behind origin is the deploy supervisor's remit, not a per-entry re-exec;
 * genuine plan corruption is `loadPlan`'s job downstream, never manufactured here as a refusal.
 *
 * This assesses only — no mutation, no re-exec, no refusal; the caller ledgers
 * `daemon.tree_dirty`/`daemon.stale_code` and proceeds. A fetch/rev-parse failure degrades to
 * "can't tell", same as {@link checkCliFreshness}. Why: docs/forensics/self-sync.md#checkservicefreshness-module-doc.
 */
export type ServiceFreshness =
  | { status: "guarded" }
  | { status: "degraded"; reason: string }
  | {
      status: "assessed";
      dirty: boolean;
      dirty_paths?: string[];
      // What the advance touched; `undefined` means unreadable, which reads as material (W1-T2964).
      behind: {
        oldSha: string;
        newSha: string;
        changedPaths?: string[];
        diffUnreadable?: string;
        changes?: AdvanceCommit[];
        logUnreadable?: string;
        /** W1-T9092: the advance judged against the running process's own import closure (daemon-closure.ts). */
        closure?: AdvanceClosure;
      } | null;
    } & RecentFetchMark;

/** W1-T9092: whether an advance touched the closure of the process's entry. `unreadable` is material.
 *  W1-T12230: `inside`, when the verdict records it, names the changed paths that lie in the closure. */
export type AdvanceClosure =
  | { status: "read"; material: boolean; outside: number; inside?: readonly string[] }
  | { status: "unreadable"; reason: string };

export type RecentFetchMark = { source?: "recent-fetch"; refAgeMs?: number }; // W1-T6033: set only when a recent ref stood in

export interface AdvanceCommit {
  sha: string;
  subject?: string;
  files: string[];
  /** W1-T12230: set by {@link daemonFreshnessFromService}; see {@link classifyAdvanceCommit}. */
  changeClass?: AdvanceCommitClass;
}

/** W1-T12230: what one commit of an advance asks of a daemon restart (deploy-judge.ts `FreshnessChangeClass`). */
export type AdvanceCommitClass = "reviewer" | "loop" | "worker_only";

/**
 * W1-T12230 — class one commit of an advance. `reviewer`: it changes a path a review's verdict depends on
 * ({@link reviewAdvanceIsMaterial}). `loop`: not `reviewer`, and it changes a file in the daemon's import closure.
 * `worker_only`: it changes src/ or scripts/ and is neither. Whether a file is in the closure comes from the closure
 * reading: its `inside` list when recorded, else a read verdict that the whole advance missed the closure. An absent or
 * unreadable closure, a closure the advance met with no `inside` list, a commit with no files or a blank one, and a
 * commit none of the three rules fits all cannot be classed, and are `loop`: the judge fails toward a restart.
 */
export function classifyAdvanceCommit(files: readonly string[], closure: AdvanceClosure | undefined): AdvanceCommitClass {
  if (files.length === 0 || files.some((file) => file.trim().length === 0)) return "loop";
  if (reviewAdvanceIsMaterial(files)) return "reviewer";
  if (closure?.status !== "read") return "loop";
  const inside = closure.inside;
  const inClosure = inside === undefined ? closure.material : files.some((file) => inside.includes(file.trim()));
  if (inClosure) return "loop";
  return files.some((file) => file.startsWith("src/") || file.startsWith("scripts/")) ? "worker_only" : "loop";
}

/** With no closure reading every commit stays unclassed, which the judge counts as `loop`, as it would class it. */
function classifyAdvanceCommits(changes: AdvanceCommit[] | undefined, closure: AdvanceClosure | undefined): AdvanceCommit[] | undefined {
  if (closure === undefined) return changes;
  return changes?.map((change) => ({ ...change, changeClass: classifyAdvanceCommit(change.files, closure) }));
}

export function parseAdvanceCommits(text: string): AdvanceCommit[] {
  return text
    .split("\x1e")
    .map((chunk) => chunk.split("\n").map((line) => line.trim()))
    .filter((lines) => lines[0]!.length > 0)
    .map(([header, ...files]) => {
      const [sha, subject] = header!.split("\x1f");
      return { sha: sha!, ...(subject ? { subject } : {}), files: files.filter((file) => file.length > 0) };
    });
}

/**
 * The paths whose content can change what a RUNNING daemon does: what it loads into its resident
 * module graph (W1-T126's three clocks), plus what decides how that resolves. Everything else is
 * excluded on a stated ground — `plan/` is re-read from origin/main at dispatch and every worker is
 * cut a fresh worktree, `test/`/`docs/`/`learnings/`/`.github/` are never loaded, and `scripts/`
 * and `deploy/` are read fresh per invocation from the bind-mounted checkout (the entrypoint and
 * Dockerfile need an IMAGE REBUILD, which no restart substitutes for).
 */
export const MATERIAL_ADVANCE_PATHS = ["src/", "bin/", "package.json", "package-lock.json", "tsconfig.json"] as const;

/**
 * Does an advance change anything this process would load? MEASURED 2026-09-06 over the last 60
 * commits on origin/main: 35 immaterial, 25 material — most restarts replace the process with a
 * byte-identical module graph, each costing a boot during which main can advance again (W1-T2965).
 *
 * FAILS TOWARD RESTARTING: an empty list, a blank entry and an unreadable diff are all material.
 * A needless restart costs a boot; a skipped one leaves the daemon reasoning with code it cannot
 * account for, indefinitely. The costs are not symmetric, so the uncertain case takes the cheap side.
 */
/**
 * W1-T14492: every path the import-closure reader (daemon-closure.ts) can count, for any entry:
 * its roots, root files and the `openapi`/`packages` literals its edge pattern names. The daemon
 * judges an advance against its read closure (`behindIsMaterial`); the CLI cannot read its own
 * here (that reader is async, and importing it closes a cycle through affected-suites.ts). So a
 * detached CLI runs past an advance only when no path could be in ANY closure: a scripts/ module
 * src/ imports is prefix-immaterial yet loaded code. Parity with the reader's constants is pinned
 * in test/self-sync-branch-guard.test.ts.
 */
export const CLI_CLOSURE_DOMAIN = [
  "src/", "scripts/", "bin/", "openapi/", "packages/", "package.json", "package-lock.json", "tsconfig.json",
] as const;

function advanceMeetsCliClosureDomain(changedPaths: readonly string[]): boolean {
  return changedPaths.some((raw) => {
    const path = raw.trim();
    return CLI_CLOSURE_DOMAIN.some((root) => (root.endsWith("/") ? path.startsWith(root) : path === root));
  });
}

export function advanceIsMaterial(changedPaths: readonly string[] | undefined): boolean {
  if (!changedPaths || changedPaths.length === 0) return true;
  return changedPaths.some((raw) => {
    const path = raw.trim();
    if (path.length === 0) return true;
    return MATERIAL_ADVANCE_PATHS.some((prefix) =>
      prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix,
    );
  });
}

export function checkServiceFreshness(
  repoDir: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  deps: SelfSyncDeps = {},
): ServiceFreshness {
  if (!deps.ignoreReentrancyGuard && alreadySelfSynced(env)) return { status: "guarded" };
  if (isCiEnv(env)) return { status: "guarded" };

  const git = serviceGit(repoDir, deps);
  try {
    fetchOriginRetryingRefLock(git, undefined, undefined, "main");
  } catch (err) {
    return { status: "degraded", reason: `git fetch origin failed in ${repoDir}: ${String(err)}` };
  }
  return assessFetchedService(repoDir, git);
}

/** The same check with fetch and local assessment awaited: a sync fetch stalled the loop 49 s (E36). */
export async function checkServiceFreshnessAsync(
  repoDir: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  deps: SelfSyncDeps = {},
): Promise<ServiceFreshness> {
  if (!deps.ignoreReentrancyGuard && alreadySelfSynced(env)) return { status: "guarded" };
  if (isCiEnv(env)) return { status: "guarded" };
  const fetchMain = () => fetchFreshnessMain(repoDir, deps);
  try {
    await fetchMain();
  } catch (err) {
    const reason = `git fetch origin failed in ${repoDir}: ${String(err)}`;
    if (!deps.recentFetchFallback || !isStalledHandshake(err)) return { status: "degraded", reason };
    return retryStalledHandshake(repoDir, deps, fetchMain, reason);
  }
  return assessFetchedServiceAsync(repoDir, serviceGitAsync(repoDir, deps), deps);
}

const DAEMON_POLL_INTERVAL_MS = 60_000;
/** W1-T6033 BACKSTOP: the oldest origin/main update that may stand in for two stalled fetches. Derived from the
 *  daemon's freshness cadence: a healthy view is at most one poll interval (DEFAULT_POLL_INTERVAL_MS, inlined to keep
 *  the baked closure; the test pins parity) plus one fetch bound old, and this check has spent two more bounds. */
export const RECENT_FETCH_MAX_AGE_MS = DAEMON_POLL_INTERVAL_MS + 3 * GATEWAY_FETCH_TIMEOUT_MS;

function isStalledHandshake(error: unknown): boolean {
  const message = String(error);
  return / exceeded its \d+ms bound /.test(message) && /last trace2 region: fetch\/remote_refs;|still running: [^;]*remote-https/.test(message);
}

async function retryStalledHandshake(repoDir: string, deps: SelfSyncDeps, fetchMain: () => Promise<void>, reason: string): Promise<ServiceFreshness> {
  const git = serviceGitAsync(repoDir, deps);
  try {
    await fetchMain();
    return await assessFetchedServiceAsync(repoDir, git, deps);
  } catch (retryErr) {
    const failed = `${reason}; retried once: ${String(retryErr)}`;
    let updated: RegExpExecArray | null;
    try {
      updated = /@\{(\d+)\}$/.exec((await git(["reflog", "show", "-n1", "--date=unix", "--format=%gd", "refs/remotes/origin/main"])).trim());
    } catch (error) {
      return { status: "degraded", reason: `${failed}; could not read origin/main's reflog: ${String(error)}` };
    }
    if (!updated) return { status: "degraded", reason: `${failed}; origin/main has no reflog entry` };
    const refAgeMs = (deps.clock ?? systemClock).now() - Number(updated[1]) * 1000;
    if (refAgeMs < 0 || refAgeMs > RECENT_FETCH_MAX_AGE_MS) {
      return { status: "degraded", reason: `${failed}; origin/main was last updated ${refAgeMs} ms ago, outside ${RECENT_FETCH_MAX_AGE_MS} ms` };
    }
    const assessed = await assessFetchedServiceAsync(repoDir, git, deps);
    return assessed.status === "assessed" ? { ...assessed, source: "recent-fetch", refAgeMs } : assessed;
  }
}

function serviceGit(repoDir: string, deps: SelfSyncDeps): GitRunner {
  return deps.git ?? ((args) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" }));
}

function serviceGitAsync(repoDir: string, deps: SelfSyncDeps): AsyncGitRunner {
  const localOverride = deps.git;
  return localOverride ? async (args) => localOverride(args) : asyncGit(repoDir);
}

async function assessFetchedServiceAsync(repoDir: string, git: AsyncGitRunner, deps: Pick<SelfSyncDeps, "loadedCodeSha">): Promise<ServiceFreshness> {
  const hasLoadedCodeSha = Object.hasOwn(deps, "loadedCodeSha");
  if (hasLoadedCodeSha && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(deps.loadedCodeSha ?? "")) {
    return { status: "degraded", reason: `daemon loaded-code SHA is missing or malformed in ${repoDir}` };
  }
  let headSha: string;
  let originSha: string;
  try {
    headSha = (await git(hasLoadedCodeSha ? ["rev-parse", "--verify", `${deps.loadedCodeSha}^{commit}`] : ["rev-parse", "HEAD"])).trim();
    originSha = (await git(["rev-parse", "origin/main"])).trim();
  } catch (err) {
    return { status: "degraded", reason: `could not resolve ${hasLoadedCodeSha ? "daemon loaded-code SHA" : "HEAD"}/origin/main in ${repoDir}: ${String(err)}` };
  }
  const dirty_paths = (await git(["status", "--porcelain", "-uno"])).split("\n").filter(Boolean).map((line) => line.slice(3));
  const dirty = dirty_paths.length > 0;
  if (headSha === originSha) return { status: "assessed", dirty, ...(dirty ? { dirty_paths } : {}), behind: null };
  let changedPaths: string[] | undefined;
  let diffUnreadable: string | undefined;
  try {
    changedPaths = (await git(["diff", "--name-only", `${headSha}..${originSha}`]))
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (err) {
    const unreadable = err instanceof Error ? err.message : String(err);
    diffUnreadable = unreadable;
  }
  let changes: AdvanceCommit[] | undefined;
  let logUnreadable: string | undefined;
  try {
    changes = parseAdvanceCommits(await git(["log", "--format=%x1e%H%x1f%s", "--name-only", `${headSha}..${originSha}`]));
  } catch (err) {
    const unreadable = err instanceof Error ? err.message : String(err);
    logUnreadable = unreadable;
  }
  return {
    status: "assessed",
    dirty,
    ...(dirty ? { dirty_paths } : {}),
    behind: {
      oldSha: headSha,
      newSha: originSha,
      changedPaths,
      diffUnreadable,
      ...(changes ? { changes } : { logUnreadable }),
    },
  };
}

function assessFetchedService(repoDir: string, git: GitRunner): ServiceFreshness {
  let headSha: string;
  let originSha: string;
  try {
    headSha = git(["rev-parse", "HEAD"]).trim();
    originSha = git(["rev-parse", "origin/main"]).trim();
  } catch (err) {
    return { status: "degraded", reason: `could not resolve HEAD/origin/main in ${repoDir}: ${String(err)}` };
  }
  // dirty and behind are INDEPENDENT facts (a tree can be both) — the caller ledgers each.
  // `-uno`, tracked modifications only, MATCHES deploy/entrypoint.sh's own dirty check — the
  // script that must succeed after this drives a restart decision. Aligning down (rather than
  // intersecting against the incoming diff, as `checkCliFreshness` above does for a different
  // reason, W1-T446) can only ever PERMIT a restart the entrypoint can complete, never one it
  // would refuse. Why: docs/forensics/self-sync.md#checkservicefreshness-the--uno-alignment.
  const dirty_paths = git(["status", "--porcelain", "-uno"]).split("\n").filter(Boolean).map((line) => line.slice(3));
  const dirty = dirty_paths.length > 0;
  if (headSha === originSha) return { status: "assessed", dirty, ...(dirty ? { dirty_paths } : {}), behind: null };
  // WHAT the advance touched, not merely THAT it happened (W1-T2964): `undefined` when unreadable,
  // which `advanceIsMaterial` treats as material, so a degraded read never suppresses a restart.
  let changedPaths: string[] | undefined;
  let diffUnreadable: string | undefined;
  try {
    changedPaths = git(["diff", "--name-only", `${headSha}..${originSha}`])
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (err) {
    // An UNREADABLE diff and an EMPTY one must not arrive as the same value — the first restarts,
    // the second would not — so the reason is carried rather than erased.
    const unreadable = err instanceof Error ? err.message : String(err);
    changedPaths = undefined;
    diffUnreadable = unreadable;
  }
  let changes: AdvanceCommit[] | undefined;
  let logUnreadable: string | undefined;
  try {
    changes = parseAdvanceCommits(git(["log", "--format=%x1e%H%x1f%s", "--name-only", `${headSha}..${originSha}`]));
  } catch (err) {
    const unreadable = err instanceof Error ? err.message : String(err);
    logUnreadable = unreadable;
  }
  return {
    status: "assessed",
    dirty,
    ...(dirty ? { dirty_paths } : {}),
    behind: {
      oldSha: headSha,
      newSha: originSha,
      changedPaths,
      diffUnreadable,
      ...(changes ? { changes } : { logUnreadable }),
    },
  };
}

/**
 * The service freshness adapter behind `DaemonDeps.checkFreshness`.
 * {@link checkCliFreshness} can fast-forward and re-exec on main. The daemon assesses the
 * advance so its supervisor can decide when to restart it.
 *
 * Unassessed and dirty trees never trigger a restart: entrypoint.sh refuses to sync dirty trees.
 * A material dirty advance still reports behind evidence, so its age counts when it becomes clean.
 * A restart needs no install of its own: `serviceFreshnessGate` installs on every boot.
 * Why: docs/forensics/self-sync.md#daemonfreshnessfromservice.
 */
/** W1-T9092: the closure's verdict when it was read. An UNREADABLE closure falls back to the prefix list, which calls
 *  every src/ change material: it fails toward restarting without restarting for advances (docs, plan) today's daemon
 *  already ignores, so a closure that stays unreadable (an entry outside the tree) can never add restarts. */
function behindIsMaterial(behind: NonNullable<Extract<ServiceFreshness, { status: "assessed" }>["behind"]>): boolean {
  return behind.closure?.status === "read" ? behind.closure.material : advanceIsMaterial(behind.changedPaths);
}

export function daemonFreshnessFromService(svc: ServiceFreshness) {
  if (svc.status === "guarded") return { stale: false, notStale: { arm: "unassessed", serviceStatus: "guarded" } } as const;
  if (svc.status === "degraded") {
    return { stale: false, notStale: { arm: "unassessed", serviceStatus: "degraded", detail: svc.reason } } as const;
  }
  if (svc.dirty) {
    return {
      stale: false,
      notStale: {
        arm: "dirty",
        behind: svc.behind !== null && behindIsMaterial(svc.behind),
        // PRIMARY CONTROL: match the live-edit ladder's 20-path ledger display bound.
        ...(svc.dirty_paths ? { dirty_paths: svc.dirty_paths.slice(0, 20) } : {}),
        ...(svc.behind ? { oldSha: svc.behind.oldSha, newSha: svc.behind.newSha } : {}),
        ...(svc.behind?.changes ? { changes: classifyAdvanceCommits(svc.behind.changes, svc.behind.closure) } : {}),
      },
    } as const;
  }
  if (!svc.behind) return { stale: false, notStale: { arm: "up_to_date" } } as const;
  // An advance that cannot change this process's module graph is no reason to replace it (W1-T2964).
  // W1-T9092: measured against the process's own closure when it was read, so a src/ module it never loads is no reason.
  if (!behindIsMaterial(svc.behind)) {
    const { closure } = svc.behind;
    return {
      stale: false,
      notStale: {
        arm: "immaterial", oldSha: svc.behind.oldSha, newSha: svc.behind.newSha,
        ...(closure?.status === "read" ? { basis: "closure" as const, outsideClosure: closure.outside } : {}),
        ...(closure?.status === "unreadable" ? { basis: "prefix" as const, closureUnreadable: closure.reason } : {}),
      },
    } as const;
  }
  const { oldSha, newSha, closure } = svc.behind;
  const changes = classifyAdvanceCommits(svc.behind.changes, closure);
  return { stale: true, oldSha, newSha, ...(changes ? { changes } : {}) } as const;
}

export type ReviewerCodeFreshness =
  | ({ status: "fresh"; codeSha: string; originMainSha: string; advance: "none" | "immaterial" | "kept-pass" } & RecentFetchMark)
  | ({ status: "stale"; codeSha: string; originMainSha: string; changedPaths?: string[]; diffUnreadable?: string } & RecentFetchMark)
  | { status: "unreadable"; reason: string; hostGap?: "cwd-missing" };

export interface ReviewerCodeFreshnessOptions {
  checkServiceFreshness?: typeof checkServiceFreshness;
  checkServiceFreshnessAsync?: typeof checkServiceFreshnessAsync;
  resolveHeadSha?: () => string;
  git?: GitRunner;
  gitAsync?: AsyncGitRunner;
  /** W1-T17931: the code this process loaded. The reading then judges it, never the checkout's HEAD, which can move under
   *  a running daemon. Present but not a full sha is unreadable; absent keeps the checkout reading. */
  loadedCodeSha?: string | null;
}

const REVIEWER_GIT_MAX_BUFFER = 256 * 1024 * 1024; // run-task.ts > 1 MiB

export const REVIEWER_FRESHNESS_PROBE_TIMEOUT_MS = 5_000; // BACKSTOP: a hung re-probe must release the sweep

export async function probeReviewerCodeFreshnessAsync(
  loadedCodeSha: string | undefined,
  deps: ReviewerCodeFreshnessOptions & { repoDir?: string; timeoutMs?: number } = {},
): Promise<ReviewerCodeFreshness> {
  if (!loadedCodeSha) return { status: "unreadable", reason: "loaded reviewer code sha is unavailable" };
  if (!/^[a-f0-9]{40,64}$/i.test(loadedCodeSha)) {
    return { status: "unreadable", reason: "loaded reviewer code sha is malformed" };
  }
  const repoDir = deps.repoDir ?? fileURLToPath(new URL("../../", import.meta.url));
  let remote: string;
  try {
    remote = await boundGitCall(deps.gitAsync ?? asyncGit(repoDir),
      ["ls-remote", "origin", "refs/heads/main"], deps.timeoutMs ?? REVIEWER_FRESHNESS_PROBE_TIMEOUT_MS);
  } catch (error) {
    return { status: "unreadable", reason: `reviewer freshness ls-remote failed: ${String(error)}` };
  }
  const match = /^([a-f0-9]{40,64})\trefs\/heads\/main$/i.exec(remote.trim());
  if (!match) return { status: "unreadable", reason: "ls-remote returned no unambiguous main ref" };
  const originMainSha = match[1];
  if (loadedCodeSha === originMainSha) return { status: "fresh", codeSha: loadedCodeSha, originMainSha, advance: "none" };
  return reviewerMainAdvanceOffLoop(repoDir, deps, loadedCodeSha, originMainSha);
}

/** `git -C <repoDir> …` for the reviewer's reads. A later `-C <absolute path>` in `args` addresses another tree. */
export function reviewerGit(repoDir: string, deps: ReviewerCodeFreshnessOptions = {}): GitRunner {
  const options = { encoding: "utf8", stdio: "pipe", maxBuffer: REVIEWER_GIT_MAX_BUFFER } as const;
  return deps.git ?? ((args) => execFileSync("git", ["-C", repoDir, ...args], options));
}

/**
 * W1-T13335: ONE BODY, TWO DRIVERS. A reviewer read is written once, as a generator that yields each git call.
 * runStepsSync calls it and runStepsAsync awaits it; each sends the text back in, or throws the failure in at the
 * same yield. git-push.ts has the same drivers, but an import of it here would put that module and all it imports
 * into the baked supervisor closure and close an import ring through review.ts.
 */
type Steps<R> = Generator<() => unknown, R, unknown>;

function* step<T>(effect: () => T | Promise<T>): Generator<() => unknown, T, unknown> {
  return (yield effect) as T;
}

function runStepsSync<R>(steps: Steps<R>): R {
  let next = steps.next();
  while (!next.done) {
    let value: unknown;
    try {
      value = next.value();
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(value);
  }
  return next.value;
}

async function runStepsAsync<R>(steps: Steps<R>): Promise<R> {
  let next = steps.next();
  while (!next.done) {
    let value: unknown;
    try {
      value = await next.value();
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(value);
  }
  return next.value;
}

/** W1-T13335: a reviewer git read on either driver. The synchronous runner returns text, the awaited one a promise of it. */
type ReviewerGitRead = (args: string[]) => string | Promise<string>;
type ReviewerAdvanceRead = (
  codeSha: string, originMainSha: string, knownBehindPaths?: readonly string[], knownDiffError?: string,
) => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>;

/** W1-T13335: the awaited reviewer git, so a read never blocks the daemon loop. An injected `deps.git` still wins.
 *  `deps.gitAsync` stays the runner of the fetch and the ls-remote only, as it is for the service check. */
function reviewerGitOffLoop(repoDir: string, deps: ReviewerCodeFreshnessOptions): ReviewerGitRead {
  if (deps.git) return deps.git;
  const run = asyncGit(repoDir, { maxBuffer: REVIEWER_GIT_MAX_BUFFER });
  return (args) => run(args);
}

/** W1-T13335: the decided answers for one main sha, per checkout. Commits and blobs do not change, so a fresh or
 *  stale answer for a pair of shas is final. A new main sha drops the answers of the old one. */
const keptReviewerAdvances = new Map<string, { originMainSha: string; answers: Map<string, ReviewerCodeFreshness> }>();

/** {@link reviewerMainAdvanceSteps} on the awaited git. Only a fresh or stale answer is kept: an unreadable one is read
 *  again. An injected runner reads a repository of its own, so its answers are never kept. */
async function reviewerMainAdvanceOffLoop(
  repoDir: string,
  deps: ReviewerCodeFreshnessOptions,
  codeSha: string,
  originMainSha: string,
  knownBehindPaths?: readonly string[],
  knownDiffError?: string,
): Promise<ReviewerCodeFreshness> {
  const read = () => runStepsAsync(reviewerMainAdvanceSteps(reviewerGitOffLoop(repoDir, deps), codeSha, originMainSha, knownBehindPaths, knownDiffError));
  if (deps.git) return read();
  const checkout = resolve(repoDir);
  const key = JSON.stringify([codeSha, knownBehindPaths ?? null, knownDiffError ?? null]);
  const kept = keptReviewerAdvances.get(checkout);
  const hit = kept?.originMainSha === originMainSha ? kept.answers.get(key) : undefined;
  if (hit) return structuredClone(hit);
  const answer = await read();
  if (answer.status === "unreadable") return answer;
  let current = keptReviewerAdvances.get(checkout);
  if (current?.originMainSha !== originMainSha) keptReviewerAdvances.set(checkout, (current = { originMainSha, answers: new Map() }));
  current.answers.set(key, structuredClone(answer));
  return answer;
}

/** W1-T11847: a full reviewer-code sha. A 12-character prefix, a blank or a missing value is incomplete evidence. */
export function isFullReviewerCodeSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
}

/** W1-T11847: whether a verdict's recorded reviewer code is still materially current at `originMainSha`, by the
 *  same predicate the reviewer's own freshness gate uses. Incomplete evidence is unreadable, never fresh. */
export function reviewerCodeFreshnessAt(codeSha: unknown, originMainSha: string, git: GitRunner): ReviewerCodeFreshness {
  return reviewerCodeAnswerWithoutGit(codeSha, originMainSha) ?? reviewerMainAdvance(git, codeSha as string, originMainSha);
}

/** The answers that need no git read: incomplete evidence, or code that is main. Undefined when git must decide. */
function reviewerCodeAnswerWithoutGit(codeSha: unknown, originMainSha: string): ReviewerCodeFreshness | undefined {
  if (!isFullReviewerCodeSha(codeSha)) return { status: "unreadable", reason: "the verdict names no full reviewer code sha" };
  if (!isFullReviewerCodeSha(originMainSha)) return { status: "unreadable", reason: "origin/main is unresolved" };
  if (codeSha === originMainSha) return { status: "fresh", codeSha, originMainSha, advance: "none" };
  return undefined;
}

/** W1-T17884: a delivered pass stands until the pull request's own code changes, so a later reviewer-code change never
 *  withdraws it. It keeps naming the code that judged it. A failure, or code that cannot be read, keeps today's answer. */
export function keptPassReviewerCode(state: unknown, code: ReviewerCodeFreshness): ReviewerCodeFreshness {
  return state === "success" && code.status === "stale"
    ? { status: "fresh", codeSha: code.codeSha, originMainSha: code.originMainSha, advance: "kept-pass" } : code;
}

/** W1-T11847: judges recorded reviewer-code shas against one main reading per judge, one result per sha. */
export function reviewerCodeJudge(
  readMain: () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>,
  repoDir: string,
  deps: ReviewerCodeFreshnessOptions = {},
): (codeSha: unknown) => Promise<ReviewerCodeFreshness> {
  let main: Promise<ReviewerCodeFreshness> | undefined;
  const judged = new Map<string, ReviewerCodeFreshness>();
  return async (codeSha) => {
    if (!isFullReviewerCodeSha(codeSha)) return reviewerCodeAnswerWithoutGit(codeSha, "")!;
    main ??= Promise.resolve().then(readMain).catch((error: unknown): ReviewerCodeFreshness =>
      ({ status: "unreadable", reason: `could not read origin/main: ${String(error)}` }));
    const reading = await main;
    if (reading.status === "unreadable") return reading;
    const cached = judged.get(codeSha);
    if (cached) return cached;
    const result = reviewerCodeAnswerWithoutGit(codeSha, reading.originMainSha) ??
      await reviewerMainAdvanceOffLoop(repoDir, deps, codeSha, reading.originMainSha);
    judged.set(codeSha, result);
    return result;
  };
}

function reviewerMainAdvance(
  git: GitRunner,
  codeSha: string,
  originMainSha: string,
  knownBehindPaths?: readonly string[],
  knownDiffError?: string,
): ReviewerCodeFreshness {
  return runStepsSync(reviewerMainAdvanceSteps(git, codeSha, originMainSha, knownBehindPaths, knownDiffError));
}

/** Only the merge-base..main side can make loaded reviewer code stale. W1-T13335: one body for both drivers. */
function* reviewerMainAdvanceSteps(
  git: ReviewerGitRead,
  codeSha: string,
  originMainSha: string,
  knownBehindPaths?: readonly string[],
  knownDiffError?: string,
): Steps<ReviewerCodeFreshness> {
  let base: string;
  try {
    base = (yield* step(() => git(["merge-base", codeSha, originMainSha]))).trim();
  } catch (error) {
    return { status: "unreadable", reason: `could not inspect reviewer code ancestry: ${String(error)}` };
  }
  if (!base) return { status: "unreadable", reason: "could not inspect reviewer code ancestry: empty merge base" };
  if (base === originMainSha) return { status: "fresh", codeSha, originMainSha, advance: "none" };
  if (base === codeSha && knownDiffError) {
    return { status: "unreadable", reason: `could not inspect reviewer code advance: ${knownDiffError}` };
  }
  let changedPaths: string[];
  try {
    changedPaths = base === codeSha && knownBehindPaths !== undefined
      ? [...knownBehindPaths]
      : (yield* step(() => git(["diff", "--name-only", `${base}..${originMainSha}`]))).split("\n").map((path) => path.trim()).filter(Boolean);
  } catch (error) {
    return { status: "unreadable", reason: `could not inspect reviewer code advance: ${String(error)}` };
  }
  if (yield* reviewAdvanceIsMaterialAtSteps(changedPaths, git, base, originMainSha)) {
    return { status: "stale", codeSha, originMainSha, changedPaths, ...(knownBehindPaths !== undefined ? { diffUnreadable: knownDiffError } : {}) };
  }
  return { status: "fresh", codeSha, originMainSha, advance: "immaterial" };
}

function checkGuardedReviewerCodeFreshness(repoDir: string, deps: ReviewerCodeFreshnessOptions): ReviewerCodeFreshness {
  const git = reviewerGit(repoDir, deps);
  try {
    fetchOriginRetryingRefLock(git, undefined, undefined, "main");
  } catch (error) {
    return { status: "unreadable", reason: `git fetch origin failed in ${repoDir}: ${String(error)}` };
  }
  return runStepsSync(guardedReviewerAfterFetchSteps(repoDir, git, (codeSha, originMainSha) => reviewerMainAdvance(git, codeSha, originMainSha)));
}

async function checkGuardedReviewerCodeFreshnessAsync(repoDir: string, deps: ReviewerCodeFreshnessOptions): Promise<ReviewerCodeFreshness> {
  try {
    await fetchFreshnessMain(repoDir, deps, { maxBuffer: REVIEWER_GIT_MAX_BUFFER });
  } catch (error) {
    return { status: "unreadable", reason: `git fetch origin failed in ${repoDir}: ${String(error)}` };
  }
  return runStepsAsync(guardedReviewerAfterFetchSteps(repoDir, reviewerGitOffLoop(repoDir, deps),
    (codeSha, originMainSha) => reviewerMainAdvanceOffLoop(repoDir, deps, codeSha, originMainSha), deps.loadedCodeSha ?? undefined));
}

function* guardedReviewerAfterFetchSteps(repoDir: string, git: ReviewerGitRead, advance: ReviewerAdvanceRead,
  loadedCodeSha?: string): Steps<ReviewerCodeFreshness> {
  let codeSha: string;
  let originMainSha: string;
  try {
    codeSha = loadedCodeSha ?? (yield* step(() => git(["rev-parse", "HEAD"]))).trim();
    originMainSha = (yield* step(() => git(["rev-parse", "origin/main"]))).trim();
  } catch (error) {
    return { status: "unreadable", reason: `could not resolve HEAD/origin/main in ${repoDir}: ${String(error)}` };
  }
  if (codeSha === originMainSha) return { status: "fresh", codeSha, originMainSha, advance: "none" };
  return yield* step(() => advance(codeSha, originMainSha));
}

/**
 * W1-T3735: what an advance must touch before a REVIEWER's computed verdict stops being trustworthy.
 * NARROWER THAN {@link MATERIAL_ADVANCE_PATHS} ON PURPOSE: that list asks "would a restart load a
 * different module graph?"; this asks "could main's advance have changed this VERDICT?". Reusing the
 * restart list withheld all 200 computed verdicts on 2026-09-17, so nothing merged.
 * STILL FAILS TOWARD REFUSING: empty, blank and unreadable are all material.
 * FALSIFIER: test/a-reviewer-verdict-survives-unrelated-main-churn.test.ts.
 */
export const REVIEW_MATERIAL_ADVANCE_PATHS = [
  // the verdict itself: rubric, keyword floor, proof parsing and execution
  "src/lib/review.ts",
  // W1-T14152: not src/lib/reviewer-worktree-lease.ts. Only src/run-task.ts imports it; it decides whether this
  // process may use a tree path and never computes a verdict. src/lib/affected-suites.ts still reaches it through
  // src/run-task.ts's imports, so a change to it still runs the review replay suite in CI.
  // runReview's call path; a reviewer only counts the hunks REVIEW_PATH_SYMBOLS_IN_RUN_TASK reaches
  "src/run-task.ts",
  // W1-T16982: where runReview and reviewCommand live since W1-T9339; counted by hunk from its own roots, as above
  "src/cli/commands/review.ts",
  // criteria come from the plan; a loader change can change what is judged
  "src/lib/plan.ts",
  // the proof dialect the review and the linter share
  "src/lib/task-linter.ts",
  // the toolchain a proof executes under
  "package.json",
  "package-lock.json",
] as const;

/** Review-scoped sibling of {@link advanceIsMaterial}. Same fail-toward-refusing contract. */
export function reviewAdvanceIsMaterial(changedPaths: readonly string[] | undefined): boolean {
  if (!changedPaths || changedPaths.length === 0) return true;
  return changedPaths.some((raw) => {
    const path = raw.trim();
    if (path.length === 0) return true;
    return REVIEW_MATERIAL_ADVANCE_PATHS.some((prefix) =>
      prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix,
    );
  });
}

/** W1-T4469: the ROOTS of run-task.ts's review path. Everything they reference is walked, so a new
 *  helper they call needs no entry. Whole-file matching withheld 17 of 23 verdicts in a day.
 *  W1-T14152: buildFreshTreeReviewRunner stays a root, where a stale-code review enters, but it is also a tree-placement
 *  unit (below): the walk passes through it, so its own lines never count and the code it calls still does. */
export const REVIEW_PATH_SYMBOLS_IN_RUN_TASK = [
  "runReview",
  "reviewCommand",
  "buildFreshTreeReviewRunner",
  "spawnRmdReviewForFreshTree",
] as const;

/**
 * W1-T14152: the run-task.ts units that only find, cut, inspect, lease or remove the tree a stale-code review runs
 * in. The walk never enters them. They never compute a verdict: the child `rmd review` in that tree does, and it
 * records its own HEAD as the reviewer code, so a wrong tree is caught by the same freshness judge. The parent
 * hands the child only the tree path and `[prArg, ...rest]` (pinned by
 * test/a-run-task-advance-is-classified-by-review-path.test.ts criterion 4). #19940 changed only these units and
 * requeued 22 delivered verdicts. A unit that also builds the child's arguments, environment or install is not
 * listed (makeTreeRunnable, spawnRmdReviewForFreshTree), and the walk still reaches it through the units listed here.
 * A name here that the source lacks is ignored; a unit under any other name is walked as before.
 */
export const REVIEW_TREE_PLACEMENT_SYMBOLS_IN_RUN_TASK = [
  "buildFreshTreeReviewRunner",
  "FreshTreeReviewSeams",
  "FreshTreeTools",
  "freshTreeInspector",
  "inspectFreshReviewerWorktree",
  "perAttemptTreePath",
  "prepareFreshOriginMainTree",
  "inPerAttemptTree",
  "removePerAttemptTree",
  "freshOriginMainTreeRunner",
  "UnprovenFreshTreeError",
] as const;

/** W1-T16982: a listed file whose advance counts only when a hunk meets the code its own roots reach. */
interface HunkJudgedFile { path: string; roots: readonly string[]; placement: readonly string[]; rootMayBeImported: boolean }

const RUN_TASK_FILE: HunkJudgedFile = {
  path: "src/run-task.ts", roots: REVIEW_PATH_SYMBOLS_IN_RUN_TASK, placement: REVIEW_TREE_PLACEMENT_SYMBOLS_IN_RUN_TASK, rootMayBeImported: true,
};
/** An import that only names a root is not its declaration: the review code has moved again, so the advance is material. */
const REVIEW_COMMAND_FILE: HunkJudgedFile = {
  path: "src/cli/commands/review.ts", roots: ["runReview", "reviewCommand"], placement: [], rootMayBeImported: false,
};
const HUNK_JUDGED_FILES: readonly HunkJudgedFile[] = [RUN_TASK_FILE, REVIEW_COMMAND_FILE];

const DECLARATION = String.raw`^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const\s+enum|function\*?|class|interface|type|enum|const|let|var)`;
const UNIT_START = new RegExp(String.raw`(?:${DECLARATION}|^import|^export\s*[{*])(?=[\s{*(]|$)`);
const UNIT_NAME = new RegExp(String.raw`${DECLARATION}\s*([A-Za-z_$][\w$]*)`);
const WORD = /[A-Za-z_$][\w$]*/y;
const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "in", "of", "new", "delete", "void", "throw", "instanceof", "yield", "await"]);

export interface TopLevelUnit { start: number; end: number; names: string[] | undefined; refs: Set<string>; imports: boolean }

function skipQuoted(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i + 1;
    else if (text[i] === "\n") return -1;
  }
  return -1;
}

function skipRegex(text: string, from: number): number {
  let inClass = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "\n") return -1;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return i + 1;
  }
  return -1;
}

function unitNames(text: string): string[] | undefined {
  if (/^export\s*(?:type\s*)?[{*]/.test(text)) return [];
  if (/^import\s*["']/.test(text)) return [];
  if (text.startsWith("import")) {
    const clause = /^import\s+([^;"'`]*?)\s+from\s*["']/.exec(text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ""));
    return clause ? (clause[1].match(/[A-Za-z_$][\w$]*/g) ?? []).filter((w) => w !== "type" && w !== "as") : undefined;
  }
  const named = UNIT_NAME.exec(text);
  return named ? [named[1]] : undefined;
}

/** A unit runs from a column-0 declaration met in code at depth 0 to the next; refs are the words its
 *  code names, less comments, string text and `.property`. `undefined`: the scan could not finish. */
export function topLevelUnits(source: string): TopLevelUnit[] | undefined {
  const units: TopLevelUnit[] = [];
  const templateDepths: number[] = [];
  let refs = new Set<string>();
  let depth = 0;
  let line = 1;
  let i = 0;
  let regexAllowed = true;
  let afterDot = false;
  const moveTo = (to: number): boolean => {
    for (let k = i; k < to; k++) if (source[k] === "\n") line++;
    i = to;
    return to >= 0;
  };
  const resumeTemplate = (): boolean => {
    for (let k = i; k < source.length; k++) {
      if (source[k] === "\\") {
        k++;
      } else if (source[k] === "`" || (source[k] === "$" && source[k + 1] === "{")) {
        regexAllowed = source[k] !== "`";
        if (regexAllowed) templateDepths.push(depth++);
        return moveTo(k + (regexAllowed ? 2 : 1));
      }
    }
    return false;
  };
  const lineStart = () => {
    const text = source.slice(i, i + 32_000);
    if (depth !== 0 || !UNIT_START.test(text.split("\n", 1)[0])) return;
    if (units.length > 0) units[units.length - 1].end = line - 1;
    refs = new Set<string>();
    units.push({ start: line, end: 0, names: unitNames(text), refs, imports: text.startsWith("import") });
  };
  lineStart();
  while (i < source.length) {
    const c = source[i];
    if (c === "\n") { moveTo(i + 1); lineStart(); continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "/" && source[i + 1] === "/") { const nl = source.indexOf("\n", i); i = nl < 0 ? source.length : nl; continue; }
    if (c === "/" && source[i + 1] === "*") { const close = source.indexOf("*/", i + 2); if (!moveTo(close < 0 ? -1 : close + 2)) return undefined; continue; }
    if (/[A-Za-z_$]/.test(c)) {
      WORD.lastIndex = i;
      const word = WORD.exec(source)![0];
      if (!afterDot) refs.add(word);
      i += word.length;
      regexAllowed = REGEX_AFTER_WORD.has(word);
      afterDot = false;
      continue;
    }
    afterDot = c === "." && !source.startsWith("...", i);
    if (c === "`" || (c === "}" && templateDepths.at(-1) === depth - 1)) {
      if (c === "}") depth = templateDepths.pop()!;
      i++;
      if (!resumeTemplate()) return undefined;
      continue;
    }
    if (c === "'" || c === '"' || (c === "/" && regexAllowed)) {
      if (!moveTo(c === "/" ? skipRegex(source, i + 1) : skipQuoted(source, i + 1, c))) return undefined;
    } else {
      depth += "([{".includes(c) ? 1 : ")]}".includes(c) ? -1 : 0;
      i += source.startsWith("...", i) ? 3 : 1;
    }
    regexAllowed = !/[\w$)\]}'"/]/.test(c);
  }
  if (depth !== 0 || templateDepths.length > 0) return undefined;
  if (units.length > 0) units[units.length - 1].end = line;
  return units;
}

/** W1-T12824: the code tokens of a TypeScript text, each with its line-break flag; comments and whitespace are dropped.
 *  Strings, templates and regular expressions stay whole tokens. `undefined`: an unterminated literal or comment, a
 *  backslash outside a literal, or unbalanced brackets. No external parser: this module is in the baked supervisor. */
function codeTokens(text: string): string[] | undefined {
  const tokens: string[] = [];
  const open: string[] = [];
  let i = 0;
  let lineBreak = false;
  let regexAllowed = true;
  const templateText = (from: number): number => {
    for (let k = from; k < text.length; k++) {
      if (text[k] === "\\") k++;
      else if (text[k] === "`") { regexAllowed = false; return k + 1; }
      else if (text[k] === "$" && text[k + 1] === "{") { open.push("${"); regexAllowed = true; return k + 2; }
    }
    return -1;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "\n") { lineBreak = true; i++; continue; }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v" || c === "﻿") { i++; continue; }
    if (c === "/" && text[i + 1] === "/") { const nl = text.indexOf("\n", i); i = nl < 0 ? text.length : nl; continue; }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0) return undefined;
      lineBreak ||= text.slice(i, close).includes("\n");
      i = close + 2;
      continue;
    }
    let end: number;
    if (/[\w$]/.test(c)) {
      WORD_OR_NUMBER.lastIndex = i;
      const word = WORD_OR_NUMBER.exec(text)![0];
      end = i + word.length;
      regexAllowed = REGEX_AFTER_WORD.has(word);
    } else if (c === "'" || c === '"') {
      end = skipQuoted(text, i + 1, c);
      regexAllowed = false;
    } else if (c === "`" || (c === "}" && open.at(-1) === "${")) {
      if (c === "}") open.pop();
      end = templateText(i + 1);
    } else if (c === "/" && regexAllowed) {
      end = skipRegex(text, i + 1);
      while (end > 0 && /[a-z]/i.test(text[end] ?? "")) end++;
      regexAllowed = false;
    } else if (c === "\\" || c.charCodeAt(0) > 0x7e) {
      return undefined;
    } else {
      end = i + 1;
      if ("([{".includes(c)) open.push(c);
      else if (")]}".includes(c) && open.pop() !== "([{"[")]}".indexOf(c)]) return undefined;
      regexAllowed = !")]}".includes(c);
    }
    if (end < 0) return undefined;
    tokens.push(`${lineBreak ? "\n" : ""}${text.slice(i, end)}`);
    lineBreak = false;
    i = end;
  }
  return open.length === 0 ? tokens : undefined;
}

const WORD_OR_NUMBER = /[\w$]+/y;

/** W1-T12824: true when two TypeScript texts have the same code once comments and whitespace are dropped. A text the scan
 *  cannot read to its end is never equal, so a change to it stays material. */
export function tokensEqualWithoutComments(oldText: string, newText: string): boolean {
  const before = codeTokens(oldText);
  const after = codeTokens(newText);
  return before !== undefined && after !== undefined && before.length === after.length && before.every((token, i) => token === after[i]);
}

/** W1-T12824: the bindings of import statements as `specifier\0local\0imported`; a side-effect import binds the empty local.
 *  `undefined`: the text is not only import statements this reader knows. */
function importBindings(text: string): string[] | undefined {
  const tokens = codeTokens(text)?.map((token) => token.replace(/^\n/, ""));
  if (!tokens) return undefined;
  const isWord = (token: string | undefined) => token !== undefined && /^[A-Za-z_$][\w$]*$/.test(token);
  const isString = (token: string | undefined) => token !== undefined && /^["']/.test(token);
  const bindings: string[] = [];
  let k = 0;
  while (k < tokens.length) {
    if (tokens[k++] !== "import") return undefined;
    const bound: Array<[string, string]> = [];
    if (tokens[k] === "type" && (tokens[k + 1] === "{" || tokens[k + 1] === "*" || (isWord(tokens[k + 1]) && tokens[k + 1] !== "from"))) k++;
    if (!isString(tokens[k])) {
      if (tokens[k] !== "{" && tokens[k] !== "*") {
        if (!isWord(tokens[k])) return undefined;
        bound.push([tokens[k++], "default"]);
        if (tokens[k] === ",") k++;
      }
      if (tokens[k] === "*") {
        if (tokens[k + 1] !== "as" || !isWord(tokens[k + 2])) return undefined;
        bound.push([tokens[k + 2], "*"]);
        k += 3;
      } else if (tokens[k] === "{") {
        for (k++; tokens[k] !== "}"; ) {
          const words: string[] = [];
          for (; tokens[k] !== "," && tokens[k] !== "}"; k++) {
            if (isWord(tokens[k])) words.push(tokens[k]);
            else if (isString(tokens[k])) words.push(tokens[k].slice(1, -1));
            else return undefined;
          }
          if (words[0] === "type" && (words.length === 2 || words.length === 4)) words.shift();
          if (words.length === 1) bound.push([words[0], words[0]]);
          else if (words.length === 3 && words[1] === "as") bound.push([words[2], words[0]]);
          else return undefined;
          if (tokens[k] === ",") k++;
        }
        k++;
      }
      if (tokens[k++] !== "from") return undefined;
    }
    if (!isString(tokens[k])) return undefined;
    const specifier = tokens[k++].slice(1, -1);
    bindings.push(...(bound.length === 0 ? [`${specifier}\0\0`] : bound.map(([local, imported]) => `${specifier}\0${local}\0${imported}`)));
    if (tokens[k] === ";") k++;
  }
  return bindings;
}

interface ReviewPathScan { code: Array<[number, number]>; imports: Array<[number, number]>; used: Set<string>; bindings: string[] | undefined }

export function reviewPathSpans(source: string): { spans: Array<[number, number]> } | { unreadable: string } {
  const scan = scanReviewPath(source, RUN_TASK_FILE);
  return "unreadable" in scan ? scan : { spans: [...scan.code, ...scan.imports] };
}

function scanReviewPath(source: string, file: HunkJudgedFile): ReviewPathScan | { unreadable: string } {
  const units = topLevelUnits(source);
  if (!units) return { unreadable: "could not scan it to its end" };
  const unnamed = units.find((unit) => !unit.names);
  if (unnamed) return { unreadable: `could not name the top-level declaration at line ${unnamed.start}` };
  const byName = new Map<string, TopLevelUnit[]>();
  for (const unit of units) for (const name of unit.names!) byName.set(name, [...(byName.get(name) ?? []), unit]);
  const rootUnits = file.rootMayBeImported ? units : units.filter((unit) => !unit.imports);
  const declared = new Set(rootUnits.flatMap((unit) => unit.names!));
  const missing = file.roots.find((root) => !declared.has(root));
  if (missing) return { unreadable: `review path symbol ${missing} not found` };
  const reached = new Set<TopLevelUnit>();
  // W1-T14152: the walk passes through a tree-placement unit. Its own lines and the names it uses never count, but
  // the code it calls is still walked, so a helper such as makeTreeRunnable stays on the review path.
  const placement = new Set<string>(file.placement);
  const passed = new Set<TopLevelUnit>();
  const queue = file.roots.flatMap((root) => byName.get(root)!);
  for (let unit = queue.pop(); unit; unit = queue.pop()) {
    if (reached.has(unit) || passed.has(unit)) continue;
    (!unit.imports && unit.names!.some((name) => placement.has(name)) ? passed : reached).add(unit);
    if (!unit.imports) for (const ref of unit.refs) queue.push(...(byName.get(ref) ?? []));
  }
  // An import line counts if reached code uses a name it binds, or it binds none (the specifier).
  const used = new Set([...reached].flatMap((unit) => (unit.imports ? [] : [...unit.refs])));
  const lines = source.split("\n");
  const importLines = [...reached].filter((unit) => unit.imports).flatMap((unit) =>
    lines.slice(unit.start - 1, unit.end).flatMap((text, k): Array<[number, number]> => {
      const bound = text.replace(/(["'`]).*?\1/g, "").match(/[A-Za-z_$][\w$]*/g) ?? [];
      const names = bound.filter((word) => !["import", "type", "as", "from"].includes(word));
      return names.length === 0 || names.some((name) => used.has(name)) ? [[unit.start + k, unit.start + k]] : [];
    }));
  const bindings = units.filter((unit) => unit.imports).map((unit) => importBindings(lines.slice(unit.start - 1, unit.end).join("\n")));
  return {
    code: [...reached].filter((unit) => !unit.imports).map((unit): [number, number] => [unit.start, unit.end]),
    imports: importLines, used, bindings: bindings.some((bound) => bound === undefined) ? undefined : (bindings as string[][]).flat(),
  };
}

/** W1-T12824: an import change avoids the review path when every binding it adds or removes has a name that reached code on
 *  neither side uses. A side-effect import, or imports this reader cannot parse, never avoid it. */
function importChangeAvoidsReviewPath(before: ReviewPathScan, after: ReviewPathScan): boolean {
  if (!before.bindings || !after.bindings) return false;
  const [old, current] = [new Set(before.bindings), new Set(after.bindings)];
  const changed = [...old].filter((binding) => !current.has(binding)).concat([...current].filter((binding) => !old.has(binding)));
  return changed.every((binding) => {
    const local = binding.split("\0")[1];
    return local !== "" && !before.used.has(local) && !after.used.has(local);
  });
}

/** True when a hunk's old or new range meets a reached span of that version. STILL FAILS TOWARD
 *  REFUSING: an unreadable diff, blob or declaration, a missing root, a bad hunk header all say true. */
export function runTaskAdvanceTouchesReviewPath(
  git: GitRunner,
  codeSha: string,
  originMainSha: string,
): { touchesReviewPath: boolean; reason: string } {
  return runStepsSync(advanceTouchesReviewPathSteps(git, RUN_TASK_FILE, codeSha, originMainSha));
}

function* advanceTouchesReviewPathSteps(
  git: ReviewerGitRead,
  file: HunkJudgedFile,
  codeSha: string,
  originMainSha: string,
): Steps<{ touchesReviewPath: boolean; reason: string }> {
  let diff: string;
  const sides: Array<ReviewPathScan | { unreadable: string }> = [];
  try {
    diff = yield* step(() => git(["diff", "-U0", `${codeSha}..${originMainSha}`, "--", file.path]));
    for (const sha of [codeSha, originMainSha]) sides.push(scanReviewPath(yield* step(() => git(["show", `${sha}:${file.path}`])), file));
  } catch (error) {
    return { touchesReviewPath: true, reason: `could not read the ${file.path} advance: ${String(error)}` };
  }
  const blind = sides.find((side) => "unreadable" in side) as { unreadable: string } | undefined;
  if (blind) return { touchesReviewPath: true, reason: blind.unreadable };
  const [before, after] = sides as ReviewPathScan[];
  const importsMatter = !importChangeAvoidsReviewPath(before, after);
  const oldSpans = importsMatter ? [...before.code, ...before.imports] : before.code;
  const newSpans = importsMatter ? [...after.code, ...after.imports] : after.code;
  const headers = diff.split("\n").filter((line) => line.startsWith("@@"));
  if (headers.length === 0) return { touchesReviewPath: true, reason: `no ${file.path} hunks to classify` };
  const meets = (spans: Array<[number, number]>, start: number, count: number) =>
    count > 0 && spans.some(([from, to]) => start <= to && start + count - 1 >= from);
  for (const header of headers) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
    if (!hunk) return { touchesReviewPath: true, reason: `unparseable hunk header: ${header}` };
    const [oldStart, oldCount, newStart, newCount] = [hunk[1], hunk[2] ?? "1", hunk[3], hunk[4] ?? "1"].map(Number);
    if (meets(oldSpans, oldStart, oldCount) || meets(newSpans, newStart, newCount)) {
      return { touchesReviewPath: true, reason: `hunk ${header} meets the review path` };
    }
  }
  return { touchesReviewPath: false, reason: `${headers.length} ${file.path} hunk(s) avoid the review path` };
}

function* reviewAdvanceIsMaterialAtSteps(
  changedPaths: readonly string[] | undefined,
  git: ReviewerGitRead,
  codeSha: string,
  originMainSha: string,
): Steps<boolean> {
  if (!reviewAdvanceIsMaterial(changedPaths)) return false;
  const counted: string[] = [];
  for (const path of changedPaths!) {
    if (reviewAdvanceIsMaterial([path]) && !(yield* commentOnlyChangeSteps(git, path.trim(), codeSha, originMainSha))) counted.push(path);
  }
  if (counted.length === 0) return changedPaths!.length === 0; // an advance that names no path is unreadable, so material
  const judged = counted.map((path) => HUNK_JUDGED_FILES.find((file) => file.path === path.trim()));
  if (judged.includes(undefined)) return true;
  for (const file of judged) {
    if ((yield* advanceTouchesReviewPathSteps(git, file!, codeSha, originMainSha)).touchesReviewPath) return true;
  }
  return false;
}

/** W1-T12824: a .ts path whose blobs at both shas have equal code tokens. A blob that cannot be read is a code change. */
function* commentOnlyChangeSteps(git: ReviewerGitRead, path: string, codeSha: string, originMainSha: string): Steps<boolean> {
  if (!path.endsWith(".ts")) return false;
  try {
    const before = yield* step(() => git(["show", `${codeSha}:${path}`]));
    return tokensEqualWithoutComments(before, yield* step(() => git(["show", `${originMainSha}:${path}`])));
  } catch {
    return false; // deliberate, no throw: an unreadable blob keeps the path material, the safe answer
  }
}

export function checkReviewerCodeFreshness(
  repoDir: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  deps: ReviewerCodeFreshnessOptions = {},
): ReviewerCodeFreshness {
  const service = (deps.checkServiceFreshness ?? checkServiceFreshness)(repoDir, env);
  return nameVanishedCheckout(
    reviewerFreshnessFromService(service, env, () => checkGuardedReviewerCodeFreshness(repoDir, deps), (assessed) => {
      const git = reviewerGit(repoDir, deps);
      const resolveHeadSha = deps.resolveHeadSha ??
        (() => execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: "pipe" }));
      return withFetchSource(assessed, runStepsSync(assessedReviewerFreshnessSteps(assessed, resolveHeadSha, (...advance) => reviewerMainAdvance(git, ...advance))));
    }),
    repoDir, deps,
  );
}

/** W1-T7850: an unreadable read in a directory that is gone is a host gap (`cwd-missing`, as W1-T7822), not an
 *  unprovable source. Applies only to a reader that ran its OWN git there; an injected one (git, gitAsync, head
 *  resolver or a whole service-freshness reader) reads no directory. */
function nameVanishedCheckout(
  reading: ReviewerCodeFreshness,
  repoDir: string,
  deps: ReviewerCodeFreshnessOptions,
): ReviewerCodeFreshness {
  if (
    deps.git !== undefined || deps.gitAsync !== undefined || deps.resolveHeadSha !== undefined ||
    deps.checkServiceFreshness !== undefined || deps.checkServiceFreshnessAsync !== undefined
  ) return reading;
  if (reading.status !== "unreadable" || reading.hostGap !== undefined || existsSync(repoDir)) return reading;
  return { status: "unreadable", reason: `reviewer checkout no longer exists: ${repoDir}`, hostGap: "cwd-missing" };
}

/** W1-T16993: the checkout this module was loaded from, which reviewer-code reads name, never `repoRoot`. */
export function harnessCheckoutRoot(): string {
  return OWN_CHECKOUT;
}

/**
 * W1-T16993 — THE REVIEWER'S CODE IS THE HARNESS'S, NEVER THE PRODUCT'S. `repoRoot` honours `--repo-root` and the
 * cwd, so a process run against a product checkout (a product plan run reviewing its own PR) read that product's
 * HEAD against the product's origin/main: always "fresh", stamped the product commit as `[review code ...]`, and
 * could never refuse stale reviewer code. This reads the checkout this module was loaded from.
 */
export function checkHarnessReviewerCodeFreshnessAsync(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  deps: ReviewerCodeFreshnessOptions = {},
): Promise<ReviewerCodeFreshness> {
  return checkReviewerCodeFreshnessAsync(OWN_CHECKOUT, env, deps);
}

export async function checkReviewerCodeFreshnessAsync(
  repoDir: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  deps: ReviewerCodeFreshnessOptions = {},
): Promise<ReviewerCodeFreshness> {
  const loaded = deps.loadedCodeSha;
  if (loaded !== undefined && !isFullReviewerCodeSha(loaded)) {
    return { status: "unreadable", reason: "the sha of the reviewer code this process loaded is unreadable" };
  }
  const service = await (deps.checkServiceFreshnessAsync ?? checkServiceFreshnessAsync)(repoDir, env, {
    ...(deps.gitAsync ? { gitAsync: deps.gitAsync } : {}),
    ...(loaded === undefined ? {} : { loadedCodeSha: loaded }),
    recentFetchFallback: true,
  });
  return nameVanishedCheckout(
    await reviewerFreshnessFromService(service, env, () => checkGuardedReviewerCodeFreshnessAsync(repoDir, deps), async (assessed) => {
      // W1-T13335: the head read and the advance reads are awaited.
      const resolveHeadSha = loaded === undefined ? deps.resolveHeadSha ?? (() => asyncGit(repoDir)(["rev-parse", "HEAD"])) : () => loaded;
      return withFetchSource(assessed, await runStepsAsync(assessedReviewerFreshnessSteps(assessed, resolveHeadSha,
        (...advance) => reviewerMainAdvanceOffLoop(repoDir, deps, ...advance))));
    }),
    repoDir, deps,
  );
}

function reviewerFreshnessFromService<G extends ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>>(
  service: ServiceFreshness,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  guarded: () => G,
  assessed: (service: Extract<ServiceFreshness, { status: "assessed" }>) => G,
): ReviewerCodeFreshness | G {
  if (service.status === "degraded") return { status: "unreadable", reason: service.reason };
  if (service.status === "guarded" && isCiEnv(env)) {
    return { status: "unreadable", reason: "reviewer code freshness is guarded; no loaded-code provenance is available" };
  }
  if (service.status === "guarded") return guarded();
  return assessed(service);
}

function withFetchSource(service: Extract<ServiceFreshness, { status: "assessed" }>, reading: ReviewerCodeFreshness): ReviewerCodeFreshness {
  return service.source && reading.status !== "unreadable" ? { ...reading, source: service.source, refAgeMs: service.refAgeMs } : reading;
}

function* assessedReviewerFreshnessSteps(
  service: Extract<ServiceFreshness, { status: "assessed" }>,
  resolveHeadSha: () => string | Promise<string>,
  advance: ReviewerAdvanceRead,
): Steps<ReviewerCodeFreshness> {
  if (service.behind) {
    const { oldSha, newSha, changedPaths, diffUnreadable } = service.behind;
    return yield* step(() => advance(oldSha, newSha, changedPaths, diffUnreadable));
  }

  try {
    const codeSha = (yield* step(resolveHeadSha)).trim();
    if (codeSha.length === 0) return { status: "unreadable", reason: "could not resolve the reviewer code sha" };
    return { status: "fresh", codeSha, originMainSha: codeSha, advance: "none" };
  } catch (error) {
    return { status: "unreadable", reason: `could not resolve the reviewer code sha: ${String(error)}` };
  }
}
