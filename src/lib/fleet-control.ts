import { execFileSync } from "node:child_process";
import { execFileRouted } from "./spawn-helper.js";
import { closeSync, constants as fsConstants, existsSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { describeActorEvidence, gatherActorEvidence, readActorEvidence, type ActorEvidence, type ActorEvidenceProbe } from "./actor-evidence.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { appendLedger, repoScopedTaskKey } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { assertLiveWriteAllowed } from "./live-write-guard.js";

/**
 * Fleet controls (MASTER-PLAN §4A/§4B; W1-T11/W1-T12): STOP wins over PAUSE each
 * drain tick. PAUSE prevents new spawns while in-flight work completes through merge;
 * STOP is the hard-kill intent, logged separately, though the original single-task
 * drain observes both at the same spawn boundary. Resume clears both.
 * W3-T5 (§7/§9): quiet hours defaults OFF and independently defers daemon dispatch
 * via dispatch-governor.ts; drainage/in-flight work continue. Resume preserves it.
 * Flags under `<root>/state/` gate by existence, even when corrupt/unreadable:
 * fail closed, with no lock liveness/staleness semantics.
 */

export interface FleetControlInfo {
  actor_evidence?: ActorEvidence;
  reason?: string;
  requestedAt: string;
  pid: number;
  host: string;
  /** W1-T4429 design (i): PAUSE owner session supplements pid/host after the setter exits. */
  sessionId?: string;
  /** W1-T4429 design (i)/(ii): PAUSE expiry from --until or reason class; null means
   * indefinite (escalates, never lapses). See classifyPauseReason/evaluatePauseTier. */
  expiresAt?: string | null;
  indefinite?: boolean;
  /** W1-T7727: registry instance held by this root's PAUSE (pause-target.ts). */
  instance?: string;
}

export function stopFilePath(root: string): string {
  return join(root, "state", "STOP");
}

export function pauseFilePath(root: string): string {
  return join(root, "state", "PAUSE");
}

export function quietHoursFilePath(root: string): string {
  return join(root, "state", "QUIET_HOURS");
}

/** PAUSE-only metadata; omitted for STOP/quiet-hours to preserve their disk shape. */
interface PauseFlagExtra {
  actor_evidence: ActorEvidence;
  sessionId: string;
  expiresAt: string | null;
  indefinite: boolean;
  instance?: string;
}

function writeFlag(path: string, reason: string | undefined, extra?: PauseFlagExtra): FleetControlInfo {
  const info: FleetControlInfo = {
    reason,
    requestedAt: new Date().toISOString(),
    pid: process.pid,
    host: hostname(),
    ...(extra ? { sessionId: extra.sessionId, expiresAt: extra.expiresAt, indefinite: extra.indefinite, actor_evidence: extra.actor_evidence } : {}),
    ...(extra?.instance === undefined ? {} : { instance: extra.instance }),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(info, null, 2));
  return info;
}

/** Best-effort read; a missing/garbage file is `null` (the CALLER decides what that means). */
function readFlag(path: string): FleetControlInfo | null {
  try {
    const o = JSON.parse(readFileSync(path, "utf8"));
    return typeof o?.requestedAt === "string" ? (o as FleetControlInfo) : null;
  } catch {
    return null;
  }
}

function clearFlag(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false; // another actor cleared it concurrently — treat as already-clear
  }
}

/** `rmd stop [--reason <text>]` — write the STOP flag. */
export function requestStop(root: string, reason?: string): FleetControlInfo {
  return writeFlag(stopFilePath(root), reason);
}

// ── W1-T4429: OWNER, REASON AND EXPIRY (design (i)) ─────────────────────────────────────────────
//
// A PAUSE MUST NAME WHO SET IT, WHY, AND UNTIL WHEN. MEASURED 2026-09-24: a hold set at 02:42:32Z by
// pid 2770992 (gone within minutes) stood for four hours because nothing recorded an owner or an
// expiry — clearing it needed an operator to GUESS it was abandoned. Everything below computes the
// two facts `requestPause` (and the shared anchor `mintAnchor` mints alongside it) now records.

/** W1-T4429 design (i): reason classes select default TTLs. Incidents escalate sooner
 * than maintenance/releases; even the `other` floor catches the 2026-09-24 four-hour stall. */
export type PauseReasonClass = "incident" | "release" | "maintenance" | "other";

/** Class TTLs apply only without explicit --until, which always wins. */
export const PAUSE_DEFAULT_TTL_MS: Readonly<Record<PauseReasonClass, number>> = {
  incident: 60 * 60 * 1000,
  release: 4 * 60 * 60 * 1000,
  maintenance: 4 * 60 * 60 * 1000,
  other: 2 * 60 * 60 * 1000,
};

/** Keyword defaults only: unknown/missing reasons use `other` (shortest non-incident TTL).
 * Explicit --until overrides classification, preserving operator-specified holds. */
export function classifyPauseReason(reason: string | undefined): PauseReasonClass {
  const text = (reason ?? "").toLowerCase();
  if (/incident|outage|urgent|sev[\s-]?1|fire/.test(text)) return "incident";
  if (/release|deploy|rollout/.test(text)) return "release";
  if (/maintenance|migrat|upgrad/.test(text)) return "maintenance";
  return "other";
}

/** Resolve --until or class TTL; --indefinite gives null expiry and never lapses (design (ii)). */
export function resolvePauseExpiry(
  reason: string | undefined,
  until: string | undefined,
  now: Date,
): { expiresAt: string | null; indefinite: boolean } {
  if (until === "indefinite") return { expiresAt: null, indefinite: true };
  if (until) {
    const parsedMs = Date.parse(until);
    if (!Number.isNaN(parsedMs)) return { expiresAt: fixedClock(parsedMs).iso(), indefinite: false };
  }
  const ttlMs = PAUSE_DEFAULT_TTL_MS[classifyPauseReason(reason)];
  return { expiresAt: fixedClock(now.getTime() + ttlMs).iso(), indefinite: false };
}

/** W1-T4429 design (i): REMUDERO_SESSION_ID, else host-pid, supplements pid/host ownership. */
function resolvePauseOwnerSessionId(): string {
  const env = process.env.REMUDERO_SESSION_ID?.trim();
  return env ? env : `${hostname()}-${process.pid}`;
}

/** Explicit --until (ISO instant or "indefinite") and an injectable test clock. */
export interface RequestPauseOptions {
  actorProbe?: ActorEvidenceProbe;
  until?: string;
  now?: Date;
  /** W1-T7727 — the registry instance being paused, recorded in the flag. */
  instance?: string;
}

/**
 * Write the local PAUSE first, with owner/reason/expiry (W1-T4429 design (i)). Optional
 * deps also pushes that metadata in the shared anchor body. Local pause remains effective
 * when origin is unreachable; the shared push is best-effort. See requestFleetPause for CLI scope.
 */
export function requestPause(
  root: string,
  reason?: string,
  deps?: SharedPauseGitDeps,
  options?: RequestPauseOptions,
): FleetControlInfo {
  const now = options?.now ?? systemClock.date();
  const { expiresAt, indefinite } = resolvePauseExpiry(reason, options?.until, now);
  const sessionId = resolvePauseOwnerSessionId();
  const actor_evidence = gatherActorEvidence(options?.actorProbe);
  const info = writeFlag(pauseFilePath(root), reason, { sessionId, expiresAt, indefinite, instance: options?.instance, actor_evidence });
  if (deps) writeSharedPause(deps, { reason, expiresAt, indefinite, sessionId, actor_evidence });
  return info;
}

/** What {@link requestFleetPause} pushed: the same owner/reason/expiry a PAUSE flag records. */
export interface FleetPauseResult {
  actor_evidence: ActorEvidence;
  pushed: boolean;
  sessionId: string;
  expiresAt: string | null;
  indefinite: boolean;
}

/**
 * W1-T7727: explicit `rmd pause --fleet` pushes refs/rmd-pause/hold for every instance
 * sharing origin (core/site/console included), without a local flag. Default CLI pause
 * targets one instance via pause-target.ts. A failed fleet push held nothing: report failure.
 */
