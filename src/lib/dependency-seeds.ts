/** Account-owned dependency generations. Checkout workspaces and caches stay private. */
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync, type Stats } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { systemClock } from "./clock.js";

export const DEPENDENCY_SEED_MIN_IDLE_MS = 6 * 60 * 60 * 1000;
const ROOT_MARKER = ".rmd-dependency-seed-root.json";
const CONSUMER_MARKER = ".rmd-dependency-seed.json";
const VERSION = 1;
type Manifest = { name?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
/** W1-T12062: how a generation's payload was sealed. A provisioner older than this rule writes under another key, so
 * its generations, whose workspace packages can be writable, are never offered to a checkout that must verify them. */
const SEALING = "workspace-link-targets-v1";

type SeedMetadata = { version: number; key: string; sealing?: string; lastUsed: number; files: Record<string, string>; policy: string; platform: string; arch: string; node: string; npm: string };
export type SeedMethod = "apfs-clone" | "readonly-links" | "private-copy";
export interface DependencySeedOptions {
  root?: string;
  sourceDir?: string;
  proof?: boolean;
  requester?: string;
  platform?: NodeJS.Platform;
  npmVersion?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  runInstall?: (stage: string, args: string[], env: NodeJS.ProcessEnv) => void;
  lockWaitMs?: number;
  lockEvidence?: Partial<DependencySeedLockEvidence>;
}
export type DependencySeedResult = { status: "present" } | { status: "materialized"; key: string; seed: string; method: SeedMethod; installed: boolean; replaced?: true; lockReclaimed?: true };

export const SEED_PRIME_RECOVERY = "Prime into a fresh absolute RMD_DEPENDENCY_SEED_ROOT for this process.";
type SeedOffense = { path: string; mode: number | null; uid: number | null };
type SeedConsumerReceipt = {
  registration: string;
  checkout: string | null;
  mountNamespace: string | null;
  references: boolean | "unread";
  error?: string;
};
export interface DependencyGenerationRefusalReceipt {
  kind: "generation_refused";
  generation: string;
  seed: string;
  mode: "proof" | "development";
  reason: string;
  offending: SeedOffense | null;
  consumers: SeedConsumerReceipt[];
  consumerRegistryError?: string;
  requester: { checkout: string; id?: string };
  disposition: "kept-referenced" | "kept-unreferenced";
  recovery: string;
}

export type DependencyGenerationRefusedError = Error & {
  readonly name: "DependencyGenerationRefusedError";
  readonly receipt: DependencyGenerationRefusalReceipt;
};

function generationRefused(receipt: DependencyGenerationRefusalReceipt): DependencyGenerationRefusedError {
  return Object.assign(new Error(receipt.reason), { name: "DependencyGenerationRefusedError" as const, receipt });
}

export function primeRefusalReceipt(output: unknown): DependencyGenerationRefusalReceipt | undefined {
  if (output instanceof Error && output.name === "DependencyGenerationRefusedError" && "receipt" in output) {
    return (output as DependencyGenerationRefusedError).receipt;
  }
  if (typeof output !== "string" && !Buffer.isBuffer(output)) return undefined;
  const line = String(output).split("\n").findLast(line => line.startsWith("{"));
  if (!line) return undefined;
  try {
    const receipt = JSON.parse(line) as Partial<DependencyGenerationRefusalReceipt>;
    if (receipt?.kind === "generation_refused" && typeof receipt.generation === "string" &&
        typeof receipt.seed === "string" && typeof receipt.reason === "string" && Array.isArray(receipt.consumers) &&
        typeof receipt.requester?.checkout === "string" && typeof receipt.recovery === "string" &&
        (receipt.mode === "proof" || receipt.mode === "development") &&
        (receipt.disposition === "kept-referenced" || receipt.disposition === "kept-unreferenced")) {
      return receipt as DependencyGenerationRefusalReceipt;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return undefined;
}

/** NODE_OPTIONS uses space-separated arguments with double-quoted spans and escapes inside quotes. */
export function seedPrimeChildEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...parent };
  const words = env.NODE_OPTIONS?.match(/(?:[^ "]|"(?:[^"\\]|\\.)*")+/g) ?? [];
  const kept: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const name = word.replace(/"((?:[^"\\]|\\.)*)"/g, (_, quoted: string) => quoted.replace(/\\(.)/g, "$1"));
    const loader = /^(?:--(?:import|require|loader|experimental-loader)|-r)(=|$)/.exec(name.replaceAll("_", "-"));
    if (!loader) kept.push(word);
    else if (loader[1] !== "=") i++;
  }
  if (kept.length > 0) env.NODE_OPTIONS = kept.join(" ");
  else delete env.NODE_OPTIONS;
  return env;
}

/** Legacy owner records remain readable. New record names identify a particular lock owner. */
const LOCK_OWNER = "owner.json";
const LOCK_OWNER_TOKEN = /^owner\.(\d+)\.([a-f0-9]{64})\.(\d+|-)\.([a-f0-9-]{36})(?:\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.(prime|sweep)\.(\d+|-))?$/;
type LockOwner = { pid: number; hostname: string; started_at_ms?: number; process_start?: string; pid_namespace?: string; boot_id?: string; nonce?: string; command?: "prime" | "sweep"; uid?: number };
export interface DependencySeedLockEvidence {
  hostname: () => string;
  bootIdentity: () => string | undefined;
  pidNamespace: () => string | undefined;
  processStart: (pid: number) => string | undefined;
  isPidAlive: (pid: number) => boolean | undefined;
  namespaceAlive: (namespace: string, uid?: number) => boolean | undefined;
}
type LockReason = "no-holder" | "other-boot" | "dead-pid" | "reused-pid" | "namespace-gone" | "live" | "unverifiable";
type LockObservation = { holder: LockOwner | null; reason: LockReason; stale: boolean; record?: string; contents?: string; identity?: string };
type LockClaim = { owner: LockOwner; token: string; stage: string };
/** The reason a prime gives up on a held lock, and the marker of a prime that reclaimed a dead owner's lock. */
const SEED_LOCK_HELD = "seed-lock-held";
export const SEED_LOCK_RECLAIMED = "seed-lock-reclaimed";

/** W1-T13974: a proof prime's failure after its key is known names that key, so the reviewer's npm ci fallback row can
 * carry it (the prime child reports only its error's message). First, so a truncated message keeps it. */
function withSeedKey(error: unknown, key: string, proof: boolean | undefined): unknown {
  if (proof && error instanceof Error) error.message = `[seed ${key}] ${error.message}`;
  return error;
}

/** W1-T13974: `npm --version` per npm binary, so a later prime launches no npm. The key is the binary the spawn's own
 * PATH lookup would run, by real path and stat: npm's packed files share one fixed mtime, so the inode, size and ctime
 * stand beside it. A store prime reads and writes the memo in its root (each prime is its own process); anything else
 * memoises per process. */
const npmVersions = new Map<string, string>();
const NPM_VERSION_MEMO = ".rmd-npm-version.json";

function npmBinaryKey(env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    const candidate = join(dir, "npm");
    if (!existsSync(candidate)) continue;
    const stat = statSync(candidate);
    if (!stat.isFile() || (stat.mode & 0o111) === 0) continue;
    return JSON.stringify([realpathSync(candidate), stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  }
  return undefined;
}

function storedNpmVersion(root: string, key: string): string | undefined {
  const file = join(root, NPM_VERSION_MEMO);
  if (!existsSync(file)) return undefined;
  try {
    const memo = JSON.parse(readFileSync(file, "utf8")) as { key?: unknown; version?: unknown };
    return memo.key === key && typeof memo.version === "string" && memo.version !== "" ? memo.version : undefined;
  } catch (error) {
    // Deliberate: a memo that cannot be parsed is not trusted; npm is asked again and the memo rewritten.
    void error;
    return undefined;
  }
}

function npmVersion(env: NodeJS.ProcessEnv, root?: string): string {
  const key = npmBinaryKey(env);
  const known = key === undefined ? undefined : root === undefined ? npmVersions.get(key) : storedNpmVersion(root, key);
  if (known !== undefined) return known;
  const version = execFileSync("npm", ["--version"], { encoding: "utf8", env, timeout: 10_000 }).trim();
  if (key !== undefined) {
    npmVersions.set(key, version);
    if (root !== undefined) writeJsonAtomic(join(root, NPM_VERSION_MEMO), { key, version });
  }
  return version;
}

function dependencySeedProcessStart(pid: number): string | undefined {
  if (process.platform === "darwin") {
    const start = Date.parse(execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"],
    }).trim() + " GMT");
    return Number.isFinite(start) ? String(start) : undefined;
  }
  if (process.platform !== "linux") return undefined;
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}

