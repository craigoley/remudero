/** Account-owned dependency generations. Checkout workspaces and caches stay private. */
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync, type Stats } from "node:fs";
import { homedir, hostname } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
/** W1-T11820: hardlink-copy is the Linux proof install; private-copy is its fallback when a link fails. */
export type SeedMethod = "apfs-clone" | "readonly-links" | "private-copy" | "hardlink-copy";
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
  /** W1-T11820: the hard-link call a proof install makes; production always uses linkSync. */
  link?: (existing: string, path: string) => void;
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
const LOCK_OWNER_TOKEN = /^owner\.(\d+)\.([a-f0-9]{64})\.(\d+|-)\.[a-f0-9-]{36}$/;
type LockOwner = { pid: number; hostname: string; started_at_ms: number; process_start?: string; pid_namespace?: string };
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

/** Linux /proc/<pid>/stat field 22, the process start time in clock ticks; undefined where there is no procfs. */
function processStart(pid: number): string | undefined {
  const stat = process.platform === "linux" && existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8") : undefined;
  return stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}

function pidNamespace(): string | undefined {
  return process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : undefined;
}

function lockOwner(): LockOwner {
  const start = processStart(process.pid), namespace = pidNamespace();
  return { pid: process.pid, hostname: hostname(), started_at_ms: systemClock.now(), ...(start ? { process_start: start } : {}), ...(namespace ? { pid_namespace: namespace } : {}) };
}

function lockScope(host = hostname(), namespace = pidNamespace()): string {
  return createHash("sha256").update(JSON.stringify([host, namespace])).digest("hex");
}

function lockOwnerToken(owner: LockOwner): string {
  return `owner.${owner.pid}.${lockScope(owner.hostname, owner.pid_namespace)}.${owner.process_start ?? "-"}.${randomUUID()}`;
}

/** The owner record's path when its owner provably died, else undefined. Provably dead means: this host
 * (and, on Linux, this pid namespace) wrote it, and its pid is gone (ESRCH) or now names a different process (its start
 * time changed). Never by age, never on EPERM, never on a missing or unreadable owner: it may still be mid-write. */
function deadLockOwner(lock: string): string | undefined {
  try {
    const name = readdirSync(lock).find((name) => name === LOCK_OWNER || LOCK_OWNER_TOKEN.test(name));
    if (name === undefined) return undefined;
    const record = join(lock, name);
    const token = LOCK_OWNER_TOKEN.exec(name);
    const legacy = token ? undefined : JSON.parse(readFileSync(record, "utf8")) as Partial<LockOwner>;
    const pid = token ? Number(token[1]) : legacy?.pid;
    const start = token ? token[3] : legacy?.process_start;
    if (token ? token[2] !== lockScope() : legacy?.hostname !== hostname() || legacy?.pid_namespace !== pidNamespace()) return undefined;
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
    try { process.kill(pid, 0); }
    catch (error) {
      // ESRCH: the owner is gone, so its lock is reclaimable. EPERM (alive, another account's) or anything else proves
      // nothing, and the lock is left alone.
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? record : undefined;
    }
    const live = processStart(pid);
    return start !== undefined && start !== "-" && live !== undefined && live !== start ? record : undefined;
  } catch (error) {
    // Deliberate: a lock or owner that cannot be read (absent, mid-write, malformed, unreadable) proves nothing,
    // so the lock is waited on exactly as before.
    void error;
    return undefined;
  }
}

/** Rename the dead owner's record to claim the existing lock before moving it. A competing waiter can only
 * rename the old record, and the new name identifies the reclaimer if it dies before moving the lock. */
function reclaimLock(lock: string, deadOwner: string, ownerToken: string): boolean {
  const claimed = join(lock, ownerToken);
  try { renameSync(deadOwner, claimed); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const tomb = `${lock}.reclaimed-${randomUUID()}`;
  try { renameSync(lock, tomb); }
  catch (error) { renameSync(claimed, deadOwner); throw error; }
  rmSync(tomb, { recursive: true, force: true });
  return true;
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
    methods: { "apfs-clone": 0, "readonly-links": 0, "private-copy": 0, "hardlink-copy": 0 }, reasons: [], failures: [], failuresTruncated: false, cleanupAuthorized: false,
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
            if (p?.version !== 1 || !["apfs-clone", "private-copy", "readonly-links", "hardlink-copy"].includes(p.method ?? "") || typeof p.installed !== "boolean") throw new Error("legacy or incomplete provisioning observation");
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

/** W1-T11820: removes a tree after making only its directories writable. A file may share its inode with a seed,
 * and unlinking needs only the parent directory's write bit, so no file's mode is ever changed. */
function removeTree(path: string): void {
  const writableDirs = (dir: string): void => {
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) return;
    chmodSync(dir, stat.mode | 0o700);
    for (const name of readdirSync(dir)) writableDirs(join(dir, name));
  };
  writableDirs(path);
  rmSync(path, { recursive: true, force: true });
}

/** W1-T11820: how a checkout's install is made: an APFS clone on macOS, a hard-link farm for a Linux proof install,
 * and package links otherwise. */
export function seedMethod(platform: string, proof: boolean | undefined): SeedMethod {
  return platform === "darwin" ? "apfs-clone" : proof ? "hardlink-copy" : "readonly-links";
}

/** W1-T11820: real writable directories whose regular files are hard links to the seed's read-only files. Symlinks are
 * recreated verbatim and caches and markers are skipped, as copyModules does. */
function linkFarm(source: string, dest: string, link: (existing: string, path: string) => void): void {
  mkdirSync(dest);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name === ".cache" || entry.name === CONSUMER_MARKER) continue;
    const from = join(source, entry.name), to = join(dest, entry.name);
    if (entry.isDirectory()) linkFarm(from, to, link);
    else if (entry.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
    else link(from, to);
  }
}