export function requestFleetPause(deps: SharedPauseGitDeps, reason?: string, options?: RequestPauseOptions): FleetPauseResult {
  const now = options?.now ?? systemClock.date();
  const { expiresAt, indefinite } = resolvePauseExpiry(reason, options?.until, now);
  const sessionId = resolvePauseOwnerSessionId();
  const actor_evidence = gatherActorEvidence(options?.actorProbe);
  return { pushed: writeSharedPause(deps, { reason, expiresAt, indefinite, sessionId, actor_evidence }), sessionId, expiresAt, indefinite, actor_evidence };
}

/** W1-T7727 — `rmd resume --fleet`: delete the fleet-wide hold, touching no instance's flags. */
export function resumeFleetWide(deps: SharedPauseGitDeps): boolean {
  return clearSharedPause(deps);
}

/** Gate predicate: existence alone, independent of whether the JSON parses (fail CLOSED). */
export function isStopped(root: string): boolean {
  return existsSync(stopFilePath(root));
}

/** Gate predicate: existence alone, independent of whether the JSON parses (fail CLOSED). */
export function isPaused(root: string): boolean {
  return existsSync(pauseFilePath(root));
}

/** Gate predicate: existence alone, independent of whether the JSON parses (fail CLOSED). */
export function isQuietHours(root: string): boolean {
  return existsSync(quietHoursFilePath(root));
}


/** Human-readable ledger/summary detail when STOPPED; `undefined` when not. */
export function stopDetail(root: string): string | undefined {
  if (!isStopped(root)) return undefined;
  return describeStopFlag(readFlag(stopFilePath(root)));
}

function describeStopFlag(info: FleetControlInfo | null): string {
  return info?.reason ? `STOP requested: ${info.reason}` : "STOP file present — run `rmd resume` to clear";
}

/** Human-readable ledger/summary detail when PAUSED; `undefined` when not. */
/** The detail {@link pauseDetail} renders for deploy/recycle-container.sh's own PAUSE (W1-T5127). */
const RECYCLE_PAUSE_DETAIL = "PAUSE requested: container recycle (deploy/recycle-container.sh)";

/** W1-T5804: whether an already-read PAUSE detail is the recycle's own. Exact match: an operator hold
 *  that merely mentions the script is still an operator hold. */
export function isRecyclePauseDetail(detail: string | undefined): boolean {
  const actorAt = detail?.lastIndexOf("; actor: ") ?? -1;
  return detail === RECYCLE_PAUSE_DETAIL || (actorAt >= 0 && detail?.slice(0, actorAt) === RECYCLE_PAUSE_DETAIL);
}

export function pauseActor(root: string): string | undefined {
  if (!isPaused(root)) return undefined;
  return describeActorEvidence(readFlag(pauseFilePath(root))?.actor_evidence);
}

export function pauseDetail(root: string): string | undefined {
  if (!isPaused(root)) return undefined;
  return describePauseFlag(readFlag(pauseFilePath(root)));
}

function describePauseFlag(info: FleetControlInfo | null): string {
  const detail = info?.reason ? `PAUSE requested: ${info.reason}` : "PAUSE file present — run `rmd resume` to clear";
  // Legacy recycle scripts write a machine-consumed sentinel; pauseActor and the board still expose its missing actor.
  if (detail === RECYCLE_PAUSE_DETAIL && info?.actor_evidence === undefined) return detail;
  return `${detail}; actor: ${describeActorEvidence(info?.actor_evidence)}`;
}

/** Capture the active hold, including changes to its request time or expiry. */
export function fleetAdmissionHold(root: string): { control: "STOP" | "PAUSE"; detail: string; revision: string } | undefined {
  const control = isStopped(root) ? "STOP" : isPaused(root) ? "PAUSE" : undefined;
  if (control === undefined) return undefined;
  const info = readFlag(control === "STOP" ? stopFilePath(root) : pauseFilePath(root));
  const detail = control === "STOP" ? describeStopFlag(info) : describePauseFlag(info);
  const revision = JSON.stringify([control, detail, info?.requestedAt, info?.expiresAt, info?.indefinite]);
  return { control, detail, revision };
}

/** W1-T12457: the reason, actor and expiry `rmd pause` prints for one held instance; `undefined` when not PAUSED. */
export function pauseHoldSummary(root: string): string | undefined {
  if (!isPaused(root)) return undefined;
  const info = readFlag(pauseFilePath(root));
  const expires = info?.indefinite || info?.expiresAt === null ? "never (indefinite)" : info?.expiresAt ?? "not recorded";
  return `reason: ${info?.reason || "not recorded"}; set by: ${pauseActor(root)}; expires: ${expires}`;
}

/** W3-T5: quiet-hours on/off writes/clears an independent preference; returns its new state. */
export function setQuietHours(root: string, enabled: boolean): boolean {
  if (enabled) {
    writeFlag(quietHoursFilePath(root), undefined);
    return true;
  }
  clearFlag(quietHoursFilePath(root));
  return false;
}


/** One-shot STOP: the observing drain clears it in drainCommand/daemonCommand finally,
 * so it cannot block a future drain. PAUSE persists until resume. Idempotent; clears only STOP. */
export function consumeStop(root: string): boolean {
  return clearFlag(stopFilePath(root));
}

export interface ResumeResult {
  clearedStop: boolean;
  clearedPause: boolean;
  /** Shared delete result only when deps was supplied; otherwise omitted, preserving legacy shape. */
  clearedSharedPause?: boolean;
}

/**
 * Idempotently clear one instance's STOP/PAUSE first, even offline. W1-T7727: CLI resume
 * supplies no deps; fleet resume uses resumeFleetWide. Explicit deps preserves W1-T1216's
 * best-effort shared delete after local clears. Quiet hours is untouched.
 */
export function resumeFleet(root: string, deps?: SharedPauseGitDeps): ResumeResult {
  const clearedStop = clearFlag(stopFilePath(root));
  const clearedPause = clearFlag(pauseFilePath(root));
  if (!deps) return { clearedStop, clearedPause };
  return { clearedStop, clearedPause, clearedSharedPause: clearSharedPause(deps) };
}

// ── SHARED CROSS-HOST PAUSE (W1-T1216) ────────────────────────────────────────
// Local state/ is gitignored and root differs across mini/Azure hosts; local PAUSE cannot travel.
// Design (i): shared control supplements offline local control. Local operator holds win first.
// Rationale (9)/(10): one fleet ref mirrors auto-triage.ts/task-id-reservation.ts namespaces,
// using ls-remote rather than clone/fetch. Concurrent pausers both want held; either push wins.
// Design (ii): measured absent=exit 0/no lines, held=exit 0/one line, unreachable=exit 128.
// Unreachable holds dispatch, just as reserveTaskIdRemote refuses to mint after a failed read.
// Design (iii): STOP stays local/one-shot (consumeStop); sharing it could outlive its drain.

/** Single fleet hold, outside heads/default clone/fetch namespaces (like refs/rmd-id/
 * and refs/rmd-triage/); invisible to reapBranchesCommand's ls-remote --heads sweep. */
export function sharedPauseRef(): string {
  return "refs/rmd-pause/hold";
}

/** Failed reads are unreachable, never absent; see W1-T1216 design (ii) above. */
export type SharedPauseRead = "absent" | "held" | "unreachable";

/** Shared I/O contract (like auto-triage.ts's TriageClaimReserver): run must return
 * nonzero for unreachable, never throw; throws are indistinguishable from programmer errors. */
/** W1-T4429 design (i): optional anchor-body metadata beside the legacy pid/host/time line.
 * Omitting info preserves the legacy one-line message. */
export interface SharedPauseMintInfo {
  actor_evidence?: ActorEvidence;
  reason?: string;
  sessionId?: string;
  /** null emits `expires: indefinite` (design (ii)); undefined emits no expires line. */
  expiresAt?: string | null;
  indefinite?: boolean;
}

export interface SharedPauseGitDeps {
  /** Runs a git argv against `origin`; returns its exit status and stdout, verbatim. */
  run(args: string[]): { status: number; stdout: string };
  /** Nonblocking read leaf. Production supplies this; synchronous fixtures retain their seam. */
  runAsync?(args: string[]): Promise<{ status: number; stdout: string }>;
  /** W1-T14707: reads the pause ref directly, bypassing the host verdict cache for a post-wait check. */
  runAsyncFresh?(args: string[]): Promise<{ status: number; stdout: string }>;
  /** Mint an orphan commit over the empty tree, like TriageClaimReserver.mintAnchor;
   * fakes may return a fixed string. W1-T4429: optional info goes in the commit body. */
  mintAnchor(info?: SharedPauseMintInfo): string;
}