function pidNamespace(): string | undefined {
  return process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : process.platform === "darwin" ? "host" : undefined;
}

function bootIdentity(): string | undefined {
  if (process.platform === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
  if (process.platform === "darwin") return execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim() || undefined;
  return undefined;
}

function namespaceAlive(namespace: string, uid?: number): boolean | undefined {
  if (process.platform !== "linux" || uid === undefined || !Number.isInteger(uid) || uid < 0 || uid > 0xffff_ffff) return undefined;
  let unreadable = false;
  for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
    try {
      const ids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
      if (!ids) { unreadable = true; continue; }
      if (ids.slice(1).some(id => Number(id) === uid) && readlinkSync(`/proc/${pid}/ns/pid`) === namespace) return true;
    } catch (error) {
      // A vanished process is irrelevant; any other read failure prevents proving the namespace gone.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ESRCH") unreadable = true;
    }
  }
  return unreadable ? undefined : false;
}

function lockEvidence(overrides: Partial<DependencySeedLockEvidence> = {}): DependencySeedLockEvidence {
  return { hostname, bootIdentity, pidNamespace, processStart: dependencySeedProcessStart, namespaceAlive, isPidAlive: pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) {
      // ESRCH proves absence; EPERM and other failures carry undefined to the caller's unverifiable verdict.
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined;
    }
  }, ...overrides };
}

function probe<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    // Unreadable process evidence cannot justify reclaiming a lock.
    void error;
    return undefined;
  }
}

function lockOwner(command: "prime" | "sweep", evidence: DependencySeedLockEvidence): LockOwner {
  return { pid: process.pid, hostname: evidence.hostname(), started_at_ms: systemClock.now(),
    process_start: probe(() => evidence.processStart(process.pid)), pid_namespace: probe(evidence.pidNamespace),
    boot_id: probe(evidence.bootIdentity), nonce: randomUUID(), command, uid: process.getuid?.() };
}

function lockScope(host: string, namespace: string | undefined, boot: string | undefined): string {
  return createHash("sha256").update(JSON.stringify([host, namespace, boot])).digest("hex");
}

function lockOwnerToken(owner: LockOwner): string {
  const encode = (value: string | undefined) => Buffer.from(value ?? "").toString("base64url") || "-";
  return `owner.${owner.pid}.${lockScope(owner.hostname, owner.pid_namespace, owner.boot_id)}.-.${owner.nonce}.${encode(owner.boot_id)}.${encode(owner.pid_namespace)}.${encode(owner.process_start)}.${owner.command}.${owner.uid ?? "-"}`;
}

function prepareLock(root: string, command: "prime" | "sweep", evidence: DependencySeedLockEvidence): LockClaim {
  const owner = lockOwner(command, evidence), token = lockOwnerToken(owner);
  const stage = join(root, `.lock-holder-${owner.nonce}`);
  mkdirSync(stage, { mode: 0o700 });
  try { writeFileSync(join(stage, token), JSON.stringify(owner), { mode: 0o600, flag: "wx" }); }
  catch (error) { rmSync(stage, { recursive: true, force: true }); throw error; }
  return { owner, token, stage };
}

function observeLock(lock: string, evidence: DependencySeedLockEvidence): LockObservation {
  let holder: LockOwner | null = null;
  let snapshot: Partial<LockObservation> = {};
  const result = (reason: LockReason): LockObservation => ({ ...snapshot, holder, reason, stale: !["live", "unverifiable"].includes(reason) });
  try {
    const stat = lstatSync(lock);
    snapshot.identity = `${stat.dev}:${stat.ino}`;
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(lock);
      if (dirname(target) !== dirname(lock) || !basename(target).startsWith(".lock-holder-")) return result("unverifiable");
    } else if (!stat.isDirectory()) return result("unverifiable");
    const names = readdirSync(lock);
    if (names.length === 0) return result("no-holder");
    if (names.length !== 1 || (names[0] !== LOCK_OWNER && !LOCK_OWNER_TOKEN.test(names[0]!))) return result("unverifiable");
    snapshot.record = names[0];
    snapshot.contents = readFileSync(join(lock, names[0]!), "utf8");
    holder = JSON.parse(snapshot.contents) as LockOwner;
    if (!holder || !Number.isSafeInteger(holder.pid) || holder.pid <= 0 || typeof holder.hostname !== "string") return result("unverifiable");
    const boot = evidence.bootIdentity(), namespace = evidence.pidNamespace();
    // A renamed owner token claims a dead record before the directory moves. Its identity, not the old JSON, is live.
    const token = LOCK_OWNER_TOKEN.exec(names[0]!);
    if (token && !token[5]) {
      const scope = createHash("sha256").update(JSON.stringify([evidence.hostname(), namespace === "host" ? undefined : namespace])).digest("hex");
      if (token[2] !== scope) return result("unverifiable");
      holder = { ...holder, pid: Number(token[1]), hostname: evidence.hostname(), pid_namespace: namespace,
        boot_id: undefined, process_start: token[3] === "-" ? undefined : token[3] };
    } else if (token?.[5] && holder.nonce !== token[4]) {
      const decode = (value: string) => value === "-" ? undefined : Buffer.from(value, "base64url").toString();
      const claimedBoot = decode(token[5]), claimedNamespace = decode(token[6]!);
      const host = token[2] === lockScope(evidence.hostname(), claimedNamespace, claimedBoot) ? evidence.hostname() : `scope:${token[2]}`;
      const staged = probe(() => JSON.parse(readFileSync(join(dirname(lock), `.lock-holder-${token[4]}`, names[0]!), "utf8")) as LockOwner);
      holder = staged && staged.nonce === token[4] && lockOwnerToken(staged) === names[0] ? staged : { pid: Number(token[1]), hostname: host,
        process_start: decode(token[7]!), pid_namespace: claimedNamespace, boot_id: claimedBoot,
        nonce: token[4], command: token[8] as "prime" | "sweep", uid: token[9] && token[9] !== "-" ? Number(token[9]) : undefined };
    } else if (token?.[5] && lockOwnerToken(holder) !== names[0]) return result("unverifiable");
    if (!Number.isSafeInteger(holder.pid) || holder.pid <= 0 || typeof holder.hostname !== "string") return result("unverifiable");
    if (holder.boot_id && boot && holder.boot_id !== boot) return result("other-boot");
    if (holder.hostname !== evidence.hostname() || !namespace || !holder.pid_namespace || (holder.boot_id && !boot)) return result("unverifiable");
    if (holder.pid_namespace !== namespace) {
      const uid = holder.uid ?? statSync(join(lock, names[0]!)).uid;
      return result(evidence.namespaceAlive(holder.pid_namespace, uid) === false ? "namespace-gone" : "unverifiable");
    }
    const alive = evidence.isPidAlive(holder.pid);
    if (alive === false) return result("dead-pid");
    if (alive !== true) return result("unverifiable");
    const start = evidence.processStart(holder.pid);
    if (!start || !holder.process_start) return result("unverifiable");
    if (start === holder.process_start) return result("live");
    const later = /^\d+$/.test(start) && /^\d+$/.test(holder.process_start)
      ? BigInt(start) > BigInt(holder.process_start) : Date.parse(start) > Date.parse(holder.process_start);
    return result(later ? "reused-pid" : "unverifiable");
  } catch (error) {
    // A malformed record, inaccessible namespace or failed probe keeps the lock and names the uncertainty.
    void error;
    return result("unverifiable");
  }
}

