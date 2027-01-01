import { execFileSync } from "node:child_process";

import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
  renameSync,
} from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { defaultIsPidAlive } from "./drain-lock.js";
import { isHolderStale, reclaimStaleLock } from "./fs-race-safe.js";
import { parseInflightLockInfo } from "./inflight-lock.js";
import { DEFAULT_KEYCHAIN_PROVISION_LOCK_WAIT_MS, loadDefaultPolicy } from "./policy.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { systemClock, type Clock } from "./clock.js";

/**
 * Isolate worker shells with a scratch HOME, blank user rc files, and a generated login profile that
 * clears host-profile aliases and functions (W1-T18, W1-T11693) and puts `rmd` back on PATH.
 * Bash startup order puts /etc/profile before ~/.bash_profile, so a blank profile leaks host functions (GNU Bash: https://www.gnu.org/software/bash/manual/html_node/Bash-Startup-Files.html).
 * gawk.sh is installed by GNU Gawk, documented at
 * https://www.gnu.org/software/gawk/manual/html_node/Shell-Startup-Files.html.
 *
 * Only {@link WORKER_HOME_RC_FILES} and named {@link WORKER_HOME_SYMLINKS} grants belong here,
 * never a wholesale HOME copy (env.ts's ANTHROPIC_* discipline).
 * {@link materializeWorkerHome} refuses before writing when {@link gitWorkTreeAncestor} finds
 * a clone's `.git` directory or a linked worktree's `.git` file.
 * TRAPS: a populated `~/.bashrc` defeated W1-T17's probe-only isolation (FIELD FINDING 11b).
 * Redirecting HOME hid macOS OAuth and caused "Not logged in" at $0; grant only the keychain DB,
 * never all of `~/Library` (FIELD FINDING 11c).
 *
 * FALSIFIER: test/worker-home.test.ts, test/worker-home-per-run.test.ts. // Why:
 * docs/forensics/worker-home.md#module-header (W1-T18, W1-T2633, PR #8, PR #100).
 */

/** Zero-byte bash and zsh rc files; never consult the operator's dotfiles. */
export const WORKER_HOME_RC_FILES: readonly string[] = [
  ".bashrc",
  ".bash_login",
  ".profile",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
];

/** Bash reads this user login profile after /etc/profile and before the worker command. */
export const WORKER_HOME_LOGIN_PROFILE = ".bash_profile";

/** The running harness's `bin/`, which holds `rmd`. Debian's /etc/profile overwrites the inherited PATH. */
const HARNESS_BIN_DIR = fileURLToPath(new URL("../../bin", import.meta.url));

/** Clear every alias and function inherited from the host's /etc/profile before worker code runs.
 * Keep this Bash 3.2-compatible: no arrays, namerefs, or non-POSIX shell extensions beyond Bash's
 * process substitution and function enumeration. The helper removes itself as part of the sweep. */
export const WORKER_HOME_LOGIN_PROFILE_SCRIPT = [
  "# GNU Bash startup files: /etc/profile runs before this user login profile (https://www.gnu.org/software/bash/manual/html_node/Bash-Startup-Files.html)",
  "unalias -a",
  "_rmd_clear_host_profile_functions() {",
  "  local function_name",
  "  while IFS= read -r function_name; do",
  '    unset -f -- "$function_name"',
  "  done < <(compgen -A function)",
  "}",
  "_rmd_clear_host_profile_functions",
  `export PATH='${HARNESS_BIN_DIR.replaceAll("'", "'\\''")}':"$PATH"`,
  "",
].join("\n");

/** Symlink one real-HOME path into scratch HOME so it stays current. */
export interface WorkerHomeSymlink {
  /** Path relative to HOME, e.g. `.claude` or `.gitconfig`. */
  relPath: string;
  /** Why this one path is granted back — never a wholesale HOME copy. */
  reason: string;
}

/** W1-T505: prefer the shared child, then this credential-only sibling, then legacy `.claude`.
 *  This preserves the grant before provisioning. Why: docs/forensics/worker-home.md#the-claude-grant. */
export const WORKER_CLAUDE_CREDENTIAL_DIR_RELPATH = ".claude-fleet";

const claudeFleetSeedFsOps = { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, chmodSync, statSync };
type ClaudeFleetSeedFsOps = typeof claudeFleetSeedFsOps;

/** What {@link seedClaudeFleetCredentials} changed (W1-T6252); `priorVerdict` is `absent` or the replaced reason class. */
export interface ClaudeCredentialSeedEvent {
  kind: "provisioned" | "healed";
  store: string;
  priorVerdict: string;
}

/** W1-T15586: a heal the store refused because the owner copy's refresh token cannot still be live. */
export interface ClaudeCredentialHealRefusal {
  store: string;
  priorVerdict: string;
  reason: "owner-not-newer-than-cleared-store" | "owner-expired-and-older-than-store";
}

function logClaudeCredentialHealRefusal(refusal: ClaudeCredentialHealRefusal): void {
  console.error(JSON.stringify({ event: "worker.credential_heal_refused", store: refusal.store,
    prior_verdict: refusal.priorVerdict, reason: refusal.reason }));
}

/** W1-T6252: provision/heal the shared `.claude` store; CLI refresh locks serialize renewals.
 * Private OAuth forks invalidated peers: retain old forks for recovery, but never create/resolve
 * them once shared. Exclusive mkdir selects one provisioner; preserve usable CLI credentials
 * and heal unusable ones only from a usable owner copy. */
export function seedClaudeFleetCredentials(opts: {
  realHome: string;
  fsImpl?: Partial<ClaudeFleetSeedFsOps>;
  onEvent?: (event: ClaudeCredentialSeedEvent) => void;
  /** W1-T15586: where a refused heal is recorded; stderr by default. */
  onHealRefused?: (refusal: ClaudeCredentialHealRefusal) => void;
  nowMs?: number;
}): "provisioned" | "healed" | "kept" | "skipped" | "heal-refused" {
  const f = { ...claudeFleetSeedFsOps, ...opts.fsImpl };
  const store = sharedClaudeCredentialDir(opts.realHome);
  if (f.existsSync(store)) {
    const prior = healClaudeCredentialStore(opts.realHome, store, f, opts.nowMs ?? systemClock.now());
    if (prior === undefined) return "kept";
    if (typeof prior === "object") {
      (opts.onHealRefused ?? logClaudeCredentialHealRefusal)(prior);
      return "heal-refused";
    }
    opts.onEvent?.({ kind: "healed", store, priorVerdict: prior });
    return "healed";
  }

  const credential = readOwnerCredential(opts.realHome, f);
  if (credential === undefined || classifyWorkerCredentialFile(() => credential.toString("utf8")).kind !== "usable") {
    return "skipped";
  }

  // Stage beside the store for atomic rename; exclusive mkdir leaves an EEXIST winner's token intact.
  const parent = dirname(store);
  f.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stagedFile = join(parent, `.credentials-seed-${randomUUID()}`);
  let createdDir = false;
  let published = false;
  try {
    f.writeFileSync(stagedFile, credential, { mode: 0o600, flag: "wx" });
    f.chmodSync(stagedFile, 0o600);
    try {
      f.mkdirSync(store, { mode: 0o700 });
      createdDir = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "kept";
      throw error;
    }
    f.chmodSync(store, 0o700);
    f.renameSync(stagedFile, join(store, ".credentials.json"));
    published = true;
  } finally {
    if (!published) {
      f.rmSync(stagedFile, { force: true });
      if (createdDir) f.rmSync(store, { recursive: true, force: true });
    }
  }
  opts.onEvent?.({ kind: "provisioned", store, priorVerdict: "absent" });
  return "provisioned";
}

