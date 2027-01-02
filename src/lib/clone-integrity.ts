import { readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { systemClock } from "./clock.js";
import { acquireDrainLock, DrainLockError, type DrainLockHandle } from "./drain-lock.js";
import { escalateAsync, NEEDS_HUMAN_LABEL, type AsyncIssueGateway } from "./escalate.js";
import { parseInflightLockInfo } from "./inflight-lock.js";
import { execFileRouted } from "./spawn-helper.js";
import { BOOT_RECEIPT_DIR } from "./object-reaper.js";
import { hostWorktreeGitAsync, hostWorktreeGitEnv, pinWorktreeGit, WorktreePointerRefusedError } from "./worktree-git.js";

interface GitReading {
  code: number;
  stdout: string;
  stderr: string;
}

type RunGit = (dir: string, args: readonly string[], budgetMs: number) => Promise<GitReading>;

interface IntegrityScanOptions {
  runGit?: RunGit;
  inflightDir?: string;
  neededRefs?: readonly string[];
}

interface MissingObject {
  oid: string;
  type: string;
  name?: string;
  ref?: string;
}

interface Worktree {
  path: string;
  head: string;
  ref?: string;
}

type Inventory<T> = { entries: T[]; unread?: string };
type Group = { ref: string; objects: MissingObject[] };
type Claim = { lock: string; refs: string[]; host: string };

interface MissingStore {
  kind: "missing";
  dir: string;
  store: string;
  objects: MissingObject[];
  byRef: Group[];
  byWorktree: (Worktree & { objects: MissingObject[] })[];
  claims: Inventory<Claim>;
  unreadRefs: string[];
  reason: string;
}

type Preflight = { kind: "clean" } | MissingStore | { kind: "unreadable"; reason: string };

const FSCK = ["fsck", "--connectivity-only", "--no-dangling", "--name-objects"];
// The healthy Azure store needed more than the initial 60-second probe.
const FSCK_BUDGET_MS = 420_000;
const ATTRIBUTION_BUDGET_MS = 120_000;
const FETCH_BUDGET_MS = 120_000;
const OID = "[0-9a-f]{40}(?:[0-9a-f]{24})?";
const MISSING = new RegExp(`^(?:missing | {2,}to )\\s*(blob|tree|commit|tag|unknown) (${OID})(?: \\((.*)\\))?$`);
const UNLISTED_TIP = new RegExp(`: invalid (?:sha1 pointer|reflog entry) (${OID})$`);
const ORIGIN = "refs/remotes/origin/";

async function runGit(dir: string, args: readonly string[], budgetMs: number): Promise<GitReading> {
  try {
    const pin = pinWorktreeGit(dir);
    // Read the overrides vetted by the async leaf. The scan needs both streams,
    // and the additive fetch must bypass the ordinary retry that can change refs.
    const configBudget = Math.min(budgetMs, 10_000);
    const config = await hostWorktreeGitAsync(dir, ["config", "--list", "--show-scope", "--null", "--no-includes"], {
      timeout: configBudget, configReadTimeoutMs: configBudget,
    });
    if (pinWorktreeGit(dir).gitDir !== pin.gitDir) throw new Error(`Git directory changed while reading config for ${dir}`);
    const overrides: [string, string][] = Array.from(config.matchAll(/(?:^|\0)command\0([^\n\0]+)\n([^\0]*)/g),
      ([, key, value]) => [key, value]);
    if (!overrides.some(([key, value]) => key === "credential.helper" && value === "")) {
      throw new Error(`Git did not report the hardened credential configuration for ${dir}`);
    }
    const env = hostWorktreeGitEnv(pin, {
      LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
    }, process.env, overrides);
    const out = await execFileRouted("git", ["--no-optional-locks", ...args], {
      encoding: "utf8", timeout: budgetMs, escalateAfterMs: 2_000, maxBuffer: 16 * 1024 * 1024,
      env,
    });
    return { code: 0, ...out };
  } catch (error) {
    // A non-zero git exit is data: the caller reads code, stdout and stderr, and code -1 marks a spawn or timeout failure.
    const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
    const refused = error instanceof WorktreePointerRefusedError && error.observed === "<absent>";
    return {
      code: typeof failure.code === "number" ? failure.code : -1,
      stdout: failure.stdout ?? "",
      // When Git itself exits non-zero, only its own words count: Node's "Command failed" line names no object, and arrivedDuringScan read it as a complaint.
      stderr: failure.stderr || (refused ? `not a git repository with a readable .git entry: ${failure.message}` : typeof failure.code === "number" ? "" : failure.message),
    };
  }
}

function gitWords(reading: GitReading): string {
  return (reading.stderr.trim() || reading.stdout.trim() || `git exited ${reading.code}`).slice(-2048);
}

function missingObjects(reading: GitReading): MissingObject[] {
  const objects = new Map<string, MissingObject>();
  for (const line of `${reading.stdout}\n${reading.stderr}`.split("\n")) {
    const match = MISSING.exec(line);
    if (!match) continue;
    const [, type, oid, name] = match;
    const known = objects.get(oid);
    if (known === undefined || known.name === undefined || known.name === "" || (name && line.startsWith("missing "))) {
      const root = name?.split(/(?:[~^:]|@\{)/, 1)[0];
      const ref = root?.startsWith("refs/") ? root : undefined;
      objects.set(oid, { oid, type, name, ref });
    }
  }
  return [...objects.values()];
}

function worktreeInventory(stdout: string): Worktree[] {
  return stdout.split("\0\0").flatMap((record) => {
    const lines = record.split("\0");
    const path = lines.find((line) => line.startsWith("worktree "))?.slice(9);
    const head = lines.find((line) => line.startsWith("HEAD "))?.slice(5);
    const ref = lines.find((line) => line.startsWith("branch "))?.slice(7);
    return path && head && !lines.some((line) => line.startsWith("prunable ")) ? [{ path, head, ref }] : [];
  });
}

async function inflightInventory(dir?: string): Promise<Inventory<Claim>> {
  if (dir === undefined) return { entries: [], unread: "inflight directory not supplied" };
  const entries: Claim[] = [];
  try {
    const locks = (await readdir(dir)).filter((name) => name.endsWith(".lock")).sort();
    const unread: string[] = [];
    for (const lock of locks) {
      try {
        const claim = parseInflightLockInfo(await readFile(join(dir, lock), "utf8"));
        if (!claim) throw new Error("invalid claim");
        const branch = `run-${claim.run_id}`;
        entries.push({ lock, host: claim.host ?? "unread", refs: [`refs/heads/${branch}`, `${ORIGIN}${branch}`] });
      } catch (error) {
        // One unreadable claim is named in `unread` for the escalation; the other claims are still listed.
        unread.push(`${lock}: ${(error as Error).message}`);
      }
    }
    return { entries, unread: unread.length ? unread.join("\n") : undefined };
  } catch (error) {
    // An unreadable inflight directory is reported through `unread`, never as an empty claim list.
    return { entries, unread: (error as Error).message };
  }
}

interface Tip {
  oid: string;
  refs: string[];
  worktrees: Worktree[];
}

function objectAt(object: MissingObject, from: string, root: string, ref?: string): MissingObject {
  const suffix = object.name?.startsWith(from) ? object.name.slice(from.length) : undefined;
  const name = suffix !== undefined ? root + suffix : object.oid === from ? root : undefined;
  return { oid: object.oid, type: object.type, ref, name };
}

/**
 * True when every object a scan reported missing or unlisted is in the store now, and Git's only complaints were about those objects. The scan lists the
 * store's objects first and reads refs minutes later, so a commit another lane makes in between reads as missing (2026-12-31).
 */
async function arrivedDuringScan(git: RunGit, dir: string, scan: GitReading, objects: readonly MissingObject[]): Promise<boolean> {
  const complaints = `${scan.stdout}\n${scan.stderr}`.split("\n").filter((line) => line.trim());
  // A ref whose commit the scan did not list is "invalid" to it, with or without a `missing` line for the commit.
  const oids = new Set([...objects.map(({ oid }) => oid), ...complaints.flatMap((line) => UNLISTED_TIP.exec(line)?.[1] ?? [])]);
  if (oids.size === 0 || !complaints.every((line) => [...oids].some((oid) => line.includes(oid)))) return false;
  for (const oid of oids) {
    if ((await git(dir, ["cat-file", "-e", oid], 10_000)).code !== 0) return false;
  }
  return (await readTips(git, dir, [...oids])) === undefined;
}

/** Reads the commits at `tips` and every tree and blob they check out, never their history. Undefined when all are present, else Git's words. */
async function readTips(git: RunGit, dir: string, tips: readonly string[]): Promise<string | undefined> {
  const reading = await git(dir, ["rev-list", "--objects", "--no-walk", "--missing=print", ...tips], ATTRIBUTION_BUDGET_MS);
  if (reading.code !== 0 || reading.stderr.trim()) return gitWords(reading);
  const absent = reading.stdout.split("\n").filter((line) => line.startsWith("?"));
  return absent.length ? `missing ${absent.slice(0, 20).map((line) => line.slice(1)).join(", ")}` : undefined;
}

/** Whether this lane can check out what it needs: the seconds-long check a build makes while it holds the checkout lock (W1-T20453). */
export async function neededRefsReadable(dir: string, neededRefs: readonly string[], deps: IntegrityScanOptions = {}): Promise<boolean> {
  const git = deps.runGit ?? runGit;
  const listed = await git(dir, ["for-each-ref", "--format=%(objectname)", ...neededRefs], 10_000);
  const tips = listed.stdout.split("\n").filter(Boolean);
  return listed.code === 0 && !listed.stderr.trim() && tips.length > 0 && (await readTips(git, dir, tips)) === undefined;
}

type StoreScan = { host: string; kind: Preflight["kind"]; reason?: string };

export async function lastStoreScan(path: string): Promise<StoreScan | undefined> {
  try {
    const scan = JSON.parse(await readFile(path, "utf8")) as StoreScan;
    return scan.host === hostname() && ["clean", "missing", "unreadable"].includes(scan.kind) ? scan : undefined;
  } catch {
    // Absent or torn reads as "not scanned", which makes a scan due; it never reads as clean.
    return undefined;
  }
}

/**
 * The full scan of a store, once for each container that has not read it clean. It takes minutes, so the lane that finds it due runs it before it
 * asks for the checkout lock, and every other lane goes on (W1-T20453).
 */
export async function scanStoreWhenDue(dir: string, scanPath: string, deps: IntegrityRepairOptions): Promise<void> {
  if ((await lastStoreScan(scanPath))?.kind === "clean") return;
  let claim: DrainLockHandle;
  try {
    claim = acquireDrainLock(`${scanPath}.lock`);
  } catch (error) {
    if (error instanceof DrainLockError) return; // another lane is scanning
    throw error;
  }
  try {
    if ((await lastStoreScan(scanPath))?.kind === "clean") return;
    const startedAt = performance.now();
    let reading = await cloneIntegrityPreflight(dir, deps);
    if (reading.kind === "missing") reading = await repairMissingObjects(reading, deps);
    const reason = reading.kind === "clean" ? undefined : deps.scrub?.(reading.reason) ?? reading.reason;
    deps.log("clone_integrity.scanned", { kind: reading.kind, ms: Math.round(performance.now() - startedAt), reason });
    // A page opens only after a scan, so a store that no container has scanned before has none to list.
    const scannedBefore = await readFile(scanPath, "utf8").then(() => true, () => false);
    await writeFile(scanPath, JSON.stringify({ host: hostname(), kind: reading.kind, reason } satisfies StoreScan));
    if (reading.kind === "clean" && scannedBefore && deps.escalation) await closeStorePages(dir, deps, deps.escalation);
  } finally {
    claim.release();
  }
}

export async function cloneIntegrityPreflight(dir: string, deps: IntegrityScanOptions = {}): Promise<Preflight> {
  const git = deps.runGit ?? runGit;
  const scan = await git(dir, FSCK, FSCK_BUDGET_MS);
  const objects = missingObjects(scan);
  const clean = (scan.code === 0 && !scan.stderr.trim() && !scan.stdout.trim())
    || (scan.code >= 0 && await arrivedDuringScan(git, dir, scan, objects));
  if (clean && escalations.size === 0) return { kind: "clean" };
  if (!clean && (scan.code < 0 || objects.length === 0)) return { kind: "unreadable", reason: gitWords(scan) };

  const common = await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 10_000);
  if (common.code !== 0) return clean ? { kind: "clean" } : { kind: "unreadable", reason: gitWords(common) };
  let store: string;
  try {
    store = await realpath(common.stdout.trim());
  } catch (error) {
    // A clean scan still stands, but an unresolved store keeps its escalation latch.
    if (clean) return { kind: "clean" };
    return { kind: "unreadable", reason: `${gitWords(scan)}\n${(error as Error).message}` };
  }
  if (clean) {
    escalations.delete(store);
    return { kind: "clean" };
  }
  const [refs, registered, claims] = await Promise.all([
    git(dir, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)"], 10_000),
    git(dir, ["worktree", "list", "--porcelain", "-z"], 10_000),
    inflightInventory(deps.inflightDir),
  ]);

  const tips = new Map<string, Tip>();
  const tip = (oid: string): Tip => {
    const entry = tips.get(oid) ?? { oid, refs: [], worktrees: [] };
    tips.set(oid, entry);
    return entry;
  };
  for (const line of refs.stdout.trimEnd().split("\n")) {
    const [oid, ref, symref] = line.split(" ");
    if (ref && !symref) tip(oid).refs.push(ref);
  }
  const worktrees = worktreeInventory(registered.stdout);
  for (const tree of worktrees) tip(tree.head).worktrees.push(tree);
  const byRef: Group[] = [];
  const byWorktree = worktrees.map((tree) => ({ ...tree, objects: [] as MissingObject[] }));
  const treesByPath = new Map(byWorktree.map((tree) => [tree.path, tree]));
  const unreadRefs = new Set<string>();
  const diagnostics = [gitWords(scan)];
  const needed = deps.neededRefs ?? [];
  if (refs.code !== 0 || refs.stderr.trim()) {
    needed.forEach((ref) => unreadRefs.add(ref));
    diagnostics.push(gitWords(refs));
  }
  if (registered.code !== 0 || registered.stderr.trim()) diagnostics.push(`worktree census unread: ${gitWords(registered)}`);

  const deadline = performance.now() + ATTRIBUTION_BUDGET_MS;
  const inspect = async (batch: Tip[]): Promise<void> => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) {
      for (const { refs, worktrees } of batch) {
        refs.forEach((ref) => unreadRefs.add(ref));
        for (const tree of worktrees) unreadRefs.add(tree.ref ?? tree.path);
      }
      return;
    }
    if (batch.length > 1) {
      const reachable = await git(dir, ["rev-list", "--objects", "--missing=print", "--quiet", ...batch.map((entry) => entry.oid)], remaining);
      if (reachable.code === 0 && !reachable.stderr.trim() && !reachable.stdout.trim()) return;
      const middle = Math.floor(batch.length / 2);
      await inspect(batch.slice(0, middle));
      await inspect(batch.slice(middle));
      return;
    }
    const [entry] = batch;
    const root = entry.oid;
    const found = await git(dir, [...FSCK, "--no-reflogs", root], remaining);
    const missing = missingObjects(found);
    if (missing.length) {
      for (const ref of entry.refs) byRef.push({ ref, objects: missing.map((object) => objectAt(object, root, ref, ref)) });
      for (const tree of entry.worktrees) {
        treesByPath.get(tree.path)!.objects.push(...missing.map((object) => objectAt(object, root, tree.ref ?? "HEAD", tree.ref)));
      }
      for (const object of missing) {
        const ref = entry.refs[0];
        const named = ref === undefined ? object : objectAt(object, root, ref, ref);
        const index = objects.findIndex(({ oid }) => oid === object.oid);
        if (index < 0) objects.push(named);
        else if (!objects[index].ref && named.ref) objects[index] = named;
      }
    }
    if (found.code < 0 || found.stderr.trim() || (found.code !== 0 && !missing.length)) {
      diagnostics.push(gitWords(found));
      entry.refs.forEach((ref) => unreadRefs.add(ref));
      for (const tree of entry.worktrees) unreadRefs.add(tree.ref ?? tree.path);
    }
  };

  // Read the refs this lane needs first. Batch the remaining tips so healthy sets take a single walk.
  const rest: Tip[] = [];
  for (const entry of tips.values()) {
    if (entry.refs.some((ref) => needed.includes(ref))) await inspect([entry]);
    else rest.push(entry);
  }
  for (let index = 0; index < rest.length; index += 512) await inspect(rest.slice(index, index + 512));
  if (unreadRefs.size > 0) diagnostics.push("some ref reachability could not be read within the scan");
  return { kind: "missing", dir, store, objects, byRef, byWorktree, claims, unreadRefs: [...unreadRefs], reason: diagnostics.join("\n").slice(0, 4096) };
}