function removeLockCopy(path: string): void {
  const stat = lstatSync(path);
  const target = stat.isSymbolicLink() ? readlinkSync(path) : undefined;
  rmSync(path, { recursive: true });
  if (target && dirname(target) === dirname(path) && basename(target).startsWith(".lock-holder-")) rmSync(target, { recursive: true, force: true });
}

function reclaimLock(lock: string, judged: LockObservation, claim: LockClaim): boolean {
  const claimed = join(lock, claim.token);
  const old = join(lock, judged.record ?? LOCK_OWNER);
  let inserted = false;
  try {
    if (judged.record === undefined) {
      // Exclusive publication cannot replace an empty legacy directory. Claim its empty slot before moving it.
      linkSync(join(claim.stage, claim.token), old);
      inserted = true;
      const stat = lstatSync(lock);
      if (`${stat.dev}:${stat.ino}` !== judged.identity || readdirSync(lock).length !== 1) {
        rmSync(old); return false;
      }
    }
    renameSync(old, claimed);
  } catch (error) {
    if (["ENOENT", "EEXIST", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  const expected = inserted ? JSON.stringify(claim.owner) : judged.contents;
  if (readFileSync(claimed, "utf8") !== expected) {
    renameSync(claimed, old);
    if (inserted) rmSync(old);
    return false;
  }
  const tomb = `${lock}.reclaimed-${randomUUID()}`;
  try { renameSync(lock, tomb); }
  catch (error) { renameSync(claimed, old); if (inserted) rmSync(old); throw error; }
  const moved = readFileSync(join(tomb, claim.token), "utf8");
  if (moved !== expected) {
    // The claimed record changed. Keep the moved evidence; never delete a holder we did not judge.
    renameSync(join(tomb, claim.token), join(tomb, judged.record ?? LOCK_OWNER));
    const target = lstatSync(tomb).isSymbolicLink() ? readlinkSync(tomb) : join(dirname(lock), `.lock-holder-${randomUUID()}`);
    if (!lstatSync(tomb).isSymbolicLink()) renameSync(tomb, target);
    try {
      symlinkSync(target, lock, "dir");
      if (existsSync(tomb)) rmSync(tomb);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return false;
  }
  removeLockCopy(tomb);
  return true;
}

function releaseLock(lock: string, claim: LockClaim): void {
  try {
    const owner = JSON.parse(readFileSync(join(lock, claim.token), "utf8")) as LockOwner;
    if (owner.nonce === claim.owner.nonce) removeLockCopy(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally { rmSync(claim.stage, { recursive: true, force: true }); }
}

export function dependencySeedConfigPath(home = homedir()): string {
  return join(home, ".config", "remudero", "dependency-seeds.json");
}

/** W1-T13974: the account's seed choice. "disabled" (an empty RMD_DEPENDENCY_SEED_ROOT, or a config file that is
 * not enabled) is an explicit no; "unconfigured" means nobody chose, which only a reviewer's own proof tree reads. */
export type DependencySeedRootChoice = { kind: "configured"; root: string } | { kind: "disabled" } | { kind: "unconfigured" };

export function dependencySeedRootChoice(home = homedir(), env = process.env): DependencySeedRootChoice {
  const override = env.RMD_DEPENDENCY_SEED_ROOT;
  if (override === "") return { kind: "disabled" }; // Explicitly disable account preferences for isolated test fixtures.
  if (override) {
    if (!isAbsolute(override)) throw new Error("RMD_DEPENDENCY_SEED_ROOT must be absolute");
    return { kind: "configured", root: plainSeedRoot(override) };
  }
  const file = dependencySeedConfigPath(home);
  if (!existsSync(file)) return { kind: "unconfigured" };
  const config = JSON.parse(readFileSync(file, "utf8")) as { enabled?: boolean; root?: string };
  if (!config.enabled) return { kind: "disabled" };
  if (!config.root || !isAbsolute(config.root)) throw new Error("dependency seed config requires an absolute root");
  return { kind: "configured", root: plainSeedRoot(config.root) };
}

/** Configuration is opt-in, so rollout never rewires an existing service or checkout. */
export function configuredDependencySeedRoot(home = homedir(), env = process.env): string | undefined {
  const choice = dependencySeedRootChoice(home, env);
  return choice.kind === "configured" ? choice.root : undefined;
}

/** A URL-encoded root ("Application%20Support") silently starts a second store nothing sweeps. */
function plainSeedRoot(root: string): string {
  if (/%[0-9A-Fa-f]{2}/.test(root)) throw new Error(`dependency seed root ${root} is URL-encoded; use the plain file path`);
  return root;
}

export function defaultDependencySeedRoot(home = homedir(), platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? join(home, "Library", "Application Support", "Remudero", "dependencies") : join(home, ".local", "share", "remudero", "dependencies");
}

function readInputs(checkout: string): Record<string, string> {
  const files: Record<string, string> = {};
  const read = (name: string) => {
    const file = realpathSync(join(checkout, name));
    if (!file.startsWith(`${realpathSync(checkout)}${sep}`)) throw new Error("dependency input escapes its checkout");
    return readFileSync(file, "utf8");
  };
  for (const name of ["package.json", "package-lock.json"]) files[name] = read(name);
  JSON.parse(files["package.json"]);
  const lock = JSON.parse(files["package-lock.json"]) as { packages?: Record<string, { link?: boolean; resolved?: string }> };
  // Local packages are part of identity, including workspace dependencies that changed without a root lock change.
  for (const name of Object.keys(lock.packages ?? {}).sort()) {
    if (!name || name.split("/").includes("node_modules")) continue;
    if (isAbsolute(name) || name.split("/").includes("..")) throw new Error("dependency seed refuses an escaping local package");
    files[join(name, "package.json")] = read(join(name, "package.json"));
  }
  if (existsSync(join(checkout, ".npmrc"))) {
    const config = read(".npmrc");
    // Credentials never enter durable generation metadata, or an install performed for another checkout.
    if (/auth|token|password|username/i.test(config)) throw new Error("dependency seed refuses credential-bearing project npmrc");
    files[".npmrc"] = config;
  }
  return files;
}

function identityKey(identity: object): string {
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

/** The key this identity had before {@link SEALING} joined it. Checkouts filled before then still name it. */
function keyBeforeSealing({ key: _key, lastUsed: _lastUsed, sealing: _sealing, ...identity }: SeedMetadata): string {
  return identityKey(identity);
}

export function dependencySeedIdentity(checkout: string, opts: DependencySeedOptions = {}): SeedMetadata {
  const files = readInputs(checkout);
  const env = opts.env ?? process.env;
  // Environment options which change npm's dependency graph or lifecycle behavior cannot borrow another generation.
  const npmConfig = Object.fromEntries(Object.entries(env).filter(([key]) => /^npm_config_(omit|include|legacy_peer_deps|install_links|install_strategy|ignore_scripts|optional|production|arch|platform|libc)$/i.test(key)).sort());
  const npm = opts.npmVersion ?? npmVersion(env);
  const identity = { version: VERSION, files, policy: opts.proof ? "proof-ignore-scripts" : "development-ignore-scripts", platform: opts.platform ?? process.platform, arch: process.arch, node: process.version, abi: process.versions.modules, npm, npmConfig, nodeEnv: env.NODE_ENV ?? "" };
  const sealed = { ...identity, sealing: SEALING };
  return { ...sealed, key: identityKey(sealed), lastUsed: opts.now ?? systemClock.now() };
}

function ownedDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && process.getuid() !== 0 && stat.uid !== process.getuid())) {
    throw Object.assign(new Error(`dependency seed directory is not account-owned: ${path}`), { offending: seedOffense(path, stat) });
  }
}

function makeStore(root: string): void {
  if (!isAbsolute(root)) throw new Error("dependency seed root must be absolute");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  ownedDirectory(root);
  if (realpathSync(root) !== resolve(root)) throw new Error("dependency seed root must not traverse symlinks");
  const marker = join(root, ROOT_MARKER);
  try { writeFileSync(marker, JSON.stringify({ version: VERSION }), { mode: 0o600, flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

function writeJsonAtomic(file: string, value: unknown): void {
  const stage = `${file}.${randomUUID()}`;
  writeFileSync(stage, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(stage, file);
}

function registerConsumer(seed: string, checkout: string, modules: string, key: string, method: SeedMethod, installed: boolean): void {
  writeJsonAtomic(join(modules, CONSUMER_MARKER), { version: VERSION, key, seed, checkout, method });
  const consumer = createHash("sha256").update(checkout).digest("hex");
  const mountNamespace = process.platform === "linux" ? readlinkSync("/proc/self/ns/mnt") : "host";
  writeJsonAtomic(join(seed, "consumers", `${consumer}.json`), {
    checkout, mountNamespace, provisioning: { version: 1, method, installed },
  });
}

export interface DependencySeedReuseReport {
  version: 1;
  assurance: "registered-provisioning-metadata-only";
  state: "complete" | "partial" | "unknown";
  observedGenerations: number;
  readableRegistrations: number;
  knownProvisioningRegistrations: number;
  freshInstallGenerations: number;
  reusedRegistrations: number;
  unknownRegistrations: number;
  reuseShare: number | null;
  methods: Record<SeedMethod, number>;
  reasons: string[];
  failures: { scope: "registration" | "generation" | "store"; reason: string }[];
  failuresTruncated: boolean;
  cleanupAuthorized: false;
}

/** Bounded read-only registry observation, never a payload attestation or GC permit.
 * Existing worker/reviewer/hand callers already reach registerConsumer through priming.
 * Retain unknown legacy/namespace rows instead of calling missing observations zero use. */
export function observeDependencySeedReuse(root: string, maxRecords = 5000): DependencySeedReuseReport {
  const report: DependencySeedReuseReport = {
    version: 1, assurance: "registered-provisioning-metadata-only", state: "complete",
    observedGenerations: 0, readableRegistrations: 0, knownProvisioningRegistrations: 0,
    freshInstallGenerations: 0, reusedRegistrations: 0, unknownRegistrations: 0, reuseShare: null,
    methods: { "apfs-clone": 0, "readonly-links": 0, "private-copy": 0 }, reasons: [], failures: [], failuresTruncated: false, cleanupAuthorized: false,
  };
  const note = (scope: "registration" | "generation" | "store", reason: string): void => {
    if (!report.reasons.includes(reason) && report.reasons.length < 8) report.reasons.push(reason);
    if (report.failures.length < 8) report.failures.push({ scope, reason });
    else report.failuresTruncated = true;
  };
  const entries = (path: string, limit: number, reason: string): string[] => {
    const dir = opendirSync(path), names: string[] = [];
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (names.length === limit) throw new Error(reason);
        names.push(entry.name);
      }
    } finally { dir.closeSync(); }
    return names;
  };
  const read = (path: string): Record<string, unknown> => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.uid !== process.getuid?.() || before.nlink !== 1 || (before.mode & 0o077) || before.size > 16384) throw new Error("unverified registry metadata");
      const bytes = Buffer.alloc(before.size + 1);
      let used = 0;
      while (used < bytes.length) { const n = readSync(fd, bytes, used, bytes.length - used, used); if (!n) break; used += n; }
      if (used !== before.size) throw new Error("registry changed while reading");
      const value = JSON.parse(bytes.subarray(0, used).toString("utf8")) as Record<string, unknown>;
      const after = fstatSync(fd), named = lstatSync(path);
      if ([after, named].some(s => s.dev !== before.dev || s.ino !== before.ino || s.size !== before.size || s.mtimeMs !== before.mtimeMs || s.ctimeMs !== before.ctimeMs)) throw new Error("registry changed while reading");
      return value;
    } finally { closeSync(fd); }
  };
  try {
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 5000) throw new Error("invalid bounded observation size");
    ownedDirectory(root);
    if (realpathSync(root) !== resolve(root) || read(join(root, ROOT_MARKER)).version !== VERSION) throw new Error("unverified dependency store");
    const namespace = process.platform === "linux" ? readlinkSync("/proc/self/ns/mnt") : "host";
    const allNames = entries(root, 10000, "store directory inspection bound");
    const generations = allNames.filter(name => /^[a-f0-9]{64}$/.test(name)).sort();
    if (generations.length > 256) throw new Error("generation inspection bound");
    let inspected = 0;
    for (const key of generations) {
      const seed = join(root, key), consumers = join(seed, "consumers");
      try {
        ownedDirectory(seed); ownedDirectory(consumers);
        const names = entries(consumers, maxRecords - inspected, "registration inspection bound");
        report.observedGenerations++;
        let sawFreshInstall = false;
        for (const name of names.sort()) {
          inspected++;
          try {
            if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error("unrecognized registry row");
            const row = read(join(consumers, name));
            if (typeof row.checkout !== "string" || !isAbsolute(row.checkout) || createHash("sha256").update(row.checkout).digest("hex") + ".json" !== name || row.mountNamespace !== namespace) throw new Error("unknown consumer path or mount namespace");
            report.readableRegistrations++;
            const p = row.provisioning as { version?: number; method?: SeedMethod; installed?: boolean } | undefined;
            if (p?.version !== 1 || !["apfs-clone", "private-copy", "readonly-links"].includes(p.method ?? "") || typeof p.installed !== "boolean") throw new Error("legacy or incomplete provisioning observation");
            report.knownProvisioningRegistrations++;
            report.methods[p.method!]++;
            if (p.installed) sawFreshInstall = true; else report.reusedRegistrations++;
          } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            report.unknownRegistrations++; report.state = "partial"; note("registration", reason);
          }
        }
        if (sawFreshInstall) report.freshInstallGenerations++;
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        report.state = "partial"; note("generation", reason);
        if (reason === "registration inspection bound") break;
      }
    }
    if (report.state === "complete" && report.knownProvisioningRegistrations > 0) report.reuseShare = report.reusedRegistrations / report.knownProvisioningRegistrations;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    report.state = "unknown"; note("store", reason);
  }
  return report;
}

function workspaceLinks(checkout: string, modules: string, workspace = ""): void {
  const lock = JSON.parse(readFileSync(join(checkout, "package-lock.json"), "utf8")) as { packages?: Record<string, { link?: boolean; resolved?: string }> };
  for (const [name, pkg] of Object.entries(lock.packages ?? {})) {
    const prefix = workspace ? `${workspace}/node_modules/` : "node_modules/";
    if (!pkg.link || !pkg.resolved || !name.startsWith(prefix)) continue;
    const local = resolve(checkout, pkg.resolved);
    if (!local.startsWith(`${resolve(checkout)}${sep}`)) throw new Error("workspace dependency escapes its checkout");
    const suffix = name.slice(prefix.length);
    if (suffix.split("/").includes("..")) throw new Error("workspace link escapes node_modules");
    const dest = join(modules, suffix);
    mkdirSync(dirname(dest), { recursive: true });
    rmSync(dest, { recursive: true, force: true });
    symlinkSync(relative(dirname(dest), local), dest, "dir");
  }
}

function copyModules(source: string, dest: string, clone: boolean): void {
  if (clone) {
    if (statSync(source).dev !== statSync(dirname(dest)).dev) throw new Error("APFS clones require the same filesystem");
    // Node/libuv's COPYFILE_FICLONE_FORCE returns ENOSYS on Darwin. Apple's cp uses clonefile(2).
    execFileSync("/bin/cp", ["-cRP", source, dest], { stdio: "pipe", timeout: 120_000 });
    for (const name of [".cache", CONSUMER_MARKER]) rmSync(join(dest, name), { recursive: true, force: true });
  } else cpSync(source, dest, { recursive: true, verbatimSymlinks: true,
    filter: (path) => ![".cache", CONSUMER_MARKER].includes(path.split(sep).pop()!) });
}

function setWritable(path: string, writable: boolean): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  chmodSync(path, writable ? stat.mode | 0o200 : stat.mode & ~0o222);
  if (stat.isDirectory()) for (const name of readdirSync(path)) setWritable(join(path, name), writable);
}

/** Makes every workspace package the lockfile links to read-only. All targets are checked before any mode changes,
 * so a link that leaves the staged generation is refused with nothing outside it touched. */
function sealWorkspaceLinkTargets(stage: string, lockText: string): void {
  const root = realpathSync(stage);
  const lock = JSON.parse(lockText) as { packages?: Record<string, { link?: boolean; resolved?: string }> };
  const targets = Object.values(lock.packages ?? {}).filter(pkg => pkg.link && typeof pkg.resolved === "string").map(pkg => {
    const named = resolve(root, pkg.resolved!);
    const target = lstatExists(named) ? realpathSync(named) : named;
    if (!target.startsWith(`${root}${sep}`)) throw new Error(`workspace link target escapes its generation: ${pkg.resolved}`);
    return target;
  });
  for (const target of targets) if (lstatExists(target)) setWritable(target, false);
}

function verifyPackages(checkout: string, modules: string): void {
  const pkg = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")) as Manifest;
  const lock = JSON.parse(readFileSync(join(checkout, "package-lock.json"), "utf8")) as { packages?: Record<string, { link?: boolean; version?: string }> };
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    if (lock.packages?.[`node_modules/${name}`]?.link) continue;
    if (!existsSync(join(modules, name, "package.json"))) throw new Error(`dependency seed is missing ${name}`);
    const expected = lock.packages?.[`node_modules/${name}`]?.version;
    const actual = JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8")) as { version?: string };
    if (expected && expected !== actual.version) throw new Error(`dependency seed version mismatch for ${name}`);
  }
}