/** PRIMARY CONTROL: shared-pause reads are bounded scheduler health probes. Credential,
 * DNS or transport stalls must return unreachable without freezing review lanes. Keep below
 * normal daemon poll cadence, allowing an ordinary Git round trip; tests may inject run. */
export const SHARED_PAUSE_GIT_TIMEOUT_MS = 10_000;

/** W1-T15526: one origin's last pause-ref read, shared by every process on the host. */
export interface SharedPauseReadCache {
  /** The last read's raw result while it is younger than {@link SHARED_PAUSE_REFRESH_MS}; else undefined. */
  read(): { status: number; stdout: string } | undefined;
  /** Record a read this process just made. Best effort: a failed write only means the next reader reads again. */
  write(result: { status: number; stdout: string }): void;
  /** Forget the verdict, so the next reader on the host reads the origin again (a push here just moved the ref). */
  drop(): void;
  /** W1-T15603: claim the host's one in-flight read. `holder` reads the origin and must `release`; `waiter` found a
   *  live claim and should {@link SharedPauseReadCache.awaitVerdictAsync} instead. A `sync` caller is never a waiter:
   *  a blocking wait would freeze its event loop (the daemon-loop sync-spawn census), so it reads the origin itself. */
  claim(mode?: "sync" | "async"): SharedPauseClaim;
  /** The verdict the in-flight holder writes, or undefined once its claim is gone without one or has passed
   *  {@link SHARED_PAUSE_GIT_TIMEOUT_MS}: the caller then reads the origin itself. */
  awaitVerdictAsync(): Promise<{ status: number; stdout: string } | undefined>;
}

export type SharedPauseClaim = { kind: "holder"; release: () => void } | { kind: "waiter" };

/** W1-T15603: how often a waiter looks for the in-flight holder's verdict. */
export const SHARED_PAUSE_WAIT_POLL_MS = 20;

/** Where shared verdicts live: {@link SHARED_PAUSE_CACHE_DIR_ENV} when set, else `rmd-shared-pause/` inside the
 *  checkout's git common dir, which every worktree of that checkout shares and only its owner can write (never the
 *  world-writable temp dir). Under the test runner there is no default, so a test's fake git never answers for a
 *  live daemon. */
export const SHARED_PAUSE_CACHE_DIR_ENV = "RMD_SHARED_PAUSE_CACHE_DIR";
export function sharedPauseCacheDir(env: NodeJS.ProcessEnv = process.env, gitCommonDir?: string): string | undefined {
  const named = env[SHARED_PAUSE_CACHE_DIR_ENV];
  if (named) return named;
  if (env.NODE_TEST_CONTEXT !== undefined || !gitCommonDir) return undefined;
  return join(gitCommonDir, "rmd-shared-pause");
}

/** A file's text, or the `EISDIR`/`ENOENT` code that names why there is none, or undefined for any other failure. */
function readOrCode(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    // deliberate: any other failure (EACCES, EIO) returns undefined, which every caller reads as
    // "no shared cache" and so falls back to a direct ls-remote -- the uncached, always-correct path.
    return code === "EISDIR" || code === "ENOENT" ? code : undefined;
  }
}

/** The git common dir of the checkout at `repoRoot` (a worktree's `.git` file points at it), or undefined. */
function gitCommonDirOf(repoRoot: string): string | undefined {
  // Read, never check-then-read: a directory answers EISDIR, and a main checkout's git dir has no commondir file.
  const dotGit = join(repoRoot, ".git");
  const pointer = readOrCode(dotGit);
  if (pointer === "EISDIR") return dotGit;
  const gitDir = pointer === undefined || pointer === "ENOENT" ? undefined : /^gitdir:\s*(.+)$/m.exec(pointer)?.[1]?.trim();
  if (!gitDir) return undefined; // not a readable checkout, so no shared home; every read stays direct
  const absolute = resolvePath(repoRoot, gitDir);
  const common = readOrCode(join(absolute, "commondir"));
  if (common === "ENOENT") return absolute;
  return common === undefined || common === "EISDIR" ? undefined : resolvePath(absolute, common.trim());
}

