/**
 * W1-T19904: how a Codex login from the Console reaches the fleet's sign-in.
 *
 * Serve runs the login in a private folder under `~/.claude/fleet-auth`, which it shares with the daemons. It cannot
 * reach the fleet's CODEX_HOME, so after the staged sign-in has answered an account read it leaves a request beside the
 * folder, and a daemon installs the sign-in and leaves a receipt. Every message and file here carries a fixed word and
 * never the one-time code, a credential or a path.
 */
import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fstatSync, lstatSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { redactedAccountLabel } from "./account-usage.js";
import { systemClock, type Clock } from "./clock.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { writeAtomic } from "./fs-race-safe.js";
import { sharedClaudeCredentialDir } from "./worker-home.js";
import { boundChildByLoopTime } from "./loop-bounded-child.js";

const LOGIN_PREFIX = ".codex-login-";
const PROOF_PREFIX = "rmd-codex-proof-";
const LOGIN_ENTRY = /^(\.codex-login-[A-Za-z0-9]{6})(\..+)?$/;
const OWNER_FILE = "rmd-login-owner.json";
/** PRIMARY CONTROL: a login folder this old outlived any session (10 minutes) and any install, so it is removed. */
export const CODEX_LOGIN_LEFTOVER_MS = 15 * 60_000;
/** How long serve waits for the receipt of an install that a daemon has started. */
export const CODEX_INSTALL_GRACE_MS = 60_000;
/** How often a daemon looks for a login to install: the person who signed in waits for it. */
export const CODEX_INSTALL_POLL_MS = 5_000;
const ACCOUNT_READ_TIMEOUT_MS = 20_000;
const MAX_SIGN_IN_BYTES = 64 * 1024;
const MAX_ANSWER_LENGTH = 1024 * 1024;

export type CodexLoginChild = Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr" | "kill" | "once" | "on">;
export type CodexLoginSpawn = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] }) => CodexLoginChild;

/** Why a daemon did not install a login. The receipt carries the key, and the session shows the text. */
export const CODEX_INSTALL_REFUSALS = {
  "request-invalid": "The fleet daemon refused the sign-in request. Start the login again.",
  "staged-sign-in-invalid": "The fleet daemon refused the new sign-in file, because its owner, mode or form is wrong.",
  "account-unread": "The fleet's Codex could not read its account with the new sign-in, so its sign-in is as it was before.",
  "old-sign-in": "The fleet's Codex still has the old sign-in: a running Codex process wrote it again. Start the login again.",
  "install-failed": "The fleet daemon could not write the new sign-in. Start the login again.",
} as const;
export type CodexInstallRefusal = keyof typeof CODEX_INSTALL_REFUSALS;
export type CodexInstallReceipt = { outcome: "installed" } | { outcome: "refused"; reason: CodexInstallRefusal };

function loginParent(realHome: string): string {
  return dirname(sharedClaudeCredentialDir(realHome));
}

/** Pids mean something only inside one pid namespace; two containers may well share a host name. */
function pidScope(): string {
  return existsSync("/proc/self/ns/pid") ? readlinkSync("/proc/self/ns/pid") : hostname();
}

/** A fresh 0700 CODEX_HOME for one login. It throws when serve does not have the shared folder. */
export function createCodexLoginDir(realHome: string): string {
  const dir = mkdtempSync(join(loginParent(realHome), LOGIN_PREFIX));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, OWNER_FILE), JSON.stringify({ pid: process.pid, scope: pidScope() }), { mode: 0o600 });
  return dir;
}

