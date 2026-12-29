import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync, spawn } from "node:child_process";
import { boundChildByLoopTime, childLoopBound } from "./loop-bounded-child.js";
import { execFileRouted } from "./spawn-helper.js";
import type { ChildProcess, ExecFileSyncOptions, ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, constants as fsConstants, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { workerData } from "node:worker_threads";

import { clockFromMillisFn, loopAvailableDeadline, systemClock } from "./clock.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { RmdError } from "./errors.js";
import { brokerGhRead, ghBrokerClientSpawn, ghBrokerRouteFor, ghReadCacheRoot, type GhBrokerClass, type GhBrokerResult } from "./gh-read-broker-client.js";
import { heldTokenDeadlineMs, refreshInstallationToken, type EnsureFreshOutcome, type HeldTokenState } from "./github-app.js";
import { createInstallationBudget, installationBudgetForThread, type InstallationBudget, type InstallationBudgetThreadInput, type GithubBudgetThrottledRow } from "./github-installation-budget.js";
import { ghArgvNeedsNoCredential, githubRepoOfGhArgv, resolveGithubCredential, type GithubCredentialResolution } from "./github-credential.js";
import {
  ghIncludeHeaderBlock, githubHttpPagedRead, githubHttpRead, githubHttpReadConfigured, ghStdoutOfHttpRead, parseGhApiRead,
  takeGithubHttpReadConditionalTally,
} from "./github-http-read.js";
import { sameHost } from "./host-identity.js";
import { leftBehindReason, refuseIfLeftBehind, trackEffect } from "./left-behind-work.js";
import { assertLiveWriteAllowed, LIVE_WRITE_SENTINEL_TOKEN, LiveWriteBlockedError } from "./live-write-guard.js";

/** PRIMARY CONTROL: every GitHub CLI invocation gets a wall-clock ceiling unless a caller narrows it. */
export const DEFAULT_GH_CALL_TIMEOUT_MS = 60_000;

// gh api --slurp first shipped in https://github.com/cli/cli/releases/tag/v2.48.0.
export const GH_MINIMUM_VERSION = { version: "2.48.0", flag: "--slurp" } as const;

// Defer the one version read until the first real transport call. Importing this module from a
// daemon or serve route must not synchronously spawn a child process.
export interface GhVersionReading { version: string; reason: string; }
const GH_VERSION_READING_ENV = "RMD_GH_VERSION_READING";
function inheritedGhVersionReading(): GhVersionReading | undefined {
  try {
    const value: unknown = JSON.parse(process.env[GH_VERSION_READING_ENV] ?? "null");
    if (value && typeof value === "object" && "version" in value && typeof value.version === "string" &&
        "reason" in value && typeof value.reason === "string") return value as GhVersionReading;
  } catch { /* malformed process state is treated as not initialized */ }
  return undefined;
}
const inheritedReading = inheritedGhVersionReading();
let ghVersionReading: GhVersionReading | undefined = inheritedReading;
let ghVersionReadingAsync: Promise<GhVersionReading> | undefined;
let ghVersionUnknownReported = false;

class GhVersionRefusal extends RmdError {
  constructor() {
    super("github", 1,
      `gh ${ghVersionReading?.version ?? "unknown"} is too old: minimum ${GH_MINIMUM_VERSION.version} required for ${GH_MINIMUM_VERSION.flag}`);
    this.name = "GhVersionRefusal";
  }
}

class GhVersionInitializationRequired extends RmdError {
  constructor() {
    super("github", 1, "gh version was not initialized; await requireGhVersion() before a synchronous gh call");
    this.name = "GhVersionInitializationRequired";
  }
}

/** Unknown is recorded once and never treated as old; a known old version always refuses. */
function checkGhVersionReading(reading: GhVersionReading): void {
  ghVersionReading = reading;
  process.env[GH_VERSION_READING_ENV] = JSON.stringify(reading);
  if (reading.version === "unknown" && !ghVersionUnknownReported) {
    ghVersionUnknownReported = true;
    process.stderr.write(`gh version unknown: ${reading.reason}; continuing without a version refusal\n`);
  }
  const versionParts = reading.version.split(".").map(Number);
  const minimumParts = GH_MINIMUM_VERSION.version.split(".").map(Number);
  const difference = versionParts.findIndex((part, index) => part !== minimumParts[index]);
  const ghVersionOld = reading.version !== "unknown" && difference >= 0 &&
    versionParts[difference] < minimumParts[difference];
  if (ghVersionOld) throw new GhVersionRefusal();
}

function requireGhVersionSync(): void {
  if (ghVersionReading === undefined &&
      (process.env.GH_TOKEN === LIVE_WRITE_SENTINEL_TOKEN || process.env.GITHUB_TOKEN === LIVE_WRITE_SENTINEL_TOKEN)) {
    checkGhVersionReading({ version: "unknown", reason: "offline test sentinel" });
  }
  if (ghVersionReading === undefined) {
    throw new GhVersionInitializationRequired();
  }
  checkGhVersionReading(ghVersionReading);
}

/** Initialize once before asynchronous runner work; read-plane workers receive this value at startup. */
export async function requireGhVersion(): Promise<GhVersionReading> {
  if (ghVersionReading !== undefined) {
    checkGhVersionReading(ghVersionReading);
    return ghVersionReading;
  }
  ghVersionReadingAsync ??= new Promise((resolve) => {
    if (process.env.GH_TOKEN === LIVE_WRITE_SENTINEL_TOKEN || process.env.GITHUB_TOKEN === LIVE_WRITE_SENTINEL_TOKEN) {
      resolve({ version: "unknown", reason: "offline test sentinel" });
      return;
    }
    execFile("gh", ["--version"], { encoding: "utf8", timeout: DEFAULT_GH_CALL_TIMEOUT_MS, maxBuffer: 4096 }, (error, stdout) => {
      resolve(error
        ? { version: "unknown", reason: `version read failed (${String((error as NodeJS.ErrnoException).code ?? "no exit code")})` }
        : { version: /^gh version (\d+\.\d+\.\d+)(?:\s|$)/.exec(String(stdout))?.[1] ?? "unknown", reason: "unreadable version string" });
    });
  });
  const reading = await ghVersionReadingAsync;
  checkGhVersionReading(reading);
  return reading;
}

const DEFAULT_GH_MAX_BUFFER = 1 << 24;

export async function writeHandShipPullRequest(
  { repo, branch }: { repo: string; branch: string }, number: number | undefined, title: string, body: string,
  signal: AbortSignal, transport = ghTextAsync,
): Promise<number> {
  signal.throwIfAborted();
  assertLiveWriteAllowed("gh-pr-create", `publishing the hand-ship PR for ${branch}`);
  const fields = ["-f", `title=${title}`, "-f", `body=${body}`];
  const args = number === undefined
    ? ["api", "-X", "POST", `repos/${repo}/pulls`, "-f", "base=main", "-f", `head=${branch}`, ...fields]
    : ["api", "-X", "PATCH", `repos/${repo}/pulls/${number}`, ...fields];
  const row = JSON.parse(await withGhTransportFloor(() => transport(args, { signal })));
  if (!Number.isSafeInteger(row.number) || row.number <= 0) throw new Error("GitHub did not return a PR number");
  return row.number;
}

export interface GhRateLimitReading {
  remaining?: number;
  used?: number;
  limit?: number;
  reset?: number;
  resource?: string;
}

function ghRateLimitHeaderField(headerBlock: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^${escaped}:\\s*(.+)$`, "im").exec(headerBlock);
  return match?.[1]?.trim();
}

export function parseGhRateLimitHeaders(headerBlock: string): GhRateLimitReading {
  const numberField = (name: string): number | undefined => {
    const raw = ghRateLimitHeaderField(headerBlock, name);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    remaining: numberField("X-Ratelimit-Remaining"),
    used: numberField("X-Ratelimit-Used"),
    limit: numberField("X-Ratelimit-Limit"),
    reset: numberField("X-Ratelimit-Reset"),
    resource: ghRateLimitHeaderField(headerBlock, "X-Ratelimit-Resource"),
  };
}

/** BACKSTOP: fallback bucket identity when GitHub omits or hides the rate-limit resource header. */
export const GH_RATE_LIMIT_BUCKET_UNKNOWN = "unknown";

export interface GhRateLimitRefusal {
  bucket: string;
  resetsAt: string;
  operation: string;
}

export function ghRateLimitRefusalFromReading(
  reading: GhRateLimitReading,
  operation: string,
): GhRateLimitRefusal | undefined {
  if (reading.remaining !== 0) return undefined;
  // W1-T2897: Clock owns Date construction; keep legacy clock shapes out of this module's census.
  const resetMs = reading.reset !== undefined ? reading.reset * 1000 : undefined;
  return {
    bucket: reading.resource ?? GH_RATE_LIMIT_BUCKET_UNKNOWN,
    resetsAt: resetMs !== undefined ? clockFromMillisFn(() => resetMs).iso() : GH_RATE_LIMIT_BUCKET_UNKNOWN,
    operation,
  };
}

export function ghRateLimitRefusalUnknown(operation: string): GhRateLimitRefusal {
  return { bucket: GH_RATE_LIMIT_BUCKET_UNKNOWN, resetsAt: GH_RATE_LIMIT_BUCKET_UNKNOWN, operation };
}

export function splitGhHeaderBlock(out: string, slurp = false): { headers: string; body: string } {
  if (slurp) {
    // gh opens the outer slurp array BEFORE printing each included HTTP header block. Preserve
    // every page and its separators; the LAST response carries the remaining quota after them.
    let headers = "";
    const body = out.replace(/(^|[\[,\r\n])(HTTP\/[0-9.]+ [0-9]{3}[^\r\n]*\r?\n(?:[A-Za-z0-9-]+:[^\r\n]*\r?\n)*\r?\n)/g,
      (_match, prefix: string, block: string) => { headers = block.trimEnd(); return prefix; });
    return { headers, body };
  }
  if (!out.startsWith("HTTP/")) return { headers: "", body: out };
  const sep = out.match(/\r?\n\r?\n/);
  if (!sep || sep.index === undefined) return { headers: "", body: out };
  return { headers: out.slice(0, sep.index), body: out.slice(sep.index + sep[0].length) };
}

// SIGKILL not SIGTERM: a sync spawn's one `timeout` cannot escalate (W1-T4446, cf. review.ts).
export const DEFAULT_GH_SYNC_KILL_SIGNAL: NodeJS.Signals = "SIGKILL";

export function ghOptionsWithDefaultTimeout<T extends object>(
  opts: T & { timeout?: number; maxBuffer?: number; killSignal?: NodeJS.Signals | number },
): T & { timeout: number; maxBuffer: number; killSignal: NodeJS.Signals | number } {
  return {
    ...opts,
    maxBuffer: opts.maxBuffer ?? DEFAULT_GH_MAX_BUFFER,
    timeout: opts.timeout ?? DEFAULT_GH_CALL_TIMEOUT_MS,
    killSignal: opts.killSignal ?? DEFAULT_GH_SYNC_KILL_SIGNAL,
  };
}

/** W1-T4805: true when `file` resolves (through `env.PATH` when it is a bare name) to an executable
 *  under the OS temp dir: a test's own PATH-stubbed CLI (test/helpers/gh-shim.ts, or the shared
 *  refusing stub in test/setup/tmp-hygiene.ts). Such a script cannot reach GitHub. */
function resolvesToTmpdirStub(file: string, env: NodeJS.ProcessEnv): boolean {
  const dirs = file.includes("/") ? [""] : (env.PATH ?? "").split(":").filter((d) => d.length > 0);
  for (const dir of dirs) {
    const candidate = dir === "" ? file : join(dir, file);
    try {
      accessSync(candidate, fsConstants.X_OK);
    } catch {
      continue; // not in this PATH entry; a spawn would try the next one
    }
    return candidate.startsWith(tmpdir() + sep);
  }
  return false; // nothing resolves: not a stub, and the spawn would fail anyway
}

/**
 * W1-T4805: refuse to spawn the real CLI while its effective token is the test-runner sentinel
 * ({@link LIVE_WRITE_SENTINEL_TOKEN}). Throws {@link LiveWriteBlockedError} naming the command, so
 * the refusal never degrades into the CLI's own 401. `env` is the env the child will receive. A CLI
 * that resolves into the OS temp dir is a test's own stub and is left to run: it is its own containment.
 */
export function refuseSentinelGhToken(file: string, args: readonly string[], env: NodeJS.ProcessEnv | undefined): void {
  const e = env ?? process.env;
  if (e.GH_TOKEN !== LIVE_WRITE_SENTINEL_TOKEN && e.GITHUB_TOKEN !== LIVE_WRITE_SENTINEL_TOKEN) return;
  if (basename(file) !== "gh") return; // ghExecFile also carries non-gh executables (a test's node child)
  if (resolvesToTmpdirStub(file, e)) return;
  throw new LiveWriteBlockedError(
    "gh-transport",
    `\`gh ${args.slice(0, 4).join(" ")}\` carries the test-runner sentinel token (W1-T4805: the suite ` +
      `cannot reach live GitHub, read or write; put a PATH-stubbed gh from test/helpers/gh-shim.ts first on ` +
      `PATH, or use an injected gateway)`,
  );
}

/**
 * W1-T11926: the environment for one `gh` child, with the credential the resolver picked. Every spawn
 * of `gh` in this module calls this, so no call bypasses the resolver. It returns `env` itself when
 * the ambient token or gh's stored login answers. A process that carries the test-runner token is
 * left alone, and so is a file that is not `gh`. A call with no credential throws before it spawns,
 * unless it needs none or `gh` is a test's own stub.
 */
function ghCredentialEnv(file: string, args: readonly string[], env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  const base = env ?? process.env;
  if (basename(file) !== "gh" || base.GH_TOKEN === LIVE_WRITE_SENTINEL_TOKEN || base.GITHUB_TOKEN === LIVE_WRITE_SENTINEL_TOKEN) return env;
  return ghCredentialResolution(file, args, base).childEnv(env);
}

function ghCredentialResolution(file: string, args: readonly string[], base: NodeJS.ProcessEnv): GithubCredentialResolution {
  return resolveGithubCredential({
    env: base,
    repo: githubRepoOfGhArgv(args),
    operation: `gh ${args.slice(0, 2).join(" ")}`,
    mayRunWithout: () => ghArgvNeedsNoCredential(args) || resolvesToTmpdirStub(file, base),
  });
}

/**
 * W1-T12839: the identity the in-process client keys its stored answers by. INVARIANT
 * a-stored-answer-never-crosses-identities: two credentials share it only when they are one identity.
 * A GitHub App reference names its installation in the resolver's referenceKey, which an hourly
 * token rotation keeps. Every other source names no identity but its token, so a one-way digest of
 * the token stands in; the token text itself is never part of the key, and a new token starts afresh.
 */
export function githubReadIdentity(credential: Pick<GithubCredentialResolution, "source" | "referenceKey">, token: string): string {
  if (credential.referenceKey !== undefined) return `app ${credential.referenceKey}`;
  return `${credential.source} sha256:${createHash("sha256").update(token).digest("hex")}`;
}

/** `opts` with the child's credential environment. It is `opts` itself when nothing changes. */
function withGhCredentialEnv<T extends { env?: NodeJS.ProcessEnv }>(file: string, args: readonly string[], opts: T): T {
  const env = ghCredentialEnv(file, args, opts.env);
  return env === opts.env ? opts : { ...opts, env };
}

/** W1-T14543: the refresh loop's held-token view; only the cadence child installs one. */
export interface GhHeldTokenGuard {
  tokenState(token: string | undefined): HeldTokenState;
  ensureFresh(): Promise<EnsureFreshOutcome>;
}

let heldTokenGuard: GhHeldTokenGuard | undefined;

/** Installs `guard` for this process; returns its removal. */
export function installGhHeldTokenGuard(guard: GhHeldTokenGuard): () => void {
  heldTokenGuard = guard;
  return () => { if (heldTokenGuard === guard) heldTokenGuard = undefined; };
}

/** Refused unsent: its token expired and was not renewed. */
export class GhTokenExpiredRefusal extends RmdError {
  readonly reason = "token_expired" as const;
  constructor(args: readonly string[]) {
    super("github", 1, `gh ${args.slice(0, 2).join(" ")} refused: token_expired (its App token expired and was not renewed; no request was sent)`,
      { reason: "token_expired" });
    this.name = "GhTokenExpiredRefusal";
  }
}