/** Owner credential bytes, or `undefined` for ENOENT; other read failures throw, never imply absence. */
function readOwnerCredential(realHome: string, f: ClaudeFleetSeedFsOps): Buffer | undefined {
  try {
    return f.readFileSync(join(realHome, ".claude", ".credentials.json")) as Buffer;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The file's mtime, or `undefined` for ENOENT; any other stat failure throws, never implies absence. */
function credentialMtimeMs(path: string, f: ClaudeFleetSeedFsOps): number | undefined {
  try {
    return f.statSync(path).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Heal only an unusable store from a usable owner; return its prior reason, a refusal, or `undefined` if unchanged.
 * Stage inside the store and rename atomically so readers see one complete file.
 * W1-T15586: the owner copy and the store share one OAuth token lineage. Once the store has refreshed, the owner still
 * holds the refresh token the store rotated past, so an owner copy that is not newer than the store is refused when
 * the store was cleared by the CLI (credential-file-empty) or the owner's own expiry has passed. File age is the only
 * on-disk signal: CLI 2.1.330 cannot test a token without spending it. */
function healClaudeCredentialStore(
  realHome: string, store: string, f: ClaudeFleetSeedFsOps, nowMs: number,
): string | ClaudeCredentialHealRefusal | undefined {
  const storeFile = join(store, ".credentials.json");
  const prior = classifyWorkerCredentialFile(() => f.readFileSync(storeFile, "utf8") as string);
  if (prior.kind === "usable") return undefined;
  const owner = readOwnerCredential(realHome, f);
  const ownerVerdict = owner === undefined ? undefined : classifyWorkerCredentialFile(() => owner.toString("utf8"));
  if (owner === undefined || ownerVerdict?.kind !== "usable") return undefined;
  const storeMtime = credentialMtimeMs(storeFile, f);
  const ownerMtime = credentialMtimeMs(join(realHome, ".claude", ".credentials.json"), f);
  if (storeMtime !== undefined && ownerMtime !== undefined && ownerMtime <= storeMtime) {
    const refusal = (reason: ClaudeCredentialHealRefusal["reason"]) => ({ store, priorVerdict: prior.reasonClass, reason });
    if (prior.reasonClass === "credential-file-empty") return refusal("owner-not-newer-than-cleared-store");
    if (ownerVerdict.expiresAtMs !== undefined && ownerVerdict.expiresAtMs <= nowMs) {
      return refusal("owner-expired-and-older-than-store");
    }
  }
  const stagedFile = join(store, `.credentials.json.heal-${randomUUID()}`);
  try {
    f.writeFileSync(stagedFile, owner, { mode: 0o600, flag: "wx" });
    f.chmodSync(stagedFile, 0o600);
    f.renameSync(stagedFile, storeFile);
  } finally {
    f.rmSync(stagedFile, { force: true });
  }
  return prior.reasonClass;
}

/** W1-T10380: the Claude CLI's OWN refresh lock inside a credential dir (proper-lockfile directory, stale
 *  after 60 s), read from the pinned CLI's `XYn`. The CLI also takes a legacy `<realpath(dir)>.lock`. */
export const CLAUDE_REFRESH_LOCK_NAME = ".oauth_refresh.lock";
const CLAUDE_REFRESH_LOCK_STALE_MS = 60_000;

/** W1-T10380: a fresh 0700 directory BESIDE the fleet store (same filesystem) for one console login's
 *  `CLAUDE_CONFIG_DIR`. Never the store itself and never `<realHome>/.claude`. */
export function createClaudeFleetLoginStagingDir(realHome: string): string {
  const parent = dirname(sharedClaudeCredentialDir(realHome));
  const dir = mkdtempSync(join(parent, ".claude-login-"));
  chmodSync(dir, 0o700);
  return dir;
}

/** What {@link replaceClaudeFleetCredential} did. `refused` left the store's bytes exactly as they were. */
export type ClaudeFleetCredentialReplacement =
  | { kind: "replaced"; identity: "carried" | "staged-identity-missing" | "store-config-unreadable" | "store-config-write-failed"; expiresAtMs?: number }
  | { kind: "refused"; reasonClass: string };

function isClaudeConfigObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Input is a validated JSON object; splice only top-level identity values, including duplicate keys. */
function replaceClaudeConfigIdentity(raw: string, identity: Record<string, unknown>): string {
  const replacement = JSON.stringify(identity);
  let depth = 0;
  let nextIdentity = false;
  let start = -1;
  let copiedThrough = 0;
  let output = "";
  // Strings are indivisible tokens, so braces, colons and escaped quotes inside them cannot frame a value.
  const tokens = /("(?:\\.|[^"\\])*")\s*:|"(?:\\.|[^"\\])*"|[{}[\]]|[^\s{}[\],:]+/g;
  for (const token of raw.matchAll(tokens)) {
    if (token[1] !== undefined) {
      if (depth === 1) nextIdentity = JSON.parse(token[1]) === "oauthAccount";
      continue;
    }
    if (nextIdentity) {
      start = token.index;
      nextIdentity = false;
    }
    if (token[0] === "{" || token[0] === "[") depth++;
    else if (token[0] === "}" || token[0] === "]") depth--;
    if (start !== -1 && depth === 1) {
      output += raw.slice(copiedThrough, start) + replacement;
      copiedThrough = token.index + token[0].length;
      start = -1;
    }
  }
  if (copiedThrough !== 0) return output + raw.slice(copiedThrough);
  const closingBrace = raw.lastIndexOf("}");
  const comma = raw.slice(raw.indexOf("{") + 1, closingBrace).trim() ? "," : "";
  return raw.slice(0, closingBrace) + comma + '"oauthAccount":' + replacement + raw.slice(closingBrace);
}

/** W1-T10512: carry only the staged identity; the store owns every other config key. Locks are held. */
function carryClaudeFleetIdentity(stagingDir: string, store: string): Extract<ClaudeFleetCredentialReplacement, { kind: "replaced" }>["identity"] {
  let staged: unknown;
  try {
    staged = JSON.parse(readFileSync(join(stagingDir, ".claude.json"), "utf8"));
  } catch {
    // Missing and malformed staged identities both require another login, never a guessed identity.
    return "staged-identity-missing";
  }
  if (!isClaudeConfigObject(staged) || !isClaudeConfigObject(staged.oauthAccount)) return "staged-identity-missing";
  const configFile = join(store, ".claude.json");
  let rawConfig = "{}";
  let config: unknown;
  try {
    rawConfig = readFileSync(configFile, "utf8");
    config = JSON.parse(rawConfig);
  } catch (error) {
    // Only absence starts a new config; other read or parse failures must preserve the store's bytes.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "store-config-unreadable";
    config = {};
  }
  if (!isClaudeConfigObject(config)) return "store-config-unreadable";
  const temp = join(store, `.claude.json.login-${randomUUID()}`);
  try {
    writeFileSync(temp, replaceClaudeConfigIdentity(rawConfig, staged.oauthAccount), { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, configFile);
  } catch {
    // The credential is already installed; an identity write failure cannot undo that swap.
    return "store-config-write-failed";
  } finally {
    rmSync(temp, { force: true });
  }
  return "carried";
}

/** proper-lockfile directory: `true` if acquired, `false` if busy; reclaim at the CLI's mtime bound. */
function tryClaudeRefreshLock(path: string, nowMs: number): boolean {
  try {
    mkdirSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch (error) {
    // The holder released between our mkdir and stat: busy for this attempt, retried by the caller.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (nowMs - mtimeMs < CLAUDE_REFRESH_LOCK_STALE_MS) return false;
  rmSync(path, { recursive: true, force: true });
  try {
    mkdirSync(path);
    return true;
  } catch (error) {
    // A peer reclaimed the same stale holder first: it now holds the lock.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** W1-T10380: replace the fleet `.credentials.json` only with `usable` staged console-login bytes.
 * Hold BOTH CLI refresh locks and rename atomically; never read/write the host login
 * (`<realHome>/.claude/.credentials.json`). Re-ask `proceed` under lock: ended sessions write nothing. */
export async function replaceClaudeFleetCredential(opts: {
  realHome: string;
  stagingDir: string;
  proceed?: () => boolean;
  clock?: Clock;
  sleep?: (ms: number) => Promise<void>;
  lockAttempts?: number;
}): Promise<ClaudeFleetCredentialReplacement> {
  let bytes: Buffer | undefined;
  const verdict = classifyWorkerCredentialFile(() => {
    bytes = readFileSync(join(opts.stagingDir, ".credentials.json"));
    return bytes.toString("utf8");
  });
  if (verdict.kind !== "usable") return { kind: "refused", reasonClass: verdict.reasonClass };
  const store = sharedClaudeCredentialDir(opts.realHome);
  if (!existsSync(dirname(store))) return { kind: "refused", reasonClass: "fleet-store-unreachable" };
  if (!existsSync(store)) mkdirSync(store, { mode: 0o700 });
  const locks = [join(store, CLAUDE_REFRESH_LOCK_NAME), `${realpathSync(store)}.lock`];
  const clock = opts.clock ?? systemClock;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const held: string[] = [];
  const release = (): void => {
    for (const lock of held.splice(0).reverse()) rmSync(lock, { recursive: true, force: true });
  };
  for (let attempt = 0; attempt < (opts.lockAttempts ?? 20) && held.length < locks.length; attempt++) {
    for (const lock of locks) {
      if (!tryClaudeRefreshLock(lock, clock.now())) break;
      held.push(lock);
    }
    if (held.length < locks.length) {
      release();
      await sleep(500);
    }
  }
  if (held.length < locks.length) return { kind: "refused", reasonClass: "fleet-store-refresh-lock-busy" };
  const temp = join(store, `.credentials.json.login-${randomUUID()}`);
  try {
    if (opts.proceed && !opts.proceed()) return { kind: "refused", reasonClass: "login-session-ended" };
    writeFileSync(temp, bytes!, { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, join(store, ".credentials.json"));
    const identity = carryClaudeFleetIdentity(opts.stagingDir, store);
    return { kind: "replaced", identity, ...(verdict.expiresAtMs === undefined ? {} : { expiresAtMs: verdict.expiresAtMs }) };
  } finally {
    rmSync(temp, { force: true });
    release();
  }
}

/** W1-T15578: renew the fleet credential this long before it expires. Claude Code 2.1.330 refreshes only once
 *  `now + 300000 >= expiresAt` (its `DR`), so a store renewed an hour early never enters any worker's window. */
export const CLAUDE_FLEET_EARLY_REFRESH_MARGIN_MS = 60 * 60 * 1000;
/** The calm window opens this long before expiry. The CLI's token request ends after 30 s and no setting lengthens it: when
 *  the host stalls that long the server has already rotated the token, the answer is lost, and the next renewal is refused.
 *  A renewal is therefore made while the host is calm, with hours of reads to find such a moment. */
export const CLAUDE_FLEET_CALM_REFRESH_MARGIN_MS = 3 * 60 * 60 * 1000;
/** Past this point a renewal goes ahead on a stalled host too: from five minutes on, every worker would try it instead. */
export const CLAUDE_FLEET_LAST_REFRESH_MARGIN_MS = 20 * 60 * 1000;
/** Calm: the share of the last ten seconds, in percent, in which every task waited for memory, at most. */
export const CLAUDE_FLEET_CALM_MEMORY_STALL_PCT = 2;
/** W1-T15578: the CLI takes over a refresh lock whose mtime stood still for 7.5 s (its `aC`); touch it faster. */
const CLAUDE_REFRESH_LOCK_HEARTBEAT_MS = 2_000;

/** What {@link refreshClaudeFleetCredentialEarly} did. Only `refreshed` wrote the store. */
export type ClaudeFleetEarlyRefresh =
  | { kind: "fresh"; expiresAtMs: number }
  | { kind: "busy" }
  /** A renewal is due, but the host is stalled: the next usage read looks again. */
  | { kind: "waiting-for-calm"; expiresAtMs: number; stallPct: number }
  | { kind: "refreshed"; expiresAtMs: number }
  /** The store gained a newer usable credential during the renewal; the rotated copy is kept at `retainedCopy`. */
  | { kind: "kept-newer-store"; expiresAtMs: number; retainedCopy: string }
  /** `retainedCopy` is set when a rotated credential could not be published and was kept beside the store.
   *  `credential-file-empty` beside a usable store (W1-T19822): the CLI emptied the copy because the server refused the
   *  refresh token, so Claude work stops when the store's access token ends. */
  | { kind: "refused"; reasonClass: string; retainedCopy?: string };

type StoreCredentialRead =
  | { kind: "usable"; bytes: Buffer; accessToken: string; refreshable: boolean; expiresAtMs?: number }
  | { kind: "unusable"; reasonClass: string };

function readStoreCredential(file: string): StoreCredentialRead {
  let bytes: Buffer | undefined;
  const verdict = classifyWorkerCredentialFile(() => {
    bytes = readFileSync(file);
    return bytes.toString("utf8");
  });
  if (verdict.kind !== "usable") return { kind: "unusable", reasonClass: verdict.reasonClass };
  const oauth = (JSON.parse(bytes!.toString("utf8")) as { claudeAiOauth: { accessToken?: unknown; refreshToken?: unknown } }).claudeAiOauth;
  return {
    kind: "usable",
    bytes: bytes!,
    accessToken: typeof oauth.accessToken === "string" ? oauth.accessToken : "",
    refreshable: typeof oauth.refreshToken === "string" && oauth.refreshToken.trim().length > 0,
    ...(verdict.expiresAtMs === undefined ? {} : { expiresAtMs: verdict.expiresAtMs }),
  };
}

/** W1-T15578: the fleet's ONE Claude OAuth refresher. Workers refresh the shared store only inside the CLI's
 * five-minute window, so renewing an hour early leaves them nothing to refresh. Under BOTH CLI refresh locks,
 * touched every 2 s so no CLI waiter takes them over, `renew` runs the CLI's own refresh on a private copy whose
 * expiry reads as now, in a directory beside the store. `hostStallPct` holds a renewal for a calm moment. A copy the CLI
 * rotated is renamed over the store unless the store meanwhile gained a newer usable credential; a rotated copy is
 * never deleted, only published or retained.
 * Never writes an unusable credential, never logs one, and returns `busy` when a peer holds a lock. */
export async function refreshClaudeFleetCredentialEarly(opts: {
  realHome: string;
  renew: (stagingDir: string) => Promise<void>;
  clock?: Clock;
  marginMs?: number;
  heartbeatMs?: number;
  /** The host's memory stall in percent. Omitted or unreadable, the renewal keeps to `marginMs` alone. */
  hostStallPct?: () => number | undefined;
}): Promise<ClaudeFleetEarlyRefresh> {
  const clock = opts.clock ?? systemClock;
  const marginMs = opts.marginMs ?? CLAUDE_FLEET_EARLY_REFRESH_MARGIN_MS;
  const store = sharedClaudeCredentialDir(opts.realHome);
  const file = join(store, ".credentials.json");
  const due = (read: StoreCredentialRead): ClaudeFleetEarlyRefresh | undefined => {
    if (read.kind !== "usable") return { kind: "refused", reasonClass: read.reasonClass };
    if (!read.refreshable) return { kind: "refused", reasonClass: "no-refresh-credential" };
    if (read.expiresAtMs === undefined) return { kind: "refused", reasonClass: "no-recorded-expiry" };
    const leftMs = read.expiresAtMs - clock.now();
    if (leftMs > Math.max(marginMs, CLAUDE_FLEET_CALM_REFRESH_MARGIN_MS)) return { kind: "fresh", expiresAtMs: read.expiresAtMs };
    const stallPct = opts.hostStallPct?.();
    if (stallPct === undefined) return leftMs > marginMs ? { kind: "fresh", expiresAtMs: read.expiresAtMs } : undefined;
    // Before `marginMs`, only a sign-in past the middle of its life renews, so a short-lived one isn't renewed at every read.
    if (leftMs > marginMs && clock.now() - statSync(file).mtimeMs < leftMs) return { kind: "fresh", expiresAtMs: read.expiresAtMs };
    if (stallPct > CLAUDE_FLEET_CALM_MEMORY_STALL_PCT && leftMs > CLAUDE_FLEET_LAST_REFRESH_MARGIN_MS) {
      return { kind: "waiting-for-calm", expiresAtMs: read.expiresAtMs, stallPct };
    }
    return undefined;
  };
  if (!existsSync(store)) return { kind: "refused", reasonClass: "fleet-store-absent" };
  const early = due(readStoreCredential(file));
  if (early) return early;

  const held: string[] = [];
  for (const lock of [join(store, CLAUDE_REFRESH_LOCK_NAME), `${realpathSync(store)}.lock`]) {
    if (!tryClaudeRefreshLock(lock, clock.now())) break;
    held.push(lock);
  }
  const heartbeat = setInterval(() => {
    const now = clock.now() / 1000;
    for (const lock of held) {
      try {
        utimesSync(lock, now, now);
      } catch {
        // A lock that vanished is reported by the CAS below, which re-reads the store before any write.
      }
    }
  }, opts.heartbeatMs ?? CLAUDE_REFRESH_LOCK_HEARTBEAT_MS);
  let staging: string | undefined;
  try {
    if (held.length < 2) return { kind: "busy" };
    const before = readStoreCredential(file);
    const settled = due(before);
    if (settled || before.kind !== "usable") return settled ?? { kind: "refused", reasonClass: "store-unusable" };
    staging = mkdtempSync(join(dirname(store), ".claude-refresh-"));
    chmodSync(staging, 0o700);
    const copy = JSON.parse(before.bytes.toString("utf8")) as { claudeAiOauth: Record<string, unknown> };
    copy.claudeAiOauth.expiresAt = clock.now();
    writeFileSync(join(staging, ".credentials.json"), JSON.stringify(copy), { mode: 0o600, flag: "wx" });
    if (existsSync(join(store, CLAUDE_CONFIG_REL))) {
      writeFileSync(join(staging, CLAUDE_CONFIG_REL), readFileSync(join(store, CLAUDE_CONFIG_REL)), { mode: 0o600, flag: "wx" });
    }
    let renewalThrew = false;
    try {
      await opts.renew(staging);
    } catch {
      // The CLI may still have rotated the token and written the copy before the throw, so the copy is judged below.
      renewalThrew = true;
    }
    const copyFile = join(staging, ".credentials.json");
    const after = readStoreCredential(copyFile);
    // ROTATED: the copy holds a new access token, so the server has rotated the refresh token and the copy may hold the
    // ONLY live one. From here a rotated copy is published or retained beside the store, never removed.
    if (after.kind !== "usable" || !after.refreshable || after.accessToken === before.accessToken) {
      if (after.kind === "unusable") return { kind: "refused", reasonClass: after.reasonClass };
      return { kind: "refused", reasonClass: renewalThrew ? "renewal-failed" : "renewal-did-not-refresh" };
    }
    const current = readStoreCredential(file);
    if (current.kind === "usable" && !current.bytes.equals(before.bytes) && current.refreshable &&
        (current.expiresAtMs ?? 0) > (after.expiresAtMs ?? 0)) {
      const retainedCopy = staging;
      staging = undefined;
      return { kind: "kept-newer-store", expiresAtMs: current.expiresAtMs!, retainedCopy };
    }
    try {
      chmodSync(copyFile, 0o600);
      // Same filesystem (the copy sits beside the store), so the swap is atomic and a crash before it leaves the copy.
      renameSync(copyFile, file);
    } catch {
      const retainedCopy = staging;
      staging = undefined;
      return { kind: "refused", reasonClass: "publish-failed", retainedCopy };
    }
    return { kind: "refreshed", expiresAtMs: after.expiresAtMs ?? 0 };
  } finally {
    clearInterval(heartbeat);
    if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
    for (const lock of held.splice(0).reverse()) rmSync(lock, { recursive: true, force: true });
  }
}

/** Resolve Playwright's cache: a real `PLAYWRIGHT_BROWSERS_PATH` wins; empty or `"0"` uses the platform default.
 *  W1-T2895: shared with review.ts's `ensureBrowsersOnce` here to avoid four import cycles. */
export function playwrightCacheRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  const override = env.PLAYWRIGHT_BROWSERS_PATH;
  if (override !== undefined && override !== "" && override !== "0") return override;
  if (platform === "darwin") return join(home, "Library", "Caches", "ms-playwright");
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "ms-playwright");
  return join(home, ".cache", "ms-playwright");
}

/** Derive the HOME-relative grant from {@link playwrightCacheRoot} so grant and resolver agree.
 *  Empty env and sentinel HOME model lib/env.ts's `ALLOWLIST`, which omits `PLAYWRIGHT_BROWSERS_PATH`.
 *  Why: docs/forensics/worker-home.md#playwrightcacherelpath. */
export function playwrightCacheRelPath(platform: string = process.platform): string {
  const sentinel = "/__rmd_home__";
  return relative(sentinel, playwrightCacheRoot({}, platform, sentinel)).split(sep).join("/");
}

export const WORKER_HOME_SYMLINKS: readonly WorkerHomeSymlink[] = [
  {
    relPath: ".claude",
    reason:
      "Claude Code session/config state — narrowed (W1-T505) to prefer a credential-only sibling " +
      "(WORKER_CLAUDE_CREDENTIAL_DIR_RELPATH, e.g. ~/.claude-fleet) over the operator's whole .claude " +
      "(transcripts, history, settings, skills), falling back to today's wholesale grant only when that " +
      "sibling is absent. OAuth may read under HOME — unverified live, see LEARNINGS.md.",
  },
  {
    relPath: playwrightCacheRelPath(),
    reason:
      "Playwright's browser cache is HOME-relative (playwrightCacheRoot, above, resolves its " +
      "no-override branch off HOME), so a redirected HOME hides the copy the image already installed " +
      "and every run downloads its own — MEASURED on the container at the great majority of a completed " +
      "worker home. READ-ONLY IN PRACTICE: on a populated cache every browser directory's mtime is its " +
      "INSTALL date and nothing under the tree is modified across repeated launches, so this grant adds " +
      "no writable path and no bind — it is a symlink inside the worker home, exactly like the others " +
      "beside it. AN ABSENT CACHE IS A SKIPPED GRANT, inherited from materializeWorkerHome's existing " +
      "contract: a target that does not exist is recorded `absent` and skipped silently, so a host " +
      "that never populated one still materializes a working home and the worker falls back to its own " +
      "directory. THE PINNED-BUILD CASE, DECIDED AND STATED: when the cache exists but lacks the pinned " +
      "revision, the install seam (ensureBrowsers, memoised per process) populates the SHARED tree. " +
      "That is bounded rather than free — Playwright installs into a per-REVISION directory and writes " +
      "its INSTALLATION_COMPLETE marker last, so a half-extracted directory reads as absent to a reader " +
      "and two runs on DIFFERENT revisions cannot collide; MEASURED on a populated cache, the markers " +
      "are present and there is no lock file, so the marker protects readers and not concurrent " +
      "writers. The residual is two runs installing the SAME missing revision at once, which is the " +
      "one case an enforcing predicate would have to cover and is left to its own task.",
  },
  { relPath: ".gitconfig", reason: "git author identity for commits the worker makes" },
  {
    relPath: "Library/Keychains/login.keychain-db",
    reason:
      "macOS login keychain holds the Claude Code OAuth token ('Claude Code-credentials'); the keychain is HOME-relative ($HOME/Library/Keychains/login.keychain-db), so a redirected HOME hides it and Claude Code exits 'Not logged in' at $0 before any turn (W1-T18 spawn deadlock, verified live). ONLY this single DB file is granted — not the whole ~/Library — and securityd still gates per-item access by code identity.",
  },
];

/** Revoked slots: `.config/gh` exposed operator hosts.yml and allowed unsandboxed gh to write
 * aliases, `pager` or `http_unix_socket` into operator config. Containers need only `GH_TOKEN`. */
export const REVOKED_WORKER_HOME_GRANTS: readonly string[] = [join(".config", "gh")];

/** PURE {@link materializeWorkerHome} plan: every `from` is under `workerHome`, every `to` under
 * `realHome`, and `workerHome !== realHome`; testable without filesystem access. */
export interface WorkerHomePlan {
  workerHome: string;
  rcFiles: string[];
  /** Populated by workerHomePlan; optional only for hand-built test and recovery fixtures. */
  loginProfile?: string;
  symlinks: Array<{ from: string; to: string; reason: string }>;
  /** Actual grant outcomes from {@link materializeWorkerHome}, absent on the pure plan; failed != optional. */
  outcomes?: WorkerHomeGrantOutcome[];
  /** W1-T981: resolved `.claude` target; materialization calls {@link sweepClaudeConfigBackups}
   * here for CLI `.claude.json` backups. Optional only for hand-built fixtures. */
  claudeGrantTarget?: string;
  /** W1-T981: observable backup sweep outcome per materialization; absent on the pure plan. */
  claudeConfigBackupSweep?: ClaudeConfigBackupSweepSummary;
  /** W1-T15510: set off darwin, where `.claude` is a PRIVATE directory and only its `projects/` is
   *  linked to this store; the CLI reaches the store's credential through {@link workerClaudeStoreEnv}. */
  claudeSecureStorageDir?: string;
}

/** Keep `absent` (correct optional skip) distinct from `failed` (lost capability). */
export interface WorkerHomeGrantOutcome {
  relFrom: string;
  to: string;
  /** `absent`: missing optional target, silently skipped. `displaced`: real directory moved aside,
   * then symlink created. */
  state: "linked" | "already" | "absent" | "displaced" | "failed";
  /** Displaced directory's retained location; never delete evidence of the poisoned slot. */
  displacedTo?: string;
  /** Why a `failed` grant failed — the error's own message, never a guess. */
  reason?: string;
}

/** Report lost or healed grants only; optional absences and healthy grants would flood per-spawn logs. */
export function lostWorkerHomeGrants(plan: WorkerHomePlan): WorkerHomeGrantOutcome[] {
  return (plan.outcomes ?? []).filter((o) => o.state === "failed" || o.state === "displaced");
}

/** The HOME-relative slot Claude Code resolves its keychain through. */
const LOGIN_KEYCHAIN_REL = join("Library", "Keychains", "login.keychain-db");

/** The HOME-relative slot the `.claude` grant occupies — the one W1-T505 narrows. */
const CLAUDE_REL = ".claude";

/** W1-T981: the HOME-relative slot the CLI's OWN config file occupies — deliberately absent from
 *  {@link WORKER_HOME_SYMLINKS} and {@link WORKER_HOME_RC_FILES} alike. INVARIANT: every per-run home
 *  starts this slot empty and the CLI creates a fresh `.claude.json` itself, on every spawn; the
 *  "configuration file not found" notice IS that creation, not a race. TRAP: granting it back would
 *  share one mutable inode across every worker. // Why: docs/forensics/worker-home.md#claude_config_rel. */
export const CLAUDE_CONFIG_REL = ".claude.json";

/** W1-T15510: the store's transcript directory, the ONE `.claude` child a non-darwin worker shares. */
export const CLAUDE_TRANSCRIPTS_REL = "projects";

/** W1-T15510: Claude Code 2.1.330 keeps `.credentials.json`, its `.storage-write.lock` and both OAuth
 *  refresh locks in this directory when set, and still keeps `.claude.json`, `backups/` and every other
 *  file in `$HOME/.claude`. NOT set on darwin: there it also renames the keychain service. */
export const CLAUDE_SECURESTORAGE_ENV = "CLAUDE_SECURESTORAGE_CONFIG_DIR";

/** W1-T15510: the env a Claude spawn into this plan's home needs to reach the shared credential store. */
export function workerClaudeStoreEnv(plan: Pick<WorkerHomePlan, "claudeSecureStorageDir">): Record<string, string> {
  return plan.claudeSecureStorageDir ? { [CLAUDE_SECURESTORAGE_ENV]: plan.claudeSecureStorageDir } : {};
}

export function workerHomePlan(opts: {
  workerHome: string;
  realHome: string;
  /** W1-T235: when set, the redirected HOME's `Library/Keychains/login.keychain-db` slot resolves to
   *  this dedicated, always-unlocked worker keychain, not the operator's real login keychain. TRAP:
   *  under the shared inode a LOCKED login keychain killed every headless spawn at $0 (2026-07-21). */
  workerKeychainPath?: string;
  /** W1-T505: injectable existence check, so the `.claude` narrowing below is unit-testable without
   *  touching the real filesystem. Defaults to the real `existsSync`. */
  exists?: (path: string) => boolean;
  /** W1-T15510: off darwin, `.claude` is private and only `projects/` reaches the store. */
  platform?: string;
}): WorkerHomePlan {
  const exists = opts.exists ?? existsSync;
  const privateClaude = (opts.platform ?? process.platform) !== "darwin";
  // W1-T505: the `.claude` grant prefers `<realHome>/.claude-fleet` over the wholesale `.claude`,
  // falling back to it when that sibling is absent.
  const narrowedClaudeTarget = workerClaudeCredentialDir(opts.realHome, exists);

  return {
    workerHome: opts.workerHome,
    rcFiles: WORKER_HOME_RC_FILES.map((f) => join(opts.workerHome, f)),
    loginProfile: join(opts.workerHome, WORKER_HOME_LOGIN_PROFILE),
    symlinks: WORKER_HOME_SYMLINKS.map((s) => {
      let to: string;
      if (opts.workerKeychainPath && s.relPath === LOGIN_KEYCHAIN_REL) {
        to = opts.workerKeychainPath;
      } else if (s.relPath === CLAUDE_REL && privateClaude) {
        // W1-T15510: link the transcripts only, so CLI backups and state stay in this worker's home.
        const from = join(opts.workerHome, CLAUDE_REL, CLAUDE_TRANSCRIPTS_REL);
        return { from, to: join(narrowedClaudeTarget, CLAUDE_TRANSCRIPTS_REL), reason: s.reason };
      } else if (s.relPath === CLAUDE_REL) {
        to = narrowedClaudeTarget;
      } else {
        to = join(opts.realHome, s.relPath);
      }
      return { from: join(opts.workerHome, s.relPath), to, reason: s.reason };
    }),
    claudeGrantTarget: narrowedClaudeTarget,
    ...(privateClaude ? { claudeSecureStorageDir: narrowedClaudeTarget } : {}),
  };
}

/** W1-T15510: make `<workerHome>/.claude` a real private directory before its `projects/` link is
 *  made, and give an existing store its `projects/` so transcripts never land privately. A symlinked
 *  slot (a home a wholesale grant built) is unlinked, never followed: linking through it would put a
 *  `projects` link inside the store itself. A real directory there is already private and is kept.
 *  An absent store creates nothing. */
function preparePrivateClaudeSlot(workerHome: string, store: string): void {
  if (!existsSync(store)) return; // an absent grant creates nothing; the CLI makes its own private `.claude`
  const slot = join(workerHome, CLAUDE_REL);
  const st = lstatSync(slot, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) unlinkSync(slot);
  mkdirSync(slot, { recursive: true, mode: 0o700 });
  mkdirSync(join(store, CLAUDE_TRANSCRIPTS_REL), { recursive: true });
}

/** CLI backup name: `<prefix><epoch-ms>` under `<claudeGrantTarget>/backups/`.
 * This module only observes/reaps backups, never writes them. */
export const CLAUDE_CONFIG_BACKUP_PREFIX = ".claude.json.backup.";

/** CLI `.claude.json` backups: `backups/` under the grant target, shared by concurrent workers. */
export function claudeConfigBackupDir(claudeGrantTarget: string): string {
  return join(claudeGrantTarget, "backups");
}

/** Keep the newest 20 backups: per-spawn writes can grow unbounded within one day under an age cap. */
export const DEFAULT_CLAUDE_CONFIG_BACKUP_MAX_KEEP = 20;

export interface ClaudeConfigBackupSweepSummary {
  removed: string[];
  kept: string[];
}

const claudeConfigBackupFsOps = { readdirSync, rmSync };
type ClaudeConfigBackupFsOps = typeof claudeConfigBackupFsOps;

/** W1-T981: observe/bound shared CLI backups to the `maxKeep` newest filename epochs.
 * Best-effort, never throws: absent `backups/` is a silent no-op, never a refusal. */
export function sweepClaudeConfigBackups(
  claudeGrantTarget: string,
  opts: { maxKeep?: number; fsImpl?: Partial<ClaudeConfigBackupFsOps> } = {},
): ClaudeConfigBackupSweepSummary {
  const f = { ...claudeConfigBackupFsOps, ...opts.fsImpl };
  const maxKeep = opts.maxKeep ?? DEFAULT_CLAUDE_CONFIG_BACKUP_MAX_KEEP;
  const dir = claudeConfigBackupDir(claudeGrantTarget);
  const removed: string[] = [];
  const kept: string[] = [];

  let entries: string[];
  try {
    entries = f.readdirSync(dir);
  } catch {
    return { removed, kept }; // no backups dir yet — nothing to bound, best-effort
  }

  const byEpochDesc = entries
    .filter((name) => name.startsWith(CLAUDE_CONFIG_BACKUP_PREFIX))
    .map((name) => {
      const epoch = Number(name.slice(CLAUDE_CONFIG_BACKUP_PREFIX.length));
      return { name, epoch: Number.isFinite(epoch) ? epoch : 0 };
    })
    .sort((a, b) => b.epoch - a.epoch);

  byEpochDesc.forEach(({ name }, i) => {
    if (i < maxKeep) {
      kept.push(name);
      return;
    }
    try {
      f.rmSync(join(dir, name), { force: true });
      removed.push(name);
    } catch {
      kept.push(name); // a permissions hiccup on one entry never blocks the rest
    }
  });

  return { removed, kept };
}

/** Inspect `.git` symlinks themselves with `lstat`. A vanished entry fails closed as a worktree
 *  pointer in {@link isRepositoryShaped}; genuine read errors such as EACCES still throw. */
function defaultIsDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** Non-directories disqualify as linked-worktree `gitdir:` pointers (fail-closed); clone directories
 *  must contain `HEAD`. TRAP: an empty `/tmp/.git` refused every fleet worker home on 2026-09-06,
 *  despite green CI. Falsifier: test/worker-home.test.ts. */
function isRepositoryShaped(
  gitEntry: string,
  exists: (path: string) => boolean,
  isDirectory: (path: string) => boolean,
): boolean {
  if (!isDirectory(gitEntry)) return true;
  return exists(join(gitEntry, "HEAD"));
}

/** W1-T2633: PURE — walks `homePath`'s own ancestors, from `homePath` to the filesystem root, and
 *  returns the first `.git` entry found or `undefined`. INVARIANT: a `.git` entry is either a
 *  DIRECTORY (a clone) or a FILE (a linked worktree's `gitdir:` pointer) and both disqualify the home
 *  equally. Walking ancestors needs no repo path threaded through, so every caller gets the guard. */
export function gitWorkTreeAncestor(
  homePath: string,
  exists: (path: string) => boolean = existsSync,
  isDirectory: (path: string) => boolean = defaultIsDirectory,
): string | undefined {
  let dir = resolve(homePath);
  for (;;) {
    const gitEntry = join(dir, ".git");
    if (exists(gitEntry) && isRepositoryShaped(gitEntry, exists, isDirectory)) return gitEntry;
    const parent = dirname(dir);
    if (parent === dir) return undefined; // reached the filesystem root — no work tree found
    dir = parent;
  }
}

/** W1-T2633: thrown by {@link materializeWorkerHome} BEFORE anything is written, when the resolved
 *  worker home would land inside a git work tree. Refusing is the loud failure and writing is the
 *  silent one. `workerHome` and `gitAncestor` are carried on the error, so a caller can assert. */
export class WorkerHomePlacementError extends Error {
  override name = "WorkerHomePlacementError";
  constructor(
    public readonly workerHome: string,
    public readonly gitAncestor: string,
  ) {
    super(
      `worker home ${workerHome} resolves inside a git work tree (found ${gitAncestor}) — refusing ` +
        "to materialize rc files or symlinks into a tracked tree. A worker home must never be " +
        "inside a git work tree; point workerHomeRoot (or root) somewhere outside every checkout.",
    );
  }
}

/** Spawn entry point: publish the narrow real-home grant before materialization resolves `.claude`.
 * Keep the placement refusal ahead of the seed so an invalid worker home writes nothing. */
export function materializeSpawnWorkerHome(opts: Parameters<typeof materializeWorkerHome>[0]): WorkerHomePlan {
  const gitAncestor = gitWorkTreeAncestor(opts.workerHome, opts.exists ?? existsSync);
  if (gitAncestor) throw new WorkerHomePlacementError(opts.workerHome, gitAncestor);
  seedClaudeFleetCredentials({ realHome: opts.realHome });
  return materializeWorkerHome(opts);
}

/** Materialize a {@link WorkerHomePlan} on disk: keep user rc files blank, write the generated login
 *  profile that clears host-profile aliases and functions, and symlink each real-HOME path back in.
 *  Bash reads /etc/profile before ~/.bash_profile; see
 *  https://www.gnu.org/software/bash/manual/html_node/Bash-Startup-Files.html and
 *  https://www.gnu.org/software/gawk/manual/html_node/Shell-Startup-Files.html.
 *  INVARIANT: a stale rc file is truncated, never preserved — this directory is Remudero-owned, so a
 *  prior run's leftovers are debris and not operator content.
 *  INVARIANT: best-effort per symlink. An absent source is skipped rather than thrown, because
 *  isolation must not depend on every optional tool being installed; a correct link is left alone; one
 *  pointing elsewhere is replaced. W1-T2633: REFUSES when `opts.workerHome` is in a git work tree. */
export function materializeWorkerHome(opts: {
  workerHome: string;
  realHome: string;
  /** See {@link workerHomePlan} — the W1-T235 dedicated worker keychain. */
  workerKeychainPath?: string;
  /** See {@link workerHomePlan} — injectable for the W1-T505 `.claude` narrowing's tests. */
  exists?: (path: string) => boolean;
  /** See {@link workerHomePlan} — W1-T15510's private `.claude` applies off darwin. */
  platform?: string;
}): WorkerHomePlan {
  const gitAncestor = gitWorkTreeAncestor(opts.workerHome, opts.exists ?? existsSync);
  if (gitAncestor) {
    throw new WorkerHomePlacementError(opts.workerHome, gitAncestor);
  }

  const plan = workerHomePlan(opts);

  mkdirSync(plan.workerHome, { recursive: true });
  for (const rc of plan.rcFiles) {
    // Truncate every time; prior emptiness is not trusted.
    writeFileSync(rc, "");
  }
  // Reassert the cleanup even when a reused worker home carries a stale login profile.
  writeFileSync(plan.loginProfile ?? join(plan.workerHome, WORKER_HOME_LOGIN_PROFILE), WORKER_HOME_LOGIN_PROFILE_SCRIPT);
  if (plan.claudeSecureStorageDir) preparePrivateClaudeSlot(plan.workerHome, plan.claudeSecureStorageDir);

  const outcomes: WorkerHomeGrantOutcome[] = [];
  for (const link of plan.symlinks) {
    const relFrom = relative(plan.workerHome, link.from);
    if (!existsSync(link.to)) {
      // Missing optional targets are silently skipped; isolation must work without those tools.
      outcomes.push({ relFrom, to: link.to, state: "absent" });
      continue;
    }
    let displacedTo: string | undefined;
    try {
      const st = lstatSync(link.from);
      if (st.isSymbolicLink() && readlinkSync(link.from) === link.to) {
        outcomes.push({ relFrom, to: link.to, state: "already" });
        continue; // already correct
      }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        // A directory defeats unlink + symlink with EEXIST. Move it aside, never delete CLI evidence.
        // Why: docs/forensics/worker-home.md#a-real-directory-in-the-slot.
        displacedTo = `${link.from}.displaced-${Date.now()}-${randomBytes(3).toString("hex")}`;
        renameSync(link.from, displacedTo);
      } else {
        // Something occupies the slot but points at the WRONG target (a stale symlink from a moved
        // real HOME, or debris) — clear it so the create below self-heals instead of no-oping EEXIST.
        unlinkSync(link.from);
      }
    } catch {
      // Does not exist yet, or could not be cleared — fall through to the create attempt below,
      // which is what reports the real outcome.
    }
    mkdirSync(dirname(link.from), { recursive: true });
    try {
      symlinkSync(link.to, link.from);
      outcomes.push(
        displacedTo
          ? { relFrom, to: link.to, state: "displaced", displacedTo }
          : { relFrom, to: link.to, state: "linked" },
      );
    } catch (e) {
      // Races or uncleared debris lose capability, so report failure; rc files still isolate.
      outcomes.push({
        relFrom,
        to: link.to,
        state: "failed",
        reason: String((e as Error)?.message ?? e),
        ...(displacedTo ? { displacedTo } : {}),
      });
    }
  }

  // A link in a REVOKED slot is cleared even when an earlier materialization made it, so a reused home
  // stops reaching the operator's gh config the moment this module stops granting it. A slot that
  // cannot even be inspected throws: a revocation nobody could confirm is not one.
  for (const rel of REVOKED_WORKER_HOME_GRANTS) {
    const slot = join(plan.workerHome, rel);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(slot);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue; // nothing can sit in the slot
      throw e;
    }
    if (st.isSymbolicLink()) unlinkSync(slot);
  }

  // W1-T981: bound the CLI's own `.claude.json` backups at the SAME resolved grant target this call
  // just symlinked `.claude` toward, so the sweep tracks W1-T505's narrowing automatically.
  const claudeConfigBackupSweep = sweepClaudeConfigBackups(plan.claudeGrantTarget!);

  return { ...plan, outcomes, claudeConfigBackupSweep };
}

// ── W1-T170: per-run/per-spawn worker HOMES (the singleton does not survive concurrency) ──
// INVARIANT: every concurrent worker gets its own home, with its own empty rc files and its own
// keychain/.claude/.gitconfig symlinks. TRAP: two overlapping spawns truncating and symlinking the
// SAME rc files and keychain slot turn #100's deterministic, already-fixed HOME-relative keychain miss
// into an intermittent one. // Why: docs/forensics/worker-home.md#per-run-worker-homes (W1-T170).

const workerHomeFsOps = { existsSync, rmSync, readdirSync, statSync, readFileSync };
type WorkerHomeFsOps = typeof workerHomeFsOps;
const workerHomeFsOpsAsync = { readdir, readFile, rm, stat };
type WorkerHomeFsOpsAsync = typeof workerHomeFsOpsAsync;

/** W1-T2463: the delimiter between a per-spawn worker home's `runId` component and its per-spawn
 *  uniqueness token. INVARIANT: a dot can never collide with a runId's own characters — every runId in
 *  this repo is `${wordOrTaskId}-${Date.now()}` — so {@link stripPerSpawnToken}'s split is
 *  unambiguous. */
const PER_SPAWN_TOKEN_SEP = ".";

/** W1-T2463: the reverse of {@link perRunWorkerHomeDir}'s `perSpawn` encoding — strips a trailing
 *  `${PER_SPAWN_TOKEN_SEP}<token>` so {@link sweepStaleWorkerHomes}'s lookups compare against the SAME
 *  id the spawn was given. A suffix with no separator round-trips unchanged. */
function stripPerSpawnToken(suffix: string): string {
  const i = suffix.indexOf(PER_SPAWN_TOKEN_SEP);
  return i === -1 ? suffix : suffix.slice(0, i);
}

/** The per-spawn worker HOME: `<workerHomeRoot>-<id>`, a SIBLING of the singleton root — never the
 *  root itself, never nested under it (see {@link isReapableWorkerHome}, which enforces that on reap).
 *  INVARIANT: no two overlapping spawns ever share a home. `id` prefers the caller's `runId` because
 *  it is durable and legible in `ps` and logs, but an absent one falls back to a fresh `randomUUID()`.
 *  W1-T2463: `opts.perSpawn` appends a token after `id`, so two spawns sharing one runId still get
 *  distinct homes. // Why: docs/forensics/worker-home.md#perrunworkerhomedir (W1-T170, W1-T2463). */
export function perRunWorkerHomeDir(
  workerHomeRoot: string,
  runId?: string,
  opts: { perSpawn?: boolean; spawnToken?: () => string } = {},
): string {
  const id = runId && runId.length > 0 ? runId : randomUUID();
  if (!opts.perSpawn) return `${workerHomeRoot}-${id}`;
  const token = (opts.spawnToken ?? randomUUID)();
  return `${workerHomeRoot}-${id}${PER_SPAWN_TOKEN_SEP}${token}`;
}

/** `true` IFF `target` is exactly `<root>-<nonempty-suffix>` — a per-spawn SIBLING of the singleton
 *  root, one segment, no traversal. INVARIANT: guards {@link reapWorkerHome} so a malformed target can
 *  never remove the singleton root or anything outside its own sibling. */
export function isReapableWorkerHome(root: string, target: string): boolean {
  const rootResolved = resolve(root);
  const t = resolve(target);
  if (t === rootResolved) return false; // never the singleton root itself
  const prefix = `${rootResolved}-`;
  if (!t.startsWith(prefix)) return false;
  const suffix = t.slice(prefix.length);
  return suffix.length > 0 && !suffix.includes("/");
}

export interface WorkerHomeReapResult {
  reaped: boolean;
  target?: string;
  reason?: string;
}

/** Best-effort reap of ONE per-spawn worker home, called at spawn teardown on EVERY exit path
 *  including a thrown error — the `withTempDir` discipline (W1-T115/W1-T131) applied to a resource
 *  that must not accumulate. Guarded by {@link isReapableWorkerHome}; never throws. */
export function reapWorkerHome(
  root: string,
  target: string,
  opts: { fsImpl?: Partial<WorkerHomeFsOps> } = {},
): WorkerHomeReapResult {
  try {
    const f = { ...workerHomeFsOps, ...opts.fsImpl };
    if (!isReapableWorkerHome(root, target)) return { reaped: false, target, reason: "guard-rejected" };
    if (!f.existsSync(target)) return { reaped: false, target, reason: "absent" };
    f.rmSync(target, { recursive: true, force: true });
    return { reaped: true, target };
  } catch (e) {
    return { reaped: false, target, reason: String((e as Error)?.message ?? e) };
  }
}

/** Default age ceiling for {@link sweepStaleWorkerHomes}: 24h — matches the other boot sweeps
 *  (lib/tmp.ts's `sweepStaleTempDirs`, lib/worker-scratch.ts's `sweepStaleWorkerScratch`). W1-T1064:
 *  this is the BACKSTOP for a candidate whose run id resolves to nothing, not the primary signal. */
export const DEFAULT_WORKER_HOME_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface WorkerHomeSweepOpts {
  /** {@link sweepStaleWorkerHomesAsync} only: the awaited fs surface (tests). Defaults to `node:fs/promises`. */
  fsAsync?: Partial<WorkerHomeFsOpsAsync>;
  /** Reap a worker-home dir older than this, when its run id resolves to nothing — no live lock and
   *  no terminal ledger verdict. Default 24h. */
  maxAgeMs?: number;
  /** Injectable clock (tests). Defaults to Date.now. */
  now?: () => number;
  fsImpl?: Partial<WorkerHomeFsOps>;
  /** W1-T1064: where `state/inflight/*.lock` files live — checked for a lock naming a candidate's run
   *  id BEFORE anything is removed, since a live lock keeps the home regardless of age. Defaults to
   *  `<dirname(root)>/state/inflight`, so every existing caller gets the predicate unchanged. */
  inflightDir?: string;
  /** W1-T1064: the ledger checked for a terminal `verdict` line naming a candidate's run id — the ONLY
   *  thing that authorises removing a home before the age ceiling. Defaults to
   *  `<dirname(root)>/state/ledger.ndjson`. */
  ledgerPath?: string;
  /** The config root whose `state/` holds the inflight locks and the ledger, when the homes were
   *  relocated off it (RMD_WORKER_HOME_DIR). Defaults to `dirname(root)`. */
  stateRoot?: string;
  /** W1-T1064: print before clearing, always — called once per removal naming the home, its run id and
   *  the evidence that judged it dead, and once at the end of EVERY pass including the zero-removed
   *  case, so a pass that found nothing stale never reads the same as one that never ran. */
  log?: (step: string, fields: Record<string, unknown>) => void;
}

export interface WorkerHomeSweepSummary {
  removed: string[];
  kept: string[];
}

/** W1-T1064: `true` iff `inflightDir` holds a `*.lock` whose `run_id` names `runId` — a POSITIVE
 *  liveness signal that is file-based and survives a restart, unlike a live-pid check. INVARIANT: an
 *  ABSENT result proves nothing, because `sweepStaleInflightLocks` (inflight-lock.ts) reaps stale
 *  locks on its own schedule, so {@link sweepStaleWorkerHomes} uses this only to KEEP. */
function findLiveInflightLockForRun(inflightDir: string, runId: string, f: WorkerHomeFsOps): boolean {
  let entries: string[];
  try {
    entries = f.readdirSync(inflightDir);
  } catch {
    return false; // absent/unreadable inflight dir — proves nothing either way
  }
  for (const entry of entries) {
    if (!entry.endsWith(".lock")) continue;
    let raw: string;
    try {
      raw = f.readFileSync(join(inflightDir, entry), "utf8");
    } catch {
      continue; // vanished/unreadable between readdir and read — someone else's concern
    }
    const info = parseInflightLockInfo(raw);
    if (info && info.run_id === runId) return true;
  }
  return false;
}

/** W1-T1064: the run ids for which `ledgerPath` holds a `step: "verdict"` line — the POSITIVE statement of
 *  death that authorises removing a home before the age ceiling. Every `run-task.ts` run stamps that exact
 *  shape on every terminal outcome, so this reads the SAME fact the daemon records, never a second notion
 *  of "done". */
function terminalLedgerVerdicts(ledgerPath: string, f: WorkerHomeFsOps): ReadonlySet<string> {
  let raw: string;
  try {
    raw = f.readFileSync(ledgerPath, "utf8");
  } catch {
    return new Set(); // absent/unreadable ledger — nothing to find
  }
  return runIdsWithVerdict(raw);
}

/** The line scan both ledger readers share, so the sync and awaited sweeps cannot drift. One scan answers for every home a
 *  sweep looks at. Only a line that holds the word is parsed: the ledger's writer never escapes a letter. */
function runIdsWithVerdict(raw: string): ReadonlySet<string> {
  const runIds = new Set<string>();
  for (let at = raw.indexOf("verdict"); at !== -1; ) {
    const newline = raw.indexOf("\n", at);
    const end = newline === -1 ? raw.length : newline;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.slice(raw.lastIndexOf("\n", at) + 1, end));
    } catch {
      parsed = undefined; // torn/unparseable line — dropped, same discipline readLedgerLines applies
    }
    const rec = parsed as { step?: unknown; run_id?: unknown } | null | undefined;
    if (rec?.step === "verdict" && typeof rec.run_id === "string") runIds.add(rec.run_id);
    at = raw.indexOf("verdict", end);
  }
  return runIds;
}

/** Boot-time backstop, mirroring worker-scratch.ts's `sweepStaleWorkerScratch`: reap `<root>-<id>`
 *  homes a crashed process could not reach its own {@link reapWorkerHome} call for. Never throws.
 *  THE PREDICATE (W1-T1064), in order: a live `state/inflight/` lock naming this run id
 *  ({@link findLiveInflightLockForRun}) keeps the home REGARDLESS OF AGE and its absence proves
 *  nothing; then a terminal `verdict` line ({@link terminalLedgerVerdicts}) removes it NOW; anything
 *  else falls back to `maxAgeMs`. The ledger is read once, for the first home with no live lock: a verdict written
 *  after that leaves its home to the next sweep, and every home's own lock is still read just before it is judged. TRAP: age alone let homes accumulate until the disk hit 100% and
 *  tore a ledger write mid-record. // Why: docs/forensics/worker-home.md#sweepstaleworkerhomes. */
export function sweepStaleWorkerHomes(root: string, opts: WorkerHomeSweepOpts = {}): WorkerHomeSweepSummary {
  const f = { ...workerHomeFsOps, ...opts.fsImpl };
  const now = opts.now ?? (() => Date.now());
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_WORKER_HOME_SWEEP_MAX_AGE_MS;
  const log = opts.log;
  const removed: string[] = [];
  const kept: string[] = [];
  const parent = dirname(root);
  const prefix = `${basename(root)}-`;
  const stateRoot = opts.stateRoot ?? parent;
  const inflightDir = opts.inflightDir ?? join(stateRoot, "state", "inflight");
  const ledgerPath = opts.ledgerPath ?? join(stateRoot, "state", LEDGER_FILENAME);

  let entries: string[];
  try {
    entries = f.readdirSync(parent);
  } catch {
    return { removed, kept }; // parent unreadable/absent — best-effort
  }

  let ended: ReadonlySet<string> | undefined;
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = join(parent, name);
    let mtimeMs: number;
    let isDir: boolean;
    try {
      const st = f.statSync(full);
      isDir = st.isDirectory();
      mtimeMs = st.mtimeMs;
    } catch {
      continue; // vanished between readdir and stat — someone else's cleanup won
    }
    if (!isDir) {
      kept.push(name);
      continue;
    }

    // W1-T2463: a per-spawn home's suffix is `<runId>${PER_SPAWN_TOKEN_SEP}<token>` when its call site
    // opted in — strip the token so the lookups below compare against the SAME runId the spawn was
    // given. A pre-W1-T2463 suffix has no separator and round-trips unchanged.
    const runId = stripPerSpawnToken(name.slice(prefix.length));
    if (findLiveInflightLockForRun(inflightDir, runId, f)) {
      kept.push(name); // live run: kept however old — no age check at all (claim 2)
      continue;
    }
    ended ??= terminalLedgerVerdicts(ledgerPath, f);
    if (ended.has(runId)) {
      try {
        f.rmSync(full, { recursive: true, force: true });
        removed.push(name);
        log?.("worker_home_reap.removed", {
          name,
          run_id: runId,
          reason: "terminal-verdict",
          detail: `terminal ledger verdict for run ${runId}, no live inflight lock — removed before the age ceiling`,
        });
      } catch {
        kept.push(name); // a permissions hiccup on one entry never blocks the rest
      }
      continue; // dead run: age is irrelevant once a positive statement of death exists
    }

    // Run id resolves to nothing (no lock, no verdict) — mtime age is the backstop.
    if (now() - mtimeMs <= maxAgeMs) {
      kept.push(name); // recent mtime ⇒ possibly a live spawn this predicate could not resolve
      continue;
    }
    try {
      f.rmSync(full, { recursive: true, force: true });
      removed.push(name);
      log?.("worker_home_reap.removed", {
        name,
        run_id: runId,
        reason: "age-ceiling",
        detail: `no live lock or ledger verdict for run ${runId}; aged past the ${maxAgeMs}ms ceiling`,
      });
    } catch {
      kept.push(name); // a permissions hiccup on one entry never blocks the rest
    }
  }
  log?.("worker_home_reap.summary", { removed: removed.length, kept: kept.length });
  return { removed, kept };
}

/** {@link findLiveInflightLockForRun}, awaited: the same KEEP-only signal. */
async function findLiveInflightLockForRunAsync(inflightDir: string, runId: string, f: WorkerHomeFsOpsAsync): Promise<boolean> {
  let entries: string[];
  try {
    entries = await f.readdir(inflightDir);
  } catch {
    return false; // absent/unreadable inflight dir proves nothing, as the sync read answers
  }
  for (const entry of entries) {
    if (!entry.endsWith(".lock")) continue;
    let raw: string;
    try {
      raw = await f.readFile(join(inflightDir, entry), "utf8");
    } catch {
      continue; // vanished between readdir and read, as the sync read skips it
    }
    if (parseInflightLockInfo(raw)?.run_id === runId) return true;
  }
  return false;
}

/** {@link terminalLedgerVerdicts}, awaited, through the same line scan. */
async function terminalLedgerVerdictsAsync(ledgerPath: string, f: WorkerHomeFsOpsAsync): Promise<ReadonlySet<string>> {
  let raw: string;
  try {
    raw = await f.readFile(ledgerPath, "utf8");
  } catch {
    return new Set(); // absent/unreadable ledger has nothing to find, as the sync read answers
  }
  return runIdsWithVerdict(raw);
}

/**
 * {@link sweepStaleWorkerHomes} OFF THE EVENT LOOP: the same W1-T1064 predicate in the same order
 * (live lock keeps, terminal verdict removes, else the age backstop), the same log rows, with every
 * fs read and removal awaited. Never rejects.
 */
export async function sweepStaleWorkerHomesAsync(root: string, opts: WorkerHomeSweepOpts = {}): Promise<WorkerHomeSweepSummary> {
  const f = { ...workerHomeFsOpsAsync, ...opts.fsAsync };
  const now = opts.now ?? systemClock.now;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_WORKER_HOME_SWEEP_MAX_AGE_MS;
  const log = opts.log;
  const removed: string[] = [];
  const kept: string[] = [];
  const parent = dirname(root);
  const prefix = `${basename(root)}-`;
  const stateRoot = opts.stateRoot ?? parent;
  const inflightDir = opts.inflightDir ?? join(stateRoot, "state", "inflight");
  const ledgerPath = opts.ledgerPath ?? join(stateRoot, "state", LEDGER_FILENAME);
  let entries: string[];
  try {
    entries = await f.readdir(parent);
  } catch {
    return { removed, kept }; // parent unreadable/absent, as the sync sweep answers
  }
  const remove = async (name: string, full: string, fields: Record<string, unknown>): Promise<void> => {
    try {
      await f.rm(full, { recursive: true, force: true });
      removed.push(name);
      log?.("worker_home_reap.removed", { name, ...fields });
    } catch {
      kept.push(name); // a failed removal on one entry never blocks the rest
    }
  };
  let ended: ReadonlySet<string> | undefined;
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = join(parent, name);
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await f.stat(full);
    } catch {
      continue; // vanished between readdir and stat, as the sync sweep skips it
    }
    if (!st.isDirectory()) {
      kept.push(name);
      continue;
    }
    const runId = stripPerSpawnToken(name.slice(prefix.length));
    if (await findLiveInflightLockForRunAsync(inflightDir, runId, f)) {
      kept.push(name);
      continue;
    }
    ended ??= await terminalLedgerVerdictsAsync(ledgerPath, f);
    if (ended.has(runId)) {
      await remove(name, full, {
        run_id: runId,
        reason: "terminal-verdict",
        detail: `terminal ledger verdict for run ${runId}, no live inflight lock — removed before the age ceiling`,
      });
      continue;
    }
    if (now() - st.mtimeMs <= maxAgeMs) {
      kept.push(name);
      continue;
    }
    await remove(name, full, {
      run_id: runId,
      reason: "age-ceiling",
      detail: `no live lock or ledger verdict for run ${runId}; aged past the ${maxAgeMs}ms ceiling`,
    });
  }
  log?.("worker_home_reap.summary", { removed: removed.length, kept: kept.length });
  return { removed, kept };
}

// ── W1-T235: the dedicated worker keychain (WS-7 keychain-unlock gate) ──────
// TRAP: the login keychain holds the `Claude Code-credentials` OAuth item and locks with the
// operator's session, so under the pre-T235 symlink a lock killed every headless spawn at $0 before
// any turn — and, because a credential-dead worker makes zero writes, that death rendered as the
// generic "containment UNPROVEN" misdiagnosis (fired live 2026-07-21).
// INVARIANT: the fleet READS the operator's login keychain exactly once, at provisioning, and NEVER
// unlocks it; every path throws a named class. // Why: docs/forensics/worker-home.md#the-dedicated-worker-keychain.

/** The generic-password service name Claude Code stores its OAuth token under. */
export const WORKER_KEYCHAIN_SERVICE = "Claude Code-credentials";

/** Named failure classes for the credential rung — queryable, not prose. The first four are the macOS
 *  keychain rung's own (W1-T235); the next two are the NON-DARWIN file store's (see
 *  {@link classifyWorkerCredentialFile}), because a file has more ways to be wrong than a keychain and
 *  collapsing them would undo the taxonomy. The last is W1-T2398's: usable now, but too short. */
export type WorkerKeychainReasonClass =
  | "login-keychain-locked"
  | "credential-item-missing"
  | "worker-keychain-unlock-failed"
  | "provision-failed"
  | "credential-file-unreadable"
  | "credential-file-malformed"
  | "credential-file-empty"
  | "credential-too-short-for-run"
  /** R-3: the keychain PROVISIONING LOCK was still held by a holder judged live after this call
   *  waited out `keychainProvisionLockWaitMs`. Named separately from `provision-failed` on
   *  purpose: nothing was attempted and nothing is wrong with the credential — the spawn is
   *  refused because a peer (or an unreclaimable ghost of one) owns the store's lock, which is a
   *  different operator action from any other member of this union. */
  | "keychain-provision-lock-timeout";

/** A credential-NAMED failure out of the worker-keychain rung. INVARIANT: thrown BEFORE any worker
 *  spawns, so a locked or missing credential fails loudly at the spawn boundary instead of spawning a
 *  credential-dead worker whose zero-write death reads as "containment UNPROVEN" (2026-07-21). */
export class WorkerKeychainError extends Error {
  override name = "WorkerKeychainError";
  constructor(
    public readonly reasonClass: WorkerKeychainReasonClass,
    message: string,
  ) {
    super(message);
  }
}

export interface WorkerKeychainPaths {
  /** The dedicated worker keychain DB file. */
  keychainPath: string;
  /** The 0600 file persisting the keychain's password across boots. */
  passwordPath: string;
  /** The 0600 sidecar recording which account identity (an `EnsureWorkerKeychainOpts.accountId` NAME,
   *  never a secret) this store was last provisioned for. A caller that never supplies `accountId`
   *  never touches this file. */
  identityPath: string;
  /** W1-T293: the 0600 sidecar recording the copied credential's OWN `claudeAiOauth.expiresAt` (a
   *  plain epoch-ms NUMBER, never the secret), so `ensureWorkerKeychain` detects staleness without
   *  re-reading the login keychain on every call. Absent when the credential carried no parseable
   *  expiry, in which case the gate reports "unknown". */
  expiryPath: string;
}

/** Canonical locations under the config state dir (`<config.root>/state`). `accountLabel` is an
 *  OPTIONAL, operator-chosen NAME — never a token, never derived from a credential — that partitions
 *  the store per Anthropic account; omitted ⇒ the legacy unlabelled paths, byte for byte. INVARIANT: a
 *  label picks WHICH FILE a store lives at, while `accountId` detects that file's identity drifting. */
export function workerKeychainPaths(stateDir: string, accountLabel?: string): WorkerKeychainPaths {
  const suffix = accountLabel ? `-${accountLabel}` : "";
  return {
    keychainPath: join(stateDir, `remudero-worker${suffix}.keychain-db`),
    passwordPath: join(stateDir, `worker-keychain-password${suffix}`),
    identityPath: join(stateDir, `worker-keychain-account${suffix}`),
    expiryPath: join(stateDir, `worker-keychain-expiry${suffix}`),
  };
}

/** Injectable `security(1)` invoker — tests record argv; the default shells out. */
export type SecurityRunner = (argv: string[]) => string;

const defaultSecurityRunner: SecurityRunner = (argv) =>
  execFileSync("security", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export interface EnsureWorkerKeychainOpts extends WorkerKeychainPaths {
  /** The operator's real login keychain (read ONCE, at provisioning only). */
  loginKeychainPath: string;
  /** Apps granted per-item access to the copied credential (`-T`), e.g. the claude binary. Never `-A` (any-app). */
  grantApps?: string[];
  runner?: SecurityRunner;
  exists?: (path: string) => boolean;
  /** W1-T265: the Anthropic account identity active for THIS call — an `accountUuid`/`emailAddress`
   *  NAME, never a secret. TRAP: never the keychain item's own `acct` attribute, which
   *  account-usage.ts measured to be the OS username, identical across an account switch; the caller
   *  resolves it fresh from `~/.claude.json`. A mismatch against `identityPath` re-provisions. */
  accountId?: string;
  /** W1-T293: injectable clock for the credential-expiry sidecar gate below. Omitted ⇒ `Date.now`.
   *  Appended LAST, like every option below it — no positional caller shifts. */
  now?: () => number;
  /** W1-T293: a token AT OR WITHIN this window of its recorded `expiresAt` is treated as already
   *  stale, so a spawn never races a token that expires mid-run. Omitted ⇒
   *  {@link DEFAULT_CREDENTIAL_EXPIRY_SKEW_MS}. */
  credentialExpirySkewMs?: number;
  /** W1-T293 arm (3): set by the caller when the PRIOR spawn died on the containment preflight's
   *  expiry-named reason — forces THIS call to re-provision even when arm (2)'s sidecar read saw
   *  nothing wrong, because the token expired mid-run. Purely a caller-supplied hint. */
  priorSpawnCredentialExpired?: boolean;
  /** W1-T2398: how long (ms) the caller expects THIS run to take — the dispatcher's own estimate, never
   *  derived in here. Omitted ⇒ behavior is byte-for-byte what it was before this option, and this
   *  function never refuses on run length. Supplied, it does two things inside the already-running gate
   *  below, with no new fetch and no re-authentication. (1) It WIDENS the skew fed to
   *  {@link classifyCredentialSidecar} to `Math.max(skew, expectedRunMs)`, so the constant becomes a
   *  FLOOR. (2) It then THROWS `credential-too-short-for-run` rather than spawning doomed to lose auth. */
  expectedRunMs?: number;
  /** W1-T15917: the long-lived setup token (`CLAUDE_CODE_OAUTH_TOKEN`), which the CLI ranks above the keychain credential.
   *  Set and non-empty, this call never reads the login keychain: a headless (ssh) session, whose login keychain is
   *  locked, still spawns. Omitted, the keychain path runs as before: only the spawn path (worker.ts) passes the token, so
   *  the boot rung, the recovery drill and the keychain suites never pick up an exported token. Appended LAST. */
  envToken?: string;
}

/** Why THIS call did (or didn't) provision — the switch's audit trail (W1-T265), now also naming a
 *  same-account copy that went stale on its own clock (W1-T293). */
export type WorkerKeychainProvisionReason = "absent" | "identity-changed" | "credential-expired" | "skipped";

export interface WorkerKeychainSummary {
  keychainPath: string;
  /** `true` when THIS call created + populated the keychain. */
  provisioned: boolean;
  unlocked: true;
  /** The `accountId` this call compared and stamped, mirrored from the opt of the same name — a NAME,
   *  never a credential value. `undefined` when the caller never supplied one. */
  account_label?: string;
  /** `"absent"` (nothing existed) | `"identity-changed"` (mismatch) | `"skipped"` (matched, or no accountId supplied). */
  reason: WorkerKeychainProvisionReason;
  /** W1-T2398: `recordedExpiresAt - now` for the credential THIS call is handing out, measured at the
   *  check below and independent of whether `opts.expectedRunMs` was supplied, so a caller logging this
   *  field makes the rate answerable off-host. `undefined` exactly when no numeric expiry is known. */
  observedHeadroomMs?: number;
  /** W1-T15917: which credential the worker authenticates with: the setup token from the environment, or the keychain copy. */
  credential?: "oauth-token" | "keychain";
}

function classifyLoginReadError(err: unknown): WorkerKeychainReasonClass {
  const text = String((err as Error)?.message ?? err);
  if (/interaction is not allowed/i.test(text)) return "login-keychain-locked";
  if (/could not be found/i.test(text)) return "credential-item-missing";
  return "provision-failed";
}

/** Default FLOOR, not the whole margin — see `EnsureWorkerKeychainOpts.expectedRunMs` (W1-T2398). A
 *  stored token AT OR WITHIN this window of its recorded `expiresAt` is treated as already stale.
 *  TRAP: on its own this answers only "is this credential expired NOW" — a spawn holding six minutes
 *  of credential passes a bare five-minute check and loses it six minutes in. */
export const DEFAULT_CREDENTIAL_EXPIRY_SKEW_MS = 5 * 60 * 1000;

/** Pure: pull `claudeAiOauth.expiresAt` (epoch ms) out of the RAW secret the login keychain's
 *  `Claude Code-credentials` item carries. VERIFIED FROM SOURCE against a live host's
 *  `~/.claude/.credentials.json`, byte-identical to what `find-generic-password -w` returns.
 *  INVARIANT: `undefined` for anything else, and callers must never invent a field for it. */
export function extractCredentialExpiryMs(secret: string): number | undefined {
  if (!secret || secret.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    return undefined;
  }
  const expiresAt = (parsed as { claudeAiOauth?: { expiresAt?: unknown } } | null)?.claudeAiOauth?.expiresAt;
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : undefined;
}

/** Verdict of the cheap, sidecar-only arm-2 staleness read, below. */
export type CredentialSidecarVerdict = "unknown" | "fresh" | "expired" | "broken";

/** Pure: parse a RECORDED expiry-sidecar value into its epoch-ms number, or `undefined` for anything
 *  that isn't one. Factored out so {@link classifyCredentialSidecar} and W1-T2398's headroom read
 *  share the exact parse, never a second hand-rolled copy. */
function parseSidecarExpiryMs(recorded: string | undefined): number | undefined {
  if (recorded === undefined) return undefined;
  const trimmed = recorded.trim();
  if (trimmed === "") return undefined;
  const expiresAt = Number(trimmed);
  return Number.isFinite(expiresAt) ? expiresAt : undefined;
}

/** Pure: classify a RECORDED expiry-sidecar value (never the credential itself) against a clock and
 *  skew. `undefined` — no sidecar file — is `"unknown"`: arm (2) has nothing to say and only arm (3)'s
 *  explicit hint can force a re-provision. INVARIANT: a present-but-empty or non-numeric value is
 *  `"broken"` — the #29896 wipe shape at the sidecar layer — and never reads as healthy. */
export function classifyCredentialSidecar(
  recorded: string | undefined,
  opts: { nowMs: number; skewMs: number },
): CredentialSidecarVerdict {
  if (recorded === undefined) return "unknown";
  if (recorded.trim() === "") return "broken";
  const expiresAt = parseSidecarExpiryMs(recorded);
  if (expiresAt === undefined) return "broken";
  return opts.nowMs + opts.skewMs >= expiresAt ? "expired" : "fresh";
}

// ── recon-cloud-workers-spike stop 6: the NON-DARWIN credential rung ────────
// WHAT THIS CLOSES: a credential-dead worker is not silent on Linux — `probeContainment`
// (containment.ts) already classifies the death. What Linux lacks is the darwin rung's TIMING and
// COST: reading the credential before anything spawns costs a file read, not a probe worker on every
// dispatch attempt, forever. INVARIANT: expiry is NOT a failure here. On darwin an expired credential
// triggers re-provisioning; on Linux the file IS the source and the CLI refreshes it, so throwing on
// a past `expiresAt` would fire a bound on a healthy condition (W1-T312, W1-T380, W1-T382).

/** Where the non-darwin credential store lives — the path the CLI documents, and the SAME directory
 *  `WORKER_HOME_SYMLINKS` already grants into every per-run worker HOME (measured at spawn time: the
 *  grant materialises and the file is readable from inside the worker). */
export function sharedClaudeCredentialDir(realHome: string): string {
  return join(realHome, CLAUDE_REL, "fleet-auth", "claude");
}

export function workerClaudeCredentialDir(
  realHome: string,
  exists: (path: string) => boolean = existsSync,
): string {
  // The parent .claude mount is already shared by the fleet containers. This optional private
  // child shares both the credential and native primary/legacy refresh locks without granting
  // the operator's surrounding history or App key into a worker HOME.
  const shared = sharedClaudeCredentialDir(realHome);
  if (exists(shared)) return shared;
  const narrowed = join(realHome, WORKER_CLAUDE_CREDENTIAL_DIR_RELPATH);
  return exists(narrowed) ? narrowed : join(realHome, CLAUDE_REL);
}

export function workerCredentialFilePath(realHome: string): string {
  return join(workerClaudeCredentialDir(realHome), ".credentials.json");
}

/** {@link classifyWorkerCredentialFile}'s verdict. `usable` carries the expiry when the file states
 *  one — `undefined` means the file does not say, which is NOT a failure (see
 *  {@link extractCredentialExpiryMs}'s "never invent a field" contract). */
export type WorkerCredentialFileVerdict =
  | { kind: "usable"; expiresAtMs?: number }
  | { kind: "unusable"; reasonClass: WorkerKeychainReasonClass; detail: string };

/** PURE (given a reader): classify the non-darwin credential file. Distinct observations and answers,
 *  none collapsed — the same null/empty discipline `readLedgerLines` and `GitHub.readFailed` keep.
 *  ENOENT is `credential-item-missing`, the SAME class the darwin rung uses because it is the same
 *  fact; any other throw is `credential-file-unreadable`, because a permissions problem is not an
 *  absence; non-JSON bytes are `credential-file-malformed`, as is JSON with no `claudeAiOauth` object.
 *  An object holding no access or refresh token is `credential-file-empty`.
 *  TRAP: a file was observed holding only an `mcpOAuth` section, which a file-exists check waves
 *  through. Credential presence permits native renewal; expiry is reported, never refused. */
export function classifyWorkerCredentialFile(read: () => string): WorkerCredentialFileVerdict {
  let raw: string;
  try {
    raw = read();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT"
      ? { kind: "unusable", reasonClass: "credential-item-missing", detail: "no credential file at that path" }
      : { kind: "unusable", reasonClass: "credential-file-unreadable", detail: `read failed (${code ?? "unknown"})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "unusable", reasonClass: "credential-file-malformed", detail: "file is not valid JSON" };
  }
  const oauth = (parsed as { claudeAiOauth?: unknown } | null)?.claudeAiOauth;
  if (typeof oauth !== "object" || oauth === null || Array.isArray(oauth)) {
    return {
      kind: "unusable",
      reasonClass: "credential-file-malformed",
      detail: "file parses but carries no claudeAiOauth section — it holds no Claude credential",
    };
  }
  const credential = oauth as { accessToken?: unknown; refreshToken?: unknown };
  const hasToken = [credential.accessToken, credential.refreshToken]
    .some((token) => typeof token === "string" && token.trim().length > 0);
  if (!hasToken) return {
    kind: "unusable", reasonClass: "credential-file-empty",
    detail: "claudeAiOauth holds neither an access credential nor a refresh credential",
  };
  // REUSED, never re-derived: the SAME extractor the darwin sidecar path runs against the keychain
  // secret, which its own doc records as byte-identical in shape to this file.
  return { kind: "usable", expiresAtMs: extractCredentialExpiryMs(raw) };
}

/** The non-darwin analogue of {@link ensureWorkerKeychain}'s refusal half: throw
 *  {@link WorkerKeychainError} with a named class BEFORE any worker spawns, so an unusable credential
 *  costs a file read rather than a probe worker. INVARIANT: `read` is injectable for tests, but the
 *  default is the real `readFileSync` and the suite drives THAT against real fixtures. */
export function assertWorkerCredentialFile(
  path: string,
  read: (p: string) => string = (p) => readFileSync(p, "utf8"),
  envToken: string | undefined = process.env.CLAUDE_CODE_OAUTH_TOKEN,
): number | undefined {
  const verdict = classifyWorkerCredentialFile(() => read(path));
  // A TOKEN IS A CREDENTIAL TOO (impl-ED). INVARIANT: the refusal below still fires when NEITHER
  // credential exists — what was wrong was the guard's REACH, not the guard: it tested only for the
  // `/login` file and so refused every container authenticated the one way a container can be. The
  // CLI's documented precedence ranks this env var ABOVE the `/login` credential. KNOWN GAP, not
  // solved here: a bare token carries no `claudeAiOauth.expiresAt`, so the fleet's expiry machinery is
  // BLIND to it — a worker runs for a year, then every dispatch fails at once, with no warning.
  if (verdict.kind === "unusable" && typeof envToken === "string" && envToken.length > 0) {
    return undefined;
  }
  if (verdict.kind === "unusable") {
    throw new WorkerKeychainError(
      verdict.reasonClass,
      `worker credential: ${verdict.detail} (${path}) — refusing to spawn a credential-dead worker`,
    );
  }
  return verdict.expiresAtMs;
}

// W1-T293 arm (6): NO HOT LOOP. Module-level and per-boot, so a daemon whose LOGIN token is dead
// escalates ONCE per keychainPath and every later credential-expired call in the same boot fails fast
// on the remembered reason class without touching `security` again. Scoped to the credential-expired
// trigger only: the absent and identity-changed arms keep their unbounded behavior.
const MAX_CREDENTIAL_RECOVERY_ATTEMPTS = 1;
const credentialRecoveryFailures = new Map<string, { count: number; lastReasonClass: WorkerKeychainReasonClass }>();

// ── W1-T339: serialize ONLY the provisioning branch, not the whole function ────
// WHAT IS ALREADY SAFE: the password write is atomic (`wx`) and converges losers onto the winner's
// password, and the steady-state read path costs one fs read and two idempotent `security` calls.
// WHAT IS NOT: the provisioning branch DELETES and recreates the store, so two lanes both deciding to
// (re-)provision would have one lane's `rmSync` pull the store out from under the other mid-write,
// which presents as flaky auth rather than as a lock bug. INVARIANT: unlike `acquireInflightLock`,
// a live holder here means "a peer is provisioning THIS keychain right now", so this lock WAITS and
// converges rather than throwing. // Why: docs/forensics/worker-home.md#the-provisioning-lock.

/** `<keychainPath>.provision.lock` — co-located with the store it guards, so the lock is scoped per
 *  keychain (a labelled per-account store never serializes against an unrelated one) and is
 *  discoverable next to the file it protects. */
export function keychainProvisionLockPath(keychainPath: string): string {
  return `${keychainPath}.provision.lock`;
}

interface KeychainProvisionLockInfo {
  pid: number;
  /** R-3: writer's `os.hostname()`; pids mean nothing across hosts.
   *  {@link isHolderStale} skips its host rung for legacy records without this field. */
  host?: string;
  startedAt: string;
}

function parseKeychainProvisionLockInfo(raw: string): KeychainProvisionLockInfo | null {
  try {
    const o = JSON.parse(raw);
    return typeof o?.pid === "number" ? (o as KeychainProvisionLockInfo) : null;
  } catch {
    return null;
  }
}

/** Blocking synchronous sleep (`ensureWorkerKeychain` is synchronous end to end, so the wait loop
 *  below cannot `await`). `Atomics.wait` on a throwaway `SharedArrayBuffer` is the standard Node idiom
 *  — no native dependency, no busy-spin burning CPU between polls. */
function defaultSleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** How often a waiting loser re-checks whether the provisioning lock has freed up. */
const KEYCHAIN_PROVISION_LOCK_POLL_MS = 20;

export interface KeychainProvisionLockHandle {
  readonly path: string;
  /** Idempotent — safe from a `finally`. */
  release(): void;
}

export interface AcquireKeychainProvisionLockOpts {
  /** Injectable liveness probe, forwarded to {@link isHolderStale} (tests). Defaults to
   *  {@link defaultIsPidAlive}. */
  isPidAlive?: (pid: number) => boolean;
  /** Injectable process-start-time probe, forwarded to {@link isHolderStale} (tests). Defaults to
   *  fs-race-safe.ts's own `defaultGetProcessStartTime`. */
  getProcessStartTime?: (pid: number) => number | null;
  /** This host's own identity, forwarded to {@link isHolderStale}'s rung 1 (tests). Defaults to
   *  `os.hostname()` — the SAME writer this function records, so the two agree by construction. */
  hostname?: () => string;
  /** Whether THIS process is containerised, forwarded to {@link isHolderStale}'s rung 1 (tests).
   *  Defaults to fs-race-safe.ts's own `defaultInContainer`. */
  inContainer?: () => boolean;
  /** Injectable blocking sleep between polls (tests). Defaults to {@link defaultSleepSyncMs}. */
  sleepSyncMs?: (ms: number) => void;
  /** Injectable clock for the wait deadline below (tests). Defaults to `Date.now`. */
  now?: () => number;
  /** How long (ms) this call may wait on a LIVE holder before throwing. Omitted ⇒
   *  plan/policy.yaml's `keychainProvisionLockWaitMs` row, falling back to
   *  {@link DEFAULT_KEYCHAIN_PROVISION_LOCK_WAIT_MS} when that file cannot be read at all. */
  waitDeadlineMs?: number;
  /** Test-only committed-policy reader: module-relative, memoized `loadDefaultPolicy` otherwise
   *  hides read failures (#978). Follows `acquireInflightLock`'s `__beforeReclaimDelete` convention. */
  __readCommittedWaitMs?: () => number;
}

/** Publish a fully-written lock at `lockPath`, without ever exposing a partial record. A direct
 * `openSync(lockPath, "wx")` followed by `writeSync` left a window where a concurrent peer could
 * read the empty file as malformed and reclaim the lock while its holder was still provisioning.
 * The hard link creates the destination name atomically: a peer sees either no lock or this complete
 * record, and `EEXIST` means a peer has already published its own lock. */
function tryPublishKeychainProvisionLock(lockPath: string, info: KeychainProvisionLockInfo): boolean {
  const stagedPath = `${lockPath}.${process.pid}.${randomUUID()}.stage`;
  let fd: number | undefined;
  try {
    fd = openSync(stagedPath, "wx", 0o600);
    writeSync(fd, JSON.stringify(info, null, 2));
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(stagedPath, lockPath);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(stagedPath);
    } catch {
      // The staging file was never created or has already been cleaned up.
    }
  }
}

/**
 * THE WAIT DEADLINE, resolved from policy through the `??` seam this repo's other policy
 * consumers use (`test/config-reader-seams.test.ts` enforces that shape).
 *
 * WRAPPED, AND THE WRAPPING IS LOAD-BEARING. `loadDefaultPolicy` THROWS on an absent or malformed
 * install policy, and this lock is held on the daemon's own boot path — turning "no readable
 * policy.yaml" into a thrown boot failure would be a worse defect than the one this deadline
 * fixes, and turning it into an unbounded wait would be the SAME one. So an unreadable policy
 * falls back to the committed default, which is the same figure the row itself carries. Same
 * shape, and the same reason, as `serveCommand`'s own `githubEventWakePolicy` read (W1-T2568).
 */
export function resolveKeychainProvisionLockWaitMs(opts: AcquireKeychainProvisionLockOpts): number {
  try {
    return opts.waitDeadlineMs ?? opts.__readCommittedWaitMs?.() ?? loadDefaultPolicy().values.keychainProvisionLockWaitMs;
  } catch (e) {
    // RECORDED, never swallowed: falling back is correct here, but "the committed policy could not
    // be read at all" is a fact about the install, not a routine outcome, and the only place it
    // could otherwise surface is a bound that silently stopped being the operator's. Same
    // visible-trace precedent `reclaimStaleLock`'s own onReclaim/onLostReclaim defaults set.
    console.error(
      `[keychain-provision-lock] could not read the committed keychainProvisionLockWaitMs ` +
        `(${e instanceof Error ? e.message : String(e)}); waiting with the built-in default ` +
        `${DEFAULT_KEYCHAIN_PROVISION_LOCK_WAIT_MS}ms instead`,
    );
    // No `opts.waitDeadlineMs ??` here: `??` short-circuits, so a caller-supplied deadline never
    // reaches `loadDefaultPolicy` at all and this branch is only ever entered with none.
    return DEFAULT_KEYCHAIN_PROVISION_LOCK_WAIT_MS;
  }
}

/** Acquire the exclusive provisioning lock for `keychainPath`, WAITING (never letting the caller
 *  proceed uncoordinated) while a live peer holds it — but only up to a DEADLINE, past which it
 *  throws {@link WorkerKeychainError} naming the holder it waited on.
 *  INVARIANT: a stale lock — its holder judged dead by the shared {@link isHolderStale}, or its file
 *  unreadable — is reclaimed via {@link reclaimStaleLock}, so a crashed provisioner cannot wedge every
 *  later dispatch. TRAP (R-3): judging staleness by `!isPidAlive(held.pid)` alone let a REUSED pid
 *  read as live forever, and the wait itself had no bound — `Atomics.wait` blocks the daemon's EVENT
 *  LOOP, so an unreclaimable lock froze the whole process. The uncontended path is unchanged: no
 *  policy read, no clock sample, no deadline until this call meets a live holder.
 *  // Why: docs/forensics/worker-home.md#acquirekeychainprovisionlock (R-3, W1-T339, W1-T368). */
export function acquireKeychainProvisionLock(
  keychainPath: string,
  opts: AcquireKeychainProvisionLockOpts = {},
): KeychainProvisionLockHandle {
  const isAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const sleep = opts.sleepSyncMs ?? defaultSleepSyncMs;
  const now = opts.now ?? Date.now;
  const lockPath = keychainProvisionLockPath(keychainPath);
  const info: KeychainProvisionLockInfo = {
    pid: process.pid,
    host: (opts.hostname ?? hostname)(),
    startedAt: new Date(now()).toISOString(),
  };
  mkdirSync(dirname(lockPath), { recursive: true });

  // Set on the FIRST live holder this call meets, never before — see the doc above on keeping the
  // uncontended path free of both the policy read and the clock sample.
  let waitDeadlineAt: number | undefined;

  for (;;) {
    if (tryPublishKeychainProvisionLock(lockPath, info)) break;
    const result = reclaimStaleLock(lockPath, {
      parseHolder: parseKeychainProvisionLockInfo,
      isStale: (held) =>
        isHolderStale(held, {
          isPidAlive: isAlive,
          getProcessStartTime: opts.getProcessStartTime,
          hostname: opts.hostname,
          inContainer: opts.inContainer,
        }),
    });
    if (result.outcome === "live") {
      // A live peer is provisioning THIS store right now — WAIT and re-check rather than proceeding
      // alongside it. Its own release, or the next pass reclaiming its now-stale lock, is what
      // ordinarily ends this; the deadline is what ends it when neither ever happens.
      if (waitDeadlineAt === undefined) waitDeadlineAt = now() + resolveKeychainProvisionLockWaitMs(opts);
      if (now() >= waitDeadlineAt) {
        const held = result.holder;
        throw new WorkerKeychainError(
          "keychain-provision-lock-timeout",
          `worker-keychain provisioning lock ${lockPath} is still held after waiting for it: holder pid ` +
            `${held.pid}${held.host ? ` on host ${held.host}` : " (no host recorded)"}, started ${held.startedAt}. ` +
            `Refusing to wait longer — this wait is synchronous and blocks the daemon's event loop, so an ` +
            `unbounded one freezes the process outright. If that holder is genuinely gone, removing ${lockPath} ` +
            `releases it; if it is on another host, this process is correct never to reclaim it.`,
        );
      }
      sleep(KEYCHAIN_PROVISION_LOCK_POLL_MS);
      continue;
    }
    // "missing" | "reclaimed" | "lost" → loop back and retry the atomic publish.
  }

  let released = false;
  return {
    path: lockPath,
    release() {
      if (released) return;
      released = true;
      try {
        unlinkSync(lockPath);
      } catch {
        // already gone — idempotent
      }
    },
  };
}

/** What {@link deriveProvisionGate} decided, read-only — never mutates anything. */
interface ProvisionGate {
  identityChanged: boolean;
  credentialExpired: boolean;
  credentialSidecarBroken: boolean;
  treatAsAbsent: boolean;
  needsProvisioning: boolean;
  /** W1-T2398: parsed sidecar epoch ms for an existing, identity-matched store, independent of skew.
   *  Measures steady-state headroom; unparseable expiry stays `undefined`, never invented. */
  recordedExpiresAtMs?: number;
}

/** Read-only W1-T265 identity and W1-T293 expiry gates. W1-T339: evaluate before locking, then
 *  recheck under the lock so losers converge on a concurrent provisioner's result. */
function deriveProvisionGate(opts: EnsureWorkerKeychainOpts, storeExists: boolean): ProvisionGate {
  let identityChanged = false;
  if (storeExists && opts.accountId !== undefined) {
    let recordedId: string | undefined;
    try {
      recordedId = readFileSync(opts.identityPath, "utf8");
    } catch {
      recordedId = undefined;
    }
    identityChanged = recordedId !== opts.accountId;
  }

  let credentialExpired = false;
  let credentialSidecarBroken = false;
  let recordedExpiresAtMs: number | undefined;
  if (storeExists && !identityChanged) {
    // Read + parse ONCE, unconditionally — W1-T2398's headroom below needs the parsed value even on
    // the arm-(3)-forced path, which used to skip this read.
    let recorded: string | undefined;
    try {
      recorded = readFileSync(opts.expiryPath, "utf8");
    } catch {
      recorded = undefined; // no sidecar — predates this feature, or the credential carried no expiry field
    }
    recordedExpiresAtMs = parseSidecarExpiryMs(recorded);
    if (opts.priorSpawnCredentialExpired) {
      credentialExpired = true;
    } else {
      // W1-T2398: skew is a floor; include run length to re-provision credentials expiring mid-run.
      const skewMs = Math.max(opts.credentialExpirySkewMs ?? DEFAULT_CREDENTIAL_EXPIRY_SKEW_MS, opts.expectedRunMs ?? 0);
      const verdict = classifyCredentialSidecar(recorded, { nowMs: (opts.now ?? Date.now)(), skewMs });
      if (verdict === "expired") credentialExpired = true;
      else if (verdict === "broken") credentialSidecarBroken = true; // present-but-empty/unparseable never reads as healthy
    }
  }
  // A broken sidecar means THIS store cannot be trusted — the same remedy as never having provisioned it at all.
  const treatAsAbsent = !storeExists || credentialSidecarBroken;
  return {
    identityChanged,
    credentialExpired,
    credentialSidecarBroken,
    treatAsAbsent,
    needsProvisioning: treatAsAbsent || identityChanged || credentialExpired,
    recordedExpiresAtMs,
  };
}

/** Ensure an unlocked, non-auto-locking worker keychain with its credential item.
 *  Provisioning requires an unlocked login keychain, initially and after account changes (W1-T265).
 *  Steady-state calls touch only the worker store, even when login is locked at cold boot. */
export function ensureWorkerKeychain(opts: EnsureWorkerKeychainOpts): WorkerKeychainSummary {
  // W1-T15917: a set setup token is the credential, as it already is off darwin (assertWorkerCredentialFile). Nothing is
  // read from the login keychain, so a locked one (every ssh session) no longer refuses the spawn. Unset, nothing changes.
  // The caller passes it explicitly, never read ambiently here, so an exported token reaches only the spawn path.
  const envToken = opts.envToken;
  if (typeof envToken === "string" && envToken.trim().length > 0) {
    return { keychainPath: opts.keychainPath, provisioned: false, unlocked: true, account_label: opts.accountId,
      reason: "skipped", credential: "oauth-token" };
  }
  const runner = opts.runner ?? defaultSecurityRunner;
  const exists = opts.exists ?? existsSync;

  // CodeQL #71 (js/file-system-race): exclusive 0600 create makes losers read the winner's password.
  // Check-then-act let concurrent provisioners overwrite the password without re-keying the store.
  let password = randomBytes(32).toString("hex");
  mkdirSync(dirname(opts.passwordPath), { recursive: true });
  try {
    writeFileSync(opts.passwordPath, password, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    password = readFileSync(opts.passwordPath, "utf8"); // a concurrent provisioner won — converge on its password
  }

  let provisioned = false;
  const storeExists = exists(opts.keychainPath);

  // W1-T265/W1-T293 gates via W1-T339: read-only evaluation keeps steady-state calls lock-free.
  let gate = deriveProvisionGate(opts, storeExists);
  // W1-T2398: track expiry from the gate, then peer convergence or our own replacement credential.
  let finalExpiresAtMs = gate.recordedExpiresAtMs;

  // Arm (6): fail fast, without touching the login keychain again, once a credential-expiry recovery
  // has already failed once this boot for this path. Checked before the lock, so a permanently dead
  // login token throws immediately instead of queueing behind the provisioning lock.
  if (gate.credentialExpired) {
    const prior = credentialRecoveryFailures.get(opts.keychainPath);
    if (prior && prior.count >= MAX_CREDENTIAL_RECOVERY_ATTEMPTS) {
      throw new WorkerKeychainError(
        prior.lastReasonClass,
        `worker-keychain credential-expiry recovery already failed ${prior.count} time(s) this boot for ` +
          `${opts.keychainPath} (last: ${prior.lastReasonClass}) — not re-reading the login keychain again ` +
          `until the process restarts. A permanently dead login token escalates ONCE, never re-copies a dead ` +
          `token on every spawn.`,
      );
    }
  }

  // W1-T339: lock only provisioning; steady-state calls stay lock-free.
  if (gate.needsProvisioning) {
    const lock = acquireKeychainProvisionLock(opts.keychainPath);
    try {
      // Recheck under lock: a peer may have provisioned while we waited; do not overwrite its work.
      gate = deriveProvisionGate(opts, exists(opts.keychainPath));
      finalExpiresAtMs = gate.recordedExpiresAtMs;

      if (gate.needsProvisioning) {
        // Read the item (attributes, then secret) BEFORE creating anything, so a locked or missing
        // credential leaves no half-provisioned keychain behind. INVARIANT: the `acct` attribute is
        // copied over unchanged as informational provenance ONLY — account-usage.ts measured it to be
        // the OS username, identical across an account switch — and is never the identity compared.
        let attrs: string;
        let secret: string;
        try {
          attrs = runner(["find-generic-password", "-s", WORKER_KEYCHAIN_SERVICE, opts.loginKeychainPath]);
          secret = runner([
            "find-generic-password",
            "-s",
            WORKER_KEYCHAIN_SERVICE,
            "-w",
            opts.loginKeychainPath,
          ]).replace(/\n$/, "");
        } catch (err) {
          const reasonClass = classifyLoginReadError(err);
          if (gate.credentialExpired) {
            credentialRecoveryFailures.set(opts.keychainPath, {
              count: (credentialRecoveryFailures.get(opts.keychainPath)?.count ?? 0) + 1,
              lastReasonClass: reasonClass,
            });
          }
          throw new WorkerKeychainError(
            reasonClass,
            `worker-keychain provisioning could not read the '${WORKER_KEYCHAIN_SERVICE}' item from the login keychain ` +
              `(${reasonClass}): ${String((err as Error)?.message ?? err)}. ` +
              `Provision while the login keychain is unlocked (an interactive session), then headless spawns no longer need it.`,
          );
        }
        const account = attrs.match(/"acct"<blob>="([^"]*)"/)?.[1] ?? "";
        // Read the replacement credential before removing an existing worker store.
        // A locked/missing login item must leave the prior store and sidecars intact.
        if (exists(opts.keychainPath)) {
          try {
            rmSync(opts.keychainPath, { force: true });
          } catch {
            // A removal failure still surfaces as provision-failed when create-keychain refuses it.
          }
        }
        try {
          runner(["create-keychain", "-p", password, opts.keychainPath]);
          // No -l (lock on sleep) / no -u (lock after timeout): never auto-locks.
          runner(["set-keychain-settings", opts.keychainPath]);
          const grants = (opts.grantApps ?? []).flatMap((app) => ["-T", app]);
          runner([
            "add-generic-password",
            "-a",
            account,
            "-s",
            WORKER_KEYCHAIN_SERVICE,
            "-w",
            secret,
            ...grants,
            opts.keychainPath,
          ]);
          provisioned = true;
        } catch (err) {
          if (gate.credentialExpired) {
            credentialRecoveryFailures.set(opts.keychainPath, {
              count: (credentialRecoveryFailures.get(opts.keychainPath)?.count ?? 0) + 1,
              lastReasonClass: "provision-failed",
            });
          }
          throw new WorkerKeychainError(
            "provision-failed",
            `worker-keychain provisioning failed while creating/populating ${opts.keychainPath}: ` +
              String((err as Error)?.message ?? err),
          );
        }
        if (gate.credentialExpired) credentialRecoveryFailures.delete(opts.keychainPath); // a successful recovery clears the boot-scoped cap
        if (opts.accountId !== undefined) {
          mkdirSync(dirname(opts.identityPath), { recursive: true });
          writeFileSync(opts.identityPath, opts.accountId, { mode: 0o600 });
        }
        // W1-T293: record the freshly-copied secret's OWN expiry (never the secret itself) for the
        // next call's cheap arm-2 read. No parseable `claudeAiOauth.expiresAt` ⇒ clear any stale
        // sidecar rather than misattributing a PREVIOUS copy's timestamp to this one.
        const expiresAtMs = extractCredentialExpiryMs(secret);
        if (expiresAtMs !== undefined) {
          writeFileSync(opts.expiryPath, String(expiresAtMs), { mode: 0o600 });
        } else {
          try {
            unlinkSync(opts.expiryPath);
          } catch {
            // already absent — fine
          }
        }
        // W1-T2398: this IS the freshest copy this call can produce — the value the headroom check
        // below must reason about, not the possibly-stale pre-provision reading.
        finalExpiresAtMs = expiresAtMs;
      }
      // Otherwise converge on the peer's result; the re-derived gate supplies the reported reason.
    } finally {
      lock.release();
    }
  }

  // W1-T2398: check the freshest expiry before unlock or spawn, after provisioning can replace it.
  // Skip unknown expiry rather than inventing a deadline.
  let observedHeadroomMs: number | undefined;
  if (finalExpiresAtMs !== undefined) {
    observedHeadroomMs = finalExpiresAtMs - (opts.now ?? Date.now)();
    if (opts.expectedRunMs !== undefined && observedHeadroomMs < opts.expectedRunMs) {
      throw new WorkerKeychainError(
        "credential-too-short-for-run",
        `worker credential ${opts.keychainPath} has ${observedHeadroomMs}ms of headroom before its recorded ` +
          `expiry, less than the ${opts.expectedRunMs}ms this run is expected to take — refusing to spawn a ` +
          `worker whose credential cannot outlive its own run`,
      );
    }
  }

  try {
    runner(["unlock-keychain", "-p", password, opts.keychainPath]);
    // Re-pin on every call: settings are state, and a drifted auto-lock would resurrect the exact
    // failure this rung exists to remove.
    runner(["set-keychain-settings", opts.keychainPath]);
  } catch (err) {
    const raw = String((err as Error)?.message ?? err);
    throw new WorkerKeychainError(
      "worker-keychain-unlock-failed",
      `worker keychain ${opts.keychainPath} could not be unlocked: ` + raw.split(password).join("<redacted>"),
    );
  }

  return {
    keychainPath: opts.keychainPath,
    provisioned,
    unlocked: true,
    account_label: opts.accountId,
    reason: gate.treatAsAbsent
      ? "absent"
      : gate.identityChanged
        ? "identity-changed"
        : gate.credentialExpired
          ? "credential-expired"
          : "skipped",
    observedHeadroomMs,
    credential: "keychain",
  };
}