/** `remote.origin.url` from the common dir's config, or undefined (no readable origin url: every read stays direct). */
function originUrlOf(commonDir: string): string | undefined {
  const config = readOrCode(join(commonDir, "config"));
  if (config === undefined || config === "ENOENT" || config === "EISDIR") return undefined;
  const section = /^\[remote "origin"\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(config)?.[1] ?? "";
  return /^\s*url\s*=\s*(.+?)\s*$/m.exec(section)?.[1];
}

/**
 * W1-T15526: the host-shared verdict for `repoRoot`'s origin, keyed by the origin's url. OBSERVED 2026-12-01 on the
 * fleet host: 248 forks/s, the largest newborn source `git ls-remote origin refs/rmd-pause/hold` (each also forking
 * git remote-https and its https helper), from the core daemon, the four sibling daemons that read core's origin
 * from the same checkout (each refreshing every {@link SHARED_PAUSE_REFRESH_MS}), and the sweep's synchronous
 * fix-dispatch hold check in every run-child. A verdict younger than one refresh is the answer every process would
 * have read; an older, absent, foreign or unreadable one is read again. A failed read is shared like a clear one, so
 * an unreachable origin still holds every reader (fail closed), and nothing here ever answers without a real read.
 * No url (no origin, or git unreadable) or no directory leaves every read direct, exactly as before.
 */
export function sharedPauseReadCache(repoRoot: string, opts: { dir?: string; clock?: Clock; originUrl?: string; env?: NodeJS.ProcessEnv;
  sleepAsync?: (ms: number) => Promise<void> } = {}): SharedPauseReadCache | undefined {
  // Read from the checkout's files, never a git spawn: this runs on the daemon loop (W1-T9660's sync-spawn census).
  const commonDir = opts.dir !== undefined && opts.originUrl !== undefined ? undefined : gitCommonDirOf(repoRoot);
  const env = opts.env ?? process.env;
  const dir = opts.dir ?? sharedPauseCacheDir(env, commonDir);
  if (dir === undefined) return undefined;
  const url = opts.originUrl ?? (commonDir === undefined ? undefined : originUrlOf(commonDir));
  if (!url) return undefined;
  const clock = opts.clock ?? systemClock;
  const now = (): number => clock.now();
  const path = join(dir, `${createHash("sha256").update(url).digest("hex").slice(0, 24)}.json`);
  const uid = process.getuid?.();
  const marker = `${path}.inflight`;
  const sleepAsync = opts.sleepAsync ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  /** When the in-flight claim was made; "none" with no marker, "malformed" for this user's unreadable one, "foreign"
   *  for a marker this process must not judge or touch (another user's, or not a regular file). */
  const claimedAt = (): number | "none" | "malformed" | "foreign" => {
    let fd: number;
    try {
      fd = openSync(marker, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (error) {
      // deliberate: ENOENT is no claim; any other open failure (a link, EACCES) is a marker this process cannot judge.
      return (error as { code?: unknown }).code === "ENOENT" ? "none" : "foreign";
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || (uid !== undefined && st.uid !== uid)) return "foreign";
      const claim = JSON.parse(readFileSync(fd, "utf8")) as { claimedAtMs?: unknown };
      return typeof claim.claimedAtMs === "number" ? claim.claimedAtMs : "malformed";
    } catch {
      return "malformed"; // deliberate: a marker of ours with no readable claim time is abandoned, so it is replaced
    } finally {
      closeSync(fd);
    }
  };
  /** A claim another process may still be serving: younger than the git timeout that bounds its read. */
  const live = (at: number | "none" | "malformed" | "foreign"): boolean => typeof at === "number" && now() - at < SHARED_PAUSE_GIT_TIMEOUT_MS;
  let ownClaimMs: number | undefined;
  const create = (): "created" | "exists" | "unavailable" => {
    // Publish the claim whole: write a private temp file, then hard-link it into place, which fails with EEXIST
    // atomically. A reader therefore never sees a marker without its claim time (flake-screen, 1 in about 150 runs).
    const claimMs = now();
    const temp = `${marker}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify({ claimedAtMs: claimMs, pid: process.pid }), { flag: "wx", mode: 0o600 });
      linkSync(temp, marker);
    } catch (error) {
      // deliberate: EEXIST is another holder; any other failure leaves this reader to read the origin unclaimed.
      return (error as { code?: unknown }).code === "EEXIST" ? "exists" : "unavailable";
    } finally {
      try { unlinkSync(temp); } catch { /* deliberate: the temp file was never written */ }
    }
    ownClaimMs = claimMs;
    return "created";
  };

  const remove = (): void => {
    try { unlinkSync(marker); } catch { /* deliberate: a marker already gone has nothing left to remove */ }
  };
  /** Remove this process's own claim only: a successor that replaced it after the git timeout keeps its marker. */
  const release = (): void => {
    if (ownClaimMs !== undefined && claimedAt() === ownClaimMs) remove();
    ownClaimMs = undefined;
  };
  const holder: SharedPauseClaim = { kind: "holder", release };
  const unclaimed: SharedPauseClaim = { kind: "holder", release: () => undefined };
  const waitStep = (since: number): { status: number; stdout: string } | "wait" | undefined => {
    const verdict = cache.read();
    if (verdict) return verdict;
    return live(claimedAt()) && now() - since < SHARED_PAUSE_GIT_TIMEOUT_MS ? "wait" : undefined;
  };
  const cache: SharedPauseReadCache = {
    read() {
      try {
        // One descriptor for the check and the read, never following a link, so the file judged is the file read.
        const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        let text: string;
        try {
          const st = fstatSync(fd);
          // Only a regular file this user wrote: another user's file could claim the hold is clear.
          if (!st.isFile() || (uid !== undefined && st.uid !== uid)) return undefined;
          text = readFileSync(fd, "utf8");
        } finally {
          closeSync(fd);
        }
        const v = JSON.parse(text) as { url?: unknown; readAtMs?: unknown; status?: unknown; stdout?: unknown };
        if (v.url !== url || typeof v.readAtMs !== "number" || typeof v.status !== "number" || typeof v.stdout !== "string") return undefined;
        const age = now() - v.readAtMs;
        return age >= 0 && age < SHARED_PAUSE_REFRESH_MS ? { status: v.status, stdout: v.stdout } : undefined;
      } catch {
        return undefined; // deliberate: an absent or unreadable verdict is a miss; the caller reads the origin
      }
    },
    write(result) {
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(temp, JSON.stringify({ url, readAtMs: now(), status: result.status, stdout: result.stdout }), { flag: "wx", mode: 0o600 });
        renameSync(temp, path);
      } catch {
        try { unlinkSync(temp); } catch { /* deliberate: nothing was written */ }
      }
    },
    drop() {
      try { unlinkSync(path); } catch { /* deliberate: no verdict to forget */ }
    },
    claim(mode = "async") {
      const first = create();
      if (first !== "exists") return first === "created" ? holder : unclaimed;
      const at = claimedAt();
      if (live(at)) return mode === "sync" ? unclaimed : { kind: "waiter" };
      // Never judge or remove a marker this user did not write: read the origin unclaimed, exactly as before W1-T15603.
      if (at === "foreign") return unclaimed;
      // An abandoned claim (its holder outlived the git timeout, or died mid-write): replace it. Racers get one winner.
      remove();
      const second = create();
      return second === "exists" ? { kind: "waiter" } : second === "created" ? holder : unclaimed;
    },
    async awaitVerdictAsync() {
      const since = now();
      for (;;) {
        const step = waitStep(since);
        if (step !== "wait") return step;
        await sleepAsync(SHARED_PAUSE_WAIT_POLL_MS);
      }
    },
  };
  return cache;
}

/** One POST of the pause read, answered as status, content type and body. */
export type SharedPausePost = (url: string, body: string) => Promise<{ status: number; type: string | null; body: string }>;

/** PRIMARY CONTROL: a pause read over the open connection gives up after this and git reads instead, inside git's own bound. */
const SHARED_PAUSE_POST_TIMEOUT_MS = 3_000;
/** After a read over the connection failed, git answers for this long before the connection is tried again. */
export const SHARED_PAUSE_POST_RETRY_MS = 60_000;

const UPLOAD_PACK_RESULT = "application/x-git-upload-pack-result";
export const postSharedPause: SharedPausePost = async (url, body) => {
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/x-git-upload-pack-request", accept: UPLOAD_PACK_RESULT, "git-protocol": "version=2" },
    body,
    signal: AbortSignal.timeout(SHARED_PAUSE_POST_TIMEOUT_MS),
  });
  return { status: response.status, type: response.headers.get("content-type"), body: await response.text() };
};

const pktLine = (text: string): string => (text.length + 4).toString(16).padStart(4, "0") + text;

/** Git's own protocol v2 `ls-refs`, asking for the pause ref alone (gitprotocol-v2, "ls-refs"). */
const sharedPauseLsRefs = (): string => `${pktLine("command=ls-refs\n")}${pktLine("object-format=sha1")}0001${pktLine(`ref-prefix ${sharedPauseRef()}\n`)}0000`;

/** An `ls-refs` answer as `git ls-remote` prints it; undefined unless every line is a ref and the answer is complete. */
function lsRemoteOf(answer: string): string | undefined {
  let out = "";
  for (let at = 0; ;) {
    const size = /^[0-9a-f]{4}$/.test(answer.slice(at, at + 4)) ? Number.parseInt(answer.slice(at, at + 4), 16) : -1;
    if (size === 0) return at + 4 === answer.length ? out : undefined;
    if (size <= 4 || at + size > answer.length) return undefined;
    const line = /^([0-9a-f]{40}) (refs\/\S+)\n$/.exec(answer.slice(at + 4, at + size));
    if (!line) return undefined;
    // A prefix also matches longer names, which `git ls-remote` with the whole name does not.
    if (line[2] === sharedPauseRef()) out += `${line[1]}\t${line[2]}\n`;
    at += size;
  }
}

/**
 * W1-T18466: the pause read without a process. `git ls-remote` starts three for each read, and every daemon reads
 * about every two seconds: 441 reads in 180 s on 2026-12-23. This asks the same address the same question over a
 * connection that stays open. Only a complete, well-formed answer counts. Anything else is undefined and git reads
 * instead, so an unreachable origin still answers `unreachable` and holds.
 */
function sharedPauseReadOver(post: SharedPausePost, repoRoot: string): () => Promise<{ status: number; stdout: string } | undefined> {
  let endpoint: string | null | undefined;
  let retryAt = 0;
  return async () => {
    if (endpoint === undefined) {
      const commonDir = gitCommonDirOf(repoRoot);
      const url = commonDir === undefined ? undefined : originUrlOf(commonDir);
      endpoint = url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(url) ? `${url}/git-upload-pack` : null;
    }
    if (endpoint === null || systemClock.now() < retryAt) return undefined;
    try {
      const answer = await post(endpoint, sharedPauseLsRefs());
      const stdout = answer.status === 200 && answer.type === UPLOAD_PACK_RESULT ? lsRemoteOf(answer.body) : undefined;
      if (stdout !== undefined) return { status: 0, stdout };
    } catch {
      // deliberate: a failed read is no verdict; git makes this one, and its failure is the one that holds.
    }
    retryAt = systemClock.now() + SHARED_PAUSE_POST_RETRY_MS;
    return undefined;
  };
}

/** Live git scoped to repoRoot. Reuse gitTriageClaimReserver's empty-tree hash-object /
 * orphan commit-tree recipe so operators can inspect a stuck hold with familiar git show. */
export function realSharedPauseGitDeps(repoRoot: string, cache: SharedPauseReadCache | undefined = sharedPauseReadCache(repoRoot),
  /** Under the test runner there is no default, so no test asks the live origin. */
  post: SharedPausePost | undefined = process.env.NODE_TEST_CONTEXT === undefined ? postSharedPause : undefined): SharedPauseGitDeps {
  const argv = (args: string[]): string[] => ["-C", repoRoot, ...args];
  const isPauseRead = (args: string[]): boolean => args.length === 3 && args[0] === "ls-remote" && args[1] === "origin" && args[2] === sharedPauseRef();
  const direct = (args: string[]): { status: number; stdout: string } => {
    // `repoRoot` follows the cwd, so a test driving `rmd pause`/`resume` from a fleet worktree
    // targets the LIVE origin; 2026-09-24 a worker's test run held every daemon for 32 minutes.
    if (args[0] === "push") assertLiveWriteAllowed("git-push", `${args.at(-1)} on ${repoRoot}'s origin`);
    try {
      const stdout = execFileSync("git", argv(args), {
        encoding: "utf8",
        timeout: SHARED_PAUSE_GIT_TIMEOUT_MS,
        killSignal: "SIGTERM",
      });
      return { status: 0, stdout };
    } catch (e) {
      // `execFileSync` reports a timeout with `status: null` and `code: "ETIMEDOUT"`; preserve
      // the existing non-zero outcome contract rather than letting a timed read throw through the
      // daemon tick.  `checkSharedPause` will hold dispatch fail-closed, but the loop remains alive.
      const status = typeof (e as { status?: number })?.status === "number" ? (e as { status: number }).status : 1;
      return { status, stdout: "" };
    }
  };
  // W1-T15526: the pause-ref read goes through the host-shared verdict, so every process on the host reading this
  // origin within one refresh shares one ls-remote. Every other git argv runs as before.
  const run = (args: string[]): { status: number; stdout: string } => {
    if (cache && args[0] === "push") {
      // A pause or resume just moved the ref: no reader on the host may answer from the verdict before it.
      try { return direct(args); } finally { cache.drop(); }
    }
    if (!cache || !isPauseRead(args)) return direct(args);
    const fresh = cache.read();
    if (fresh) return fresh;
    // W1-T15603: claim the one in-flight read so async readers can wait on it; this sync reader never waits.
    const claim = cache.claim("sync");
    try {
      // A holder that released between this reader's miss and its claim left a fresh verdict: take it, read nothing.
      const landed = claim.kind === "holder" ? cache.read() : undefined;
      if (landed) return landed;
      const read = direct(args);
      cache.write(read);
      return read;
    } finally {
      if (claim.kind === "holder") claim.release();
    }
  };
  const directAsync = (args: string[]): Promise<{ status: number; stdout: string }> => new Promise((resolve) => {
    if (args[0] === "push") assertLiveWriteAllowed("git-push", `${args.at(-1)} on ${repoRoot}'s origin`);
    execFileRouted("git", argv(args), {
      encoding: "utf8",
      timeout: SHARED_PAUSE_GIT_TIMEOUT_MS,
      killSignal: "SIGTERM",
    }).then(
      ({ stdout }) => resolve({ status: 0, stdout }),
      // Exit failures, timeouts and spawn failures all mean the read was unreachable.
      (error: { code?: unknown }) => resolve({ status: typeof error.code === "number" ? error.code : 1, stdout: "" }),
    );
  });
  const overConnection = post && sharedPauseReadOver(post, repoRoot);
  const readAsync = async (args: string[]): Promise<{ status: number; stdout: string }> =>
    (isPauseRead(args) ? await overConnection?.() : undefined) ?? directAsync(args);
  return {
    run,
    // W1-T14707: this intentionally bypasses both verdict and in-flight host caches. A post-wait
    // control check must observe a PAUSE that another host published during the wait.
    runAsyncFresh: async (args) => {
      if (!cache || !isPauseRead(args)) return readAsync(args);
      cache.drop();
      const read = await readAsync(args);
      cache.write(read);
      return read;
    },
    runAsync: async (args) => {
      if (!cache || !isPauseRead(args)) return readAsync(args);
      const fresh = cache.read();
      if (fresh) return fresh;
      // W1-T15603: one in-flight read per host; an async reader behind it takes its verdict instead of starting another.
      const claim = cache.claim("async");
      if (claim.kind === "waiter") {
        const shared = await cache.awaitVerdictAsync();
        if (shared) return shared;
      }
      try {
        const landed = claim.kind === "holder" ? cache.read() : undefined;
        if (landed) return landed;
        const read = await readAsync(args);
        cache.write(read);
        return read;
      } finally {
        if (claim.kind === "holder") claim.release();
      }
    },
    mintAnchor(info?: SharedPauseMintInfo) {
      const tree = run(["hash-object", "-t", "tree", "/dev/null"]).stdout.trim();
      // The FIRST line is the exact legacy shape (`ANCHOR_MESSAGE_RE` below still matches it
      // unmodified); every field `info` supplies (design (i): owner/reason/expiry, "in the ref's
      // commit body") is one MORE line, so an anchor minted with no `info` at all — every fixture
      // that predates W1-T4429 — mints the identical one-line message it always did.
      const lines = [`rmd-pause hold ${process.pid}@${hostname()} ${new Date().toISOString()}`];
      if (info?.sessionId) lines.push(`session: ${info.sessionId}`);
      if (info?.reason) lines.push(`reason: ${info.reason}`);
      if (info?.indefinite) lines.push(`expires: indefinite`);
      else if (info?.expiresAt) lines.push(`expires: ${info.expiresAt}`);
      if (info?.actor_evidence) lines.push(`actor: ${JSON.stringify(info.actor_evidence)}`);
      return run(["commit-tree", tree, "-m", lines.join("\n")]).stdout.trim();
    },
  };
}

/** ls-remote status plus sha, retained for checkSharedPause's setter attribution. */
interface SharedPauseLsRemote {
  status: number;
  /** The ref's current sha, when the read succeeded and the ref exists. */
  sha?: string;
}

function lsRemoteSharedPause(deps: SharedPauseGitDeps): SharedPauseLsRemote {
  return parseSharedPauseLsRemote(deps.run(["ls-remote", "origin", sharedPauseRef()]));
}

function parseSharedPauseLsRemote(res: { status: number; stdout: string }): SharedPauseLsRemote {
  if (res.status !== 0) return { status: res.status };
  const line = res.stdout.trim().split("\n")[0] ?? "";
  const sha = line.split("\t")[0]?.trim();
  return { status: 0, sha: sha || undefined };
}

/** Classify ls-remote per rationale (10); pure given deps, which owns network I/O. */
export function readSharedPause(deps: SharedPauseGitDeps): SharedPauseRead {
  const res = lsRemoteSharedPause(deps);
  if (res.status !== 0) return "unreachable";
  return res.sha ? "held" : "absent";
}

/** Raw anchor message fields; W1-T4429 metadata is optional for legacy/no-info anchors.
 * Parsing only splits committed text; it does not reinterpret the writer's values. */
export interface SharedPauseAnchorInfo {
  actor_evidence?: ActorEvidence;
  pid: string;
  host: string;
  timestamp: string;
  sessionId?: string;
  reason?: string;
  /** null for `expires: indefinite`; undefined for a legacy/omitted expires line. */
  expiresAt?: string | null;
  indefinite?: boolean;
}

/** Exact mintAnchor message; ^/m skips cat-file -p's tree/author/committer headers. */
const ANCHOR_MESSAGE_RE = /^rmd-pause hold (\S+)@(\S+) (\S+)\s*$/m;
// Exported (never only module-private) so a test can drive each one's own unhealthy arm directly —
// a hold minted before W1-T4429 (or by anything that never wrote these lines) is the ordinary case
// these three must correctly read as ABSENT, not just match the happy path.
export const ANCHOR_SESSION_RE = /^session: (.+)$/m;
export const ANCHOR_REASON_RE = /^reason: (.+)$/m;
export const ANCHOR_EXPIRES_RE = /^expires: (.+)$/m;

/**
 * Recover anchor metadata; return null for unreachable/missing/GC'd objects or malformed
 * messages. checkSharedPause still holds on null. W1-T4429 session/reason/expiry lines
 * parse independently: legacy anchors retain pid/host/time with optional fields absent.
 */
export function readSharedPauseAnchor(sha: string, deps: SharedPauseGitDeps): SharedPauseAnchorInfo | null {
  const res = deps.run(["cat-file", "-p", sha]);
  if (res.status !== 0) return null;
  return parseSharedPauseAnchor(res.stdout);
}

function parseSharedPauseAnchor(stdout: string): SharedPauseAnchorInfo | null {
  const m = ANCHOR_MESSAGE_RE.exec(stdout);
  if (!m) return null;
  const info: SharedPauseAnchorInfo = { pid: m[1]!, host: m[2]!, timestamp: m[3]! };
  const session = ANCHOR_SESSION_RE.exec(stdout);
  if (session) info.sessionId = session[1]!.trim();
  const reason = ANCHOR_REASON_RE.exec(stdout);
  if (reason) info.reason = reason[1]!.trim();
  const expires = ANCHOR_EXPIRES_RE.exec(stdout);
  if (expires) {
    const raw = expires[1]!.trim();
    if (raw === "indefinite") {
      info.indefinite = true;
      info.expiresAt = null;
    } else {
      info.expiresAt = raw;
    }
  }
  const actorLine = /^actor: (.+)$/m.exec(stdout);
  if (actorLine) {
    try {
      const actor = readActorEvidence(JSON.parse(actorLine[1]!));
      if (actor) info.actor_evidence = actor;
    } catch (err) {
      // Malformed actor metadata leaves the safety hold intact and its actor explicitly unrecorded.
      void err;
    }
  }
  return info;
}

/** Push sharedPauseRef; concurrent pausers both want held, so no create-if-absent needed.
 * Returns push success. requestPause treats failure as best-effort; requestFleetPause reports it.
 * W1-T4429: pass optional info through to mintAnchor. */
export function writeSharedPause(deps: SharedPauseGitDeps, info?: SharedPauseMintInfo): boolean {
  const anchor = deps.mintAnchor(info);
  // An empty source in <source>:<ref> is Git's delete syntax, not a pause.
  if (anchor.trim() === "") return false;
  return deps.run(["push", "origin", `${anchor}:${sharedPauseRef()}`]).status === 0;
}

/** Return shared-delete success. resumeFleet's local clears already ran (design (iv));
 * a failed best-effort delete cannot undo them. */
export function clearSharedPause(deps: SharedPauseGitDeps): boolean {
  return deps.run(["push", "origin", `:${sharedPauseRef()}`]).status === 0;
}

/** W1-T3622: cache attribution (including null) per deps/sha. Production realDeps memoizes
 * one ComposedRealGraph via ??= for its lifetime; WeakMap isolates unrelated fixtures even
 * with identical fake shas. Retry only on a changed sha, never on elapsed time. */
const sharedPauseAnchorMemos = new WeakMap<SharedPauseGitDeps, Map<string, SharedPauseAnchorInfo | null>>();

/** Resolve once per immutable anchor sha; only a fresh hold warrants a new read. */
function sharedPauseAnchorMemo(deps: SharedPauseGitDeps): Map<string, SharedPauseAnchorInfo | null> {
  let memo = sharedPauseAnchorMemos.get(deps);
  if (!memo) {
    memo = new Map();
    sharedPauseAnchorMemos.set(deps, memo);
  }
  return memo;
}

function resolveSharedPauseAnchor(sha: string, deps: SharedPauseGitDeps): SharedPauseAnchorInfo | null {
  const memo = sharedPauseAnchorMemo(deps);
  if (memo.has(sha)) return memo.get(sha)!;
  const info = readSharedPauseAnchor(sha, deps);
  memo.set(sha, info);
  return info;
}

/** Refresh cadence independent of daemon poll cadence; slow reads never overlap. */
export const SHARED_PAUSE_REFRESH_MS = 1_000;

interface SharedPauseRefresh {
  detail: string | undefined;
  nextReadAt: number;
  inFlight: boolean;
  pending?: Promise<void>;
  timer?: NodeJS.Timeout;
  stopped?: boolean;
}

const sharedPauseRefreshes = new WeakMap<SharedPauseGitDeps, SharedPauseRefresh>();

async function refreshSharedPause(deps: SharedPauseGitDeps, state: SharedPauseRefresh, fresh = false): Promise<void> {
  try {
    const runAsync = fresh ? (deps.runAsyncFresh ?? deps.runAsync)! : deps.runAsync!;
    const ls = parseSharedPauseLsRemote(await runAsync(["ls-remote", "origin", sharedPauseRef()]));
    let anchor: SharedPauseAnchorInfo | null = null;
    if (ls.status === 0 && ls.sha) {
      const memo = sharedPauseAnchorMemo(deps);
      if (!memo.has(ls.sha)) {
        try {
          const res = await deps.runAsync!(["cat-file", "-p", ls.sha]);
          memo.set(ls.sha, res.status === 0 ? parseSharedPauseAnchor(res.stdout) : null);
        } catch (error) {
          // An anchor read failure loses attribution, never the known held verdict.
          memo.set(ls.sha, null);
        }
      }
      anchor = memo.get(ls.sha)!;
    }
    state.detail = sharedPauseReadDetail(ls, anchor);
  } catch (error) {
    // A rejected read has no verdict either: hold exactly as for a nonzero git exit.
    state.detail = sharedPauseReadDetail({ status: 1 }, null);
  } finally {
    state.inFlight = false;
    if (!state.stopped) {
      state.timer = setTimeout(() => beginSharedPauseRefresh(deps, state),
        Math.max(0, state.nextReadAt - systemClock.now()));
      state.timer.unref();
    }
  }
}

function beginSharedPauseRefresh(deps: SharedPauseGitDeps, state: SharedPauseRefresh, fresh = false): void {
  clearTimeout(state.timer);
  state.inFlight = true;
  state.nextReadAt = systemClock.now() + SHARED_PAUSE_REFRESH_MS;
  state.pending = refreshSharedPause(deps, state, fresh);
}

/** Await the first verdict at command startup without blocking other event-loop work. */
export async function prepareSharedPause(root: string, deps: SharedPauseGitDeps): Promise<void> {
  checkSharedPause(root, deps);
  await sharedPauseRefreshes.get(deps)?.pending;
}

/** Stop refreshes at command exit, including a read that completes after shutdown. */
export function disposeSharedPauseRefresh(deps: SharedPauseGitDeps): void {
  const state = sharedPauseRefreshes.get(deps);
  if (!state) return;
  state.stopped = true;
  clearTimeout(state.timer);
  sharedPauseRefreshes.delete(deps);
}

/**
 * Daemon/drain supplier: local operator holds win immediately; a recycle hold still consults
 * the shared ref. Production answers from its last completed asynchronous read, refreshing
 * every {@link SHARED_PAUSE_REFRESH_MS}. Startup awaits {@link prepareSharedPause}; a caller
 * with no completed verdict holds until a read proves absence. Synchronous fixtures retain
 * their original seam. Held and unreachable verdicts hold dispatch; unreadable anchors hold
 * as UNATTRIBUTABLE. Attribution is memoized per sha, and elapsed time never clears a hold.
 */
export function checkSharedPause(root: string, deps: SharedPauseGitDeps): string | undefined {
  const local = pauseDetail(root);
  // W1-T5804: a recycle's own PAUSE lets the daemon arm and merge, so it must never mask an operator's
  // shared hold. A held (or unreachable) shared read wins over the recycle flag.
  if (local && !isRecyclePauseDetail(local)) return local;
  if (deps.runAsync) {
    let state = sharedPauseRefreshes.get(deps);
    if (!state) {
      // No completed read is not evidence of absence: first-read dispatch stays held.
      state = { detail: sharedPauseReadDetail({ status: 1 }, null), nextReadAt: 0, inFlight: false };
      sharedPauseRefreshes.set(deps, state);
    }
    const now = systemClock.now();
    if (!state.inFlight && now >= state.nextReadAt) {
      beginSharedPauseRefresh(deps, state);
    }
    return state.detail ?? local;
  }
  const ls = lsRemoteSharedPause(deps);
  return sharedPauseReadDetail(ls, ls.sha ? resolveSharedPauseAnchor(ls.sha, deps) : null) ?? local;
}

/**
 * W1-T14707: {@link checkSharedPause} answered from a shared read that began after this call, for a caller that has
 * waited and must not act on a verdict older than its wait. A read already in flight began before the call, so it is
 * awaited and one more is made. Local holds answer at once; a synchronous seam reads the origin directly as before.
 */
export async function checkSharedPauseFresh(root: string, deps: SharedPauseGitDeps): Promise<string | undefined> {
  const local = pauseDetail(root);
  if ((local && !isRecyclePauseDetail(local)) || !deps.runAsync) return checkSharedPause(root, deps);
  let state = sharedPauseRefreshes.get(deps);
  if (state === undefined) {
    state = { detail: sharedPauseReadDetail({ status: 1 }, null), nextReadAt: 0, inFlight: false };
    sharedPauseRefreshes.set(deps, state);
  }
  if (state.inFlight) await state.pending;
  // Always start a new observation after the call. The cached runAsync path can return a clear verdict
  // written before a remote PAUSE landed, even though this check itself began after the wait.
  beginSharedPauseRefresh(deps, state, true);
  await state.pending;
  return checkSharedPause(root, deps);
}

function sharedPauseReadDetail(ls: SharedPauseLsRemote, anchor: SharedPauseAnchorInfo | null): string | undefined {
  if (ls.status === 0 && ls.sha) {
    if (anchor) {
      // W1-T4429: reason/expiry ride along when the anchor carries them (design (i)) — a bare
      // "set by pid ..." told an operator WHO but never WHY or UNTIL WHEN.
      const reasonPart = anchor.reason ? ` — reason: ${anchor.reason}` : "";
      const untilPart = anchor.indefinite
        ? " — INDEFINITE (escalates, never lapses)"
        : anchor.expiresAt
          ? ` — until ${anchor.expiresAt}`
          : "";
      return (
        `PAUSE held on ${sharedPauseRef()} — set by pid ${anchor.pid}@${anchor.host} at ` +
        `${anchor.timestamp}${reasonPart}${untilPart}; actor: ${describeActorEvidence(anchor.actor_evidence)} — run \`rmd resume --fleet\` to clear`
      );
    }
    return (
      `PAUSE held on ${sharedPauseRef()} — UNATTRIBUTABLE (anchor ${ls.sha} unreadable, setter ` +
      "cannot be recovered) — run `rmd resume --fleet` to clear"
    );
  }
  if (ls.status !== 0) {
    return (
      `cannot reach origin to read ${sharedPauseRef()} — holding rather than dispatching ` +
      `optimistically (an unreachable remote is never read as clear)`
    );
  }
  return undefined;
}

// ── W1-T4429: TIERED, SELF-HEALING ESCALATION (design (ii)) ────────────────────────────────────
//
// NEVER ONE HARD CUTOFF. A pause whose setter is gone must not silently stand forever (the
// MEASURED four-hour stall this task exists to close), but it must also never vanish out from
// under a genuinely deliberate, still-live hold. Three tiers, evaluated fresh every time (no
// internal state — a caller ledgers a TRANSITION, this function only classifies "as of now"):
//   - `orphaned`    — the setter's own process is confirmed dead.
//   - `needs_human` — the hold has stood past HALF its own remaining window; a human is paged,
//                     the hold is NOT yet touched.
//   - `lapsed`      — the hold has run out its full window; THIS is the one tier a caller may act
//                     on by clearing the hold (see daemon.ts's `stepPauseHoldGovernor`).
// An `indefinite` hold (design (ii): "--indefinite only escalates, never lapses") has no expiry to
// measure `needs_human`/`lapsed` against, so it can only ever read `orphaned` or `held`.

export type PauseTier = "held" | "orphaned" | "needs_human" | "lapsed";

/** Pure input for one hold at one instant; supports fabricated timelines without I/O. */
export interface PauseTierInput {
  /** SharedPauseAnchorInfo.timestamp or local requestedAt. */
  setAt: string;
  /** `null` for an indefinite hold; see {@link SharedPauseMintInfo.expiresAt}. */
  expiresAt: string | null;
  indefinite: boolean;
  /** Unknown liveness (e.g. another host) is never evidence of a dead/orphaned setter. */
  setterAlive: boolean | "unknown";
  now: Date;
}

/** Pure W1-T4429 design (ii) classifier: caller supplies now and recovered hold values.
 * daemon.ts's stepPauseHoldGovernor acts on tier transitions; see tier semantics above. */
export function evaluatePauseTier(input: PauseTierInput): PauseTier {
  const { setAt, expiresAt, indefinite, setterAlive, now } = input;
  const nowMs = now.getTime();
  if (!indefinite && expiresAt) {
    const expiryMs = Date.parse(expiresAt);
    if (Number.isFinite(expiryMs)) {
      if (nowMs >= expiryMs) return "lapsed";
      const setAtMs = Date.parse(setAt);
      if (Number.isFinite(setAtMs)) {
        const halfwayMs = setAtMs + (expiryMs - setAtMs) / 2;
        if (nowMs >= halfwayMs) return "needs_human";
      }
    }
  }
  if (setterAlive === false) return "orphaned";
  return "held";
}

// ── CONSOLE WRITE-ACTION MARKERS (fb-1784988460437-9daa9b) ──────────────────────
//
// Operator write-actions on the console's UP NEXT panel use the SAME marker-file
// pattern as STOP/PAUSE and DEPLOY_REQUESTED (deployer.ts) — the console NEVER
// manages a process; it drops a marker the running daemon consumes at its next
// poll. Two kinds:
//   - `state/KICK_REQUESTED-<taskId>` — "Run this queued task now." One file per
//     task id, so several kicks coexist and are dispatched over successive cycles.
//   - `state/DRAIN_REQUESTED` — "run one dispatch cycle immediately."
// Each marker carries the caller's `origin` (bearerTokenId, panel-actions.ts) —
// the arm-identity captured AT BIRTH — so the daemon's consume-time ledger line
// names the console as actor without the daemon ever seeing the raw token.

/** A queued-task "Run now" request, parsed off a `KICK_REQUESTED-<taskId>` (or, once
 *  repo-scoped, `KICK_REQUESTED-<repo>:<taskId>`) marker. */
export interface KickRequest {
  taskId: string;
  /** The console actor id (a bearer-token hash), carried from write to consume. */
  origin: string;
  requestedAt: string;
  /** W1-T429: optional repo scope; absent for legacy markers/callers. See kickFilePath. */
  repo?: string;
}

/** A "Drain now" request, parsed off the `DRAIN_REQUESTED` marker. */
export interface DrainNowRequest {
  origin: string;
  requestedAt: string;
}

/** Safe marker filenames: plan W1-T###/SBX-T# plus safe superset; reject slash, .., NUL,
 * whitespace. Fail closed on write (requestKick throws) and read (pendingKicks skips). */
const SAFE_TASK_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126})$/;