function seedOffense(path: string, stat: Stats | undefined): SeedOffense {
  return { path, mode: stat ? stat.mode & 0o7777 : null, uid: stat?.uid ?? null };
}

function inspectSeedOffense(path: string): SeedOffense {
  try {
    return seedOffense(path, lstatSync(path, { throwIfNoEntry: false }));
  } catch (error) {
    if (!(error as NodeJS.ErrnoException).code) throw error;
    return seedOffense(path, undefined);
  }
}

/** Reuse must not lend a writable or escaping payload. Never repair a published seed in place. */
function verifyImmutableGeneration(seed: string, files: Record<string, string>): void {
  ownedDirectory(seed);
  if (realpathSync(seed) !== resolve(seed)) {
    throw Object.assign(new Error("immutable dependency generation traverses a link"), { offending: inspectSeedOffense(seed) });
  }
  const seen = new Set<string>();
  const visit = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      const target = realpathSync(path);
      if (!target.startsWith(`${seed}${sep}`)) {
        throw Object.assign(new Error("immutable dependency link escapes generation"), { offending: seedOffense(path, st) });
      }
      visit(target);
      return;
    }
    if ((!st.isDirectory() && !st.isFile()) || (st.mode & 0o222) || st.uid !== process.getuid?.())
      throw Object.assign(new Error("immutable dependency payload is writable or unverified"), { offending: seedOffense(path, st) });
    if (st.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
  };
  visit(join(seed, "node_modules"));
  for (const [name, content] of Object.entries(files)) {
    const path = join(seed, name);
    if (readFileSync(path, "utf8") !== content) {
      throw Object.assign(new Error("immutable dependency inputs changed"), { offending: inspectSeedOffense(path) });
    }
  }
  for (const name of Object.keys(files).filter(name => name.endsWith(`${sep}package.json`))) {
    const local = join(seed, dirname(name), "node_modules");
    if (existsSync(local)) visit(local);
  }
}