/** Remove one login: its folder, and the request, claim and receipt beside it. */
export function removeCodexLogin(dir: string): void {
  for (const suffix of ["", ".request", ".claimed", ".receipt"]) rmSync(dir + suffix, { recursive: true, force: true });
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    void error; // deliberate: the parser quotes its input, which may be a credential; every caller refuses `undefined`.
    return undefined;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function ownerIsGone(dir: string): boolean {
  const file = join(dir, OWNER_FILE);
  const owner = existsSync(file) ? parseObject(readFileSync(file, "utf8")) : undefined;
  return typeof owner?.pid === "number" && owner.scope === pidScope() && !defaultIsPidAlive(owner.pid);
}

/** Remove what an earlier process left behind. True when a login that may still run remains, in any serve. */
export function sweepCodexLogins(realHome: string, clock: Clock = systemClock): boolean {
  const parent = loginParent(realHome);
  let running = false;
  for (const name of existsSync(parent) ? readdirSync(parent) : []) {
    const login = LOGIN_ENTRY.exec(name)?.[1];
    if (login === undefined) continue;
    const isFolder = name === login;
    if (!isFolder && existsSync(join(parent, login))) continue; // its folder decides
    const stat = lstatSync(join(parent, name), { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (clock.now() - stat.mtimeMs > CODEX_LOGIN_LEFTOVER_MS || (isFolder && ownerIsGone(join(parent, name)))) {
      if (isFolder) removeCodexLogin(join(parent, name));
      else rmSync(join(parent, name), { force: true });
    } else if (isFolder) running = true;
  }
  return running;
}

/** The app-server's command line and environment in a login's own folder. HOME is that folder too, so neither the
 *  fleet's sign-in nor the host's own Codex settings are in reach, and the sign-in lands there as a file. */
export const CODEX_LOGIN_ARGS = ["-c", 'cli_auth_credentials_store="file"', "app-server", "--listen", "stdio://"];
export function codexLoginEnvironment(dir: string): NodeJS.ProcessEnv {
  return { ...inheritedEnvironment(), CODEX_HOME: dir, HOME: dir };
}

function inheritedEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

export interface CodexAccount {
  /** Equal for two reads of one account. A digest, so a request names the account without its address. */
  key: string;
  label: string;
}

export interface CodexAccountRead {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  spawn?: CodexLoginSpawn;
  timeoutMs?: number;
  /** Receives the process, so a session that ends can stop it. */
  onChild?: (child: CodexLoginChild) => void;
}

/** Ask a fresh app-server which ChatGPT account its CODEX_HOME is signed in to. Codex 0.179.0 answers only after the
 *  provider has accepted the sign-in, and names no account when it did not, so `undefined` is "the sign-in did not work". */
export function readCodexAccount(read: CodexAccountRead): Promise<CodexAccount | undefined> {
  return new Promise((resolve) => {
    const spawn = read.spawn ?? ((command, args, options) => spawnProcess(command, args, options));
    let child: CodexLoginChild;
    try {
      child = spawn(read.bin, read.args, { env: read.env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      void error; // deliberate: a spawn error quotes a path, and to every caller it means the same: no account was read.
      resolve(undefined);
      return;
    }
    let buffer = "";
    let settled = false;
    let bound: ReturnType<typeof boundChildByLoopTime> | undefined;
    const settle = (account?: CodexAccount): void => {
      if (settled) return;
      settled = true;
      bound?.cancel();
      child.kill("SIGTERM");
      resolve(account);
    };
    bound = boundChildByLoopTime(child, read.timeoutMs ?? ACCOUNT_READ_TIMEOUT_MS, { onExpire: () => settle() });
    const send = (message: Record<string, unknown>): unknown => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.once("error", () => settle());
    child.once("exit", () => settle());
    child.stdin.on("error", () => settle());
    child.stderr.on("data", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > MAX_ANSWER_LENGTH) settle();
      for (let end = buffer.indexOf("\n"); end >= 0 && !settled; end = buffer.indexOf("\n")) {
        const message = parseObject(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (message?.id === 1 && message.error === undefined) {
          send({ method: "initialized", params: {} });
          send({ method: "account/read", id: 2, params: { refreshToken: false } });
        } else if (message?.id === 1 || message?.id === 2) settle(accountFrom(message.result));
      }
    });
    read.onChild?.(child);
    send({ method: "initialize", id: 1, params: { clientInfo: { name: "remudero", title: "Remudero", version: "0.1.0" } } });
  });
}

function accountFrom(result: unknown): CodexAccount | undefined {
  const { account, userId } = (result ?? {}) as { account?: { type?: unknown; email?: unknown } | null; userId?: unknown };
  if (account?.type !== "chatgpt") return undefined;
  const email = typeof account.email === "string" ? account.email : undefined;
  return {
    key: createHash("sha256").update(JSON.stringify([userId ?? null, email ?? null])).digest("hex"),
    label: redactedAccountLabel(email === undefined ? {} : { email }),
  };
}

/** Serve: ask the daemons to install a staged sign-in that worked. The request holds no secret. */
export function requestCodexInstall(dir: string, request: { expiresAtMs: number; account: string }): void {
  writeAtomic(`${dir}.request`, JSON.stringify({ version: 1, ...request }), { mode: 0o600 });
}

/** Serve: take the request back. False when a daemon has claimed it: the unlink and the claim's rename cannot both win. */
export function withdrawCodexInstall(dir: string): boolean {
  try {
    unlinkSync(`${dir}.request`);
    return true;
  } catch (error) {
    void error; // deliberate: gone means claimed, and a request that cannot be removed is no safer to call withdrawn.
    return false;
  }
}

/** Serve: the daemon's answer, or `undefined` while there is none. */
export function readCodexInstallReceipt(dir: string): CodexInstallReceipt | undefined {
  if (!existsSync(`${dir}.receipt`)) return undefined;
  const receipt = parseObject(readFileSync(`${dir}.receipt`, "utf8"));
  if (receipt?.outcome === "installed") return { outcome: "installed" };
  const reason = typeof receipt?.reason === "string" && Object.hasOwn(CODEX_INSTALL_REFUSALS, receipt.reason)
    ? receipt.reason as CodexInstallRefusal : "install-failed";
  return { outcome: "refused", reason };
}

function signInTokens(bytes: Buffer): Record<string, unknown> | undefined {
  const signIn = parseObject(bytes.toString("utf8"));
  const tokens = signIn?.auth_mode === "chatgpt" && (signIn.OPENAI_API_KEY ?? null) === null ? signIn.tokens : undefined;
  if (typeof tokens !== "object" || tokens === null) return undefined;
  const named = tokens as Record<string, unknown>;
  return ["id_token", "access_token", "refresh_token"].every((key) => typeof named[key] === "string" && named[key] !== "") ? named : undefined;
}

/** Whether a file still holds one login. A renewal gives it new tokens, but keeps its `login_owner_id` (0.179.0). */
function isSameLogin(current: Buffer, installed: Buffer): boolean {
  if (current.equals(installed)) return true;
  const owner = signInTokens(installed)?.login_owner_id;
  return typeof owner === "string" && signInTokens(current)?.login_owner_id === owner;
}

/** The staged bytes, or `undefined` unless this user alone owns and may read a well-formed ChatGPT sign-in there. */
function readStagedSignIn(dir: string): Buffer | undefined {
  const mine = (stat: { uid: number; mode: number }): boolean =>
    (process.getuid === undefined || stat.uid === process.getuid()) && (stat.mode & 0o077) === 0;
  let folder;
  try { folder = lstatSync(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (folder.isDirectory() === false || mine(folder) === false) return undefined;
  const file = join(dir, "auth.json");
  let fd: number;
  try { fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); } catch (error) {
    if (["ENOENT", "EISDIR", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (stat.isFile() === false || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || mine(stat) === false || stat.size > MAX_SIGN_IN_BYTES) return undefined;
    const bytes = readFileSync(fd);
    return signInTokens(bytes) === undefined ? undefined : bytes;
  } finally {
    closeSync(fd);
  }
}

export interface CodexInstallPorts {
  /** The HOME whose `.claude/fleet-auth` serve and the daemons share. */
  realHome: string;
  /** The CODEX_HOME that the fleet's workers use. */
  codexHome: string;
  codexBin?: string;
  clock?: Clock;
  readAccount?: typeof readCodexAccount;
  scratchRoot?: string;
  /** Runs after the atomic write, before checking for a competing Codex rewrite. */
  afterInstall?: (file: string) => void;
  report?: (line: string) => void;
}

/** Daemon: one pass over the login requests. The claim is a rename, so one daemon of the host installs each. */
export async function installCodexLogins(ports: CodexInstallPorts): Promise<void> {
  const clock = ports.clock ?? systemClock;
  const scratchRoot = ports.scratchRoot ?? tmpdir();
  let cleanupFailed = false;
  try {
    for (const name of existsSync(scratchRoot) ? readdirSync(scratchRoot) : []) {
      if (!name.startsWith(PROOF_PREFIX)) continue;
      const dir = join(scratchRoot, name);
      try {
        const stat = lstatSync(dir, { throwIfNoEntry: false });
        if (stat?.isDirectory() && clock.now() - stat.mtimeMs > CODEX_LOGIN_LEFTOVER_MS) {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch (error) {
        void error; // deliberate: errors quote paths; retry this entry on a later pass.
        cleanupFailed = true;
      }
    }
  } catch (error) {
    void error; // deliberate: errors quote paths; retry listing scratch on a later pass.
    cleanupFailed = true;
  }
  if (cleanupFailed) {
    (ports.report ?? console.error)("codex-login: scratch cleanup failed; see installCodexLogins test/routing/the-leftover-proof-folder-is-removed-by-the-install-pass.test.ts");
  }
  const parent = loginParent(ports.realHome);
  sweepCodexLogins(ports.realHome, clock);
  if (!existsSync(parent) || !existsSync(ports.codexHome)) return; // no Codex mount here: another daemon takes it
  for (const name of readdirSync(parent)) {
    const [, login, suffix] = LOGIN_ENTRY.exec(name) ?? [];
    if (login === undefined || suffix !== ".request") continue;
    const dir = join(parent, login);
    try {
      renameSync(`${dir}.request`, `${dir}.claimed`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // withdrawn, or another daemon has it
      throw error;
    }
    let receipt: CodexInstallReceipt;
    try {
      const reason = await installClaimed(dir, ports, clock);
      receipt = reason === undefined ? { outcome: "installed" } : { outcome: "refused", reason };
    } catch (error) {
      void error; // deliberate: a file error quotes a path; the receipt names the failure without it.
      receipt = { outcome: "refused", reason: "install-failed" };
    }
    writeAtomic(`${dir}.receipt`, JSON.stringify(receipt), { mode: 0o600 });
    rmSync(`${dir}.claimed`, { force: true });
    (ports.report ?? console.error)(`codex-login: ${receipt.outcome}${receipt.outcome === "refused" ? ` (${receipt.reason})` : ""}`);
  }
}

/** Install one claimed login. A refusal after the write puts the old bytes back, unless a Codex process already did. */
async function installClaimed(dir: string, ports: CodexInstallPorts, clock: Clock): Promise<CodexInstallRefusal | undefined> {
  const request = parseObject(readFileSync(`${dir}.claimed`, "utf8"));
  if (request?.version !== 1 || typeof request.expiresAtMs !== "number" || clock.now() >= request.expiresAtMs || typeof request.account !== "string") {
    return "request-invalid";
  }
  const staged = readStagedSignIn(dir);
  if (staged === undefined) return "staged-sign-in-invalid";

  const scratch = mkdtempSync(join(ports.scratchRoot ?? tmpdir(), PROOF_PREFIX));
  try {
    chmodSync(scratch, 0o700);
    writeFileSync(join(scratch, "auth.json"), staged, { mode: 0o600 });
    const config = join(ports.codexHome, "config.toml");
    if (statSync(config, { throwIfNoEntry: false })?.isFile()) copyFileSync(config, join(scratch, "config.toml"));
    const account = await (ports.readAccount ?? readCodexAccount)({
      bin: ports.codexBin ?? "codex", args: ["app-server", "--listen", "stdio://"], env: { ...inheritedEnvironment(), CODEX_HOME: scratch },
    });
    if (account === undefined) return "account-unread";
    if (account.key !== request.account) return "old-sign-in";
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const file = join(ports.codexHome, "auth.json");
  const before = existsSync(file) ? readFileSync(file) : undefined;
  let refusal: CodexInstallRefusal | undefined = "install-failed";
  writeAtomic(file, staged, { mode: 0o600 });
  try {
    ports.afterInstall?.(file);
    if (!isSameLogin(readFileSync(file), staged)) return refusal = "old-sign-in";
    return refusal = undefined;
  } finally {
    if (refusal !== undefined && existsSync(file) && isSameLogin(readFileSync(file), staged)) {
      if (before === undefined) rmSync(file, { force: true });
      else writeAtomic(file, before, { mode: 0o600 });
    }
  }
}

/** Run the pass now and on a timer, one at a time. `stop` waits for an install that has started, so its receipt is written. */
export function startCodexLoginInstaller(pass: () => Promise<unknown>, intervalMs = CODEX_INSTALL_POLL_MS): { stop: () => Promise<void> } {
  let running: Promise<void> | undefined;
  const tick = (): void => {
    running ??= Promise.resolve().then(pass).then(() => undefined, (error: unknown) => {
      console.error(`codex-login: the install pass failed (${(error as NodeJS.ErrnoException)?.code ?? "unknown"})`);
    }).finally(() => { running = undefined; });
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { stop: async () => { clearInterval(timer); await running; } };
}