type IntegrityRepairOptions = IntegrityScanOptions & {
  log(step: string, fields: Record<string, unknown>): void;
  escalation?: { issues: () => AsyncIssueGateway; ledgerPath: string; runId: string };
  scrub?: (text: string) => string;
};

const escalations = new Map<string, Promise<void>>();

function issueEvidence(value: unknown): string {
  const text = JSON.stringify(value);
  return text.length <= 7000 ? text : `${text.slice(0, 7000)}\nSee the run ledger for the full reading.`;
}

async function mountingInstances(store: string): Promise<Inventory<string>> {
  const entries = [hostname()];
  try {
    const dir = join(store, BOOT_RECEIPT_DIR);
    for (const name of await readdir(dir)) {
      if (name === hostname()) continue;
      const receipt = await stat(join(dir, name));
      entries.push(`${name} (mount receipt updated ${receipt.mtime.toISOString()})`);
    }
    return { entries };
  } catch (error) {
    // An unreadable receipt directory is reported through `unread`; the local host is still listed.
    return { entries, unread: (error as Error).message };
  }
}

function storePageLine(store: string): string {
  return `**Git object store:** ${JSON.stringify(store)}`;
}

async function closeStorePages(dir: string, deps: IntegrityRepairOptions, gateway: NonNullable<IntegrityRepairOptions["escalation"]>): Promise<void> {
  let store: string | undefined;
  const failed = (error: unknown, issue_url?: string) => {
    const reason = error instanceof Error ? error.message : String(error);
    deps.log("clone_integrity.page_close_failed", { store, issue_url, reason: deps.scrub?.(reason) ?? reason });
  };
  try {
    const issues = gateway.issues();
    if (!issues.listOpen || !issues.closeWithComment) return;
    const common = await (deps.runGit ?? runGit)(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 10_000);
    if (common.code !== 0) throw new Error(gitWords(common));
    store = await realpath(common.stdout.trim());
    const line = storePageLine(store);
    const pages = (await issues.listOpen(NEEDS_HUMAN_LABEL)).filter(({ body }) => body?.split(/\r?\n/).includes(line));
    const comment = `${line}\n\nThis store scanned clean at ${systemClock.iso()}. Closing the missing Git objects page.`;
    for (const page of pages) {
      try {
        await issues.closeWithComment(page.url, comment);
        deps.log("clone_integrity.page_closed", { store, issue_url: page.url });
      } catch (error) {
        // Keep closing the other pages; the clean scan was already saved.
        failed(error, page.url);
      }
    }
  } catch (error) {
    // Gateway and store identity failures cannot invalidate a completed clean scan.
    failed(error);
  }
}