export class GhReadWaitOutlivesTokenRefusal extends RmdError {
  readonly reason = "token_life" as const;
  readonly waitMs: number;
  readonly remainingMs: number;
  constructor(waitMs: number, remainingMs: number) {
    super("github", 1, `gh read cadence refused: token_life (a ${Math.ceil(waitMs / 1000)}s wait with ` +
      `${Math.max(0, Math.floor(remainingMs / 1000))}s left on its token would outlive it; no request was sent)`, { reason: "token_life" });
    this.name = "GhReadWaitOutlivesTokenRefusal";
    this.waitMs = waitMs;
    this.remainingMs = remainingMs;
  }
}

/** Whether the spawn's credential is the expired held token. */
function presentsExpiredHeldToken(guard: GhHeldTokenGuard, args: readonly string[], env: NodeJS.ProcessEnv | undefined): boolean {
  if (guard.tokenState((env ?? process.env).GH_TOKEN) !== "expired") return false;
  return guard.tokenState((ghCredentialEnv("gh", args, env) ?? process.env).GH_TOKEN) === "expired";
}

/** Async: renew an expired held token first, or refuse. */
async function presentUnexpiredTokenAsync(args: readonly string[], env?: NodeJS.ProcessEnv): Promise<void> {
  const guard = heldTokenGuard;
  if (guard === undefined || !presentsExpiredHeldToken(guard, args, env)) return;
  await guard.ensureFresh();
  if (guard.tokenState((env ?? process.env).GH_TOKEN) !== "fresh") throw new GhTokenExpiredRefusal(args);
}

/** Sync: no awaiting a renewal, so refuse. */
function presentUnexpiredTokenSync(args: readonly string[], env?: NodeJS.ProcessEnv): void {
  const guard = heldTokenGuard;
  if (guard !== undefined && presentsExpiredHeldToken(guard, args, env)) throw new GhTokenExpiredRefusal(args);
}

// W1-T10279: a live Mac broker paces reads from GitHub headers instead of the 180 s floor.
// Writes and budget probes stay direct; without a broker, reads retain the floor.

/** W1-T10279: broker upstream spawn; return stdout, stderr and exit code for pacing/caching.
 * This module owns every `gh` spawn (gh-transport census). */
export function ghRunForBroker(args: string[], opts: { cwd?: string; maxBuffer: number }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return (async () => {
    let env: NodeJS.ProcessEnv | undefined;
    try {
      await requireGhVersion();
      env = ghCredentialEnv("gh", args, undefined);
    } catch (err) {
      // W1-T11926: the broker's caller reads a failed call from stderr, so the named sources go there.
      return { stdout: "", stderr: (err as Error).message, exitCode: 1 };
    }
    return await new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => execFile("gh", args, { cwd: opts.cwd, encoding: "utf8", maxBuffer: opts.maxBuffer, timeout: DEFAULT_GH_CALL_TIMEOUT_MS, env }, (err, stdout, stderr) => {
      const code = (err as { code?: unknown } | null)?.code;
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: err ? (typeof code === "number" ? code : 1) : 0 });
    }));
  })();
}

/** The broker socket for this read, or `undefined` for today's direct, floored path. A write by
 *  {@link ghArgvIsWrite}, judged in the directory the call runs in (`cwd`), is never brokered. */
function ghBrokerSocketFor(args: readonly string[], env: NodeJS.ProcessEnv | undefined, cwd?: string): string | undefined {
  if (ghArgvIsWrite(args, { cwd }) || ghArgvIsCadenceExempt(args)) return undefined;
  return ghBrokerRouteFor(env ?? process.env);
}

/** The broker class this process reads as, in W1-T10271's priority order (see {@link ghBrokerClassForActor}). */
function ghBrokerClassOf(env: NodeJS.ProcessEnv | undefined): GhBrokerClass {
  return ghBrokerClassForActor(ghReadActorResolver(env ?? process.env));
}

/** A brokered failure shaped like the `execFile` error a direct `gh` would have thrown. */
function ghBrokerExecError(args: readonly string[], result: GhBrokerResult): Error {
  return Object.assign(new Error(`Command failed: gh ${args.join(" ")}\n${result.stderr}`), {
    status: result.exitCode,
    code: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  });
}

/** The ASYNC read through a live broker: its stdout, or `undefined` when no broker took the read. */
async function ghBrokeredAsync(args: readonly string[], readOpts: GhJsonReadOptions = {}, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const socket = ghBrokerSocketFor(args, env);
  if (socket === undefined) return undefined;
  let result: GhBrokerResult;
  try {
    result = await brokerGhRead(socket, args, { class: ghBrokerClassOf(env), ...(readOpts.fresh === true ? { fresh: true } : {}) });
  } catch {
    // Broker disappeared after liveness check: fall back to the direct, floored read.
    return undefined;
  }
  if (result.exitCode !== 0) throw ghBrokerExecError(args, result);
  return result.stdout;
}

export function ghExec(args: string[], opts: ExecFileSyncOptionsWithStringEncoding): string;
export function ghExec(args: string[], opts?: ExecFileSyncOptions): Buffer;
export function ghExec(args: string[], opts: ExecFileSyncOptions = {}): string | Buffer {
  requireGhVersionSync();
  admitInstallationReadSync(args);
  // W1-T10279: with a live broker the same one spawn runs the broker client in place of `gh`, unfloored.
  const socket = ghBrokerSocketFor(args, opts.env, typeof opts.cwd === "string" ? opts.cwd : undefined);
  // W1-T3297: otherwise this overload spawns the real `gh`, so the cadence floor applies.
  if (socket === undefined) applyGhReadCadence(args);
  const spawned = socket === undefined ? { file: "gh", args } : ghBrokerClientSpawn(socket, args, ghBrokerClassOf(opts.env));
  refuseSentinelGhToken(spawned.file, spawned.args, opts.env);
  presentUnexpiredTokenSync(args, opts.env);
  try {
    const out = execFileSync(spawned.file, spawned.args,
      ghOptionsWithDefaultTimeout(withGhCredentialEnv(spawned.file, spawned.args, opts))) as string | Buffer;
    if (args[0] === "api" && args.includes("-i")) {
      githubInstallationBudget().record(parseGhRateLimitHeaders(splitGhHeaderBlock(String(out), args.includes("--slurp")).headers));
    }
    return out;
  } catch (err) { noteInstallationRefusal(err); throw err; }
}

export function ghExecFile(file: string, args: string[], opts: ExecFileSyncOptionsWithStringEncoding): string;
export function ghExecFile(file: string, args: string[], opts?: ExecFileSyncOptions): Buffer;
export function ghExecFile(file: string, args: string[], opts: ExecFileSyncOptions = {}): string | Buffer {
  if (basename(file) === "gh") requireGhVersionSync();
  if (basename(file) === "gh") admitInstallationReadSync(args);
  const isGh = basename(file) === "gh";
  refuseSentinelGhToken(file, args, opts.env);
  if (isGh) presentUnexpiredTokenSync(args, opts.env);
  try {
    const out = execFileSync(file, args, ghOptionsWithDefaultTimeout(withGhCredentialEnv(file, args, opts))) as string | Buffer;
    if (isGh && args[0] === "api" && args.includes("-i")) {
      githubInstallationBudget().record(parseGhRateLimitHeaders(splitGhHeaderBlock(String(out), args.includes("--slurp")).headers));
    }
    return out;
  } catch (err) {
    if (isGh) noteInstallationRefusal(err);
    throw err;
  }
}

export function ghJson(
  args: string[],
  onRateLimit?: (reading: GhRateLimitReading) => void,
  exec: (
    file: string,
    execArgs: string[],
    opts: { encoding: "utf8"; maxBuffer: number; timeout: number; killSignal?: NodeJS.Signals | number; env?: NodeJS.ProcessEnv },
  ) => string = execFileSync,
  env?: NodeJS.ProcessEnv,
  opts: { fresh?: boolean } = {},
): unknown {
  if (exec === execFileSync) requireGhVersionSync();
  // W1-T3297: injected exec reaches no network and must not spend a shared window.
  const isApiCall = args[0] === "api";
  const execArgs = isApiCall && !args.includes("-i") ? [...args, "-i"] : args;
  admitInstallationReadSync(args);
  let spawned = { file: "gh", args: execArgs };
  if (exec === execFileSync) {
    refuseSentinelGhToken("gh", args, env);
    const socket = env === undefined ? ghBrokerSocketFor(execArgs, env) : undefined;
    if (socket === undefined) applyGhReadCadence(args);
    else spawned = ghBrokerClientSpawn(socket, execArgs, ghBrokerClassOf(env), undefined, { fresh: opts.fresh });
  }
  const execOpts: { encoding: "utf8"; maxBuffer: number; timeout: number; killSignal: NodeJS.Signals; env?: NodeJS.ProcessEnv } =
    { encoding: "utf8", maxBuffer: DEFAULT_GH_MAX_BUFFER, timeout: DEFAULT_GH_CALL_TIMEOUT_MS, killSignal: DEFAULT_GH_SYNC_KILL_SIGNAL,
      ...(env === undefined ? {} : { env }) };
  // W1-T11926: only the real spawn takes a credential. An injected exec reaches no network.
  presentUnexpiredTokenSync(args, env);
  let out: string;
  try {
    out = exec(spawned.file, spawned.args, exec === execFileSync && env === undefined ? withGhCredentialEnv(spawned.file, spawned.args, execOpts) : execOpts);
  } catch (err) {
    noteInstallationRefusal(err);
    throw err;
  }
  if (!isApiCall) return parseGhJsonBody(args, out);
  const { headers, body } = splitGhHeaderBlock(out, args.includes("--slurp"));
  const reading = parseGhRateLimitHeaders(headers);
  githubInstallationBudget().record(reading);
  if (onRateLimit) onRateLimit(reading);
  return parseGhJsonBody(args, body);
}

/** The real `gh` executor. W1-T9651: `timeout` is a LOOP-AVAILABLE budget, never execFile's own timer, which after a
 *  held loop destroys the unread stdout of a read that already finished and RESOLVES it empty. */
const execFileAsync = (
  file: string,
  args: readonly string[],
  opts: { encoding: BufferEncoding; maxBuffer: number; timeout: number; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> => execFileRouted(file, args, withGhCredentialEnv(file, args, opts));

export type GhAsyncExecutor = typeof execFileAsync;

/** Grace past a wedged `gh` child's SIGTERM before SIGKILL (W1-T4446). */
export const DEFAULT_GH_KILL_GRACE_MS = 5_000;

function logGhKillEscalated(args: readonly string[], warn: (line: string) => void): void {
  warn(
    `gh.kill_escalated (W1-T4446): gh ${args[0] ?? ""} ignored SIGTERM and was sent SIGKILL ` +
      `${DEFAULT_GH_KILL_GRACE_MS}ms after its timeout elapsed`,
  );
}

/** Escalates a `gh` child surviving `execAsync`'s SIGTERM to SIGKILL, via `promisify(execFile)`'s `.child` (W1-T4446). */
export function withGhKillEscalation<T extends { stdout: string; stderr: string }>(
  execPromise: Promise<T> & { child?: ChildProcess },
  args: readonly string[],
  timeoutMs: number,
  opts: { graceMs?: number; warn?: (line: string) => void } = {},
): Promise<T> {
  const child = execPromise.child;
  if (child === undefined || !(timeoutMs > 0)) return execPromise;
  const graceMs = opts.graceMs ?? DEFAULT_GH_KILL_GRACE_MS;
  const warn = opts.warn ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const primary = childLoopBound(child);
  if (primary !== undefined && graceMs > 0) {
    primary.escalateAfter(graceMs, () => logGhKillEscalated(args, warn));
    return execPromise;
  }
  // Compatibility for injected/legacy execFile promises whose primary is not owned by the helper.
  // W1-T9651: loop-available time, so a held loop never escalates a child whose exit is already waiting.
  const clearEscalation = loopAvailableDeadline(systemClock, timeoutMs + graceMs, () => {
    if (child.exitCode === null && child.signalCode === null) {
      logGhKillEscalated(args, warn);
      child.kill("SIGKILL");
    }
  });
  execPromise.then(clearEscalation, clearEscalation);
  return execPromise;
}

/** Coalesce exact async reads across daemon, review and console before cadence admission.
 * Remove rejected reads in `finally` so outages cannot poison later attempts. */
const asyncReadInFlight = new Map<string, Promise<unknown>>();

function ghArgsAreCoalescibleRead(args: readonly string[]): boolean {
  if (args[0] === "pr") return ["view", "list", "checks"].includes(args[1] ?? "");
  if (args[0] !== "api") return false;
  let explicitGet = false;
  let hasPayload = false;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-X" || arg === "--method" || arg.startsWith("-X") || arg.startsWith("--method=")) {
      const method = arg === "-X" || arg === "--method" ? args[++i]
        : arg.startsWith("-X") ? arg.slice(2).replace(/^=/, "") : arg.slice("--method=".length);
      if (method !== "GET") return false;
      explicitGet = true;
    } else if (/^(?:-[fF]|--(?:raw-field|field|input))$/.test(arg)) {
      hasPayload = true;
      i += 1;
    } else if (/^(?:-[fF].|--(?:raw-field|field|input)=)/.test(arg)) {
      hasPayload = true;
    } else if (/^(?:-[Hqpt]|--(?:header|jq|preview|template|hostname|cache))$/.test(arg)) {
      i += 1;
    } else if (arg.startsWith("-") && !/^(?:-i|--(?:include|paginate|slurp|silent|verbose|allow-escape-sequences)|--(?:header|jq|preview|template|hostname|cache)=.*|-[Hqpt].+)$/.test(arg)) {
      return false;
    }
  }
  return explicitGet || !hasPayload;
}

/** A successful `gh` process whose JSON response cannot be read is a transport failure, not a
 * worker/parser failure. The operation is deliberately reduced to the command family so an error
 * can be logged without carrying request arguments, headers, tokens, or response contents. */
export class GhJsonUnreadableResponseError extends RmdError {
  readonly reasonClass = "gh_json_unreadable_response" as const;
  readonly operation: "api" | "command";
  readonly cause: unknown;

  constructor(operation: "api" | "command", cause: unknown) {
    super("github", 1, `gh ${operation} response body was unreadable`, { operation });
    this.name = "GhJsonUnreadableResponseError";
    this.operation = operation;
    this.cause = cause;
  }
}

function parseGhJsonBody(args: string[], body: string): unknown {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch (cause) {
    throw new GhJsonUnreadableResponseError(args[0] === "api" ? "api" : "command", cause);
  }
  return withHeadRepositoriesStated(args, answer);
}

/** W1-T18901: every pull request GitHub answers leaves here saying where its head is. A place GitHub left out, or gave in a
 *  form that names no repository, becomes null, which {@link headRepositoryRefusal} reads as unreadable. */
export function withHeadRepositoriesStated(args: readonly string[], answer: unknown): unknown {
  if (args[0] === "api" && args.some((arg) => /^\/?repos\/[^/]+\/[^/]+\/pulls(?:\/\d+)?(?:\?|$)/.test(arg)) && !args.includes("--jq")) {
    const rows = (Array.isArray(answer) ? answer.flat() : [answer]) as Array<{ number?: unknown; head?: { repo?: { full_name?: unknown } | null } | null } | null>;
    for (const row of rows) {
      if (row === null || typeof row !== "object" || (row.head === undefined && row.number === undefined)) continue;
      const name = row.head?.repo?.full_name;
      if (typeof name !== "string" || name === "") row.head = { ...row.head, repo: null };
    }
  } else if (args.some((arg) => arg.includes("isCrossRepository"))) {
    const graph = answer as { data?: { repository?: { pullRequests?: { nodes?: unknown } } } } | null;
    const nodes = graph?.data?.repository?.pullRequests?.nodes;
    for (const pr of (Array.isArray(nodes) ? nodes : [answer]) as Array<{ isCrossRepository?: unknown } | null>) {
      if (pr !== null && typeof pr === "object" && typeof pr.isCrossRepository !== "boolean") pr.isCrossRepository = null;
    }
  }
  return answer;
}

/** An explicit revalidation request; omitted preserves normal broker caching. */
export interface GhJsonReadOptions { fresh?: true; alone?: true; }

