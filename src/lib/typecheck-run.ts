/**
 * `npm run typecheck` — the full `tsc -p tsconfig.json --noEmit`, run the way the fleet's own checks run it: incremental
 * against this checkout's per-worktree buildinfo (seeded from the canonical checkout's, src/lib/typecheck-buildinfo.ts),
 * and admitted by its peak: a cold check through a host test slot (W1-T7392), a warm one by memory headroom alone at
 * the warm peak learned from the ledger (W1-T14145).
 *
 * WHY. Worker agents call `npm run typecheck` directly. As plain tsc that path stayed cold, full and unslotted after
 * #10374 and #10487 fixed the harness's own calls: two such checks in run-W1-T7615/W1-T7616 worktrees held 2.4 and
 * 2.2 GB RSS for 18+ minutes while the host sat at load 30, memory PSI full 80% (OBSERVED 2026-10-10 08:12Z).
 *
 * A SANDBOXED WORKER CANNOT WRITE ITS GIT DIR. Codex's sandbox mounts everything but the worktree and /tmp read-only,
 * and a linked worktree's git dir lives in the canonical checkout, so tsc would fail TS5033 writing the buildinfo there
 * (a false red). Then the buildinfo lives in the worktree itself, as {@link WORKTREE_BUILDINFO_NAME} (ignored by the
 * repo's `*.tsbuildinfo` rule, so no diff can carry it), seeded from the git dir's or the canonical checkout's. Not
 * TMPDIR: a predictable name in a shared temp dir is CodeQL's js/insecure-temporary-file. With nowhere writable at all,
 * the plain check runs.
 *
 * ONE CHECK PER WORKTREE AT A TIME (W1-T15169). A second check of the same tree waits for the first, on an exclusive
 * lock beside the buildinfo ({@link acquireInflightLock}), then runs warm against what the first wrote. A holder whose
 * pid is gone or reused is stale and taken over, so a dead first run cannot wedge it. Other trees never wait on it.
 * OBSERVED 2026-11-27 16:24Z: two tsc runs on one fix-round worktree (4.0 and 2.5 GB) ran 25+ minutes side by side on
 * one buildinfo, each admitted on memory headroom alone, while the container sat over its memory.high.
 *
 * SAME RESULT AS PLAIN TSC. The diagnostics and the exit code are tsc's own; a buildinfo only changes what is rebuilt,
 * and tsc discards any cached entry whose hash, options or version differ. Extra argv is passed through to tsc.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { compilerBudget, compilerEnvironment, compilerReservationBytes } from "./compiler-budget.js";
import { systemClock, type Clock } from "./clock.js";
import { acquireInflightLock, InflightLockError, type InflightLockHandle, type InflightLockInfo } from "./inflight-lock.js";
import { appendProducerLedger } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { discoverLiveLedgerRoot } from "./live-write-guard.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import {
  acquireTestSlot, admitStaticWork, probeRecordedPidNamespace, readBootId, readMemoryHeadroom, readPidNamespace, sleepSync,
  testSlotExecutionAllowed, testSlotProcessFacts, type ReservedTreeProbeHost, type StaticAdmission, type TestSlotLease, type TestSlotOptions,
} from "./test-slot.js";
import {
  canonicalBuildInfo,
  globalPackageFiles,
  hasUsableTypecheckBuildInfo,
  installedTypescriptVersion,
  keepTypecheckWarmPeak,
  learnedTypecheckWarmPeakBytes,
  lowMemoryTypecheckArgs,
  measuredTypecheckInvocation,
  measuredTypecheckResult,
  partBuildInfo,
  recordTypecheckPeak,
  seedBuildInfo,
  seedFromCanonical,
  startFromShared,
  typecheckArgs,
  typecheckEnv,
  typecheckPeakBytes,
  watchTypecheckReuse,
  worktreeBuildInfoPath,
  WORKTREE_LOCK_BEAT_MS,
  WORKTREE_LOCK_MISSED_BEATS,
  type SeedOutcome,
  type TypecheckObservation,
  type TypecheckPeakRow,
} from "./typecheck-buildinfo.js";
import { combinedObservation, newDiagnostics, planTypecheckParts, type TypecheckPart } from "./typecheck-parts.js";

/** The slot label an `npm run typecheck` holds while tsc runs. */
export const NPM_TYPECHECK_SLOT_LABEL = "typecheck:npm";