/** True iff `taskId` is safe to embed in a marker filename (see {@link SAFE_TASK_ID}). */
export function isSafeTaskId(taskId: unknown): taskId is string {
  return typeof taskId === "string" && SAFE_TASK_ID.test(taskId) && !taskId.includes("..");
}

/** W1-T429: safe repo filename component, like SAFE_TASK_ID; requestKick rejects traversal. */
const SAFE_REPO_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,63})$/;

/** True iff `repo` is safe to embed in a marker filename (see {@link SAFE_REPO_NAME}). */
export function isSafeRepoName(repo: unknown): repo is string {
  return typeof repo === "string" && SAFE_REPO_NAME.test(repo) && !repo.includes("..");
}

const KICK_PREFIX = "KICK_REQUESTED-";

// ── CONSOLE PR-ACTION MARKERS ──────────────────────────────────────────────
//
// A selected-repository console never starts a host process. It writes one bounded request the
// repository's daemon consumes at its next normal poll, mirroring `KICK_REQUESTED-*` above. The
// marker contains no command, URL, token, or transcript: only the fixed action, the positive PR
// number and the hashed caller identity that panel-actions.ts captured at birth.

export type PrActionName = "fix" | "review";

export interface PrActionRequest {
  action: PrActionName;
  prNumber: number;
  origin: string;
  requestedAt: string;
  /** W1-T4077: the display name the console reports for who clicked — audit only, never an authorisation input. */
  operator?: string;
}