export async function ghJsonAsync(
  args: string[],
  execAsync: typeof execFileAsync = execFileAsync,
  /** W1-T6591: {@link ghJson}'s rate-limit reading, from the response headers of an `api` read. */
  onRateLimit?: (reading: GhRateLimitReading) => void,
  readOpts: GhJsonReadOptions = {},
): Promise<unknown> {
  const withHeaders = args[0] === "api" && (onRateLimit !== undefined || githubInstallationBudget().consumers !== undefined || args.includes("-i"));
  const execArgs = withHeaders && !args.includes("-i") ? [...args, "-i"] : args;
  const stdout = await ghStdoutAsync(args, execArgs, execAsync, readOpts);
  if (!withHeaders) return parseGhJsonBody(args, stdout);
  const { headers, body } = splitGhHeaderBlock(stdout, args.includes("--slurp"));
  const reading = parseGhRateLimitHeaders(headers);
  githubInstallationBudget().record(reading);
  onRateLimit?.(reading);
  return parseGhJsonBody(args, body);
}

async function ghStdoutAsync(args: string[], execArgs: string[], execAsync: typeof execFileAsync, readOpts: GhJsonReadOptions = {}): Promise<string> {
  const run = async (): Promise<string> => {
    if (execAsync === execFileAsync) await requireGhVersion();
    return (await withGhKillEscalation(
      execAsync("gh", execArgs, {
        encoding: "utf8",
        maxBuffer: DEFAULT_GH_MAX_BUFFER,
        timeout: DEFAULT_GH_CALL_TIMEOUT_MS,
      }),
      execArgs,
      DEFAULT_GH_CALL_TIMEOUT_MS,
    )).stdout;
  };
  // Only real transport coalesces; injected executors may have independent side effects.
  if (execAsync !== execFileAsync) {
    await admitInstallationReadAsync(args);
    await presentUnexpiredTokenAsync(args);
    try { return await run(); } catch (err) { noteInstallationRefusal(err); throw err; }
  }
  const key = ghArgsAreCoalescibleRead(args) && readOpts.alone !== true ? `${readOpts.fresh === true ? "fresh:" : ""}${JSON.stringify(execArgs)}` : undefined;
  const existing = key === undefined ? undefined : asyncReadInFlight.get(key) as Promise<string> | undefined;
  if (existing) return existing;
  const request = (async (): Promise<string> => {
    await admitInstallationReadAsync(args);
    // Async CI/review polls must share ghJson/ghExec's floor to prevent rapid read bursts.
    refuseSentinelGhToken("gh", args, undefined);
    const brokered = await ghBrokeredAsync(execArgs, readOpts);
    if (brokered !== undefined) return brokered;
    await applyGhReadCadenceAsync(args);
    await presentUnexpiredTokenAsync(args);
    const inProcess = ghHttpReadFor(execArgs);
    return inProcess === undefined ? run() : inProcess.send();
  })().catch((err: unknown) => { noteInstallationRefusal(err); throw err; });
  if (ghArgvIsWrite(args)) trackEffect(request); // W1-T19778: the work running here owns its pull request until this ends
  if (key === undefined) return request;
  asyncReadInFlight.set(key, request);
  try {
    return await request;
  } finally {
    if (asyncReadInFlight.get(key) === request) asyncReadInFlight.delete(key);
  }
}

/**
 * W1-T12531: the in-process read for `args`, or `undefined` when `gh` must run. The token is the one
 * resolveGithubCredential picks for the same argv, and a call with none throws here, before any request.
 * `gh` still runs for a form the client does not parse, another GH_HOST, gh's own stored login (no
 * token to hand over), the test-runner sentinel, and a test's own `gh` stub unless the test pointed
 * the client at a server of its own.
 */
function ghHttpReadFor(args: readonly string[], timeoutMs?: number): { paged: boolean; send(): Promise<string> } | undefined {
  const read = parseGhApiRead(args);
  const env = process.env;
  if (read === undefined || (env.GH_HOST ?? "github.com") !== "github.com") return undefined;
  if (env.GH_TOKEN === LIVE_WRITE_SENTINEL_TOKEN || env.GITHUB_TOKEN === LIVE_WRITE_SENTINEL_TOKEN) return undefined;
  if (!githubHttpReadConfigured() && resolvesToTmpdirStub("gh", env)) return undefined;
  const credential = ghCredentialResolution("gh", args, env);
  const childEnv = credential.childEnv(undefined) ?? env;
  const token = childEnv.GH_TOKEN || childEnv.GITHUB_TOKEN;
  if (!token) return undefined;
  const identity = githubReadIdentity(credential, token);
  const opts = { identity, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  // W1-T12892: each page after the first claims its own read; every page records its own reading.
  if (read.paginate) {
    return { paged: true, send: () => githubHttpPagedRead(read, token, { ...opts, beforePage: () => admitInstallationReadAsync(args),
      afterPage: (page) => {
        githubInstallationBudget().record(parseGhRateLimitHeaders(ghIncludeHeaderBlock(page)));
        if (page.notModified) refundInstallationRead(args);
      } }) };
  }
  return { paged: false, send: async () => {
    const response = await githubHttpRead(read, token, opts);
    if (response.notModified) refundInstallationRead(args);
    return ghStdoutOfHttpRead(read, response);
  } };
}

/** Bounded, paced async `gh` transport for endpoints whose response is plain text (for example
 * Actions job logs). Unlike {@link ghJsonAsync}, this deliberately preserves the response as text
 * and never attempts JSON parsing. `env` (W1-T9549) is the child's environment, as {@link ghExec}'s
 * `opts.env` is; a call that names one never shares another caller's in-flight read. `encoding: "latin1"`
 * (W1-T13183) keeps every byte, so `Buffer.from(text, "latin1")` is a binary body such as an artifact zip;
 * the broker answers only UTF-8 text, so such a read runs `gh` itself. */
export async function ghTextAsync(
  args: string[],
  opts: { maxBuffer?: number; timeout?: number; env?: NodeJS.ProcessEnv; fresh?: true; encoding?: "latin1"; signal?: AbortSignal } = {},
  execAsync: GhAsyncExecutor = execFileAsync,
): Promise<string> {
  const maxBuffer = opts.maxBuffer ?? DEFAULT_GH_MAX_BUFFER;
  const timeout = opts.timeout ?? DEFAULT_GH_CALL_TIMEOUT_MS;
  const env = opts.env;
  const encoding: BufferEncoding = opts.encoding ?? "utf8";
  const read = async (): Promise<string> => {
    if (execAsync === execFileAsync) await requireGhVersion();
    opts.signal?.throwIfAborted();
    const execOpts = { encoding, maxBuffer, timeout, ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      ...(env === undefined ? {} : { env }) };
    const { stdout } = await withGhKillEscalation(execAsync("gh", args, execOpts), args, timeout);
    return stdout;
  };
  const rememberHeaders = (stdout: string): string => {
    if (args[0] === "api" && args.includes("-i")) {
      githubInstallationBudget().record(parseGhRateLimitHeaders(splitGhHeaderBlock(stdout, args.includes("--slurp")).headers));
    }
    return stdout;
  };

  // An injected executor is an offline seam; only the real `gh` process spends cadence and joins
  // same-request reads. Prefix the key so a concurrent JSON reader can never receive raw text.
  if (execAsync !== execFileAsync) {
    await admitInstallationReadAsync(args);
    await presentUnexpiredTokenAsync(args, env);
    try { return rememberHeaders(await read()); } catch (err) { noteInstallationRefusal(err); throw err; }
  }
  const key = opts.signal === undefined && env === undefined && ghArgsAreCoalescibleRead(args) ? `text:${encoding}:${opts.fresh === true ? "fresh:" : ""}${JSON.stringify(args)}:${maxBuffer}:${timeout}` : undefined;
  const existing = key === undefined ? undefined : asyncReadInFlight.get(key) as Promise<string> | undefined;
  if (existing) return existing;
  const request = (async (): Promise<string> => {
    await admitInstallationReadAsync(args);
    refuseSentinelGhToken("gh", args, env);
    const brokered = opts.signal === undefined && encoding === "utf8" ? await ghBrokeredAsync(args, opts, env) : undefined;
    if (brokered !== undefined) return rememberHeaders(brokered);
    await applyGhReadCadenceAsync(args);
    await presentUnexpiredTokenAsync(args, env);
    const inProcess = opts.signal === undefined && encoding === "utf8" && env === undefined ? ghHttpReadFor(args, timeout) : undefined;
    if (inProcess === undefined) return rememberHeaders(await read());
    const stdout = await inProcess.send();
    if (Buffer.byteLength(stdout) > maxBuffer) {
      throw Object.assign(new RangeError("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", stdout: "", stderr: "" });
    }
    return inProcess.paged ? stdout : rememberHeaders(stdout);
  })().catch((err: unknown) => { noteInstallationRefusal(err); throw err; });
  if (ghArgvIsWrite(args)) trackEffect(request); // W1-T19778: the work running here owns its pull request until this ends
  if (key === undefined) return request;
  asyncReadInFlight.set(key, request);
  try {
    return await request;
  } finally {
    if (asyncReadInFlight.get(key) === request) asyncReadInFlight.delete(key);
  }
}

/**
 * W1-T5836: a plain-text `gh` response handed to `onLine` one line at a time, never held whole —
 * the Actions job log, whose coverage-shard body outgrew every `maxBuffer` it was given (ENOBUFS).
 * Lines split on "\n" exactly as `String.split` would, the last segment included. Same sentinel
 * refusal, read cadence and kill escalation as {@link ghTextAsync}; a throwing `onLine` ends the
 * read with that error.
 */
export async function ghLinesAsync(
  args: string[],
  onLine: (line: string) => void,
  opts: { timeout?: number } = {},
): Promise<void> {
  const timeout = opts.timeout ?? DEFAULT_GH_CALL_TIMEOUT_MS;
  await admitInstallationReadAsync(args);
  refuseSentinelGhToken("gh", args, undefined);
  const brokered = await ghBrokeredAsync(args);
  if (brokered !== undefined) {
    // The broker answers whole; the lines are still handed over one at a time, as `onLine` expects.
    for (const line of brokered.split("\n")) onLine(line);
    return;
  }
  await applyGhReadCadenceAsync(args);
  await presentUnexpiredTokenAsync(args);
  await requireGhVersion();
  const child = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"], env: ghCredentialEnv("gh", args, undefined) });
  // Not spawn's own `timeout`: a child that never started never exits, and that timer then holds the process open.
  // W1-T9651: bounded by loop-available time, so a held loop never kills a log that already finished.
  const bound = boundChildByLoopTime(child, timeout);
  let partial = "";
  let stderr = "";
  let refused: unknown;
  const emit = (lines: string[]): void => {
    try {
      for (const line of lines) if (refused === undefined) onLine(line);
    } catch (err) {
      // Carried, not dropped: the close handler rejects the read with this error.
      refused = err;
      child.kill();
    }
  };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    emit(lines);
  });
  // BACKSTOP: only the end of stderr is kept, enough to carry the CLI's own one-line refusal.
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => void (stderr = (stderr + chunk).slice(-4096)));
  const read = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    child.on("error", (err) => {
      bound.cancel();
      reject(err);
    });
    child.on("close", (code, signal) => {
      bound.cancel();
      if (bound.timedOut) return reject(bound.timeoutError(`gh ${args.slice(0, 2).join(" ")}`, { signal, exitCode: code, stderr }));
      if (code === 0) emit([partial]);
      if (refused !== undefined) return reject(refused);
      if (code === 0) return resolve({ stdout: "", stderr });
      const cause = signal ? `was killed by ${signal}` : `failed with exit code ${code}`;
      reject(new Error(`gh ${args.slice(0, 2).join(" ")} ${cause}\n${stderr.trim()}`));
    });
  }) as Promise<{ stdout: string; stderr: string }> & { child?: typeof child };
  read.child = child;
  try { await withGhKillEscalation(read, args, timeout); }
  catch (err) { noteInstallationRefusal(err); throw err; }
}

/** W1-T13786: the read gap of a process with no installation budget, the longest gap wait a synchronous read
 *  may sleep on the daemon loop, and the broker's first guess. A process with a budget takes the budget's gap. */
export const DEFAULT_GH_PACE_MIN_GAP_MS = 1_500;

/** PRIMARY CONTROL: a rate-limit signal widens pacing until a later clean result narrows it again. */
export const DEFAULT_GH_PACE_RATE_LIMIT_GAP_MS = 10_000;

export interface GhBudgetReading {
  remaining: number;
  limit: number;
  resource: string;
}

export const DEFAULT_GH_PACE_LOW_WATER_FRACTION = 0.1;
export const DEFAULT_GH_PACE_FLOOR_FRACTION = 0.02;

export class GhPaceFloorStandDownError extends Error {
  readonly resource: string;
  readonly remaining: number;
  readonly limit: number;
  constructor(budget: GhBudgetReading) {
    super(
      `gh call pacer stood down: ${budget.resource} at ${budget.remaining}/${budget.limit}, at or below the floor — refusing rather than spending what's left`,
    );
    this.name = "GhPaceFloorStandDownError";
    this.resource = budget.resource;
    this.remaining = budget.remaining;
    this.limit = budget.limit;
  }
}

let processInstallationBudget: InstallationBudget | undefined;

function workerInstallationBudget(): InstallationBudget | undefined {
  const config = (workerData as { input?: { githubInstallationBudget?: InstallationBudgetThreadInput } } | undefined)?.input?.githubInstallationBudget;
  return config?.state === undefined ? undefined : installationBudgetForThread(config, systemClock);
}

/** W1-T12553: the one installation budget every pacer in this process reads. */
export function githubInstallationBudget(): InstallationBudget {
  return processInstallationBudget ??= workerInstallationBudget() ?? createInstallationBudget({ consumers: undefined, clock: systemClock });
}

export function configureGithubInstallationBudget(budget: InstallationBudget | undefined): void {
  processInstallationBudget = budget ?? createInstallationBudget({ consumers: undefined, clock: systemClock });
}

/** W1-T13786: the normal read gap. Only a process with an installation budget gets the budget's gap;
 *  one with none (a hand run, the interactive token) keeps {@link DEFAULT_GH_PACE_MIN_GAP_MS}. */
function normalGhReadGapMs(): number {
  const budget = githubInstallationBudget();
  return budget.consumers === undefined ? DEFAULT_GH_PACE_MIN_GAP_MS : budget.readGapMs();
}

/** The daemon drains rows that either its own thread or its read worker recorded. */
export function takeGithubBudgetThrottles(): GithubBudgetThrottledRow[] {
  return githubInstallationBudget().takeThrottleRows();
}

function installationCoreRead(args: readonly string[]): boolean {
  return !ghArgvIsWrite(args) && !ghArgvIsCadenceExempt(args) && ghArgvBucketHint(args) === undefined &&
    (args[0] !== "api" || parseGhApiArgv(args).endpoint !== "graphql");
}

/** W1-T19778: every `gh` call passes here first, so a write asked for by work that was left behind never starts. */
function refuseLeftBehindGhWrite(args: readonly string[]): void {
  if (leftBehindReason() !== undefined && ghArgvIsWrite(args)) refuseIfLeftBehind(`gh ${args.slice(0, 2).join(" ")}`);
}

function admitInstallationReadSync(args: readonly string[]): void {
  refuseLeftBehindGhWrite(args);
  if (!installationCoreRead(args)) return;
  const budget = githubInstallationBudget();
  const admitted = budget.claimRead();
  if (!admitted.ok) {
    budget.noteThrottle(admitted.reason);
    throw new GhPaceFloorStandDownError(admitted.reading);
  }
}

function refundInstallationRead(args: readonly string[]): void {
  if (installationCoreRead(args)) githubInstallationBudget().refundRead?.();
}

const standDownFor = (reading: GhBudgetReading): never => { throw new GhPaceFloorStandDownError(reading); };

async function admitInstallationReadAsync(args: readonly string[]): Promise<void> {
  refuseLeftBehindGhWrite(args);
  if (!installationCoreRead(args)) return;
  const budget = githubInstallationBudget();
  for (;;) {
    const admitted = budget.claimRead();
    if (admitted.ok) return;
    budget.noteThrottle(admitted.reason);
    // W1-T12820: a reset past the bound stands down, so the tick's pass goes on without this read.
    await defaultTimerSleep(budget.resetWaitMs(admitted) ?? standDownFor(admitted.reading));
  }
}

const notedSecondaryLimitRefusals = new WeakSet<object>();