/** Room for one part's diagnostics; Node's default of 1 MiB would kill a tsc that reports many. */
const TYPECHECK_OUTPUT_BYTES = 256 * 1024 ** 2;

/** The buildinfo's name in the worktree root when the git dir is not writable. */
export const WORKTREE_BUILDINFO_NAME = ".rmd-typecheck.tsbuildinfo";

/** Runs tsc with stdio inherited in `env`; returns its exit status (null when it was killed or never started). */
export type TypecheckRunSpawn = (
  file: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, heartbeat?: string,
) => { status: number | null; error?: Error; observation?: TypecheckObservation; stdout?: string };

export interface TypecheckRunOptions {
  spawn?: TypecheckRunSpawn;
  canWrite?: (dir: string) => boolean;
  acquireSlot?: (label: string) => TestSlotLease;
  /** Options for the default slot acquisition; a check names its peak, {@link typecheckPeakBytes}, unless these do. */
  testSlot?: TestSlotOptions;
  log?: (line: string) => void;
  /** The root-file bytes of one part; default {@link TYPECHECK_PART_BYTES}. */
  partBytes?: number;
  /** Seams for the per-worktree lock (W1-T15169); the defaults probe the real pid table and sleep for real. */
  worktreeLock?: WorktreeLockOptions;
}

export interface WorktreeLockOptions {
  pollMs?: number;
  sleep?: (ms: number) => void;
  isPidAlive?: (pid: number) => boolean;
  getProcessStartTime?: (pid: number) => number | null;
  /** This process's pid namespace and kernel boot id; default `/proc/self/ns/pid` and the boot id, undefined off Linux. */
  pidNamespace?: () => string | undefined;
  bootId?: () => string | undefined;
  /** The /proc readers {@link probeRecordedPidNamespace} uses to judge a holder in another pid namespace. */
  namespaceProbe?: ReservedTreeProbeHost;
  /** The clock a waiter ages the holder's last beat by, and the lock file's mtime reader (W1-T15169 heartbeat). */
  clock?: Clock;
  mtimeOf?: (path: string) => number | undefined;
}

/** How often a check waiting on its worktree's lock looks again. The wait blocks, as its slot admission's does: runTypecheck
 *  runs only in `npm run typecheck`'s own process (scripts/typecheck.mjs), never on the daemon loop or a serve route. */
const WORKTREE_LOCK_POLL_MS = 1_000;

const recorded = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;

/**
 * Is the lock's holder gone? A holder refreshes the lock's mtime every {@link WORKTREE_LOCK_BEAT_MS} (its tsc observer,
 * and runTypecheck itself while it waits for admission), so one silent past {@link WORKTREE_LOCK_MISSED_BEATS} beats is
 * gone in ANY pid namespace: a SIGKILLed sandbox stops beating and is taken over within seconds. Two proofs end it
 * sooner. In this pid namespace (or off Linux, with no namespace on record) a dead or reused pid. In ANOTHER one its pid
 * names nothing here (OBSERVED 2026-11-27: each Codex sandbox command runs in its own pid namespace, so a pid probe read
 * the first check as dead), so only an earlier kernel boot, or W1-T12504's namespace probe saying ended, ends it early.
 */
function worktreeHolderStale(held: InflightLockInfo, byPid: () => boolean, lockPath: string, opts: WorktreeLockOptions): boolean {
  const fields = held as InflightLockInfo & Record<string, unknown>;
  const pidNs = recorded(fields.pidNs);
  const mine = (opts.pidNamespace ?? readPidNamespace)();
  if (pidNs === undefined || mine === undefined || pidNs === mine) {
    if (byPid()) return true;
  } else {
    const bootId = recorded(fields.bootId);
    const myBoot = (opts.bootId ?? readBootId)();
    if (bootId !== undefined && myBoot !== undefined && bootId !== myBoot) return true;
    const evidence = probeRecordedPidNamespace({
      pid: held.pid, host: held.host, startedAt: held.startedAt, heartbeatAt: held.startedAt, label: NPM_TYPECHECK_SLOT_LABEL,
      pidNs, bootId, processStart: recorded(fields.processStart),
    }, { bootId: myBoot, ...opts.namespaceProbe });
    if (evidence.state === "ended") return true;
  }
  const beatAt = (opts.mtimeOf ?? lockMtime)(lockPath);
  // A lock gone since it was read has no beat to age: the acquire loop retries the create on whatever is there now.
  return beatAt !== undefined && (opts.clock ?? systemClock).now() - beatAt > WORKTREE_LOCK_BEAT_MS * WORKTREE_LOCK_MISSED_BEATS;
}