const PR_ACTION_PREFIX = "PR_ACTION_REQUESTED-";

export function isPrActionName(value: unknown): value is PrActionName {
  return value === "fix" || value === "review";
}

function isSafePrNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** The one marker identity for one operator action against one pull request. */
export function prActionFilePath(root: string, action: PrActionName, prNumber: number): string {
  if (!isPrActionName(action)) throw new Error(`prActionFilePath: unsafe action ${JSON.stringify(action)}`);
  if (!isSafePrNumber(prNumber)) throw new Error(`prActionFilePath: unsafe PR number ${JSON.stringify(prNumber)}`);
  return join(root, "state", `${PR_ACTION_PREFIX}${action}-${prNumber}`);
}

/**
 * Record one idempotent PR action request. Re-requesting the exact action for the exact PR updates
 * its observed request time but cannot create a second concurrent daemon action.
 */
export function requestPrAction(
  root: string,
  action: PrActionName,
  prNumber: number,
  origin: string,
  operator?: string,
): PrActionRequest {
  const request: PrActionRequest = { action, prNumber, origin, requestedAt: systemClock.iso(), ...(operator ? { operator } : {}) };
  const path = prActionFilePath(root, action, prNumber);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(request, null, 2));
  return request;
}

/**
 * Read action requests oldest first without consuming them. The daemon keeps a marker while an
 * established fix/review command is running, so a duplicate click cannot start a parallel worker.
 * Malformed markers are withheld rather than reinterpreted as a host command.
 */