function noteInstallationRefusal(err: unknown): void {
  const failure = err as { stdout?: string | Buffer; stderr?: string | Buffer; status?: number; message?: string } | null | undefined;
  if (failure?.stdout !== undefined) {
    const stdout = String(failure.stdout);
    githubInstallationBudget().record(parseGhRateLimitHeaders(splitGhHeaderBlock(stdout, stdout.startsWith("[")).headers));
  }
  // The transport cannot import status.ts without a dependency cycle; match its primary-limit signal.
  const text = failure?.stderr === undefined ? (err instanceof Error ? err.message : String(err)) : String(failure.stderr);
  if (/rate limit|quota/i.test(text)) githubInstallationBudget().noteThrottle("refused");
  if (err !== null && (typeof err === "object" || typeof err === "function") &&
    !notedSecondaryLimitRefusals.has(err as object) && ghErrorIsSecondaryLimit(err)) {
    notedSecondaryLimitRefusals.add(err as object);
    recordGhSecondaryLimitRefusal();
  }
}

export interface GhCallPacer {
  wait(): void;
  recordResult(rateLimited: boolean, budget?: GhBudgetReading): void;
  sleepSync?(ms: number): void;
  /** W1-T6591: {@link wait} for an event loop — the same gap and floor, the sleep an awaited timer. */
  waitAsync?(): Promise<void>;
  sleepAsync?(ms: number): Promise<void>;
}

export function createGhCallPacer(
  opts: {
    minGapMs?: number;
    rateLimitGapMs?: number;
    lowWaterFraction?: number;
    floorFraction?: number;
    // W1-T2897: method syntax preserves callers without regrowing legacy clock-signature patterns.
    now?(): number;
    sleepSync?: (ms: number) => void;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): GhCallPacer {
  const fixedGapMs = opts.minGapMs;
  const rateLimitGapMs = opts.rateLimitGapMs ?? DEFAULT_GH_PACE_RATE_LIMIT_GAP_MS;
  const lowWaterFraction = opts.lowWaterFraction ?? DEFAULT_GH_PACE_LOW_WATER_FRACTION;
  const floorFraction = opts.floorFraction ?? DEFAULT_GH_PACE_FLOOR_FRACTION;
  const now = opts.now ?? systemClock.now;
  const blockingSleep = opts.sleepSync ?? defaultBlockingSleepSync;
  const sleepSync = loopSafeGhSleep(blockingSleep);
  // W1-T12057: only the gap wait may sleep on the daemon loop, and only up to this pacer's normal gap.
  const gapSleepSync = loopSafeGhSleep(blockingSleep, fixedGapMs ?? DEFAULT_GH_PACE_MIN_GAP_MS);
  const sleep = opts.sleep ?? defaultTimerSleep;
  let lastCallAt: number | undefined;
  let widened = false;
  // W1-T13786: the normal gap is read at each wait; a widened gap is never shorter than it.
  const gapMs = (): number => {
    const normalMs = fixedGapMs ?? normalGhReadGapMs();
    return widened ? Math.max(rateLimitGapMs, normalMs) : normalMs;
  };
  let standDown: GhBudgetReading | undefined;
  const takeStandDown = (): void => {
    if (!standDown) return;
    const reading = standDown;
    standDown = undefined;
    throw new GhPaceFloorStandDownError(reading);
  };
  return {
    // W1-T12820: the budget is claimed per read, from its argv, by the transport; the pacer keeps only its gap.
    wait() {
      takeStandDown();
      if (lastCallAt !== undefined) {
        const remaining = gapMs() - (now() - lastCallAt);
        if (remaining > 0) gapSleepSync(remaining);
      }
      lastCallAt = now();
    },
    async waitAsync() {
      takeStandDown();
      const remaining = lastCallAt === undefined ? 0 : gapMs() - (now() - lastCallAt);
      // The slot is claimed before the timer, so a second waiter queues behind it rather than beside it.
      lastCallAt = now() + Math.max(0, remaining);
      if (remaining > 0) await sleep(remaining);
    },
    recordResult(rateLimited, budget) {
      if (rateLimited) githubInstallationBudget().noteThrottle("refused");
      const lowWater = budget !== undefined && budget.limit > 0 && budget.remaining <= budget.limit * lowWaterFraction;
      widened = rateLimited || lowWater;
      standDown = budget !== undefined && budget.limit > 0 && budget.remaining <= budget.limit * floorFraction ? budget : undefined;
    },
    sleepSync,
    sleepAsync: sleep,
  };
}

/** Raised by {@link createNonBlockingGhCallPacer} in place of a synchronous sleep, so the caller sees why no call was made. */
export class GhPaceWouldBlockError extends RmdError {
  readonly waitMs: number;
  constructor(waitMs: number) {
    super(
      "github",
      1,
      `gh call pacer refused to sleep ${waitMs}ms on this thread: a blocking sleep would freeze the event loop, so retry after the gap`,
      { waitMs },
    );
    this.name = "GhPaceWouldBlockError";
    this.waitMs = waitMs;
  }
}

/** A pacer for a thread that must never block (serve's loop): the same gap and floor as {@link createGhCallPacer},
 *  but a wait that would sleep throws {@link GhPaceWouldBlockError} instead. Never calls a blocking sleep. */
export function createNonBlockingGhCallPacer(opts: Parameters<typeof createGhCallPacer>[0] = {}): GhCallPacer {
  return createGhCallPacer({
    ...opts,
    sleepSync: (ms: number): void => {
      if (ms > 0) throw new GhPaceWouldBlockError(ms);
    },
  });
}

const ghLoopHost = new AsyncLocalStorage<boolean>();

/** The sync escalation contract cannot acknowledge a deferred delivery. Keep that legacy
 * delivery blocking until its one-shot callers have an awaited or durable retry contract. */
export function withSynchronousGhDelivery<T>(fn: () => T): T {
  return ghLoopHost.run(false, fn);
}

export const GH_PACE_LOOP_WAIT_STEP = "github.pace.loop_wait";

export interface GhPaceLoopWaitRow {
  step: typeof GH_PACE_LOOP_WAIT_STEP;
  wait_ms: number;
  /** The first stack frame outside this file, as `file:line` relative to the repository. */
  call_site: string;
  /** W1-T12123: set when the read went ahead without the cadence lock, with the reason. */
  lock?: "own-async-read";
}

const ghPaceLoopWaits: GhPaceLoopWaitRow[] = [];

/** W1-T12057: one row for each wait slept on the daemon loop since the previous call, then reset.
 *  This module cannot import the ledger, so the daemon drains these rows every tick and appends them.
 *  Rows are kept only inside the daemon's loop scope, so a process that never drains never holds any. */
export function takeGhPaceLoopWaits(): GhPaceLoopWaitRow[] {
  return ghPaceLoopWaits.splice(0);
}

const GH_TRANSPORT_FILE = fileURLToPath(import.meta.url);

/** W1-T13182: `frames` bounds the stack a caller builds; a loop wait keeps the whole stack. */
function ghCallSiteOutsideTransport(frames = Infinity): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = frames;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  return ghCallSiteFromStack(stack, GH_TRANSPORT_FILE, join(dirname(GH_TRANSPORT_FILE), "..", ".."));
}

/** W1-T14807: the first repository frame outside the transport; node:, node_modules and outside-root frames skipped. */
export function ghCallSiteFromStack(stack: string, transportFile: string, repoRoot: string): string {
  for (const line of stack.split("\n")) {
    const functionName = /\bat\s+(?:async\s+)?([^ (]+)\s+\(/.exec(line)?.[1];
    const frame = /(?:^|[\s(])((?:file:\/\/)?\/[^\s()]+):(\d+):\d+\)?$/.exec(line);
    if (!frame) continue;
    const file = frame[1].startsWith("file://") ? fileURLToPath(frame[1]) : frame[1];
    if (file === transportFile) continue;
    const fromRoot = relative(repoRoot, file);
    if (fromRoot.startsWith("..") || isAbsolute(fromRoot) || fromRoot.split(sep).includes("node_modules")) continue;
    if (fromRoot === "src/lib/git-push.ts" && functionName !== undefined &&
        /^(?:runStepsAsync|runStepsSync|driveSteps|driveStepsAsync|driveIterator|driveIteratorAsync)$/.test(functionName)) continue;
    return `${fromRoot}:${frame[2]}`;
  }
  return "unknown";
}

/** W1-T12057: on the daemon loop a wait of at most `normalGapMs` is slept and leaves one row, because
 *  the gh call that follows blocks the loop for longer. A longer wait, or any wait with no gap given, throws. */
function loopSafeGhSleep(sleep: (ms: number) => void, normalGapMs?: number): (ms: number) => void {
  return (ms) => {
    const onLoop = ms > 0 && ghLoopHost.getStore() === true;
    if (onLoop && (normalGapMs === undefined || ms > normalGapMs)) throw new GhPaceWouldBlockError(ms);
    sleep(ms);
    if (onLoop) ghPaceLoopWaits.push({ step: GH_PACE_LOOP_WAIT_STEP, wait_ms: ms, call_site: ghCallSiteOutsideTransport() });
  };
}

function defaultBlockingSleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** W1-T4970: the async readers' wait — a timer, so the event loop keeps running through it. */
async function defaultTimerSleep(ms: number): Promise<void> {
  await delay(ms);
}

export const DEFAULT_GH_REFUSAL_BACKOFF_FLOOR_MS = 60_000;

/** PRIMARY CONTROL: a refused call retries only this many times before surfacing the refusal. */
export const DEFAULT_GH_REFUSAL_BACKOFF_MAX_ATTEMPTS = 4;
export const DEFAULT_GH_REFUSAL_BACKOFF_JITTER_FRACTION = 0.25;

export function defaultGhRetryAfterSeconds(err: unknown): number | undefined {
  const e = err as { stderr?: string | Buffer; message?: string } | null | undefined;
  return retryAfterSecondsIn(`${e?.stderr ?? ""}\n${e?.message ?? ""}`);
}

function retryAfterSecondsIn(text: string): number | undefined {
  const match = /retry-after\s*:?\s*(\d+)/i.exec(text);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

export interface GhRefusalBackoffOpts {
  retryAfterSeconds?: (err: unknown) => number | undefined;
  random?: () => number;
  floorMs?: number;
  maxAttempts?: number;
}

function ghRefusalBackoffMs(
  attempt: number,
  err: unknown,
  opts: { retryAfterSeconds: (err: unknown) => number | undefined; floorMs: number; random: () => number },
): number {
  const afterSeconds = opts.retryAfterSeconds(err);
  const base = afterSeconds !== undefined ? Math.max(0, afterSeconds) * 1000 : opts.floorMs * 2 ** attempt;
  return Math.round(base + opts.random() * base * DEFAULT_GH_REFUSAL_BACKOFF_JITTER_FRACTION);
}

const GH_BUDGET_READING = Symbol("github-transport.ghBudgetReading");

export function withGhBudgetReading<T>(value: T, budget: GhBudgetReading | undefined): T {
  if (budget !== undefined && value !== null && (typeof value === "object" || typeof value === "function")) {
    (value as unknown as Record<symbol, GhBudgetReading>)[GH_BUDGET_READING] = budget;
  }
  return value;
}

function ghBudgetReadingOf(value: unknown): GhBudgetReading | undefined {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  return (value as Record<symbol, GhBudgetReading | undefined>)[GH_BUDGET_READING];
}

export function paceGhEntry<T>(
  pacer: GhCallPacer | undefined,
  isRateLimited: (err: unknown) => boolean,
  call: () => T,
  backoff: GhRefusalBackoffOpts = {},
): T {
  if (!pacer) return call();
  const floorMs = backoff.floorMs ?? DEFAULT_GH_REFUSAL_BACKOFF_FLOOR_MS;
  const maxAttempts = backoff.maxAttempts ?? DEFAULT_GH_REFUSAL_BACKOFF_MAX_ATTEMPTS;
  const retryAfterSeconds = backoff.retryAfterSeconds ?? defaultGhRetryAfterSeconds;
  const random = backoff.random ?? Math.random;
  pacer.wait();
  let attempt = 0;
  for (;;) {
    try {
      const result = call();
      pacer.recordResult(false, ghBudgetReadingOf(result));
      return result;
    } catch (err) {
      const limited = isRateLimited(err);
      pacer.recordResult(limited);
      if (limited && ghErrorIsSecondaryLimit(err)) recordGhSecondaryLimitRefusal();
      if (!limited || attempt + 1 >= maxAttempts) throw err;
      pacer.sleepSync?.(ghRefusalBackoffMs(attempt, err, { retryAfterSeconds, floorMs, random }));
      attempt += 1;
    }
    pacer.wait();
  }
}

/** W1-T6591: {@link paceGhEntry} for an awaited call — the same pacer, budget floor and refusal
 *  backoff, but the gap and the backoff are timers, never a blocking sleep on the event loop. */
export async function paceGhEntryAsync<T>(
  pacer: GhCallPacer | undefined,
  isRateLimited: (err: unknown) => boolean,
  call: () => Promise<T>,
  backoff: GhRefusalBackoffOpts = {},
): Promise<T> {
  if (!pacer) return call();
  const floorMs = backoff.floorMs ?? DEFAULT_GH_REFUSAL_BACKOFF_FLOOR_MS;
  const maxAttempts = backoff.maxAttempts ?? DEFAULT_GH_REFUSAL_BACKOFF_MAX_ATTEMPTS;
  const retryAfterSeconds = backoff.retryAfterSeconds ?? defaultGhRetryAfterSeconds;
  const random = backoff.random ?? Math.random;
  const wait = async (): Promise<void> => (pacer.waitAsync ? pacer.waitAsync() : pacer.wait());
  await wait();
  let attempt = 0;
  for (;;) {
    try {
      const result = await call();
      pacer.recordResult(false, ghBudgetReadingOf(result));
      return result;
    } catch (err) {
      const limited = isRateLimited(err);
      pacer.recordResult(limited);
      if (limited && ghErrorIsSecondaryLimit(err)) recordGhSecondaryLimitRefusal();
      if (!limited || attempt + 1 >= maxAttempts) throw err;
      await (pacer.sleepAsync ?? defaultTimerSleep)(ghRefusalBackoffMs(attempt, err, { retryAfterSeconds, floorMs, random }));
      attempt += 1;
    }
    await wait();
  }
}

// W1-T3297: secondary limits count rate, independently of the primary hourly budget.
// On 2026-09-09, 403s arrived while core/graphql still read 5000/5000.
// The W1-T3275 hook sees literal `gh`, missing in-process `rmd review` calls; pace those here.
// Operator ratified SEARCH scope on 2026-09-09 (Rule 15): ~30/min needs its own stamp.
// The hook stamps a Bash call once; per-request pacing also sees bursts inside that call.
// One stamp per limiter: general reads share the hook's stamp; search uses a separate one.

/** SHARED with `hooks/deny-floor.sh` rule 9's default. The two must agree or the windows diverge. */
export const DEFAULT_GH_READ_CADENCE_S = 180;

/** The hook and bounded CLI waiter use the same integer-second override as the transport. */
export function ghReadCadenceWindowS(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.RMD_GH_COOLDOWN_S;
  return raw !== undefined && /^[0-9]+$/.test(raw) ? Number(raw) : DEFAULT_GH_READ_CADENCE_S;
}

/** A short, cross-process transport gap protects the secondary limiter without making a normal
 * daemon sweep self-refuse after its first read. This is not another 180-second budget window.
 * W1-T13786: with no override the gap is the installation budget's read gap, and this constant is
 * only the longest shared-gap wait a synchronous read may sleep on the daemon loop. */
export const DEFAULT_GH_SHARED_READ_GAP_MS = DEFAULT_GH_PACE_MIN_GAP_MS;
export const GH_SHARED_READ_GAP_ENV = "RMD_GH_SHARED_READ_GAP_MS";
const GH_CADENCE_LOCK_WAIT_MS = 25;
const GH_CADENCE_LOCK_MAX_WAIT_MS = 1_000;
const GH_CADENCE_LOCK_STALE_MS = 30_000;

/** The shared read gap and the longest wait on it that the daemon loop may sleep. */
function resolveGhSharedReadGapMs(env: NodeJS.ProcessEnv): { gapMs: number; loopBoundMs: number } {
  const raw = env[GH_SHARED_READ_GAP_ENV];
  const parsed = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0) return { gapMs: parsed, loopBoundMs: parsed };
  return { gapMs: normalGhReadGapMs(), loopBoundMs: DEFAULT_GH_SHARED_READ_GAP_MS };
}

/** Further reads allowed after one enforce-mode invocation's first read passes the full floor.
 * Measured 2026-09-22: `rmd review` needs 12 reads; per-read enforcement refused its second.
 * Gate invocations to stop polling loops, then allow a bounded verb to finish.
 * 32 separates the measured 12-read verb from loops of hundreds, with healthy growth room;
 * fitting the bound to 12 would refuse the next healthy caller that needs one more read. */
export const DEFAULT_GH_READ_BURST = 32;

export function ghSecondaryLimitStatePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const stamp = ghReadCadenceStampPath(env);
  return stamp === undefined ? undefined : `${stamp}.secondary`;
}

export function ghLearnedGatedFloorMs(opts: { refusalsMs: readonly number[]; nowMs: number; fullMs: number; gapMs: number }): number {
  const refusals = opts.refusalsMs.filter((ms) => Number.isFinite(ms)).sort((a, b) => a - b);
  const last = refusals[refusals.length - 1];
  if (last === undefined) return Math.min(opts.gapMs, opts.fullMs);
  let first = last;
  for (let i = refusals.length - 2; i >= 0 && first - refusals[i]! <= opts.fullMs; i -= 1) first = refusals[i]!;
  const cleanMs = Math.max(opts.fullMs, 2 * (last - first));
  const sinceMs = opts.nowMs - last;
  if (sinceMs < cleanMs) return opts.fullMs;
  return Math.min(opts.fullMs, Math.max(opts.gapMs, opts.fullMs / 2 ** Math.floor(sinceMs / cleanMs)));
}

export function readGhSecondaryLimitRefusals(path: string | undefined): number[] {
  const text = readGhStampText(path);
  if (text === undefined) return [];
  return text.split("\n").map((line) => Number(line.trim())).filter(isRefusalTime);
}

function isRefusalTime(ms: number): boolean {
  return Number.isFinite(ms) && ms > 0;
}

export function recordGhSecondaryLimitRefusal(env: NodeJS.ProcessEnv = process.env, atMs: number = systemClock.now()): void {
  const path = ghSecondaryLimitStatePath(env);
  if (path === undefined) return;
  stampGhRead(path, `${[...readGhSecondaryLimitRefusals(path), Math.round(atMs)].slice(-64).join("\n")}\n`, atMs);
}

export function ghErrorIsSecondaryLimit(err: unknown): boolean {
  const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; message?: string } | null | undefined;
  if (e === null || e === undefined) return false;
  const stderr = String(e.stderr ?? "");
  const text = stderr.trim() === "" ? String(e.message ?? "") : stderr;
  const refusal = ghStdoutRefusal(e.stdout);
  if (/secondary rate|abuse detection/i.test(`${text}\n${refusal?.body ?? ""}`)) return true;
  const shaped = e.status === 403 || e.status === 429 || refusal !== undefined || ghErrorTextLooksRateLimited(err);
  return shaped && retryAfterSecondsIn(`${refusal?.headers ?? ""}\n${text}`) !== undefined;
}