const lockMtime = (path: string): number | undefined => statSync(path, { throwIfNoEntry: false })?.mtimeMs;

/** Refresh the lock's mtime: the beat a waiter in any pid namespace ages. */
function beatLock(path: string, clock: Clock): void {
  const now = clock.date();
  try {
    utimesSync(path, now, now);
  } catch (error) {
    // Released or taken over already: there is no lock of ours left to keep alive. The holder still runs to its end.
    process.stderr.write(JSON.stringify({ step: "typecheck.worktree_beat_failed", path, error: String(error) }) + "\n");
  }
}

/** A sleep that beats the lock at least once per {@link WORKTREE_LOCK_BEAT_MS}, for a holder waiting on admission. */
function beatingSleep(beat: () => void, sleep: (ms: number) => void): (ms: number) => void {
  return (ms) => {
    for (let left = ms; ; left -= WORKTREE_LOCK_BEAT_MS) {
      beat();
      sleep(Math.min(left, WORKTREE_LOCK_BEAT_MS));
      if (left <= WORKTREE_LOCK_BEAT_MS) return;
    }
  };
}

/**
 * Hold the lock beside `buildInfo` (`<buildInfo>.lock`), waiting while a live check of the same tree holds it. A stale
 * holder is reclaimed by {@link acquireInflightLock}. A wait ends in one typecheck.waited_for_worktree line.
 */
function holdWorktreeTypecheck(buildInfo: string, opts: WorktreeLockOptions = {}, log: (line: string) => void): InflightLockHandle {
  const clock = opts.clock ?? systemClock;
  const started = clock.now();
  // Recorded so a check in another pid namespace can judge this one without probing a pid it cannot see.
  const identity = { pidNs: (opts.pidNamespace ?? readPidNamespace)(), bootId: (opts.bootId ?? readBootId)(),
    processStart: testSlotProcessFacts(process.pid)?.start };
  let holder: InflightLockInfo | undefined;
  for (;;) {
    try {
      const handle = acquireInflightLock(dirname(buildInfo), basename(buildInfo), {
        run_id: NPM_TYPECHECK_SLOT_LABEL, isPidAlive: opts.isPidAlive, getProcessStartTime: opts.getProcessStartTime,
        extra: identity, isStale: (held, byPid) => worktreeHolderStale(held, byPid, `${buildInfo}.lock`, opts),
      });
      if (holder !== undefined) {
        log(JSON.stringify({ step: "typecheck.waited_for_worktree", holderPid: holder.pid, waitedMs: clock.now() - started,
          beatMs: WORKTREE_LOCK_BEAT_MS, missedBeats: WORKTREE_LOCK_MISSED_BEATS }));
      }
      return handle;
    } catch (error) {
      if (!(error instanceof InflightLockError)) throw error;
      holder = error.holder;
      (opts.sleep ?? sleepSync)(opts.pollMs ?? WORKTREE_LOCK_POLL_MS);
    }
  }
}

const inheritSpawn: TypecheckRunSpawn = (file, args, cwd, env, heartbeat) => {
  const command = measuredTypecheckInvocation(file, args, { cwd, env, encoding: "utf8" }, true, heartbeat);
  return measuredTypecheckResult(spawnSync(command.file, command.args, command.options));
};

/** For a check in parts: its diagnostics come back as text, so one that several parts report is printed once. */
const captureSpawn: TypecheckRunSpawn = (file, args, cwd, env, heartbeat) => {
  const command = measuredTypecheckInvocation(file, args, { cwd, env, encoding: "utf8", maxBuffer: TYPECHECK_OUTPUT_BYTES }, false, heartbeat);
  const result = measuredTypecheckResult(spawnSync(command.file, command.args, command.options));
  if (result.stderr) process.stderr.write(result.stderr);
  return result;
};