/** A link refused by the filesystem (another device, a link limit, a policy) falls back to a private copy. */
const LINK_FALLBACK = new Set(["EXDEV", "EMLINK", "EPERM"]);

/** Materializes one install from `source` into `dest`, returning the method actually used. */
function materializeModules(source: string, dest: string, method: SeedMethod, opts: DependencySeedOptions): SeedMethod {
  if (method === "readonly-links") { linkPackages(source, dest); setWritable(dest, true); return method; }
  if (method === "hardlink-copy") {
    try { linkFarm(source, dest, opts.link ?? linkSync); return method; }
    catch (error) {
      if (!LINK_FALLBACK.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      if (lstatExists(dest)) removeTree(dest);
      method = "private-copy";
    }
  }
  copyModules(source, dest, method === "apfs-clone");
  setWritable(dest, true);
  return method;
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
  if (marker.version !== VERSION || marker.checkout !== owner || !["apfs-clone", "readonly-links", "private-copy", "hardlink-copy"].includes(marker.method as string) ||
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
  if (!marker || marker.version !== VERSION || marker.checkout !== owner || !["apfs-clone", "private-copy", "hardlink-copy"].includes(marker.method as string) ||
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
  removeTree(retired);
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
  const owner = lockOwner();
  const ownerToken = lockOwnerToken(owner);
  let installed = false;
  // Serialize builders and GC. Never reclaim a lock by its age: only one whose recorded owner provably died
  // (deadLockOwner), at most once per prime. A proof prime waits the same lockWaitMs as any other (W1-T13974).
  const started = systemClock.now();
  const lockWaitMs = opts.lockWaitMs ?? 120_000;
  let lockReclaimed = false;
  let triedOwner: string | undefined;
  while (true) {
    try { mkdirSync(lock, { mode: 0o700 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw withSeedKey(error, meta.key, opts.proof);
      const dead = lockReclaimed ? undefined : deadLockOwner(lock);
      if (dead !== undefined && dead !== triedOwner) {
        triedOwner = dead;
        try { lockReclaimed = reclaimLock(lock, dead, ownerToken); }
        catch (error) { throw withSeedKey(error, meta.key, opts.proof); }
        continue;
      }
      if (systemClock.now() - started >= lockWaitMs) {
        throw withSeedKey(Object.assign(new Error(`${SEED_LOCK_HELD}: ${lock} is held by an owner this prime cannot prove dead (EEXIST)`), { code: "EEXIST" }), meta.key, opts.proof);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  const stage = join(root, `.stage-${randomUUID()}`);
  const targetStage = join(checkout, `.rmd-dependency-stage-${randomUUID()}`);
  const reclaimed = lockReclaimed ? { lockReclaimed: true as const } : {};
  try {
    writeJsonAtomic(join(lock, ownerToken), owner);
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
    const chosen = seedMethod(meta.platform, opts.proof);
    const method = materializeModules(join(seed, "node_modules"), targetStage, chosen, opts);
    workspaceLinks(checkout, targetStage);
    for (const name of Object.keys(meta.files).filter(name => name.endsWith(`${sep}package.json`))) {
      const workspace = dirname(name), local = join(checkout, workspace, "node_modules"), source = join(seed, workspace, "node_modules");
      if (!existsSync(source)) continue;
      const replaceLocal = replacing?.includes(local) ?? false;
      if (!replaceLocal && lstatExists(local)) continue;
      const localStage = join(checkout, workspace, `.rmd-dependency-stage-${randomUUID()}`);
      try {
        const localMethod = materializeModules(source, localStage, chosen, opts);
        workspaceLinks(checkout, localStage, workspace);
        registerConsumer(seed, join(checkout, workspace), localStage, meta.key, localMethod, installed);
        if (replaceLocal) replaceMaterialization(localStage, local); else renameSync(localStage, local);
      } finally { if (existsSync(localStage)) removeTree(localStage); }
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
    for (const path of [stage, targetStage]) if (existsSync(path)) removeTree(path);
    rmSync(lock, { recursive: true });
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

/** GC requires a successful all-account open-file check, six idle hours and zero checkout references. */
export function sweepDependencySeeds(root: string, opts: { apply?: boolean; now?: number; isOpen?: (path: string) => boolean } = {}): Array<{ seed: string; action: "keep" | "remove"; reason: string }> {
  ownedDirectory(root);
  if (!existsSync(join(root, ROOT_MARKER))) throw new Error("not a dependency seed store");
  const results: Array<{ seed: string; action: "keep" | "remove"; reason: string }> = [];
  for (const key of readdirSync(root).filter(name => /^[a-f0-9]{64}$/.test(name))) {
    const seed = join(root, key), lock = join(root, `${key}.lock`);
    let reason = "";
    // The sweep names itself in its lock as a prime does, so a sweep that died no longer locks its seed for good.
    const owner = lockOwner(), ownerToken = lockOwnerToken(owner);
    try {
      try { mkdirSync(lock, { mode: 0o700 }); }
      catch (error) {
        const dead = deadLockOwner(lock);
        if (dead === undefined || !reclaimLock(lock, dead, ownerToken)) throw error;
        mkdirSync(lock, { mode: 0o700 });
      }
    } catch { results.push({ seed, action: "keep", reason: "installer or sweeper lock" }); continue; }
    try {
      writeJsonAtomic(join(lock, ownerToken), owner);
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
    finally { rmSync(lock, { recursive: true }); }
  }
  return results;
}