function ghStdoutRefusal(stdout: string | Buffer | undefined): { headers: string; body: string } | undefined {
  const out = String(stdout ?? "");
  const blocks = [...out.matchAll(/(HTTP\/[0-9.]+ ([0-9]{3})[^\r\n]*\r?\n(?:[A-Za-z0-9-]+:[^\r\n]*\r?\n)*)/g)];
  const last = blocks.at(-1);
  if (last === undefined || (last[2] !== "403" && last[2] !== "429")) return undefined;
  return { headers: last[1]!, body: out.slice(last.index! + last[0].length) };
}

/** The `search` limiter — a separate bucket with its own, far lower ceiling. */
export const GH_SEARCH_BUCKET = "search";

/** A rate-limit failure's LIMITER, which decides the remedy: a reset time, or a backoff. */
export type GhLimitKind = "primary" | "secondary";

/** REMEDY, NOT RESET. A secondary limit clears in about a minute and carries no reset timestamp, so
 *  naming a reset here would send the reader to a wait an hour away for the wrong condition. */
export interface GhSecondaryLimitRefusal {
  kind: "secondary";
  bucket: string;
  operation: string;
  remedy: string;
}

function ghErrorTextLooksRateLimited(err: unknown): boolean {
  const e = err as { status?: number; stderr?: string | Buffer; message?: string } | null | undefined;
  if (e === null || e === undefined) return false;
  const text = `${e.stderr ?? ""}\n${e.message ?? ""}`;
  if (/rate limit|too many requests|secondary rate|abuse detection/i.test(text)) return true;
  // A bare 403/429 with no body still reads as pacing; a 404 or 422 never does.
  return e.status === 429;
}

/**
 * Which limiter refused this call, or `undefined` if it was not a rate-limit failure at all.
 *
 * ORDER IS LOAD-BEARING: `remaining === 0` is the PRIMARY budget and keeps that name even though a
 * primary 403's text also reads "rate limit exceeded". Only a rate-limit-shaped failure with the
 * budget NOT exhausted is the secondary limit — which is every 403 measured on 2026-09-09.
 */
export function classifyGhLimitFailure(err: unknown, reading?: GhRateLimitReading): GhLimitKind | undefined {
  if (!ghErrorTextLooksRateLimited(err)) return undefined;
  return reading?.remaining === 0 ? "primary" : "secondary";
}

export function ghSecondaryLimitRefusal(operation: string, bucket: string = GH_RATE_LIMIT_BUCKET_UNKNOWN): GhSecondaryLimitRefusal {
  return {
    kind: "secondary",
    bucket,
    operation,
    remedy: "stop reading and let the rate clear, then resume with backoff — this limit counts cadence, not volume",
  };
}

/** The `gh api` flags that take a value, as gh's own `api` command defines them. */
const GH_API_FLAGS_WITH_VALUE = new Set(["-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "--input",
  "-q", "--jq", "-t", "--template", "-p", "--preview", "--hostname", "--cache"]);
const GH_API_SHORT_FLAGS_WITH_VALUE = new Set(["-X", "-H", "-f", "-F", "-q", "-t", "-p"]);

/** One `-f`/`--raw-field` (`typed: false`) or `-F`/`--field` (`typed: true`) as `key=value`. */
export interface GhApiField {
  typed: boolean;
  key: string;
  value: string;
}

/** A `gh api` argv, parsed the way gh's own flag parser reads it. */
export interface GhApiArgv {
  endpoint: string | undefined;
  /** The explicit -X/--method, upper-cased; `undefined` when none was given. */
  explicitMethod: string | undefined;
  /** The method gh sends: the explicit one, else POST when any field or --input is given, else GET. */
  method: string;
  fields: GhApiField[];
  /** The --input file (`-` is stdin). */
  input: string | undefined;
  /** --jq, --template, --cache, --paginate or --slurp: the output is not one HTTP response body. */
  opaqueOutput: boolean;
}

/** PURE: `args` (starting with `api`) as gh parses them, including `--name=value`, `-XPOST` and `-fkey=v`. */
export function parseGhApiArgv(args: readonly string[]): GhApiArgv {
  let endpoint: string | undefined;
  let explicitMethod: string | undefined;
  let input: string | undefined;
  let opaqueOutput = false;
  const fields: GhApiField[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    let name = arg;
    let value: string | undefined;
    if (arg.startsWith("--") && arg.includes("=")) {
      name = arg.slice(0, arg.indexOf("="));
      value = arg.slice(arg.indexOf("=") + 1);
    } else if (!arg.startsWith("--") && arg.length > 2 && GH_API_SHORT_FLAGS_WITH_VALUE.has(arg.slice(0, 2))) {
      name = arg.slice(0, 2);
      value = arg.slice(2).replace(/^=/, "");
    }
    if (GH_API_FLAGS_WITH_VALUE.has(name)) {
      if (value === undefined) {
        value = args[i + 1] ?? "";
        i += 1;
      }
      if (name === "-X" || name === "--method") explicitMethod = value.toUpperCase();
      else if (name === "-f" || name === "--raw-field" || name === "-F" || name === "--field") {
        const eq = value.indexOf("=");
        fields.push({ typed: name === "-F" || name === "--field", key: eq < 0 ? value : value.slice(0, eq), value: eq < 0 ? "" : value.slice(eq + 1) });
      } else if (name === "--input") input = value;
      else if (name === "-q" || name === "--jq" || name === "-t" || name === "--template" || name === "--cache") opaqueOutput = true;
    } else if (arg === "--paginate" || arg === "--slurp") opaqueOutput = true;
    else if (!arg.startsWith("-") && endpoint === undefined) endpoint = arg;
  }
  const method = explicitMethod ?? (fields.length > 0 || input !== undefined ? "POST" : "GET");
  return { endpoint, explicitMethod, method, fields, input, opaqueOutput };
}

/** A local file's text, or `undefined` when it is stdin (`-`) or cannot be read. No network. */
function readGhLocalFile(path: string, cwd: string | undefined): string | undefined {
  if (path === "-" || path === "") return undefined;
  try {
    return readFileSync(isAbsolute(path) || cwd === undefined ? path : join(cwd, path), "utf8");
  } catch {
    // Unreadable is not "no mutation": the caller counts an unknown query as a write, the safe direction.
    return undefined;
  }
}

/** Could this GraphQL query text be a mutation? Unknown (unreadable) or empty text counts as one. */
function ghGraphqlTextMayMutate(text: string | undefined): boolean {
  return text === undefined || text.trim() === "" || /\bmutation\b/.test(text);
}

/**
 * THE ONE WRITE RULE for a `gh` call, mirroring gh's own method rule. Every path that decides "write or
 * read" derives from this: the transport's floor and broker routing, `rmd gh` (ghCommand), the broker's
 * own refusal (classifyGhBrokerRead), and `hooks/deny-floor.sh` rule 10, which mirrors it in shell.
 *
 *   * `gh api`: the method is the explicit -X/--method, else POST when any -f/--raw-field/-F/--field/
 *     --input is present, else GET. A non-GET/HEAD call is a write.
 *   * `gh api graphql` is always POSTed, so it is a READ only when its query provably is not a mutation.
 *     A query named as a local file (`-F query=@file`, or `--input file` with no query field) is read here
 *     to decide, with no network; an unreadable, stdin or empty query is a WRITE: the safe direction, sent
 *     straight to gh, never brokered or cached. An explicit non-GET/HEAD method is a write regardless.
 *   * Porcelain: the verbs that change something.
 *
 * After W1-T10279 (#13204) the transport saw a write only with an explicit method, so a `-f body=x` POST
 * and a `-f query='mutation …'` went to the read broker, which refused them, and the write failed.
 * `cwd` resolves a relative query file where gh runs it; it defaults to this process's own.
 */
export function ghArgvIsWrite(args: readonly string[], opts: { cwd?: string } = {}): boolean {
  if (args[0] === "api") {
    const api = parseGhApiArgv(args);
    if (api.explicitMethod !== undefined && api.explicitMethod !== "GET" && api.explicitMethod !== "HEAD") return true;
    if (api.endpoint === "graphql") {
      const queries = api.fields.filter((f) => f.key === "query");
      if (queries.length === 0) return ghGraphqlTextMayMutate(api.input === undefined ? undefined : readGhLocalFile(api.input, opts.cwd));
      return queries.some((q) => ghGraphqlTextMayMutate(q.typed && q.value.startsWith("@") ? readGhLocalFile(q.value.slice(1), opts.cwd) : q.value));
    }
    return api.method !== "GET" && api.method !== "HEAD";
  }
  const joined = args.join(" ");
  if (/^(?:pr|issue)\s+(?:create|merge|edit|close|reopen|comment|review|ready|lock|unlock)\b/.test(joined)) return true;
  return /^(?:run\s+(?:rerun|cancel|delete)|workflow\s+(?:run|enable|disable)|release\s+(?:create|edit|delete)|label\s+(?:create|edit|delete)|secret\s+set)\b/.test(
    joined,
  );
}

/** The budget probe itself must never be paced — it is how a caller finds out where it stands. */
export function ghArgvIsCadenceExempt(args: readonly string[]): boolean {
  const joined = args.join(" ");
  return /^api\s+rate_limit\b/.test(joined) || /^auth\s+status\b/.test(joined);
}

/** The separate limiter this call spends against, when it is not the general read budget. */
export function ghArgvBucketHint(args: readonly string[]): string | undefined {
  if (args[0] === "search") return GH_SEARCH_BUCKET;
  if (args[0] === "api" && args.slice(1).some((a) => /(?:^|\/)search\//.test(a) || /^search\//.test(a))) {
    return GH_SEARCH_BUCKET;
  }
  return undefined;
}

/**
 * The burst this process grants, overridable with `RMD_GH_READ_BURST` for an operator running a
 * verb that legitimately needs more. A non-numeric or negative value falls back to the default
 * rather than disabling the floor, so a typo can never read as "unlimited".
 */
export function ghReadBurst(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.RMD_GH_READ_BURST);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_GH_READ_BURST;
}

/** Burst belongs to withGhTransportFloorMode's dynamic scope; undefined means no burst.
 * A process-global counter leaked between callers; direct cadence calls must never inherit it. */
let ghReadBurstScope: { remaining: number } | undefined;

/** Resolve the stamp under the same cache root as the broker and deny-floor hook. */
export function ghReadCadenceStampPath(env: NodeJS.ProcessEnv = process.env, bucket?: string): string | undefined {
  const root = ghReadCacheRoot(env);
  if (root === undefined) return undefined;
  return `${root}/remudero/gh-last-read${bucket === undefined ? "" : `-${bucket}`}`;
}

/** ADVISORY IS THE DEFAULT, and any unrecognised value stays advisory: a typo in this variable must
 *  never start refusing the daemon's reads. Enforcement is opt-in, per design (iii). */
export function resolveGhTransportFloorMode(env: NodeJS.ProcessEnv = process.env): "advisory" | "enforce" | "wait" {
  const mode = env.RMD_GH_TRANSPORT_FLOOR;
  return mode === "enforce" || mode === "wait" ? mode : "advisory";
}

/** Fresh invocation burst and default mode: a CLI command waits, the daemon stays advisory.
 * Explicit env wins; restoring env and scope isolates sequential and nested invocations. */
export async function withGhTransportFloorMode<T>(
  mode: "advisory" | "enforce" | "wait",
  fn: () => T | Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const previous = env.RMD_GH_TRANSPORT_FLOOR;
  if (previous === undefined) env.RMD_GH_TRANSPORT_FLOOR = mode;
  // One invocation is one burst. Saved and restored like the env var above so a nested scope
  // cannot hand its parent a budget the parent never earned.
  const previousScope = ghReadBurstScope;
  ghReadBurstScope = { remaining: 0 };
  try {
    return await fn();
  } finally {
    ghReadBurstScope = previousScope;
    if (previous === undefined) delete env.RMD_GH_TRANSPORT_FLOOR;
    else env.RMD_GH_TRANSPORT_FLOOR = previous;
  }
}

/** Run a standalone hand-run command (`rmd review`) whose first read WAITS for its turn by default.
 * W1-T12058: enforce refused it whenever the fleet had read in the last 180 s, and a re-run only
 * restarted the window. An explicit RMD_GH_TRANSPORT_FLOOR (enforce or advisory) still wins. */
export async function withGhTransportFloor<T>(fn: () => T | Promise<T>, env: NodeJS.ProcessEnv = process.env): Promise<T> {
  return await withGhTransportFloorMode("wait", fn, env);
}

/**
 * Run the long-lived daemon with advisory transport reads unless the operator selected a mode.
 * Its GhCallPacer remains the per-call rate controller for normal multi-read sweeps.
 */
export async function withDaemonGhTransportFloor<T>(fn: () => T | Promise<T>, env: NodeJS.ProcessEnv = process.env): Promise<T> {
  return await ghLoopHost.run(true, () => withGhTransportFloorMode("advisory", fn, env));
}

export interface GhReadCadenceDecision {
  allow: boolean;
  /** Inside the window: `true` even in advisory mode, which is what makes advisory observable. */
  paced: boolean;
  ageS?: number;
  windowS: number;
}

/**
 * PURE. Every fail-open case resolves here rather than at the io boundary, so the reasons are
 * visible in one place: a write, the budget probe, no stamp at all, and a stamp in the FUTURE
 * (clock skew or a restored cache would otherwise refuse every read for hours).
 */