async function escalateMissing(result: MissingStore, deps: IntegrityRepairOptions, gateway: NonNullable<IntegrityRepairOptions["escalation"]>): Promise<void> {
  const existing = escalations.get(result.store);
  if (existing) return existing;
  const escalate = async () => {
    const operatorIssues = gateway.issues();
    const storeKey = storePageLine(result.store);
    const listForStore = operatorIssues.listOpen && (async (label: string) =>
      (await operatorIssues.listOpen!(label)).filter(({ body }) => body?.split(/\r?\n/).includes(storeKey)));
    // The gateway's usual dedup can key on a PR link quoted in Git's diagnostics. Use the store identity across runs.
    if ((await listForStore?.(NEEDS_HUMAN_LABEL))?.length) return;
    const instances = await mountingInstances(result.store);
    const reason = deps.scrub?.(result.reason) ?? result.reason;
    const options = [{ label: "Inspect the affected store", detail: "Confirm the owners before any operator-led recovery or replacement." }];
    const issues: AsyncIssueGateway = {
      ...operatorIssues,
      listOpen: listForStore,
      async create(title, body, labels) {
        const url = await operatorIssues.create(title, body, labels);
        if (url) deps.log("clone_integrity.escalate", {
          store: result.store, issue_url: url, reason, instances, worktrees: result.byWorktree, claims: result.claims,
        });
        return url;
      },
    };
    const url = await escalateAsync({
      class: "BLOCKED", taskId: "W1-T12119", runId: gateway.runId,
      summary: `Missing Git objects in ${result.store}`,
      detail: [storeKey, reason, `Missing objects: ${issueEvidence(result.objects)}`, `Affected refs: ${issueEvidence(result.byRef)}`,
        `Unread refs: ${issueEvidence(result.unreadRefs)}`, `Registered live worktrees: ${issueEvidence(result.byWorktree)}`,
        `Inflight claims (including unverified holders): ${issueEvidence(result.claims)}`,
        `Mounting instance receipts: ${issueEvidence(instances)}`].join("\n\n"),
      options, recommendation: options[0].label,
    }, { ...gateway, issues });
    if (!url) throw new Error("operator issue was not opened or found");
  };
  const pending = escalate().catch((error: unknown) => {
    escalations.delete(result.store);
    const message = (error as Error).message;
    deps.log("clone_integrity.escalate", { store: result.store, reason: deps.scrub?.(message) ?? message, outcome: "issue_unavailable" });
  });
  escalations.set(result.store, pending);
  return pending;
}