function checkReadyGeneration<T>(seed: string, generation: string, checkout: string, opts: DependencySeedOptions, check: () => T): T {
  try {
    return check();
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { offending?: SeedOffense };
    const { consumers, consumerRegistryError } = seedConsumerReceipts(seed);
    throw generationRefused({
      kind: "generation_refused", generation, seed, mode: opts.proof ? "proof" : "development",
      reason: failure.message, offending: failure.offending ?? (failure.path ? inspectSeedOffense(failure.path) : null),
      consumers, ...(consumerRegistryError === undefined ? {} : { consumerRegistryError }),
      requester: { checkout, ...(opts.requester === undefined ? {} : { id: opts.requester }) },
      disposition: consumers.some(row => row.references === true) ? "kept-referenced" : "kept-unreferenced",
      recovery: SEED_PRIME_RECOVERY,
    });
  }
}

/** An occupied destination is never replaced, except this checkout's own stale materialization
 * (ownStaleMaterialization). Validate it before calling it available: a dangling
 * borrower or stale generation must not silently become an install/retry storm. Legacy installs
 * have no generation identity; package checks do not claim their unrecorded toolchain is proven. */
function verifyExistingDependencies(checkout: string, modules: string, opts: DependencySeedOptions): void {
  if (!statSync(modules).isDirectory()) throw new Error("dependency destination is not a directory");
  verifyPackages(checkout, modules);
  const marker = join(modules, CONSUMER_MARKER);
  let reference: { version?: unknown; key?: unknown; checkout?: unknown; seed?: unknown };
  try { reference = JSON.parse(readFileSync(marker, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const expected = dependencySeedIdentity(checkout, opts);
  if (reference.version !== VERSION || (reference.key !== expected.key && reference.key !== keyBeforeSealing(expected)) ||
      reference.checkout !== checkout || typeof reference.seed !== "string" || !isAbsolute(reference.seed)) {
    throw new Error("occupied dependency generation identity mismatch");
  }
  const { seed, key } = reference as { seed: string; key: string };
  checkReadyGeneration(seed, key, checkout, opts, () => {
    const ready = JSON.parse(readFileSync(join(seed, "ready.json"), "utf8")) as SeedMetadata;
    if (ready.version !== VERSION || ready.key !== key) throw new Error("occupied dependency generation is not ready");
    verifyImmutableGeneration(seed, expected.files);
  });
}

function linkPackages(seedModules: string, dest: string): void {
  mkdirSync(dest);
  for (const name of readdirSync(seedModules)) {
    if (name === ".cache" || name === CONSUMER_MARKER) continue;
    const source = join(seedModules, name);
    if (name === ".bin" || name === ".package-lock.json" || name === ".rmd-install-hash") {
      cpSync(source, join(dest, name), { recursive: true, verbatimSymlinks: true });
    } else if (name.startsWith("@")) {
      mkdirSync(join(dest, name));
      for (const pkg of readdirSync(source)) symlinkSync(join(source, pkg), join(dest, name, pkg), "dir");
    } else symlinkSync(source, join(dest, name), "dir");
  }
}

/** Positive identity of a link-only materialization this module wrote: its marker names this
 * directory's owner and a ready generation, and every entry resolves into that generation (or is a
 * lockfile-declared workspace link). Anything unrecognized answers false and is left untouched. */
function ownLinkOnlyMaterialization(owner: string, modules: string, lockLinks: Set<string>): boolean {
  try {
    if (!lstatSync(modules).isDirectory()) return false;
    const marker = JSON.parse(readFileSync(join(modules, CONSUMER_MARKER), "utf8")) as { version?: unknown; key?: unknown; checkout?: unknown; seed?: unknown; method?: unknown };
    if (marker.version !== VERSION || marker.method !== "readonly-links" || marker.checkout !== owner || typeof marker.key !== "string" || typeof marker.seed !== "string" || !isAbsolute(marker.seed)) return false;
    const ready = JSON.parse(readFileSync(join(marker.seed, "ready.json"), "utf8")) as SeedMetadata;
    if (ready.version !== VERSION || ready.key !== marker.key) return false;
    verifyImmutableGeneration(marker.seed, ready.files);
    const seedModules = join(marker.seed, "node_modules") + sep;
    const intoSeed = (path: string): boolean => realpathSync(path).startsWith(seedModules);
    const linked = (path: string, name: string): boolean => lstatSync(path).isSymbolicLink() && (intoSeed(path) || lockLinks.has(name));
    for (const name of readdirSync(modules)) {
      const path = join(modules, name);
      if (name === CONSUMER_MARKER || name === ".package-lock.json" || name === ".rmd-install-hash") { if (!lstatSync(path).isFile()) return false; continue; }
      if (name === ".bin") {
        if (!lstatSync(path).isDirectory() || readdirSync(path).some(bin => !linked(join(path, bin), ""))) return false;
        continue;
      }
      if (name.startsWith("@") && lstatSync(path).isDirectory()) {
        if (readdirSync(path).some(pkg => !linked(join(path, pkg), `${name}/${pkg}`))) return false;
      } else if (!linked(path, name)) return false;
    }
    return true;
  } catch {
    // Deliberate skip: unreadable or foreign metadata is not ours, so the caller leaves it alone.
    return false;
  }
}

/** Proof priming replaces only link-only installs it can identify as its own, root and workspaces together. */
function removeOwnLinkOnlyMaterialization(checkout: string, dest: string): boolean {
  const lock = JSON.parse(readFileSync(join(checkout, "package-lock.json"), "utf8")) as { packages?: Record<string, { link?: boolean; resolved?: string }> };
  const links = (workspace: string): Set<string> => {
    const prefix = workspace ? `${workspace}/node_modules/` : "node_modules/";
    return new Set(Object.entries(lock.packages ?? {}).filter(([name, pkg]) => pkg.link && name.startsWith(prefix)).map(([name]) => name.slice(prefix.length)));
  };
  const targets: Array<[string, string]> = [[checkout, dest]];
  for (const name of Object.keys(lock.packages ?? {})) {
    if (!name || name.split("/").includes("node_modules") || isAbsolute(name) || name.split("/").includes("..")) continue;
    const modules = join(checkout, name, "node_modules");
    if (lstatExists(modules)) targets.push([join(checkout, name), modules]);
  }
  if (!targets.every(([owner, modules]) => ownLinkOnlyMaterialization(owner, modules, links(relative(checkout, owner))))) return false;
  for (const [, modules] of targets) { setWritable(modules, true); rmSync(modules, { recursive: true, force: true }); }
  return true;
}

/** Reads and parses one regular file through a single open handle (no test-then-use). Undefined when the
 * path is absent, is not a regular file (a link is never followed), or does not hold JSON. */
function readRegularJson<T>(path: string): T | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    return JSON.parse(readFileSync(fd, "utf8")) as T;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  } finally { closeSync(fd); }
}

/** W1-T11468: the inputs of the verified generation `modules` was materialized from for `owner`, or
 * undefined when its marker does not name `owner` or its generation is not ready. A generation that
 * fails verifyImmutableGeneration throws, except for an owned stale Mac clone about to be discarded. */
function ownMaterializationInputs(owner: string, modules: string, checkout: string, opts: DependencySeedOptions): Record<string, string> | undefined {
  if (!lstatSync(modules).isDirectory()) return undefined;
  // An absent, non-regular or unparseable marker names no checkout: the destination is not provably this checkout's, so it is left to the old refusal.
  const marker = readRegularJson<{ version?: unknown; key?: unknown; checkout?: unknown; seed?: unknown; method?: unknown }>(join(modules, CONSUMER_MARKER));
  if (!marker) return undefined;
  if (marker.version !== VERSION || marker.checkout !== owner || !["apfs-clone", "readonly-links", "private-copy"].includes(marker.method as string) ||
      typeof marker.key !== "string" || typeof marker.seed !== "string" || !isAbsolute(marker.seed)) return undefined;
  const ready = readRegularJson<SeedMetadata>(join(marker.seed, "ready.json"));
  if (!ready || ready.version !== VERSION || ready.key !== marker.key) return undefined;
  const seed = marker.seed;
  if ((opts.platform ?? process.platform) === "darwin" && marker.method === "apfs-clone") {
    const current = readInputs(checkout);
    const names = new Set([...Object.keys(ready.files), ...Object.keys(current)]);
    // The clone has no payload links into the old generation; only its ownership and stale inputs matter.
    if ([...names].some(name => ready.files[name] !== current[name])) return ready.files;
  }
  checkReadyGeneration(seed, marker.key, checkout, opts, () => verifyImmutableGeneration(seed, ready.files));
  return ready.files;
}

const packageNames = (modules: string): string[] => readdirSync(modules).filter(name => !name.startsWith("."))
  .flatMap(name => name.startsWith("@") ? readdirSync(join(modules, name)).map(pkg => `${name}/${pkg}`) : [name]);

/** W1-T18891: what identifies the private copy of a generation that `checkout` runs from, while the copy is intact: made for this
 * checkout, from the inputs it still has, holding every package its generation holds. Undefined for any other install.
 * An install that cannot be read throws. */
export function privateCopyIdentity(checkout: string): string | undefined {
  const owner = realpathSync(checkout), modules = join(owner, "node_modules");
  const stat = lstatSync(modules);
  if (!stat.isDirectory()) return undefined;
  const marker = readRegularJson<{ version?: unknown; key?: unknown; checkout?: unknown; seed?: unknown; method?: unknown }>(join(modules, CONSUMER_MARKER));
  if (!marker || marker.version !== VERSION || marker.checkout !== owner || !["apfs-clone", "private-copy"].includes(marker.method as string) ||
      typeof marker.key !== "string" || typeof marker.seed !== "string" || !isAbsolute(marker.seed)) return undefined;
  const ready = readRegularJson<SeedMetadata>(join(marker.seed, "ready.json"));
  if (!ready || ready.version !== VERSION || ready.key !== marker.key) return undefined;
  const current = readInputs(owner);
  const names = new Set([...Object.keys(ready.files), ...Object.keys(current)]);
  if ([...names].some(name => ready.files[name] !== current[name])) return undefined;
  if (packageNames(join(marker.seed, "node_modules")).some(name => !existsSync(join(modules, name, "package.json")))) return undefined;
  return `${modules}\0${stat.ino}\0${marker.key}`;
}

/** W1-T11468: the node_modules directories (root, then workspaces) to replace when the checkout's
 * own verified materialization was made from inputs its lockfile has since left; otherwise undefined. */
function ownStaleMaterialization(checkout: string, dest: string, opts: DependencySeedOptions): string[] | undefined {
  const current = readInputs(checkout);
  const targets: Array<[string, string]> = [[checkout, dest]];
  for (const name of Object.keys(current).filter(name => name.endsWith(`${sep}package.json`))) {
    const modules = join(checkout, dirname(name), "node_modules");
    if (lstatExists(modules)) targets.push([join(checkout, dirname(name)), modules]);
  }
  let stale = false;
  for (const [owner, modules] of targets) {
    const files = ownMaterializationInputs(owner, modules, checkout, opts);
    if (!files) return undefined;
    const names = new Set([...Object.keys(files), ...Object.keys(current)]);
    if ([...names].some(name => files[name] !== current[name])) stale = true;
  }
  return stale ? targets.map(([, modules]) => modules) : undefined;
}

/** Renames the replacement into place, keeping the retired materialization until it has landed. */
function replaceMaterialization(stage: string, dest: string): void {
  const retired = join(dirname(dest), `.rmd-dependency-retired-${randomUUID()}`);
  renameSync(dest, retired);
  try { renameSync(stage, dest); } catch (error) { renameSync(retired, dest); throw error; }
  setWritable(retired, true);
  rmSync(retired, { recursive: true, force: true });
}

function lstatExists(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** Existing installs, including dangling links, are never replaced; only this checkout's own verified stale
 * materialization is (W1-T11468). Publication fails if a concurrent installer wins. */
export function materializeDependencySeed(checkout: string, opts: DependencySeedOptions = {}): DependencySeedResult {
  checkout = realpathSync(checkout);
  const dest = join(checkout, "node_modules");
  let occupied = false;
  try { lstatSync(dest); occupied = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // Keep the validation outside the ENOENT catch: an occupied dangling link must never fall
  // through to provisioning, which could otherwise publish through another owner's path.
  // The one exception: a proof prime replaces a link-only install of its own, because a proof run must not borrow tools from a seed.
  if (occupied && opts.proof && removeOwnLinkOnlyMaterialization(checkout, dest)) occupied = false;
  // W1-T11468: this checkout's own verified materialization of inputs its lockfile has left is replaced.
  const replacing = occupied ? ownStaleMaterialization(checkout, dest, opts) : undefined;
  if (occupied && !replacing) { verifyExistingDependencies(checkout, dest, opts); return { status: "present" }; }
  const root = opts.root ?? configuredDependencySeedRoot() ?? defaultDependencySeedRoot();
  makeStore(root);
  const meta = dependencySeedIdentity(checkout, { ...opts, npmVersion: opts.npmVersion ?? npmVersion(opts.env ?? process.env, root) });
  // The reviewer can still recover the key if this process dies while holding or waiting for the lock.
  if (opts.proof) writeSync(2, `[seed ${meta.key}]\n`);
  const seed = join(root, meta.key);
  const lock = join(root, `${meta.key}.lock`);
  const evidence = lockEvidence(opts.lockEvidence);
  let claim: LockClaim;
  try { claim = prepareLock(root, "prime", evidence); }
  catch (error) { throw withSeedKey(error, meta.key, opts.proof); }
  let installed = false;
  const started = systemClock.now();
  const lockWaitMs = opts.lockWaitMs ?? 120_000;
  let lockReclaimed = false;
  try {
    while (true) {
      try { symlinkSync(claim.stage, lock, "dir"); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const held = observeLock(lock, evidence);
        if (held.stale) {
          if (reclaimLock(lock, held, claim)) lockReclaimed = true;
          continue;
        }
        if (!existsSync(lock)) continue;
        if (systemClock.now() - started >= lockWaitMs) {
          throw Object.assign(new Error(`${SEED_LOCK_HELD}: ${lock} pid=${held.holder?.pid ?? "unknown"} host=${held.holder?.hostname ?? "unknown"} verdict=${held.reason} (EEXIST)`), { code: "EEXIST" });
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
  } catch (error) { rmSync(claim.stage, { recursive: true, force: true }); throw withSeedKey(error, meta.key, opts.proof); }
  const stage = join(root, `.stage-${randomUUID()}`);
  const targetStage = join(checkout, `.rmd-dependency-stage-${randomUUID()}`);
  const reclaimed = lockReclaimed ? { lockReclaimed: true as const } : {};
  try {
    if (!existsSync(join(seed, "ready.json"))) {
      mkdirSync(stage, { mode: 0o700 });
      for (const [name, content] of Object.entries(meta.files)) {
        mkdirSync(dirname(join(stage, name)), { recursive: true });
        writeFileSync(join(stage, name), content, { mode: 0o600 });
      }
      let donor: string | undefined;
      if (opts.sourceDir) {
        const source = realpathSync(opts.sourceDir);
        const sourceMeta = dependencySeedIdentity(source, opts);
        if (sourceMeta.key !== meta.key) throw new Error("dependency seed donor inputs do not match checkout");
        const pkg = JSON.parse(meta.files["package.json"]) as Manifest;
        if (["preinstall", "install", "postinstall", "prepare"].some(name => pkg.scripts?.[name])) throw new Error("dependency seed donor has root lifecycle scripts");
        donor = join(source, "node_modules");
        if (!lstatSync(donor).isDirectory()) throw new Error("dependency seed donor must be a real install");
        verifyPackages(source, donor);
        const lockPackages = (JSON.parse(meta.files["package-lock.json"]) as { packages?: Record<string, { link?: boolean }> }).packages ?? {};
        for (const name of readdirSync(donor).filter(name => !name.startsWith("."))) {
          const entries = name.startsWith("@") ? readdirSync(join(donor, name)).map(pkg => `${name}/${pkg}`) : [name];
          for (const entry of entries) if (lstatSync(join(donor, entry)).isSymbolicLink() && lockPackages[`node_modules/${entry}`]?.link !== true) {
            throw new Error("dependency seed donor contains an external package link");
          }
        }
      }
      if (donor) {
        copyModules(donor, join(stage, "node_modules"), meta.platform === "darwin");
        for (const name of Object.keys(meta.files).filter(name => name.endsWith(`${sep}package.json`))) {
          const local = join(dirname(donor), dirname(name), "node_modules");
          if (existsSync(local)) copyModules(local, join(stage, dirname(name), "node_modules"), meta.platform === "darwin");
        }
      }
      else {
        const args = ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];
        const parentEnv = opts.env ?? process.env;
        const env = { ...parentEnv, npm_config_cache: parentEnv.npm_config_cache ?? parentEnv.NPM_CONFIG_CACHE ?? join(root, ".npm-cache") };
        (opts.runInstall ?? ((cwd, argv, env) => execFileSync("npm", argv, { cwd, env, stdio: "pipe", timeout: 120_000, killSignal: "SIGKILL" })))(stage, args, env);
        mkdirSync(join(stage, "node_modules"), { recursive: true });
        installed = true;
      }
      verifyPackages(stage, join(stage, "node_modules"));
      sealWorkspaceLinkTargets(stage, meta.files["package-lock.json"]!);
      setWritable(join(stage, "node_modules"), false);
      for (const name of Object.keys(meta.files).filter(name => name.endsWith(`${sep}package.json`))) {
        setWritable(join(stage, dirname(name)), false);
      }
      for (const name of Object.keys(meta.files)) setWritable(join(stage, name), false);
      mkdirSync(join(stage, "consumers"), { mode: 0o700 });
      writeJsonAtomic(join(stage, "ready.json"), meta);
      renameSync(stage, seed);
    }
    const ready = checkReadyGeneration(seed, meta.key, checkout, opts, () => {
      ownedDirectory(seed);
      const ready = JSON.parse(readFileSync(join(seed, "ready.json"), "utf8")) as SeedMetadata;
      if (ready.version !== VERSION || ready.key !== meta.key) throw new Error("dependency seed readiness metadata mismatch");
      verifyImmutableGeneration(seed, meta.files);
      verifyPackages(checkout, join(seed, "node_modules"));
      return ready;
    });
    const method: SeedMethod = meta.platform === "darwin" ? "apfs-clone" : opts.proof ? "private-copy" : "readonly-links";
    if (method === "readonly-links") { linkPackages(join(seed, "node_modules"), targetStage); setWritable(targetStage, true); }
    else { copyModules(join(seed, "node_modules"), targetStage, method === "apfs-clone"); setWritable(targetStage, true); }
    workspaceLinks(checkout, targetStage);
    for (const name of Object.keys(meta.files).filter(name => name.endsWith(`${sep}package.json`))) {
      const workspace = dirname(name), local = join(checkout, workspace, "node_modules"), source = join(seed, workspace, "node_modules");
      if (!existsSync(source)) continue;
      const replaceLocal = replacing?.includes(local) ?? false;
      if (!replaceLocal && lstatExists(local)) continue;
      const localStage = join(checkout, workspace, `.rmd-dependency-stage-${randomUUID()}`);
      try {
        if (method === "readonly-links") linkPackages(source, localStage);
        else copyModules(source, localStage, method === "apfs-clone");
        setWritable(localStage, true);
        workspaceLinks(checkout, localStage, workspace);
        registerConsumer(seed, join(checkout, workspace), localStage, meta.key, method, installed);
        if (replaceLocal) replaceMaterialization(localStage, local); else renameSync(localStage, local);
      } finally { if (existsSync(localStage)) { setWritable(localStage, true); rmSync(localStage, { recursive: true, force: true }); } }
    }
    // Register before publication, under the GC lock. A failed publication leaves a harmless stale reference.
    registerConsumer(seed, checkout, targetStage, meta.key, method, installed);
    writeJsonAtomic(join(seed, "ready.json"), { ...ready, lastUsed: opts.now ?? systemClock.now() });
    if (replacing) {
      replaceMaterialization(targetStage, dest);
      return { status: "materialized", key: meta.key, seed, method, installed, replaced: true, ...reclaimed };
    }
    if (existsSync(dest)) throw new Error("dependency destination was occupied during provisioning");
    renameSync(targetStage, dest);
    return { status: "materialized", key: meta.key, seed, method, installed, ...reclaimed };
  } catch (error) {
    if (primeRefusalReceipt(error)) throw error;
    throw withSeedKey(error, meta.key, opts.proof);
  } finally {
    for (const path of [stage, targetStage]) if (existsSync(path)) { setWritable(path, true); rmSync(path, { recursive: true, force: true }); }
    releaseLock(lock, claim);
  }
}

/** A record written before namespaces were recorded: on macOS a path the host itself owns
 * (`/Users`, `/private`, `/var/folders`, `/tmp`) is read from the host, as a bind mount keeps the
 * same path. Anything else, and any record on Linux, stays unverified. */
export function legacyHostNamespace(checkout: string, platform: string = process.platform): string | undefined {
  return platform === "darwin" && /^\/(Users|private|var\/folders|tmp)\//.test(checkout) ? "host" : undefined;
}

function readSeedConsumer(seed: string, name: string): { checkout: string; mountNamespace?: string } {
  const row = JSON.parse(readFileSync(join(seed, "consumers", name), "utf8"));
  if (typeof row.checkout !== "string" || !isAbsolute(row.checkout)) throw new Error("invalid consumer reference");
  return row;
}

function consumerReferencesSeed(seed: string, checkout: string, mountNamespace?: string): boolean | "foreign" {
  const currentNamespace = process.platform === "linux" ? readlinkSync("/proc/self/ns/mnt") : "host";
  if ((mountNamespace ?? legacyHostNamespace(checkout)) !== currentNamespace) return "foreign";
  try {
    const ref = JSON.parse(readFileSync(join(checkout, "node_modules", CONSUMER_MARKER), "utf8")) as { seed: string };
    return ref.seed === seed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

function seedConsumerReceipts(seed: string): { consumers: SeedConsumerReceipt[]; consumerRegistryError?: string } {
  let names: string[];
  try {
    ownedDirectory(seed);
    if (realpathSync(seed) !== resolve(seed)) throw new Error("immutable dependency generation traverses a link");
    const registry = join(seed, "consumers");
    ownedDirectory(registry);
    names = readdirSync(registry);
  } catch (error) {
    const reason = (error as Error).message;
    return { consumers: [], consumerRegistryError: reason };
  }
  const consumers = names.map((registration): SeedConsumerReceipt => {
    const receipt: SeedConsumerReceipt = { registration, checkout: null, mountNamespace: null, references: "unread" };
    try {
      if (!lstatSync(join(seed, "consumers", registration)).isFile()) throw new Error("consumer registration is not a regular file");
      const { checkout, mountNamespace } = readSeedConsumer(seed, registration);
      receipt.checkout = checkout;
      receipt.mountNamespace = mountNamespace ?? null;
      const references = consumerReferencesSeed(seed, checkout, mountNamespace);
      if (references === "foreign") receipt.error = "foreign or unverified consumer mount namespace";
      else receipt.references = references;
    } catch (error) {
      return { ...receipt, error: (error as Error).message };
    }
    return receipt;
  });
  return { consumers };
}

export type SeedSweepRow = { seed: string; lock?: never; holder?: never; action: "keep" | "remove"; reason: string } | { seed?: never; lock: string; action: "reclaim" | "keep"; reason: string; holder: LockOwner | null };

/** GC requires a successful all-account open-file check, six idle hours and zero checkout references. */
export function sweepDependencySeeds(root: string, opts: { apply?: boolean; now?: number; isOpen?: (path: string) => boolean; lockEvidence?: Partial<DependencySeedLockEvidence> } = {}): SeedSweepRow[] {
  ownedDirectory(root);
  if (!existsSync(join(root, ROOT_MARKER))) throw new Error("not a dependency seed store");
  const results: SeedSweepRow[] = [];
  const evidence = lockEvidence(opts.lockEvidence);
  const locks = new Map<string, LockObservation>();
  for (const name of readdirSync(root).filter(name => /^[a-f0-9]{64}\.lock$/.test(name))) {
    const lock = join(root, name);
    let held = observeLock(lock, evidence);
    locks.set(lock, held);
    const row: SeedSweepRow = { lock, action: held.stale ? "reclaim" : "keep", reason: held.reason, holder: held.holder };
    results.push(row);
    if (opts.apply && held.stale) {
      const claim = prepareLock(root, "sweep", evidence);
      try {
        while (held.stale) {
          if (reclaimLock(lock, held, claim) || !existsSync(lock)) { locks.delete(lock); break; }
          held = observeLock(lock, evidence);
          locks.set(lock, held);
          Object.assign(row, { action: held.stale ? "reclaim" : "keep", reason: held.reason, holder: held.holder });
        }
      }
      finally { rmSync(claim.stage, { recursive: true, force: true }); }
    }
  }
  for (const key of readdirSync(root).filter(name => /^[a-f0-9]{64}$/.test(name))) {
    const seed = join(root, key), lock = join(root, `${key}.lock`);
    let reason = "";
    const held = locks.get(lock);
    if (held) { results.push({ seed, action: "keep", reason: `installer or sweeper lock: ${held.reason}` }); continue; }
    let claim: LockClaim | undefined;
    if (opts.apply) {
      claim = prepareLock(root, "sweep", evidence);
      try { symlinkSync(claim.stage, lock, "dir"); }
      catch (error) {
        rmSync(claim.stage, { recursive: true, force: true });
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        results.push({ seed, action: "keep", reason: `installer or sweeper lock: ${observeLock(lock, evidence).reason}` }); continue;
      }
    }
    try {
      ownedDirectory(seed);
      const meta = JSON.parse(readFileSync(join(seed, "ready.json"), "utf8")) as SeedMetadata;
      if (meta.key !== key || meta.version !== VERSION || !Number.isFinite(meta.lastUsed)) throw new Error("invalid readiness metadata");
      if ((opts.now ?? systemClock.now()) - meta.lastUsed < DEPENDENCY_SEED_MIN_IDLE_MS) reason = "used within six hours";
      for (const name of readdirSync(join(seed, "consumers"))) {
        const { checkout, mountNamespace } = readSeedConsumer(seed, name);
        const references = consumerReferencesSeed(seed, checkout, mountNamespace);
        if (references === "foreign") reason = "foreign or unverified consumer mount namespace";
        else if (references) reason = "referenced by checkout";
      }
      if (!reason) {
        if (!opts.isOpen) reason = "open-file scan unavailable";
        else if (opts.isOpen(seed)) reason = "open file or process";
      }
      if (!reason && opts.apply) { setWritable(seed, true); rmSync(seed, { recursive: true }); }
      results.push({ seed, action: reason ? "keep" : "remove", reason: reason || "unreferenced and idle for six hours" });
    } catch (error) { results.push({ seed, action: "keep", reason: `unverified: ${(error as Error).message}` }); }
    finally { if (claim) releaseLock(lock, claim); }
  }
  return results;
}