/** The ledger a check of the tree at `root` writes its typecheck.peak row to, and reads its learned warm peak from. */
function typecheckLedgerPath(root: string): string {
  const parent = dirname(resolve(root));
  // Fleet worktrees are rooted under config.root/worktrees, including when a worker has a redirected HOME.
  const managed = !process.env.NODE_TEST_CONTEXT && basename(parent) === "worktrees" && existsSync(join(dirname(parent), "state"));
  const ledgerRoot = process.env.NODE_TEST_CONTEXT
    ? canonicalBuildInfo(root)?.root ?? root : managed ? dirname(parent) : discoverLiveLedgerRoot();
  return ledgerPathFor({ root: ledgerRoot });
}

export function typecheckPeakWriter(root: string): (row: TypecheckPeakRow) => void {
  return row => {
    const ledgerPath = typecheckLedgerPath(root);
    appendProducerLedger(ledgerPath, "CLI", { run_id: "unattributed", ...row });
    keepTypecheckWarmPeak(ledgerPath, row);
  };
}

/** The peak a check names to its admission: the cold one, or the warm peak learned from the ledger (W1-T14145). */
export function typecheckAdmissionPeak(root: string, warm: boolean): number {
  if (!warm) return typecheckPeakBytes(false);
  try {
    return learnedTypecheckWarmPeakBytes(typecheckLedgerPath(root));
  } catch (error) {
    // An unreadable live-ledger config names no ledger: the warm check fails closed, at the cold peak.
    process.stderr.write(`typecheck: the warm peak could not be learned (${String(error)}); admitting at the cold peak\n`);
    return typecheckPeakBytes(false);
  }
}

/** A warm check's headroom admission (W1-T14145), as the lease `runTypecheck` holds. */
function staticLease(admission: StaticAdmission): TestSlotLease {
  return {
    outcome: admission.outcome === "wait_bound_exceeded" ? "wait_bound_exceeded" : "acquired", executionAllowed: admission.executionAllowed,
    concurrency: 1, waitedMs: admission.waitedMs, waitedOn: admission.waitedOn, note: admission.note, refresh: () => {}, release: () => admission.release(),
  };
}

/** Can this process create a file in `dir`? Probed by writing one: a sandbox's read-only bind still passes access(2). */
export function dirIsWritable(dir: string): boolean {
  const probe = join(dir, `.rmd-write-probe-${process.pid}`);
  try {
    writeFileSync(probe, "");
    unlinkSync(probe);
    return true;
  } catch {
    // Read-only mount, sandbox deny or a missing dir: tsc could not write a buildinfo here either.
    return false;
  }
}

/** One tsc run of a check: the whole program, or one part of it (W1-T17963). */
export interface TypecheckPass {
  args: string[];
  buildInfo?: string;
  /** Run just before the pass's compiler, after the passes before it: lets a test part start from the shared one's result. */
  start: () => void;
}

export interface PreparedTypecheckPasses {
  passes: TypecheckPass[];
  seed: SeedOutcome;
  where: PreparedTypecheck["where"];
  /** Is there a usable buildinfo for every pass? */
  warm: boolean;
  /** Removes the parts' own configs once the check is over, unless they live in the git dir. */
  release: () => void;
}

export interface PreparedTypecheck {
  args: string[];
  buildInfo?: string;
  seed: SeedOutcome;
  where: "git-dir" | "worktree" | "plain";
}

type BuildInfoSite = { where: "git-dir" | "worktree"; buildInfo: string } | { where: "plain"; buildInfo?: undefined };

/** Where `root`'s buildinfo lives, before any seeding: its git dir when writable, else the worktree root, else none. */
function buildInfoSite(root: string, canWrite: (dir: string) => boolean): BuildInfoSite {
  const own = worktreeBuildInfoPath(root);
  if (own !== undefined && canWrite(dirname(own))) return { where: "git-dir", buildInfo: own };
  return canWrite(root) ? { where: "worktree", buildInfo: join(root, WORKTREE_BUILDINFO_NAME) } : { where: "plain" };
}

/** The argv for `root`'s check: its git dir's buildinfo when writable, else one in the worktree root, else plain. */
export function prepareTypecheckRun(root: string, canWrite: (dir: string) => boolean = dirIsWritable): PreparedTypecheck {
  return prepareAtSite(root, buildInfoSite(root, canWrite));
}