export function ghReadCadenceDecision(opts: {
  isWrite: boolean;
  isExempt: boolean;
  nowMs: number;
  lastReadMs?: number;
  mode: "advisory" | "enforce" | "wait";
  windowS?: number;
}): GhReadCadenceDecision {
  const windowS = opts.windowS ?? DEFAULT_GH_READ_CADENCE_S;
  if (opts.isWrite || opts.isExempt) return { allow: true, paced: false, windowS };
  if (opts.lastReadMs === undefined) return { allow: true, paced: false, windowS };
  const ageMs = opts.nowMs - opts.lastReadMs;
  // Small future offsets are mtime rounding: clamp to age 0 and pace. Allowing all negative ages
  // hit live GitHub mid-window (404 on 3/6 wiring runs). Beyond a whole window, treat as clock skew
  // or a restored cache and fail open; otherwise the skew would block reads indefinitely.
  if (-ageMs > windowS * 1000) return { allow: true, paced: false, windowS };
  const ageS = Math.floor(Math.max(0, ageMs) / 1000);
  if (ageS >= windowS) return { allow: true, paced: false, ageS, windowS };
  return { allow: opts.mode !== "enforce", paced: true, ageS, windowS };
}

/** The stamp's mtime in millis, or `undefined` for absent/undecidable — never a throw. */
export function readGhReadCadenceStampMs(path: string | undefined): number | undefined {
  if (path === undefined) return undefined;
  try {
    const st = statSync(path);
    // A DIRECTORY where a file belongs is undecidable, not zero: fall open rather than treat it as
    // a fresh read, which would pace every caller against a path that will never be a stamp.
    if (!st.isFile()) return undefined;
    return Math.round(st.mtimeMs);
  } catch {
    // FAIL OPEN (design (v)): an absent, unreadable or unstattable stamp allows the call. A floor
    // that refuses because it could not read its own timestamp is worse than no floor at all.
    return undefined;
  }
}

/** Records an ALLOWED read. Never throws: an unwritable cache root must not block work.
 *
 *  W1-T10271: `text` is what the read leaves in the file — empty, exactly as the hook's `: >` leaves
 *  it, for a read that counts against a gated window, or {@link ghAdvisoryStampText} for a daemon's
 *  advisory read. `atMs` sets the mtime on the caller's clock, defaulting to the cadence clock so
 *  a shifted clock cannot turn a fresh stamp into an undecidable future read. */
export function stampGhRead(path: string | undefined, text = "", atMs?: number): void {
  if (path === undefined) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    const stampMs = atMs ?? systemClock.now();
    utimesSync(path, stampMs / 1000, stampMs / 1000);
  } catch {
    // FAIL OPEN (design (v)): losing the stamp costs pacing accuracy, never the call itself.
  }
}

/** A stamp file's text, or `undefined` when it is absent or unreadable — never a throw. */
export function readGhStampText(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch {
    // FAIL OPEN (design (v)): an absent and an unreadable stamp both read as "no text", which every
    // caller treats as an unmarked read — the conservative side, since it COUNTS against the floor.
    return undefined;
  }
}

// W1-T10271, observed 2026-10-20: `rmd review` waited 30 min while advisory reads restamped
// at median 2.94 req/s (daemon.quota, 10-18..10-20); a 180 s quiet stretch never arrived.
// Every read shares the newest stamp's gap. Only gated, burst and hook reads restart the floor;
// advisory text carries the last counted read forward so overwriting a hook stamp cannot erase it.
// Waiting reads take FIFO tickets, operators first, and sleep OUTSIDE the lock.
// The first reader finding a due head yields one shared gap to reserve its slot.

const GH_ADVISORY_STAMP_MARK = "advisory";

/** The text a daemon's advisory read leaves: the mark, and the newest counted read it replaced. */
export function ghAdvisoryStampText(countedMs: number | undefined): string {
  return `${GH_ADVISORY_STAMP_MARK} ${countedMs ?? ""}\n`;
}

/** The newest read on a stamp that counts against a gated window: its mtime, unless its text marks an
 *  advisory read, which counts only the read it carried forward (none when it carried nothing). */
export function ghCountedStampMs(ms: number | undefined, text: string | undefined): number | undefined {
  if (ms === undefined) return undefined;
  const marked = /^advisory(?:[ \t]+([0-9]+))?/.exec(text ?? "");
  if (marked === null) return ms;
  return marked[1] === undefined ? undefined : Number(marked[1]);
}

export function ghGatedStampPath(stampPath: string): string {
  return `${stampPath}.gated`;
}