export function pendingPrActions(root: string): PrActionRequest[] {
  const dir = join(root, "state");
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.startsWith(PR_ACTION_PREFIX));
  } catch {
    // The state directory has not been initialized, so there are no durable requests to consume.
    return [];
  }
  const requests: PrActionRequest[] = [];
  for (const name of names) {
    try {
      const value = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (isPrActionName(value?.action) && isSafePrNumber(value?.prNumber) && typeof value?.origin === "string" && typeof value?.requestedAt === "string") {
        requests.push({
          action: value.action,
          prNumber: value.prNumber,
          origin: value.origin,
          requestedAt: value.requestedAt,
          ...(typeof value?.operator === "string" ? { operator: value.operator } : {}),
        });
      }
    } catch {
      // A corrupt state marker is not actionable. Leave it in place for forensic inspection.
    }
  }
  return requests.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

/** W1-T4077: the operator's off switch for one console PR action — a state marker, the same instant, no-PR
 *  pattern as PAUSE. Both actions are on unless their marker exists. */
export function prActionSwitchOffPath(root: string, action: PrActionName): string {
  if (!isPrActionName(action)) throw new Error(`prActionSwitchOffPath: unsafe action ${JSON.stringify(action)}`);
  return join(root, "state", `CONSOLE_PR_ACTION_OFF-${action}`);
}