function prepareAtSite(root: string, site: BuildInfoSite, part?: TypecheckPart): PreparedTypecheck {
  if (site.where === "plain") return { args: typecheckArgs(undefined), seed: "no-seed", where: "plain" };
  const buildInfo = partBuildInfo(site.buildInfo, part), args = typecheckArgs(buildInfo, part?.config);
  if (site.where === "git-dir") return { args, buildInfo, seed: seedFromCanonical(root, buildInfo, part), where: "git-dir" };
  const ownPath = worktreeBuildInfoPath(root), own = ownPath && partBuildInfo(ownPath, part), canonical = canonicalBuildInfo(root);
  const from = own !== undefined && existsSync(own) ? { root, buildInfo: own }
    : canonical && { root: canonical.root, buildInfo: partBuildInfo(canonical.buildInfo, part) };
  const seed = from === undefined ? (existsSync(buildInfo) ? "kept" : "no-seed")
    : seedBuildInfo(from, { root, buildInfo }, installedTypescriptVersion(root));
  return { args, buildInfo, seed, where: "worktree" };
}

/** The runs of `root`'s check: one for each part (lib/typecheck-parts.ts), or one for the whole program when the tree
 *  fits a part, cannot be split, or has nowhere to keep a buildinfo. Every pass is seeded and every one must run. */
export function prepareTypecheckPasses(
  root: string, canWrite: (dir: string) => boolean = dirIsWritable, partBytes?: number,
): PreparedTypecheckPasses {
  return passesAtSite(root, buildInfoSite(root, canWrite), partBytes);
}

/** The tree's own last check names its global files, also when it names none. The canonical checkout's does so only for a
 *  tree that was not checked yet, or a package that this tree's tests dropped would stay while canonical uses it. */
function knownGlobals(root: string, site: BuildInfoSite, version: string | undefined): string[] {
  return globalPackageFiles(site.buildInfo, version, root) ?? globalPackageFiles(canonicalBuildInfo(root)?.buildInfo, version, root) ?? [];
}