/** The gated stamp's cumulative admission count; an absent or garbled stamp reads 0. */
function ghGatedCount(text: string | undefined): number {
  const n = Number((text ?? "").trim());
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** One waiting gated read's place in the queue. Times are on the waiter's clock, in the file. */
export interface GhReadTicket {
  id: string;
  /** 0 serves first: operators and unknown callers. 1: daemon, run_child, worker and service callers. */
  rank: number;
  actor: string;
  seq: number;
  pid: number;
  host: string;
  createdMs: number;
  refreshedMs: number;
  staleAfterMs?: number;
  /** A reader has already given this ticket its reserved slot; nobody yields to it again. */
  yielded: boolean;
}

export function ghReadTicketDir(stampPath: string): string {
  return `${stampPath}.tickets`;
}

/** W1-T10271's priority order, which W1-T10279's broker reuses: a person, or a caller nobody can name,
 *  ahead of the automation that can always try again next tick. `actor` is a ledger actor (ledger.ts). */
export function ghReadTicketRank(actor: string): number {
  return actor === "daemon" || actor === "run_child" || actor === "worker" || actor === "service" || actor === "host_automation" ? 1 : 0;
}

/** W1-T10279: the Mac read broker's class for a ledger actor, in the same order: a worker is an agent;
 *  any other automation is background; an operator, or a caller nobody can name, is interactive. */
export function ghBrokerClassForActor(actor: string): GhBrokerClass {
  if (actor === "worker") return "agent";
  return ghReadTicketRank(actor) === 0 ? "interactive" : "background";
}

function compareGhReadTickets(a: GhReadTicket, b: GhReadTicket): number {
  return a.rank - b.rank || a.seq - b.seq || a.createdMs - b.createdMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function parseGhReadTicket(id: string, raw: string): GhReadTicket | undefined {
  try {
    const t = JSON.parse(raw) as Partial<GhReadTicket>;
    if (typeof t.rank !== "number" || typeof t.seq !== "number" || typeof t.pid !== "number" ||
      typeof t.createdMs !== "number" || typeof t.refreshedMs !== "number" || typeof t.host !== "string") return undefined;
    return { ...t, id, yielded: t.yielded === true } as GhReadTicket;
  } catch {
    // A garbled ticket is not a ticket: the caller removes it, so it can never block the queue.
    return undefined;
  }
}

/** The queue in serving order. A garbled ticket is removed: it can never be served, only block. */
export function readGhReadTickets(stampPath: string): GhReadTicket[] {
  const dir = ghReadTicketDir(stampPath);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // No queue directory is the normal case (nobody is waiting); an unreadable one fails open the
    // same way, because a queue nobody can read cannot hold anyone's turn.
    return [];
  }
  const tickets: GhReadTicket[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    const ticket = parseGhReadTicket(id, readGhStampText(join(dir, name)) ?? "");
    if (ticket) tickets.push(ticket);
    else removeGhReadTicket(stampPath, id);
  }
  return tickets.sort(compareGhReadTickets);
}

/** Written whole and renamed into place, so a reader never sees half a ticket. */
export function writeGhReadTicket(stampPath: string, ticket: GhReadTicket): void {
  const dir = ghReadTicketDir(stampPath);
  try {
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${ticket.id}.${process.pid}.tmp`);
    const { id: _id, ...body } = ticket;
    writeFileSync(tmp, JSON.stringify(body));
    renameSync(tmp, join(dir, `${ticket.id}.json`));
  } catch {
    // FAIL OPEN: an unwritable queue costs ordering, never the read.
  }
}

function removeGhReadTicket(stampPath: string, id: string): void {
  try {
    rmSync(join(ghReadTicketDir(stampPath), `${id}.json`), { force: true });
  } catch {
    // Already gone, or unwritable: either way it no longer holds anyone up that we can help.
  }
}

/** Who is asking, for a waiting ticket's priority. The CLI installs ledger.ts's `deriveLedgerActor` at
 *  startup: this module cannot import the ledger without closing an import ring through config. */
let ghReadActorResolver: (env: NodeJS.ProcessEnv) => string = () => "unknown";

export function setGhReadActorResolver(resolve: (env: NodeJS.ProcessEnv) => string): void {
  ghReadActorResolver = resolve;
}

/** Process-local counts since the previous {@link takeGhReadCadenceTally}; the gated admissions are
 *  read from the shared `.gated` stamp instead, because they happen in OTHER processes. */
const ghReadCadenceCounts = { advisory: 0, enforce: 0, wait: 0, slotsYielded: 0 };
const ghGatedCountSeen = new Map<string, number>();

/** BACKSTOP: W1-T13182 takes a stack trace for one stamped read in this many. The reads after a
 *  sample count under that sample's call site, so each sample stands for this many reads and the
 *  counts still sum exactly to `reads_stamped`. A read never builds a full stack every time. */
const GH_READ_CALL_SITE_SAMPLE_EVERY = 8;
/** BACKSTOP: a sampled read's stack holds at most this many frames, so its cost does not grow with the
 *  caller's depth. The transport's own frames under a stamp are far fewer; a site past it counts as unknown. */
const GH_READ_CALL_SITE_STACK_FRAMES = 32;
/** BACKSTOP: the `daemon.quota` row names at most this many call sites; the rest sum as `other`. */
const GH_READ_CALL_SITE_TOP = 15;
/** Stamped reads by call site since the previous {@link takeGhReadCadenceTally}, sampled as above. */
const ghReadsByCallSite = new Map<string, number>();
const ghReadCallSiteSample: { site: string | undefined; reads: number } = { site: undefined, reads: 0 };

/** W1-T13182: add 1 stamped read under its call site, the frame {@link ghCallSiteOutsideTransport} names. */
function countGhReadCallSite(): void {
  if (ghReadCallSiteSample.site === undefined || ghReadCallSiteSample.reads >= GH_READ_CALL_SITE_SAMPLE_EVERY) {
    ghReadCallSiteSample.site = ghCallSiteOutsideTransport(GH_READ_CALL_SITE_STACK_FRAMES);
    ghReadCallSiteSample.reads = 0;
  }
  ghReadCallSiteSample.reads += 1;
  const site = ghReadCallSiteSample.site;
  ghReadsByCallSite.set(site, (ghReadsByCallSite.get(site) ?? 0) + 1);
}

/** The top {@link GH_READ_CALL_SITE_TOP} sites by count, largest first, then `other` for the rest. */
function ghReadsByCallSiteTop(): Record<string, number> {
  const ranked = [...ghReadsByCallSite].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const top: Record<string, number> = Object.fromEntries(ranked.slice(0, GH_READ_CALL_SITE_TOP));
  const rest = ranked.slice(GH_READ_CALL_SITE_TOP).reduce((sum, [, n]) => sum + n, 0);
  if (rest > 0) top.other = rest;
  return top;
}

export interface GhReadCadenceTally {
  reads_stamped: { advisory: number; enforce: number; wait: number };
  gated_admitted: number;
  slots_yielded: number;
  /** W1-T13182: the same stamped reads by call site (`file:line` from the repository root), the top
   *  15 by count with the rest summed as `other`. Its values sum to the sum of `reads_stamped`. */
  reads_by_call_site: Record<string, number>;
  /** W1-T12892: this process's reads sent with an ETag, and the 304s that answered them. */
  conditional: { sent: number; not_modified: number };
}

/** W1-T10271: what `daemon.quota` reports per poll — this process's stamped reads by mode and by call
 *  site (W1-T13182) and slots it yielded, and every process's admitted gated reads — each since the previous call, then reset. */
export function takeGhReadCadenceTally(
  env: NodeJS.ProcessEnv = process.env,
  readText: (path: string | undefined) => string | undefined = readGhStampText,
): GhReadCadenceTally {
  const path = ghReadCadenceStampPath(env);
  let gatedAdmitted = 0;
  if (path !== undefined) {
    const count = ghGatedCount(readText(ghGatedStampPath(path)));
    const previous = ghGatedCountSeen.get(path);
    // A first poll has no previous one to count from; a count that went DOWN was reset, so all of it is new.
    if (previous !== undefined) gatedAdmitted = count >= previous ? count - previous : count;
    ghGatedCountSeen.set(path, count);
  }
  const tally: GhReadCadenceTally = {
    reads_stamped: { advisory: ghReadCadenceCounts.advisory, enforce: ghReadCadenceCounts.enforce, wait: ghReadCadenceCounts.wait },
    gated_admitted: gatedAdmitted,
    slots_yielded: ghReadCadenceCounts.slotsYielded,
    reads_by_call_site: ghReadsByCallSiteTop(),
    conditional: takeGithubHttpReadConditionalTally(),
  };
  ghReadsByCallSite.clear();
  ghReadCallSiteSample.site = undefined;
  ghReadCadenceCounts.advisory = 0;
  ghReadCadenceCounts.enforce = 0;
  ghReadCadenceCounts.wait = 0;
  ghReadCadenceCounts.slotsYielded = 0;
  return tally;
}

/** ENFORCE MODE ONLY. Distinct from a rate-limit refusal: nothing was spent and nothing failed —
 *  the call was declined before it left, so the remedy is to wait, not to retry harder. */
export class GhReadCadenceRefusal extends RmdError {
  readonly ageS: number;
  readonly windowS: number;
  readonly bucket: string;
  readonly burstRemaining: number;
  constructor(decision: GhReadCadenceDecision, bucket: string, burstRemaining = 0, queuedAhead = 0) {
    const waitS = Math.max(0, decision.windowS - (decision.ageS ?? 0));
    super(
      "usage",
      1,
      `gh read cadence floor: a read-shaped call ${decision.ageS}s after the last one on the ${bucket} limiter ` +
        `(floor ${decision.windowS}s, W1-T3297) — this limit counts cadence, not volume, so a full budget says nothing. ` +
        (queuedAhead > 0
          ? `${queuedAhead} waiting gated read(s) are queued ahead of it (W1-T10271), so an enforced read cannot take ` +
            `their slot: re-run with RMD_GH_TRANSPORT_FLOOR=wait to take a turn. `
          : "") +
        // THE RECOVERY RIDES ON THE REFUSAL. Without it the operator sees a stack trace and no way
        // forward, and the obvious guess — re-running — SPENDS another read and re-stamps the
        // window, so trying harder makes it strictly worse. Both exits are named here instead.
        `This is the FIRST read of this invocation, so no burst applies: wait ${waitS}s, or re-run ` +
        `with RMD_GH_TRANSPORT_FLOOR=advisory to pace rather than refuse. Re-running sooner spends ` +
        `another read and restarts the ${decision.windowS}s window.`,
      { ageS: decision.ageS ?? 0, windowS: decision.windowS, bucket, waitS, burstRemaining, queuedAhead },
    );
    this.burstRemaining = burstRemaining;
    this.name = "GhReadCadenceRefusal";
    this.ageS = decision.ageS ?? 0;
    this.windowS = decision.windowS;
    this.bucket = bucket;
  }
}

export interface GhReadCadenceDeps {
  env?: NodeJS.ProcessEnv;
  // W1-T2897: method signatures, not arrow-typed fields — outside the four legacy clock shapes
  // test/clock-signature-census.test.ts tracks.
  nowMs?(): number;
  readStampMs?(path: string | undefined): number | undefined;
  /** W1-T10271: `text` and `atMs` as {@link stampGhRead} takes them. */
  stamp?(path: string | undefined, text?: string, atMs?: number): void;
  /** W1-T10271: a stamp file's text, which says whether its read counts against a gated window. */
  readStampText?(path: string | undefined): string | undefined;
  /** W1-T10271: writes `<stamp>.gated` for an admitted gated read; {@link stampGhRead} by default. */
  stampGated?(path: string | undefined, text?: string, atMs?: number): void;
  /** W1-T10271: the process this read is made from — its own stamps, and its ticket. */
  pid?: number;
  /** W1-T10271: the ledger actor whose priority a ticket carries; {@link setGhReadActorResolver}'s by default. */
  actor?(): string;
  /** W1-T10271: whether a ticket's process on THIS host is still alive. */
  pidAlive?(pid: number): boolean;
  sleepSync?(ms: number): void;
  /** W1-T4970: {@link applyGhReadCadenceAsync}'s awaited wait for the shared gap and the lock;
   *  defaults to a real timer. The sync path ignores it and uses `sleepSync`. */
  sleep?(ms: number): Promise<void>;
  warn?(line: string): void;
  /** W1-T4085: forces the bucket a read is accounted against, overriding `ghArgvBucketHint`'s own
   *  guess from the argv shape. `routeInteractiveGhRead` is the one caller: once a read is riding
   *  the installation token, it must stamp the APP bucket, never whatever bucket the argv alone
   *  would have implied (e.g. `search`), or the two budgets would bleed into each other. */
  bucketOverride?: string;
  readSecondaryRefusals?(path: string | undefined): number[];
  tokenDeadlineMs?(): number | undefined;
  /** W1-T4085: mints the installation token `routeInteractiveGhRead` rides; ignored by the cadence
   *  itself. Injectable so a test drives every branch with no network and no real private key. */
  mint?: GhAppTokenMinter;
}

/** ONE LINE PER PROCESS. An advisory that prints on every paced read is noise the daemon's log
 *  would bury, and noise is how a floor stops being read. Reset only for tests. */
let ghCadenceAdvisoryEmitted = false;
let ghCadenceAsyncContentionAdvisoryEmitted = false;
// Only newer foreign stamps consume the cross-process gap; sleeping after our own made daemon
// sweeps queue at 1.5s/read and timed out instrumented CI. Remember our last stamp.
const ghCadenceOwnStampMs = new Map<string, number>();

/** Atomic mkdir serialises cross-process read-and-stamp; process-local pacing cannot.
 * Sync/async share this attempt. Bound waits and reclaim stale locks so dead owners cannot freeze reads. */
function tryGhCadenceLock(lockPath: string, startedAt: number): "locked" | "reclaimed" | "wait" | "give-up" {
  try {
    mkdirSync(lockPath);
    try {
      // W1-T10271: the lock's age is judged on systemClock below, so it is stamped on that clock too.
      const now = systemClock.now();
      utimesSync(lockPath, now / 1000, now / 1000);
    } catch {
      // A lock whose mtime could not be set still serialises; only its stale bound reads the kernel time.
    }
    return "locked";
  } catch {
    try {
      const ageMs = systemClock.now() - statSync(lockPath).mtimeMs;
      if (ageMs > GH_CADENCE_LOCK_STALE_MS) {
        rmdirSync(lockPath);
        return "reclaimed";
      }
    } catch {
      // The owner may have released the lock between stat and mkdir. Retry immediately.
    }
    return systemClock.now() - startedAt >= GH_CADENCE_LOCK_MAX_WAIT_MS ? "give-up" : "wait";
  }
}

function releaseGhCadenceLock(lockPath: string, locked: boolean): void {
  if (!locked) return;
  try {
    rmdirSync(lockPath);
  } catch {
    // Fail open: a cleanup failure must not turn a successful GitHub call into a daemon error.
  }
}

function withGhCadenceLock<T>(stampPath: string, sleepSync: (ms: number) => void, fn: () => T): T {
  const lockPath = `${stampPath}.lock`;
  const startedAt = systemClock.now();
  let locked = false;
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
    for (let step = tryGhCadenceLock(lockPath, startedAt); step !== "give-up"; step = tryGhCadenceLock(lockPath, startedAt)) {
      if (step === "locked") {
        locked = true;
        break;
      }
      if (step === "wait") sleepSync(GH_CADENCE_LOCK_WAIT_MS);
    }
  } catch (error) {
    if (error instanceof GhPaceWouldBlockError) throw error;
    // An unwritable cache is already a documented fail-open case; run the call without a lock.
  }
  try {
    return fn();
  } finally {
    releaseGhCadenceLock(lockPath, locked);
  }
}

/** Async reads queue before the file lock; sync reads consult this queue to avoid blocking
 *  the event loop an async holder needs to release its lock. W1-T10271: a waiting async read stays in
 *  this in-process queue for its whole wait, so the process's reads keep their order, while it holds
 *  the cross-process FILE lock only for each short turn. */
const ghCadenceAsyncQueue = new Map<string, Promise<void>>();
/** W1-T12123: the stamps whose file lock this process's own async read holds right now. */
const ghCadenceOwnAsyncLocks = new Set<string>();

async function withGhCadenceQueueAsync<T>(stampPath: string, fn: () => Promise<T>): Promise<T> {
  const prior = ghCadenceAsyncQueue.get(stampPath) ?? Promise.resolve();
  let leave!: () => void;
  const mine = new Promise<void>((resolve) => (leave = resolve));
  const tail = prior.then(() => mine);
  ghCadenceAsyncQueue.set(stampPath, tail);
  await prior;
  try {
    return await fn();
  } finally {
    leave();
    if (ghCadenceAsyncQueue.get(stampPath) === tail) ghCadenceAsyncQueue.delete(stampPath);
  }
}

/** The async twin of {@link withGhCadenceLock}: the same lock, attempts and bound, but every wait
 *  is awaited, so the event loop keeps running while a sibling holds the lock. */
async function withGhCadenceLockAsync<T>(stampPath: string, sleep: (ms: number) => Promise<void>, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${stampPath}.lock`;
  const startedAt = systemClock.now();
  let locked = false;
  try {
    try {
      mkdirSync(dirname(lockPath), { recursive: true });
      for (let step = tryGhCadenceLock(lockPath, startedAt); step !== "give-up"; step = tryGhCadenceLock(lockPath, startedAt)) {
        if (step === "locked") {
          locked = true;
          ghCadenceOwnAsyncLocks.add(stampPath);
          break;
        }
        if (step === "wait") await sleep(GH_CADENCE_LOCK_WAIT_MS);
      }
    } catch {
      // An unwritable cache is already a documented fail-open case; run the call without a lock.
    }
    return await fn();
  } finally {
    if (locked) ghCadenceOwnAsyncLocks.delete(stampPath);
    releaseGhCadenceLock(lockPath, locked);
  }
}

export function resetGhCadenceAdvisoryForTest(): void {
  ghCadenceAdvisoryEmitted = false;
  ghCadenceAsyncContentionAdvisoryEmitted = false;
}

/** One read's cadence, shared by the sync and async paths: the decision, its turn in the queue, and
 *  the shared-gap arithmetic and stamp that run inside the lock. Only the WAITING differs. */
interface GhReadCadencePlan {
  evaluate(): GhReadCadenceDecision;
  /** Inside the lock, after `evaluate`: how long to wait OUTSIDE the lock before the next turn, or 0
   *  when this read may go — a waiter's floor and queue, or another reader's reserved-slot yield. */
  turnRemainingMs(): number;
  /** A waiter's remaining floor, re-read after the in-lock gap sleep; 0 for every other read. */
  floorWaitRemainingMs(): number;
  /** Whether `evaluate` found this read must wait at all (its floor, or a queue ahead of it). */
  mustWait(): boolean;
  /** `undefined`: writes, budget probes, and calls without a usable cache path need no shared
   *  coordination, so no lock, gap or stamp. */
  coordinatedStampPath: string | undefined;
  /** The longest shared-gap wait this read can be given. */
  sharedReadGapMs: number;
  /** W1-T13786: the longest shared-gap wait the daemon loop may sleep. */
  sharedReadGapLoopBoundMs: number;
  sharedGapRemainingMs(stampPath: string): number;
  stampAfterGap(stampPath: string): void;
  /** Removes this read's ticket: an admitted, refused or interrupted waiter never holds the queue. */
  leaveQueue(): void;
  /** Names the phase the NEXT pause waits for, when it is not the one `turnRemainingMs` named. */
  notePauseReason(reason: "gap" | "floor-recheck"): void;
  /** W1-T12058: adds a sleep about to run, a lock retry included, to the read's wait. */
  addPause(ms: number, lock?: boolean): void;
  /** Prints the read's closing wait line, in wait mode, once its turn has come. */
  reportWait(): void;
  assertWaitWithinTokenLife(waitMs: number): void;
}

function planGhReadCadence(args: readonly string[], deps: GhReadCadenceDeps): GhReadCadencePlan {
  const env = deps.env ?? process.env;
  const bucket = deps.bucketOverride ?? ghArgvBucketHint(args);
  const stampPath = ghReadCadenceStampPath(env, bucket);
  const readStampMs = deps.readStampMs ?? readGhReadCadenceStampMs;
  const readStampText = deps.readStampText ?? readGhStampText;
  const stamp = deps.stamp ?? stampGhRead;
  const stampGated = deps.stampGated ?? stampGhRead;
  const now = deps.nowMs ?? systemClock.now;
  const pid = deps.pid ?? process.pid;
  const pidAlive = deps.pidAlive ?? defaultIsPidAlive;
  const ownKey = (path: string) => `${path}\0${pid}`;
  const isWrite = ghArgvIsWrite(args);
  const isExempt = ghArgvIsCadenceExempt(args);
  const cooldown = env.RMD_GH_COOLDOWN_S;
  const explicitWindowS = cooldown !== undefined && /^[0-9]+$/.test(cooldown) ? Number(cooldown) : undefined;
  const fullWindowS = ghReadCadenceWindowS(env);
  let windowS = fullWindowS;
  let windowMs = windowS * 1000;
  const { gapMs: sharedReadGapMs, loopBoundMs: sharedReadGapLoopBoundMs } = resolveGhSharedReadGapMs(env);
  let mode = resolveGhTransportFloorMode(env);
  const readSecondaryRefusals = deps.readSecondaryRefusals ?? readGhSecondaryLimitRefusals;
  const chooseWindow = (nowMs: number): void => {
    windowS = gatedFirst && mode === "wait" && explicitWindowS === undefined
      ? ghLearnedGatedFloorMs({ refusalsMs: readSecondaryRefusals(ghSecondaryLimitStatePath(env)), nowMs, fullMs: fullWindowS * 1000, gapMs: sharedReadGapMs }) / 1000
      : fullWindowS;
    windowMs = windowS * 1000;
  };
  /** An invocation's first read under enforce or wait: floored from the counted stamps; stamps `.gated`. */
  let gatedFirst = false;
  /** A gated first read in wait mode that must wait: its floor, or a ticket queued ahead of it. */
  let waiter = false;
  let ticket: GhReadTicket | undefined;
  let actor: string | undefined;

  const callerActor = (): string => (actor ??= deps.actor?.() ?? ghReadActorResolver(env));
  /** The newest read that counts against a gated window: the gated stamp, or a shared stamp that is
   *  not a daemon's advisory read (whose text carries the counted read it replaced instead). */
  const countedFloorMs = (): number | undefined => {
    const shared = ghCountedStampMs(readStampMs(stampPath), readStampText(stampPath));
    const gated = stampPath === undefined ? undefined : readStampMs(ghGatedStampPath(stampPath));
    if (shared === undefined) return gated;
    return gated === undefined ? shared : Math.max(shared, gated);
  };
  /** A paced floor's wait to ITS DEADLINE (stamp + window), not the clamped age: a stamp ahead of the
   *  clock still waits a whole window (W1-T12058). */
  const floorDeadlineRemainingMs = (paced: boolean, lastReadMs: number | undefined, nowMs: number): number =>
    paced && lastReadMs !== undefined ? Math.max(0, lastReadMs + windowMs - nowMs) : 0;
  /** At most one window per sleep: the waiter refreshes its ticket (live a window plus the lock-stale
   *  bound) between slices, or a 225 s sleep lets a sibling reap it (#19924). */
  const floorRemainingAt = (nowMs: number): number => {
    const lastReadMs = countedFloorMs();
    const decision = ghReadCadenceDecision({ isWrite, isExempt, nowMs, lastReadMs, mode: "wait", windowS });
    return Math.min(windowMs, floorDeadlineRemainingMs(decision.paced, lastReadMs, nowMs));
  };
  /** The 180-second floor is intentionally advisory for daemon multi-read sweeps. A bounded
   *  shared gap still protects the secondary limiter across sibling processes without making a
   *  normal sweep self-refuse after its first read. */
  const sharedGapRemainingAt = (path: string): number => {
    const latest = readStampMs(path);
    const ownLatest = latest !== undefined && ghCadenceOwnStampMs.get(ownKey(path)) === latest;
    // The clock is read AFTER the stamp, as on main: a slow stamp read counts toward the gap.
    const elapsed = latest === undefined ? undefined : now() - latest;
    return ownLatest || latest === undefined ? 0 : Math.max(0, sharedReadGapMs - Math.max(0, elapsed ?? 0));
  };
  /** The queue, with every ticket whose process is gone, or that nobody refreshed for a window plus the
   *  lock-stale bound, reclaimed. A pid is judged only on its own host: another container's pid
   *  namespace says nothing here, so a foreign ticket ages out instead. */
  const liveTickets = (nowMs: number): GhReadTicket[] => {
    if (stampPath === undefined) return [];
    const host = hostname();
    return readGhReadTickets(stampPath).filter((t) => {
      if (t.id === ticket?.id) return true;
      const dead = nowMs - t.refreshedMs > (t.staleAfterMs ?? DEFAULT_GH_READ_CADENCE_S * 1000 + GH_CADENCE_LOCK_STALE_MS) ||
        (sameHost(t.host, host) && !pidAlive(t.pid));
      if (dead) removeGhReadTicket(stampPath, t.id);
      return !dead;
    });
  };
  /** Tickets served before this read: those that outrank its ticket, or, before it has one, every
   *  ticket of its own priority or better — a newcomer joins the back of its class. */
  const queuedAhead = (tickets: GhReadTicket[]): GhReadTicket[] => {
    const rank = ghReadTicketRank(callerActor());
    return tickets.filter((t) => t.id !== ticket?.id && (ticket ? compareGhReadTickets(t, ticket) < 0 : t.rank <= rank));
  };
  /** The live head ticket a non-waiter gives one shared gap (THE RESERVED SLOT, W1-T10271): due, since
   *  the floor is clear, and not yet yielded to. `undefined` when no slot is owed. */
  const headOwedSlot = (nowMs: number): GhReadTicket | undefined => {
    if (sharedReadGapMs === 0) return undefined;
    const head = liveTickets(nowMs)[0];
    return head === undefined || head.yielded || floorRemainingAt(nowMs) > 0 ? undefined : head;
  };
  const warnLine = (line: string) => (deps.warn ?? ((l: string) => void process.stderr.write(`${l}\n`)))(line);
  /** W1-T12058, W1-T14197: a start line before the first sleep (that pause only), then a closing line
   *  with the sum of the sleeps. No total up front: stamps move mid-wait (#19924). */
  let pauseReason: "floor" | "queue" | "slot" | "gap" | "floor-recheck" = "floor";
  const pauseWhy = new Set<string>();
  let pausedMs = 0;
  const pauseS = (ms: number): number => Math.ceil(ms) / 1000;
  const addPause = (ms: number, lock = false): void => {
    if (mode !== "wait" || ms <= 0) return;
    const why = lock ? "the cadence lock" : {
      floor: `the ${windowS}s floor`,
      queue: "queued gated reads ahead taking their slot (W1-T10271)",
      slot: "a due queued read's reserved slot (W1-T10271)",
      gap: `the ${pauseS(sharedReadGapMs)}s shared read gap`,
      "floor-recheck": `the ${windowS}s floor, which a newer gated read restarted`,
    }[pauseReason];
    if (pausedMs === 0 && pauseWhy.size === 0) {
      warnLine(`gh read cadence (wait, W1-T7957): waiting ${pauseS(ms)}s for ${why} on ${stampPath}; the closing line states the whole wait`);
    }
    pauseWhy.add(why);
    pausedMs += ms;
  };
  const reportWait = (): void => {
    if (pausedMs > 0) warnLine(`gh read cadence (wait, W1-T7957): waited ${pauseS(pausedMs)}s for ${[...pauseWhy].join(", then ")} on ${stampPath}`);
    pausedMs = 0;
    pauseWhy.clear();
  };

  const evaluate = (): GhReadCadenceDecision => {
    // Read at evaluation, not planning: an async read may wait in the lock queue meanwhile.
    const burstAllowed = !isWrite && !isExempt && (ghReadBurstScope?.remaining ?? 0) > 0;
    mode = resolveGhTransportFloorMode(env);
    const nowMs = now();
    gatedFirst = !isWrite && !isExempt && !burstAllowed && mode !== "advisory";
    chooseWindow(nowMs);
    // An advisory read gates nothing; its notice still reports the cadence from the NEWEST stamp.
    const lastReadMs = gatedFirst ? countedFloorMs() : readStampMs(stampPath);
    const decision = ghReadCadenceDecision({
      isWrite,
      isExempt,
      nowMs,
      lastReadMs,
      mode,
      windowS,
    });
    const ahead = gatedFirst && windowS > 0 ? queuedAhead(liveTickets(nowMs)).length : 0;
    waiter = gatedFirst && mode === "wait" && (decision.paced || ahead > 0);
    // SPEND THE BURST BEFORE REFUSING. A read inside an invocation the floor has already admitted is
    // part of that one burst, not a new one, so it is allowed and the stamp is still refreshed below
    // — the NEXT invocation is therefore gated from this read, not from the first of the burst.
    if (burstAllowed && ghReadBurstScope) ghReadBurstScope.remaining -= 1;
    else if (!decision.allow) throw new GhReadCadenceRefusal(decision, bucket ?? "core", 0);
    // W1-T10271: an enforced read never waits, so it cannot take a turn — and taking the slot a queued
    // waiter is due would restart that waiter's whole window.
    else if (gatedFirst && mode === "enforce" && ahead > 0) throw new GhReadCadenceRefusal(decision, bucket ?? "core", 0, ahead);
    // GRANTED ONLY BY AN ADMITTED, GATED READ, AND ONLY INSIDE AN OPEN SCOPE. An exempt call
    // (`rate_limit`) and a write never open a burst, so neither can be used to buy one for a loop
    // that would otherwise be refused.
    else if (!isWrite && !isExempt && ghReadBurstScope && !waiter) ghReadBurstScope.remaining = ghReadBurst(env);
    // W1-T12058: a wait-mode read prints nothing here; `addPause` and `reportWait` print its lines.
    if (!waiter && decision.paced && !burstAllowed && !ghCadenceAdvisoryEmitted) {
      ghCadenceAdvisoryEmitted = true;
      warnLine(
        `gh read cadence (advisory, W1-T3297): a read ${decision.ageS}s after the last on the ${bucket ?? "core"} ` +
          `limiter, under the ${decision.windowS}s floor. Set RMD_GH_TRANSPORT_FLOOR=enforce to refuse instead.`,
      );
    }
    return decision;
  };

  const leaveQueue = () => {
    if (ticket === undefined || stampPath === undefined) return;
    removeGhReadTicket(stampPath, ticket.id);
    ticket = undefined;
  };

  return {
    evaluate,
    turnRemainingMs: () => {
      if (stampPath === undefined) return 0;
      const nowMs = now();
      if (waiter) {
        const tickets = liveTickets(nowMs);
        const floor = floorRemainingAt(nowMs);
        const ahead = queuedAhead(tickets);
        if (floor === 0 && ahead.length === 0) return 0;
        // Take a ticket, or refresh ours so no reader reclaims it as stale. A reclaimed ticket is written
        // back with its own sequence, so the waiter keeps its place; a yield already given stays given.
        const mine = ticket;
        const onDisk = mine === undefined ? undefined : tickets.find((t) => t.id === mine.id);
        ticket = mine === undefined
          ? {
            id: `${pid}-${nowMs}-${randomUUID().slice(0, 8)}`, rank: ghReadTicketRank(callerActor()), actor: callerActor(),
            seq: tickets.reduce((max, t) => Math.max(max, t.seq), 0) + 1, pid, host: hostname(),
            createdMs: nowMs, refreshedMs: nowMs,
            staleAfterMs: fullWindowS * 1000 + GH_CADENCE_LOCK_STALE_MS, yielded: false,
          }
          : { ...mine, refreshedMs: nowMs, yielded: onDisk?.yielded ?? mine.yielded };
        writeGhReadTicket(stampPath, ticket);
        // Behind a due head, look again after one shared gap: the head takes its slot within it.
        pauseReason = floor > 0 ? "floor" : "queue";
        return floor > 0 ? floor : Math.max(sharedReadGapMs, GH_CADENCE_LOCK_WAIT_MS);
      }
      // THE RESERVED SLOT. The first reader to find a due head ticket gives it one shared gap, outside the
      // lock, so the waiter takes the next slot. Marked on the ticket: nobody yields to it twice.
      const head = headOwedSlot(nowMs);
      if (head === undefined) return 0;
      writeGhReadTicket(stampPath, { ...head, yielded: true });
      ghReadCadenceCounts.slotsYielded += 1;
      pauseReason = "slot";
      return sharedReadGapMs;
    },
    floorWaitRemainingMs: () => (waiter ? floorRemainingAt(now()) : 0),
    mustWait: () => waiter,
    coordinatedStampPath: isWrite || isExempt ? undefined : stampPath,
    sharedReadGapMs,
    sharedReadGapLoopBoundMs,
    sharedGapRemainingMs: (path) => sharedGapRemainingAt(path),
    stampAfterGap: (path) => {
      // Stamp only after the gap so a concurrent process observes the completed transport slot.
      const nowMs = now();
      const advisory = mode === "advisory";
      stamp(path, advisory ? ghAdvisoryStampText(ghCountedStampMs(readStampMs(path), readStampText(path))) : "", nowMs);
      ghReadCadenceCounts[mode] += 1;
      countGhReadCallSite();
      if (gatedFirst) {
        const gatedPath = ghGatedStampPath(path);
        stampGated(gatedPath, `${ghGatedCount(readStampText(gatedPath)) + 1}\n`, nowMs);
      }
      leaveQueue();
      if (waiter && ghReadBurstScope) ghReadBurstScope.remaining = ghReadBurst(env);
      const stampedAt = readStampMs(path);
      if (stampedAt === undefined) ghCadenceOwnStampMs.delete(ownKey(path));
      else ghCadenceOwnStampMs.set(ownKey(path), stampedAt);
    },
    leaveQueue,
    notePauseReason: (reason) => {
      pauseReason = reason;
    },
    addPause,
    reportWait,
    assertWaitWithinTokenLife: (waitMs) => {
      if (!waiter || waitMs <= 0) return;
      const deadline = deps.tokenDeadlineMs ? deps.tokenDeadlineMs() : heldTokenDeadlineMs(env.GH_TOKEN);
      if (deadline === undefined) return;
      const remainingMs = deadline - now();
      if (waitMs >= remainingMs) throw new GhReadWaitOutlivesTokenRefusal(waitMs, remainingMs);
    },
  };
}

/** One turn inside the lock, shared by both paths: 0 when the read was stamped, else how long to wait
 *  outside the lock first. `gapSleep` is the only difference: a blocking wait, or an awaited timer. */
function ghReadCadenceTurn(plan: GhReadCadencePlan, stampPath: string, gapSleep: (ms: number) => void): number;
function ghReadCadenceTurn(plan: GhReadCadencePlan, stampPath: string, gapSleep: (ms: number) => Promise<void>): Promise<number>;
function ghReadCadenceTurn(
  plan: GhReadCadencePlan,
  stampPath: string,
  gapSleep: (ms: number) => void | Promise<void>,
): number | Promise<number> {
  const turn = plan.turnRemainingMs();
  if (turn > 0) return turn;
  const finish = (): number => {
    // The shared lock can fail open or be reclaimed during the gap. A newer gated read still
    // owns the floor, so recheck before granting this invocation its read and burst.
    const floor = plan.floorWaitRemainingMs();
    if (floor > 0) {
      plan.notePauseReason("floor-recheck");
      return floor;
    }
    plan.stampAfterGap(stampPath);
    return 0;
  };
  const gap = plan.sharedGapRemainingMs(stampPath);
  if (gap === 0) {
    plan.stampAfterGap(stampPath);
    return 0;
  }
  plan.notePauseReason("gap");
  const slept = gapSleep(gap);
  return slept instanceof Promise ? slept.then(finish) : finish();
}

/** ghJson/ghExec wire only real spawns: injected exec must not stamp a window it never spent.
 * FAIL OPEN (design (v)): IO errors and undecidable stamps allow unpaced reads.
 * W1-T10271: sleep OUTSIDE the lock and reacquire each turn; sleeping inside made siblings
 * exhaust GH_CADENCE_LOCK_MAX_WAIT_MS, fail open and restamp, restarting the waiter's window. */
export function applyGhReadCadence(args: readonly string[], deps: GhReadCadenceDeps = {}): GhReadCadenceDecision {
  const plan = planGhReadCadence(args, deps);
  const stampPath = plan.coordinatedStampPath;
  if (stampPath === undefined) return plan.evaluate();
  if (ghLoopHost.getStore() !== true && ghCadenceAsyncQueue.has(stampPath)) {
    if (!ghCadenceAsyncContentionAdvisoryEmitted) {
      ghCadenceAsyncContentionAdvisoryEmitted = true;
      const warn = deps.warn ?? ((line: string) => void process.stderr.write(`${line}\n`));
      warn(
        "gh read cadence (advisory, W1-T5770): the same process has an async read pending; " +
          "skipping synchronous lock and gap waits so its event loop can continue.",
      );
    }
    const decision = plan.evaluate();
    // A sync wait would block the async holder's event loop; refuse rather than skip the floor.
    if (plan.mustWait()) {
      throw new GhReadCadenceRefusal(decision, deps.bucketOverride ?? ghArgvBucketHint(args) ?? "core", 0);
    }
    plan.stampAfterGap(stampPath);
    return decision;
  }
  const blockingSleep = deps.sleepSync ?? defaultBlockingSleepSync;
  // W1-T12123: on the daemon loop a wait of at most the shared read gap is slept. A longer wait is refused.
  // W1-T12058 criterion 3: each sleep joins the read's wait lines, after the loop's refusal check.
  const sleepSync = loopSafeGhSleep((ms) => {
    plan.addPause(ms);
    blockingSleep(ms);
  }, plan.sharedReadGapLoopBoundMs);
  // W1-T12057: a lock wait may sleep on the daemon loop, because tryGhCadenceLock already bounds the total.
  const lockSleepSync = loopSafeGhSleep((ms) => {
    plan.addPause(ms, true);
    blockingSleep(ms);
  }, GH_CADENCE_LOCK_MAX_WAIT_MS);
  // W1-T12123: this process's own async read holds the lock and needs the loop to release it.
  // The loop read does not wait for that lock. It takes its turn without it, as a give-up does.
  const ownAsyncLock = ghLoopHost.getStore() === true && ghCadenceOwnAsyncLocks.has(stampPath);
  let decision: GhReadCadenceDecision | undefined;
  const turn = (): number => {
    decision ??= plan.evaluate();
    return ghReadCadenceTurn(plan, stampPath, sleepSync);
  };
  try {
    let waitMs: number;
    do {
      waitMs = ownAsyncLock ? turn() : withGhCadenceLock(stampPath, lockSleepSync, turn);
      if (waitMs > 0) {
        plan.assertWaitWithinTokenLife(waitMs);
        sleepSync(waitMs);
      }
    } while (waitMs > 0);
    plan.reportWait();
    if (ownAsyncLock) {
      ghPaceLoopWaits.push({ step: GH_PACE_LOOP_WAIT_STEP, wait_ms: 0, call_site: ghCallSiteOutsideTransport(), lock: "own-async-read" });
    }
    return decision!;
  } finally {
    plan.leaveQueue();
  }
}

/**
 * W1-T4970 — THE ASYNC TWIN, applied by `ghJsonAsync`/`ghTextAsync`. Same lock, decision, queue, gap
 * and stamp as {@link applyGhReadCadence}; every wait is an AWAITED timer instead of `Atomics.wait`,
 * so an async read never freezes the daemon's event loop while it waits.
 */
export async function applyGhReadCadenceAsync(
  args: readonly string[],
  deps: GhReadCadenceDeps = {},
): Promise<GhReadCadenceDecision> {
  const plan = planGhReadCadence(args, deps);
  const stampPath = plan.coordinatedStampPath;
  if (stampPath === undefined) return plan.evaluate();
  const sleep = deps.sleep ?? defaultTimerSleep;
  // W1-T12058 criterion 3: each sleep joins the read's wait lines.
  const cadenceSleep = async (ms: number, lock = false): Promise<void> => {
    plan.addPause(ms, lock);
    await sleep(ms);
  };
  return await withGhCadenceQueueAsync(stampPath, async () => {
    let decision: GhReadCadenceDecision | undefined;
    try {
      let waitMs: number;
      do {
        waitMs = await withGhCadenceLockAsync(stampPath, (ms) => cadenceSleep(ms, true), async () => {
          decision ??= plan.evaluate();
          return await ghReadCadenceTurn(plan, stampPath, cadenceSleep);
        });
        if (waitMs > 0) {
          plan.assertWaitWithinTokenLife(waitMs);
          await cadenceSleep(waitMs);
        }
      } while (waitMs > 0);
      plan.reportWait();
      return decision!;
    } finally {
      plan.leaveQueue();
    }
  });
}

// W1-T4085, observed 2026-09-22: two interactive sessions repeatedly refused each other's reads
// at "0s after the last one", requiring RMD_GH_COOLDOWN_S=0 overrides. Secondary limits are per user.
// Design (i): mint an installation token (github-app.ts, GH_APP_* config) for READS and pace its
// separate core/graphql budget on GH_APP_READ_BUCKET, never the interactive identity's stamp.
// Design (ii): WRITES NEVER MOVE; short-circuit before mint to preserve authorship.
// Design (iii): absent config or failed mint falls back to the ordinary shared floor.

/** The separate limiter an app-token-routed read spends against — never `search`, never the
 *  bucket-less general one. */
export const GH_APP_READ_BUCKET = "app";

export interface GhAppTokenMint {
  ok: boolean;
  /** Present only when `ok`. */
  token?: string;
  expiresAtMs?: number;
}

/** Injectable so a test drives every branch with no network and no real private key. */
export type GhAppTokenMinter = (env: NodeJS.ProcessEnv) => Promise<GhAppTokenMint>;

/** Mints into a SCRATCH COPY of `env` — `refreshInstallationToken` writes `GH_TOKEN` onto
 *  whatever env it is given, and the ambient env is what a later WRITE still needs untouched.
 *  A rejection fails open in `routeInteractiveGhRead`'s own catch (design iii). */
async function defaultMintGhAppToken(env: NodeJS.ProcessEnv): Promise<GhAppTokenMint> {
  const scratch: NodeJS.ProcessEnv = { ...env };
  const result = await refreshInstallationToken({ env: scratch });
  return result.ok && scratch.GH_TOKEN
    ? { ok: true, token: scratch.GH_TOKEN, ...(result.expiresAtMs === undefined ? {} : { expiresAtMs: result.expiresAtMs }) }
    : { ok: false };
}

export interface InteractiveGhReadRoute {
  /** `true` only when this read is riding the freshly minted app token on its own stamp. */
  usesAppToken: boolean;
  /** Env overlay for the actual `gh` child process — `{}` whenever the ambient identity is kept. */
  envOverlay: NodeJS.ProcessEnv;
  decision: GhReadCadenceDecision;
}

/**
 * Routes ONE interactive `gh` call to the identity and stamp it should spend against — a write
 * (design ii) or a failed mint (design iii) is untouched on the shared floor; a minted read
 * (design i) is paced on `GH_APP_READ_BUCKET` and carries the token as an env overlay.
 */
export async function routeInteractiveGhRead(
  args: readonly string[],
  deps: GhReadCadenceDeps = {},
): Promise<InteractiveGhReadRoute> {
  if (ghArgvIsWrite(args) || ghArgvIsCadenceExempt(args)) {
    return { usesAppToken: false, envOverlay: {}, decision: await applyGhReadCadenceAsync(args, deps) };
  }
  const env = deps.env ?? process.env;
  const mint = deps.mint ?? defaultMintGhAppToken;
  let minted: GhAppTokenMint;
  try {
    minted = await mint(env);
  } catch {
    minted = { ok: false };
  }
  if (!minted.ok || !minted.token) {
    return { usesAppToken: false, envOverlay: {}, decision: await applyGhReadCadenceAsync(args, deps) };
  }
  const tokenDeadlineMs = deps.tokenDeadlineMs ?? (() => minted.expiresAtMs);
  const decision = await applyGhReadCadenceAsync(args, { ...deps, bucketOverride: GH_APP_READ_BUCKET, tokenDeadlineMs });
  return { usesAppToken: true, envOverlay: { GH_TOKEN: minted.token }, decision };
}

/**
 * The wired entry point: routes, then actually spawns `gh` with the routed identity. This is the
 * one function an interactive caller needs — it never double-paces, because the routing above is
 * the ONLY place that calls `applyGhReadCadenceAsync` for this call; the spawn below goes through the
 * unpaced `ghExecFile` building block.
 */
export function ghInteractiveRead(
  args: readonly string[],
  opts: ExecFileSyncOptions & { deps?: GhReadCadenceDeps } = {},
): Promise<string | Buffer> {
  const { deps = {}, ...execOpts } = opts;
  return requireGhVersion().then(() => routeInteractiveGhRead(args, deps)).then((route) => {
    const env = { ...(execOpts.env ?? deps.env ?? process.env), ...route.envOverlay };
    return ghExecFile("gh", [...args], { ...execOpts, env });
  });
}