export async function repairMissingObjects(result: MissingStore, deps: IntegrityRepairOptions): Promise<Preflight> {
  const protectedRefs = new Set([
    ...result.claims.entries.flatMap(({ refs }) => refs),
    ...result.byWorktree.map(({ ref }) => ref),
  ]);
  const refs = result.byRef.map(({ ref }) => ref)
    .filter((ref) => ref.startsWith(ORIGIN) && ref !== `${ORIGIN}HEAD` && !protectedRefs.has(ref));
  let after: Preflight = result;
  let fetchReason: string | undefined;
  if (refs.length) {
    // Source-only refspecs with an empty refmap receive objects without moving any ref.
    const fetch = await (deps.runGit ?? runGit)(result.dir, [
      "-c", "maintenance.auto=false", "-c", "gc.auto=0", "fetch",
      "--no-prune", "--no-prune-tags", "--no-tags", "--no-auto-maintenance", "--no-write-fetch-head", "--no-recurse-submodules",
      "--refmap=", "--refetch", "origin", ...refs.map((ref) => `refs/heads/${ref.slice(ORIGIN.length)}`),
    ], FETCH_BUDGET_MS);
    if (fetch.code !== 0) fetchReason = deps.scrub?.(gitWords(fetch)) ?? gitWords(fetch);
    after = await cloneIntegrityPreflight(result.dir, deps);
  }
  deps.log("clone_integrity.repaired", {
    store: result.store, before: result.objects.length, after: after.kind === "missing" ? after.objects.length : after.kind === "clean" ? 0 : null,
    refs, missing: result.objects, affected_refs: result.byRef, worktrees: result.byWorktree,
    remaining: after.kind === "missing" ? after.objects : after.kind === "clean" ? [] : null,
    remaining_refs: after.kind === "missing" ? after.byRef : [],
    unread_refs: after.kind === "missing" ? after.unreadRefs : [],
    reason: fetchReason ?? (refs.length ? after.kind : "no eligible affected origin ref"),
  });
  if (after.kind === "missing" && deps.escalation) await escalateMissing(after, deps, deps.escalation);
  return after;
}