function passesAtSite(root: string, site: BuildInfoSite, partBytes?: number): PreparedTypecheckPasses {
  const tsc = join(root, "node_modules", ".bin", "tsc"), version = installedTypescriptVersion(root);
  // Beside the buildinfo in the git dir, where nothing can commit them. A worktree root is no such place.
  const scratch = site.where === "worktree" && existsSync(tsc) ? mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}typecheck-parts-`)) : undefined;
  const dir = site.where === "git-dir" && existsSync(tsc) ? dirname(site.buildInfo) : scratch;
  const release = (): void => { if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true }); };
  // Each step below answers a failure with a value, never a throw, so `release` always reaches the caller.
  const parts = dir === undefined ? undefined
    : planTypecheckParts(root, { file: tsc, args: [] }, "tsconfig.json", dir, { ...process.env, RMD_TSC_ENTRY: "1" }, partBytes, knownGlobals(root, site, version));
  const prepared = (parts ?? [undefined]).map((part) => prepareAtSite(root, site, part));
  const shared = parts?.[0]?.shared ? prepared[0]!.buildInfo : undefined;
  return {
    passes: prepared.map(({ args, buildInfo }, i) => ({ args, buildInfo, start: () => {
      if (i > 0 && shared !== undefined && buildInfo !== undefined) startFromShared(root, shared, buildInfo, version);
    } })), where: site.where,
    seed: (prepared.find(({ seed }) => seed !== "kept" && seed !== "seeded") ?? prepared[0]!).seed,
    warm: prepared.every(({ buildInfo }) => hasUsableTypecheckBuildInfo(buildInfo, version)), release,
  };
}

/** Run the incremental full typecheck of the checkout at `root`, warm or cold, inside an admission sized by its peak. */
export function runTypecheck(root: string, extraArgs: readonly string[] = [], opts: TypecheckRunOptions = {}): number {
  const site = buildInfoSite(root, opts.canWrite ?? dirIsWritable);
  const log = opts.log ?? ((line: string) => process.stderr.write(line + "\n"));
  // W1-T15169: taken before seeding, the warm/cold read and the admission, so a second check reads the first's buildinfo.
  const worktree = site.buildInfo === undefined ? undefined : holdWorktreeTypecheck(site.buildInfo, opts.worktreeLock, log);
  let prepared: PreparedTypecheckPasses | undefined;
  try {
    const held = worktree === undefined ? undefined : { path: worktree.path, beat: () => beatLock(worktree.path, opts.worktreeLock?.clock ?? systemClock) };
    held?.beat();
    prepared = passesAtSite(root, site, opts.partBytes);
    return runHeldTypecheck(root, prepared, extraArgs, opts, log, held);
  } finally {
    prepared?.release();
    worktree?.release();
  }
}

function runHeldTypecheck(
  root: string, prepared: PreparedTypecheckPasses, extraArgs: readonly string[], opts: TypecheckRunOptions, log: (line: string) => void,
  held: { path: string; beat: () => void } | undefined,
): number {
  const cold = !prepared.warm, inParts = prepared.passes.length > 1;
  const peak = typecheckAdmissionPeak(root, !cold);
  const parentRss = process.memoryUsage().rss;
  const scratchBytes = inParts ? TYPECHECK_OUTPUT_BYTES : 1024 ** 2;
  const reservation = prepared.where === "plain" ? peak : compilerReservationBytes(peak, parentRss, scratchBytes);
  held?.beat();
  // W1-T15169: a holder waiting for its admission keeps beating, so no waiter reads it as gone.
  const testSlot = held === undefined ? opts.testSlot : { ...opts.testSlot, sleep: beatingSleep(held.beat, opts.testSlot?.sleep ?? sleepSync) };
  let slot: TestSlotLease | undefined;
  try {
    // W1-T14145: a cold check takes a slot; a warm one waits on memory headroom alone, never on a slot count.
    slot = opts.acquireSlot ? opts.acquireSlot(NPM_TYPECHECK_SLOT_LABEL)
      : cold ? acquireTestSlot(NPM_TYPECHECK_SLOT_LABEL, { memoryBytes: reservation, ...testSlot })
      : staticLease(admitStaticWork(NPM_TYPECHECK_SLOT_LABEL, { memoryBytes: reservation, ...testSlot }));
    if (!testSlotExecutionAllowed(slot)) {
      log(JSON.stringify({ step: "typecheck.not_run", note: slot.note }));
      return 75;
    }
    const budget = prepared.where === "plain" ? undefined : compilerBudget(testSlot?.memoryBytes ?? reservation, parentRss, scratchBytes);
    if (prepared.where !== "plain" && budget === undefined) {
      log("typecheck: reservation cannot hold parent, scratch and compiler; check not run");
      return 75;
    }
    log(JSON.stringify({ budget, step: cold ? "typecheck.cold" : "typecheck.warm", where: prepared.where, seed: prepared.seed, slot: slot.outcome, note: slot.note,
      ...(inParts ? { parts: prepared.passes.length } : {}) }));
    // Read after any wait for a slot: a tight container runs tsc with fewer checkers, same diagnostics.
    const headroom = (testSlot?.memoryHeadroom ?? readMemoryHeadroom)();
    const tight = lowMemoryTypecheckArgs(headroom, peak);
    if (tight.length > 0) log(JSON.stringify({ step: "typecheck.low_memory", headroomMiB: Math.round(headroom! / 1024 ** 2), args: tight }));
    const observations: Array<TypecheckObservation | undefined> = [], seen = new Set<string>();
    let status = 0;
    try {
      for (const pass of prepared.passes) {
        held?.beat();
        // Watched from the pass's own last result, so the row counts what changed since then.
        const at = observations.push(undefined) - 1, reuse = watchTypecheckReuse(pass.buildInfo);
        pass.start();
        const res = (opts.spawn ?? (inParts ? captureSpawn : inheritSpawn))(
          join(root, "node_modules", ".bin", "tsc"), [...pass.args, ...tight, ...extraArgs], root, budget === undefined ? typecheckEnv(process.env) : compilerEnvironment(process.env, budget), held?.path,
        );
        observations[at] = { ...res.observation, reuse: reuse() };
        if (res.stdout) process.stdout.write(newDiagnostics(seen, res.stdout));
        if (res.error) {
          log(`typecheck: could not run tsc: ${res.error.message}`);
          return 127;
        }
        // A part that was killed has no verdict, so neither has the check.
        if (res.status === null) return 1;
        status = Math.max(status, res.status);
      }
      return status;
    } finally {
      recordTypecheckPeak(typecheckPeakWriter(root), "npm", !cold, inParts ? combinedObservation(observations) : observations[0], "",
        slot.waitedMs, prepared.passes.length, slot.waitedOn);
    }
  } finally {
    slot?.release();
  }
}