export function isPrActionSwitchedOff(root: string, action: PrActionName): boolean {
  return existsSync(prActionSwitchOffPath(root, action));
}

/** Clear the one marker the daemon just reached a terminal outcome for. */
export function clearPrAction(root: string, action: PrActionName, prNumber: number): boolean {
  return clearFlag(prActionFilePath(root, action, prNumber));
}

/** W1-T429: optional repoScopedTaskKey yields KICK_REQUESTED-<repo>:<taskId>, preventing
 * shared ids (e.g. wild-trails/this repo's W1-T12) from overwriting/consuming each other's kicks.
 * Omitted repo preserves the legacy KICK_REQUESTED-<taskId> path. */
export function kickFilePath(root: string, taskId: string, repo?: string): string {
  return join(root, "state", `${KICK_PREFIX}${repoScopedTaskKey(repo, taskId)}`);
}

export function drainNowFilePath(root: string): string {
  return join(root, "state", "DRAIN_REQUESTED");
}

/** Write one idempotent kick per (repo, taskId). W1-T429 adds optional repo scope.
 * Reject unsafe task/repo before any side effect. */
export function requestKick(root: string, taskId: string, origin: string, repo?: string): KickRequest {
  if (!isSafeTaskId(taskId)) throw new Error(`requestKick: unsafe task id ${JSON.stringify(taskId)}`);
  if (repo !== undefined && !isSafeRepoName(repo)) throw new Error(`requestKick: unsafe repo ${JSON.stringify(repo)}`);
  const req: KickRequest = { taskId, origin, requestedAt: new Date().toISOString(), ...(repo !== undefined ? { repo } : {}) };
  const path = kickFilePath(root, taskId, repo);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(req, null, 2));
  return req;
}

/** Peek oldest-first without deleting; daemon clearKick dispatches/refuses individually,
 * leaving unserviceable kicks for later cycles. Skip unsafe ids/garbage JSON fail-closed. */
export function pendingKicks(root: string): KickRequest[] {
  const dir = join(root, "state");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(KICK_PREFIX));
  } catch {
    return []; // no state dir yet ⇒ no kicks
  }
  const out: KickRequest[] = [];
  for (const name of names) {
    try {
      const o = JSON.parse(readFileSync(join(dir, name), "utf8"));
      const repo = isSafeRepoName(o?.repo) ? o.repo : undefined;
      if (isSafeTaskId(o?.taskId) && typeof o?.origin === "string" && typeof o?.requestedAt === "string") {
        out.push({ taskId: o.taskId, origin: o.origin, requestedAt: o.requestedAt, ...(repo !== undefined ? { repo } : {}) });
      }
    } catch {
      // garbage marker — leave it for an operator to notice; never dispatch off it.
    }
  }
  return out.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

/** Delete one kick marker (consumed-once). Idempotent; a concurrent clear is not an error.
 *  W1-T429: pass the SAME `repo` the marker was requested with (if any) — omitting it clears the
 *  legacy/unscoped path, which is a DIFFERENT file from a repo-scoped marker's. */
export function clearKick(root: string, taskId: string, repo?: string): boolean {
  return clearFlag(kickFilePath(root, taskId, repo));
}

/** Write the `DRAIN_REQUESTED` marker (the console's "Drain now" button). */
export function requestDrainNow(root: string, origin: string): DrainNowRequest {
  const req: DrainNowRequest = { origin, requestedAt: new Date().toISOString() };
  const path = drainNowFilePath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(req, null, 2));
  return req;
}

/** Read + DELETE the `DRAIN_REQUESTED` marker (consumed-once). `null` when none/garbage. */
export function consumeDrainNow(root: string): DrainNowRequest | null {
  const path = drainNowFilePath(root);
  if (!existsSync(path)) return null;
  let parsed: DrainNowRequest | null = null;
  try {
    const o = JSON.parse(readFileSync(path, "utf8"));
    if (typeof o?.origin === "string" && typeof o?.requestedAt === "string") {
      parsed = { origin: o.origin, requestedAt: o.requestedAt };
    }
  } catch {
    parsed = null;
  }
  clearFlag(path); // consumed-once regardless of parse outcome — a garbage marker never lingers
  return parsed;
}

/** W1-T11327: a `RESTART_REQUESTED` marker, which asks a live daemon to leave through its own freshness exit. */
export interface RestartInPlaceRequest {
  origin: string;
  requestedAt: string;
}

/** W1-T11327: the one-shot marker the progress watchdog writes instead of a recycle while the daemon's loop is alive. */
export const RESTART_REQUESTED = "RESTART_REQUESTED";
/** W1-T11327: progress-watchdog.ts's RESTART_REQUESTED_STEP, kept literal so the supervisor's closure stays as baked. */
const RESTART_REQUESTED_ROW = "watchdog.restart_requested";

export function restartInPlaceFilePath(root: string): string {
  return join(root, "state", RESTART_REQUESTED);
}

/** W1-T11327: write the `RESTART_REQUESTED` marker; the daemon consumes it at a cycle top or a dispatch tick. */
export function requestRestartInPlace(root: string, origin: string): RestartInPlaceRequest {
  const req: RestartInPlaceRequest = { origin, requestedAt: systemClock.iso() };
  const path = restartInPlaceFilePath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(req, null, 2));
  return req;
}

/** W1-T11327: `rmd progress-watchdog --request-restart --state-root <stateDir>`, the launcher's restart-in-place rung.
 *  Writes the marker under the state root's parent and ledgers the request the next verdict reads. */
export function restartInPlaceVerb(stateDir: string, print: (line: string) => void): number {
  const req = requestRestartInPlace(dirname(stateDir), "progress-watchdog");
  appendLedger(join(stateDir, LEDGER_FILENAME), { run_id: "PROGRESS-WATCHDOG", task_id: "DAEMON", step: RESTART_REQUESTED_ROW,
    origin: req.origin, requested_at: req.requestedAt });
  print(`progress-watchdog: restart in place requested at ${req.requestedAt}`);
  return 0;
}

/** W1-T11327: read the marker without deleting it; `null` when none, unreadable or garbage. */
export function peekRestartInPlace(root: string): RestartInPlaceRequest | null {
  try {
    const o = JSON.parse(readFileSync(restartInPlaceFilePath(root), "utf8"));
    if (typeof o?.origin === "string" && typeof o?.requestedAt === "string" && Number.isFinite(Date.parse(o.requestedAt))) {
      return { origin: o.origin, requestedAt: o.requestedAt };
    }
  } catch {
    // No marker, or one that does not parse: neither is a request.
  }
  return null;
}

/** W1-T11327: read + DELETE the marker (consumed-once). A garbage marker is deleted and never acted on. */
export function consumeRestartInPlace(root: string): RestartInPlaceRequest | null {
  const path = restartInPlaceFilePath(root);
  if (!existsSync(path)) return null;
  const parsed = peekRestartInPlace(root);
  clearFlag(path);
  return parsed;
}
