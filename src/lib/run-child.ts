// src/lib/run-child.ts — W1-T9082. Decision record: docs/adr/0007-build-runs-outlive-the-daemon.md (A.8, A.9, C).
//
// The daemon's side of the run-child SHADOW. Under `sweep.runChild.mode: shadow` each dispatched run also starts one PROBE child
// beside the in-process run. The probe runs `src/run-child-main.ts --probe` from the newest current ENGINE TREE, under a
// reservation of the class `run-child-probe`, reads the plan snapshot the daemon admitted the task against, round-trips the
// run-child contract, and the daemon ledgers `run_child.shadow`: what the child cost (load time, tree peak), which entry kind
// it ran as and why. Nothing here touches the run. A probe that fails ledgers why, and `startRunChildProbe` never rejects.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmdirSync, rmSync, statSync, truncateSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { setPriority as osSetPriority } from "node:os";
import { Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { childEntrySpawnedRow, CHILD_ENTRY_SPAWNED_STEP, engineChildEntryArgv, type EngineChildLaunch } from "./child-entry-argv.js";
import { systemClock } from "./clock.js";
import { childHeapPolicyArgs } from "./daemon-memory-policy.js";
import { type EnginePinOptions, type EngineRef, type EngineRefreshLag, listEngines, newestCurrentEngine, type NewestEngineOptions, pinEngineForRun, refreshEngineFromCodeTree } from "./engine-tree.js";
import { childEntryStoreRoot } from "./child-entry-store.js";
import { defaultInstance, flowWorkerLaunchHold, type FlowWorkerLaunchCheck, type HostMemoryLedgerOptions } from "./host-memory-ledger.js";
import {
  createTreePeakSampler, daemonOwnedProcess, openLearnedReservation, type LearnedReservation, type PeakStoreOptions, type TreePeakSampler,
} from "./host-memory-learning.js";
import { writeAtomic } from "./fs-race-safe.js";
import { readLedgerUnionRawLinesSync, realLedgerFs } from "./ledger-union.js";
import { loadRunChildMode, runChildEffectiveMode, type RunChildMode } from "./policy.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { pauseDetail, stopDetail } from "./fleet-control.js";
import {
  bootRunChildModeTracker, classifyRunChildLoss, createRunChildModeTracker, decideRunChildMode, emptyRunChildModeEvidence, readRunChildModeUnion,
  readRunChildPolicy, runChildModeFor, runChildModeWindow, RUN_CHILD_ADOPTION_PASS_STEP, type RunChildModeEvidence, type RunChildModeTracker,
} from "./run-child-mode.js";
import {
  RUN_CHILD_SCHEMA, RUN_CHILD_STATUS_FILE, classifyRunDir, fromRunChildFailure, isTerminalState, moduleLoadLoss, childIdentity, readSpec, readStatus, realRunChildProbe, runDir, writeSpec, writeStatus,
  type RunChildEntryKind, type RunChildFailureClass, type RunChildProbe, type RunChildSpec, type RunChildSpecOptions, type RunChildStatus,
  type RunDirClassification,
} from "./run-child-contract.js";
import { rankTestSlotChildForOutOfMemory, type OutOfMemoryChildKind, type OutOfMemoryPriorityPorts } from "./test-slot.js";
import { waitingStarts } from "./host-memory-admission.js";
import { copySelectedRegistryIntent, qualifySelectedRegistryIntent } from "./selected-registry-consumers.js";
import { adoptRunChildReservation, reserveRunChild, runChildReservationAdoptable } from "./run-child-reservation.js";
import { PROBE_VERDICTS_FD, PROCESS_PROBE_VERDICTS, serveProbeVerdicts, type ProbeVerdictCache } from "./probe-verdicts.js";
import type { RunResult } from "./run-result.js";
import { isWorkerProviderId, type WorkerProviderId } from "./config.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { isNetworkRemoteUrl } from "./live-write-guard.js";
import { INSTALLATION_SHARE_DIVISOR_ENV, runChildInstallationEnv } from "./installation-budget-start.js";
import { killProcessGroup } from "./worker-containment.js";
import { execFileRouted } from "./spawn-helper.js";
import { keptOpsCatalogBlobsForChildUncapped, OPS_CATALOG_MAX_OFFER_BYTES } from "./ops-catalog-source.js";
import type { ReviewerCodeFreshness } from "./self-sync.js";
import { withRunChildAllocator } from "./run-child-allocator.js";
import { workerSpawnRetiredBy } from "./worker.js";
import { reviewLanePr } from "./review.js";
import { withoutTestRunnerGuard } from "./node-test-environment.js";
import { resolveOwnerRepoAtAsync } from "./owner-repo.js";

export const RUN_CHILD_SHADOW_STEP = "run_child.shadow";
export const RUN_CHILD_SHADOW_SKIPPED_STEP = "run_child.shadow_skipped";
export const PLAN_SNAPSHOTS_DIR = "plan-snapshots";
/** The entry the probe runs: `CHILD_ENTRIES` name and source (scripts/build-child-entries.mjs). */
export const RUN_CHILD_ENTRY = { name: "run-child", source: "src/run-child-main.ts" } as const;
/** PRIMARY CONTROL: the selected entry must return this protocol token and kind before detached work is admitted. */
export const DETACHED_WORK_CAPABILITY = "detached-work-v1";

async function requireDetachedWorkEntry(launch: EngineChildLaunch, kind: DetachedWorkKind): Promise<void> {
  // No --run-dir: an older entry must never mistake this capability query for permission to run a build.
  const { stdout } = await execFileRouted(process.execPath, [...launch.argv, "--detached-work-capability", kind], {
    cwd: launch.cwd, encoding: "utf8", timeout: PROBE_TIMEOUT_MS, maxBuffer: STDERR_TAIL_BYTES,
  }).catch((error: unknown) => {
    throw new Error(`detached-work capability unavailable: ${reasonOf(error)}`);
  });
  if (stdout.trim() !== `${DETACHED_WORK_CAPABILITY}:${kind}`) throw new Error(`detached-work capability mismatch for ${kind}`);
}

/** W1-T18279: an engine whose source carries this token reads a review spec's `recheck`. An older one would drop it and run a full review. */
export const PROOF_RECHECK_ENGINE_TOKEN = "detached-proof-recheck-v1";
function requireProofRecheckEngine(engineRoot: string): void {
  if (!readFileSync(join(engineRoot, "src/lib/run-child.ts"), "utf8").includes(PROOF_RECHECK_ENGINE_TOKEN)) {
    throw new Error("the engine predates proof re-checks in a run child");
  }
}
/** BACKSTOP on how long a probe may run before it is killed: the load is seconds, so only a wedged child reaches this. */
export const PROBE_TIMEOUT_MS = 180_000;
/** BACKSTOP on how long a probe waits for the run it shadows to read its plan: a run refused before that never will. */
export const PROBE_PLAN_WAIT_MS = 60_000;
/** How often the probe's tree is sampled while it runs. A probe lives seconds and the sampler's own cadence is 15 s. */
export const PROBE_SAMPLE_MS = 250;
/** Terminal probe run directories kept for inspection; older ones are removed. */
export const PROBE_RUN_DIRS_KEPT = 16;
/** BACKSTOP on the stderr tail a probe row carries. */
const STDERR_TAIL_BYTES = 4_096;

type Log = (step: string, extra?: Record<string, unknown>) => void;

const inFlightRunDirs = new Set<string>();

/** Record an observed end only when the child left no status. Even a torn or newer contract is preserved. */
function recordParentSettlement(
  dir: string, reason: string, pid?: number, entryKind: RunChildStatus["entryKind"] = "unknown",
  probe: RunChildProbe = realRunChildProbe,
): boolean {
  const spec = readSpec(dir);
  if (!spec.ok || spec.value.runId !== basename(dir)) return false;
  if (lstatSync(join(dir, "status.json"), { throwIfNoEntry: false })) return false;
  writeStatus(dir, {
    schema: RUN_CHILD_SCHEMA, runId: spec.value.runId, engineSha: spec.value.engine.sha, entryKind,
    identity: pid === undefined ? { settledByParent: true } : { pid, startTicks: "unknown", containerGeneration: probe.generation() },
    state: "aborted", phase: "parent-settled", heartbeatAt: systemClock.now(),
    failure: { class: "aborted", reasonClass: "parent-settled", message: reason },
  });
  return true;
}

/** Boot repairs only spec-only directories whose exact run id has an end in the complete ledger union. */
export function settleRunChildBacklog(stateRoot: string, log: Log): void {
  const counts = { settled: 0, unsettled: 0, unread: 0 };
  const candidates = new Map<string, string>();
  let unreadReason: string | undefined;
  try {
    const root = join(stateRoot, "runs");
    for (const entry of existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      if (lstatSync(join(dir, "status.json"), { throwIfNoEntry: false })) continue;
      if (inFlightRunDirs.has(dir)) { counts.unsettled++; continue; }
      const spec = readSpec(dir);
      if (!spec.ok || spec.value.runId !== entry.name) { counts.unread++; continue; }
      candidates.set(entry.name, dir);
    }
    if (candidates.size) {
      const ids = [...candidates.keys()].map(id => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const unread = new Set<string>();
      const union = readLedgerUnionRawLinesSync(stateRoot, {
        pattern: new RegExp(`"run_id"[ \\t]*:[ \\t]*"(?:${ids.join("|")})"`),
        step: [RUN_CHILD_SHADOW_STEP, RUN_CHILD_LOST_STEP, "run_child.settled"], refuseIncomplete: true,
      }, { ...realLedgerFs, readFileSync: (path) => {
        try { return realLedgerFs.readFileSync(path); }
        catch (error) { unread.add(path); unreadReason = reasonOf(error); throw error; }
      } });
      for (const path of union.unread) unread.add(path);
      counts.unread += unread.size;
      if (!union.ok || unread.size) {
        unreadReason ??= `ledger union unreadable: ${[...unread].join(", ")}`;
        counts.unsettled += candidates.size;
      } else {
        const ends = new Map<string, Record<string, unknown>>();
        for (const line of union.rawLines) {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (typeof row.run_id !== "string" || !candidates.has(row.run_id)) continue;
          const probe = row.run_id.startsWith("probe-");
          if (probe ? row.step === RUN_CHILD_SHADOW_STEP : row.step === RUN_CHILD_LOST_STEP || row.step === "run_child.settled") ends.set(row.run_id, row);
        }
        for (const [id, dir] of candidates) {
          const row = ends.get(id);
          if (!row) { counts.unsettled++; continue; }
          const reason = [row.error, row.detail, row.reason].find(value => typeof value === "string") as string | undefined;
          try {
            const pid = Number.isSafeInteger(row.child_pid) && Number(row.child_pid) > 0 ? Number(row.child_pid) : undefined;
            if (recordParentSettlement(dir, reason ?? `${row.step}: ${row.outcome ?? "settled"}`, pid,
              row.entry_kind === "bundle" || row.entry_kind === "tsx" ? row.entry_kind : "unknown")) counts.settled++;
            else counts.unsettled++;
          } catch (error) {
            const reason = reasonOf(error);
            counts.unread++; counts.unsettled++; unreadReason = reason;
          }
        }
      }
    }
    log("run_child.boot_settlement", { ...counts, ...(unreadReason === undefined ? {} : { error: unreadReason }) });
  } catch (error) {
    log("run_child.boot_settlement", { ...counts, unsettled: counts.unsettled + candidates.size,
      unread: counts.unread + 1, error: reasonOf(error) });
  }
}

/** What the probe needs of the plan the run was admitted against: the tasks, serialized. */
export interface AdmittedPlan {
  plan: { tasks: readonly unknown[] };
}

/** A promise for the plan a run reads, resolved by the run's own sync. */
export interface AdmittedPlanSlot {
  promise: Promise<AdmittedPlan | undefined>;
  /** Offered by the run's plan-snapshot seam; the first offer wins. */
  offer(synced: AdmittedPlan | Promise<AdmittedPlan>): void;
}

export function createAdmittedPlanSlot(): AdmittedPlanSlot {
  let settle: (plan: AdmittedPlan | undefined) => void = () => {};
  const promise = new Promise<AdmittedPlan | undefined>((resolve) => { settle = resolve; });
  return {
    promise,
    offer(synced) {
      // A sync that rejects is the run's to report; the probe just has no plan to read.
      Promise.resolve(synced).then(settle, () => settle(undefined));
    },
  };
}

/** The run's plan-snapshot seam, handing each plan it reads to the probe's slot on the way past. The run gets exactly what `sync` returned
 *  or threw: the tap changes neither. */
export function tapPlanSnapshot<O, R extends AdmittedPlan | Promise<AdmittedPlan>>(slot: AdmittedPlanSlot, sync: (options: O) => R): (options: O) => R {
  return (options) => {
    const synced = sync(options);
    slot.offer(synced);
    return synced;
  };
}

// ── the plan snapshot: one file per plan sha ─────────────────────────────────────────────────

export const planSnapshotsDir = (stateRoot: string): string => join(stateRoot, PLAN_SNAPSHOTS_DIR);

/** The sha a plan snapshot is keyed by: the hash of the serialized tasks, so an unchanged plan reuses its file. */
export function planSha(tasks: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(tasks)).digest("hex");
}

/** Writes `<state>/plan-snapshots/<planSha>.json` once per plan sha and returns its path. An existing file is reused. */
export function writePlanSnapshot(stateRoot: string, tasks: readonly unknown[]): { path: string; sha: string; reused: boolean } {
  const sha = planSha(tasks);
  const path = join(planSnapshotsDir(stateRoot), `${sha}.json`);
  if (existsSync(path)) return { path, sha, reused: true };
  writeAtomic(path, `${JSON.stringify({ schema: 1, planSha: sha, tasks })}\n`);
  return { path, sha, reused: false };
}

/**
 * Removes the plan snapshots no non-terminal run directory names, except the newest. A run directory whose status cannot be
 * read counts as non-terminal: a snapshot it may still need is kept. Returns the files removed.
 */
export function prunePlanSnapshots(stateRoot: string): string[] {
  const dir = planSnapshotsDir(stateRoot);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => ({ name, path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }));
  if (files.length === 0) return [];
  const named = new Set<string>();
  const runs = join(stateRoot, "runs");
  for (const entry of existsSync(runs) ? readdirSync(runs, { withFileTypes: true }) : []) {
    if (!entry.isDirectory()) continue;
    const status = readStatus(join(runs, entry.name));
    if (status.ok && isTerminalState(status.value.state)) continue;
    const spec = readSpec(join(runs, entry.name));
    if (spec.ok) named.add(spec.value.planSnapshotPath);
  }
  const newest = files.reduce((a, b) => (b.at > a.at ? b : a));
  const removed: string[] = [];
  for (const file of files) {
    if (file.path === newest.path || named.has(file.path)) continue;
    rmSync(file.path, { force: true });
    removed.push(file.path);
  }
  return removed;
}

/** Removes terminal probe run directories beyond the newest `keep`. Only `probe-*` directories are ever touched. */
export function pruneProbeRunDirs(stateRoot: string, keep = PROBE_RUN_DIRS_KEPT): string[] {
  return pruneTerminalRunDirs(stateRoot, "probe-", keep);
}

/** Removes terminal run directories named `<prefix>*` beyond the newest `keep`. A directory whose status is not terminal is never touched. */
export function pruneTerminalRunDirs(stateRoot: string, prefix: string, keep: number): string[] {
  const runs = join(stateRoot, "runs");
  if (!existsSync(runs)) return [];
  const probes = readdirSync(runs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => ({ path: join(runs, entry.name), at: statSync(join(runs, entry.name)).mtimeMs }))
    .filter((probe) => {
      const status = readStatus(probe.path);
      return status.ok && isTerminalState(status.value.state);
    })
    .sort((a, b) => b.at - a.at);
  const removed: string[] = [];
  for (const probe of probes.slice(keep)) {
    rmSync(probe.path, { recursive: true, force: true });
    removed.push(probe.path);
  }
  return removed;
}

/** Asks for an engine cut from this process's own code when none exists or the newest lags main; never awaited by a spawn. */
export type EngineRefresh = (input: { stateRoot: string; root: string }, lag: EngineRefreshLag, log: Log) => Promise<void> | undefined;
/** This package's root, from src/lib or the dist/child-entries bundle alike (child-entry-argv.ts's OWN_TREE). */
const OWN_TREE = fileURLToPath(new URL("../../", import.meta.url));
/** Engines contain core code even when the daemon builds a different repository. */
async function engineRepoDir(repoDir: string): Promise<string> {
  try {
    const [target, core] = await Promise.all([resolveOwnerRepoAtAsync(repoDir), resolveOwnerRepoAtAsync(OWN_TREE)]);
    if (target.owner.toLowerCase() === core.owner.toLowerCase() && target.repo.toLowerCase() === core.repo.toLowerCase()) return repoDir;
    // An origin on local disk names no hosted repository: its last two folders are not an owner and a repository.
    const origins = await Promise.all([repoDir, OWN_TREE].map((dir) => hostWorktreeGitAsync(dir, ["config", "--get", "remote.origin.url"])));
    return origins.every(isNetworkRemoteUrl) ? OWN_TREE : repoDir;
  } catch (error) {
    // An unreadable origin cannot establish another repository. Retain the old judgement directory;
    // mainTipSha and newestCurrentEngine still enforce eligibility and report their read failures.
    void error;
    return repoDir;
  }
}
/** Refreshes only in a daemon-owned process, as child-entry-argv's store fill does: a test or a shell never builds. */
export function refreshEngineWhen(daemonOwned: () => boolean): EngineRefresh {
  return (input, lag, log) => (daemonOwned() ? refreshEngineFromCodeTree(OWN_TREE, input.stateRoot, childEntryStoreRoot(input.root), lag, log) : undefined);
}
export const refreshEngineOnLag: EngineRefresh = refreshEngineWhen(daemonOwnedProcess);
function askForCurrentEngine(refresh: EngineRefresh | undefined, input: { stateRoot: string; root: string }, engine: EngineRef | undefined, mainSha: string, log: Log): void {
  if (engine?.sha === mainSha) return;
  void (refresh ?? refreshEngineOnLag)(input, { engineSha: engine?.sha ?? null, mainSha }, log);
}

// ── the probe ────────────────────────────────────────────────────────────────────────────────

export interface RunChildProbeInput {
  taskId: string;
  /** The `<root>/state` directory: engines, runs and plan snapshots live under it. */
  stateRoot: string;
  /** The managed checkout of the repository the daemon builds. */
  repoDir: string;
  /** The instance root a reservation is written under. */
  root: string;
  /** The plan the run was admitted against, once the run has read it. */
  plan: Promise<AdmittedPlan | undefined>;
  /** The serializable `runTask` options the daemon passes the run. */
  options: RunChildSpecOptions;
  work?: DetachedWorkSpec;
  log: Log;
}

export interface RunChildProbePorts {
  /** Asked when no engine exists or the newest lags main; default {@link refreshEngineOnLag}. */
  refreshEngine?: EngineRefresh;
  /** `sweep.runChild.mode`; the default reads this installation's policy.yaml. */
  readMode?: () => RunChildMode;
  /** main's tip, for `newestCurrentEngine`; default {@link mainTipSha}. */
  mainSha?: (repoDir: string) => Promise<string>;
  engine?: Pick<NewestEngineOptions, "git" | "isCurrent">;
  /** The pin lock's wait and clock seams (engine-tree.ts pinEngineForRun); default the real ones. */
  enginePin?: EnginePinOptions;
  /** The launch argv for the probe; the default resolves a bundle in the engine tree, else tsx from it. */
  launch?: (engine: EngineRef, args: readonly string[], log: Log) => EngineChildLaunch;
  spawn?: (command: string, args: readonly string[], options: { cwd: string }) => ChildProcess;
  sampler?: TreePeakSampler;
  reserve?: (entryKind: RunChildEntryKind, sampler: TreePeakSampler) => LearnedReservation;
  /** Where the default reservation writes its ledger entry and learns its peak; by default the host-wide locations. */
  ledger?: HostMemoryLedgerOptions;
  store?: PeakStoreOptions;
  clock?: () => number;
  timeoutMs?: number;
  planWaitMs?: number;
  sampleMs?: number;
}

export type RunChildProbeOutcome =
  | { started: false; reason: string }
  | { started: true; row: Record<string, unknown> };

const reasonOf = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 400);

/** Remove only an empty run directory; a concurrent child that wrote content keeps its contract intact. */
function removeEmptyRunDir(dir: string): void {
  try {
    rmdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") return;
    throw error;
  }
}

/**
 * W1-T9906: main's tip as last fetched into `repoDir`, the commit a run child's engine must be reachable from. Never the
 * checkout's HEAD: that moves only at a restart, and every engine is cut at a run worktree's origin/main.
 */
export async function mainTipSha(repoDir: string): Promise<string> {
  try {
    return (await hostWorktreeGitAsync(repoDir, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}"])).trim();
  } catch (error) {
    throw new Error(`origin/main tip unreadable: ${reasonOf(error)}`);
  }
}

async function askForFirstEngine(
  input: Pick<RunChildProbeInput, "stateRoot" | "root" | "repoDir">,
  ports: Pick<RunChildProbePorts, "mainSha" | "refreshEngine">,
  log: Log,
): Promise<void> {
  let mainSha: string;
  try {
    mainSha = (await (ports.mainSha ?? mainTipSha)(await engineRepoDir(input.repoDir))).trim();
  } catch (error) {
    void error; // Without main's tip there is no refresh to request, and the empty-engine reason still applies.
    return;
  }
  askForCurrentEngine(ports.refreshEngine, input, undefined, mainSha, log);
}

function sanitiseId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** Waits for `promise`, or `undefined` after `ms` — a plan that never arrives must not hold the probe. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

interface ChildEnd {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  spawnError?: string;
  timedOut: boolean;
}

/** Runs the probe to its end, sampling its tree while it lives. Resolves; never rejects. */
function runProbe(
  child: ChildProcess, sampler: TreePeakSampler, timeoutMs: number, sampleMs: number,
): Promise<ChildEnd> {
  return new Promise((resolve) => {
    let stderr = "";
    let timedOut = false;
    let done = false;
    const finish = (end: Omit<ChildEnd, "stderr" | "timedOut">): void => {
      if (done) return;
      done = true;
      clearInterval(sampling);
      clearTimeout(killer);
      resolve({ ...end, stderr: stderr.slice(-STDERR_TAIL_BYTES), timedOut });
    };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES * 2); });
    const sampling = setInterval(() => sampler.sampleNow(), sampleMs);
    const killer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.once("error", (error) => finish({ code: null, signal: null, spawnError: reasonOf(error) }));
    child.once("exit", (code, signal) => finish({ code, signal }));
  });
}

const failureClassOf = (value: unknown): RunChildFailureClass | "ok" => (value === "ok" ? "ok" : (value as RunChildFailureClass));

/**
 * Starts one probe child beside a run, waits for it, and ledgers `run_child.shadow`. NEVER rejects and never touches the run:
 * a caller starts it with `void` and the run goes on. `off` starts nothing and writes nothing; `on` and `auto` run as `shadow`
 * until their tasks land, and the row says so.
 */
export async function startRunChildProbe(input: RunChildProbeInput, seams: RunChildProbePorts = {}): Promise<RunChildProbeOutcome> {
  const options = { ...input.options };
  if (options.selectedRegistryIntent !== undefined) options.selectedRegistryIntent = copySelectedRegistryIntent(options.selectedRegistryIntent);
  const log: Log = (step, extra) => {
    try {
      input.log(step, extra);
    } catch (error) {
      void error; // The ledger is the only place a probe reports to; a failing one leaves nothing else to tell.
    }
  };
  const skip = (reason: string): RunChildProbeOutcome => {
    log(RUN_CHILD_SHADOW_SKIPPED_STEP, { task_id: input.taskId, reason });
    return { started: false, reason };
  };
  const clock = seams.clock ?? Date.now;
  let mode: RunChildMode;
  try {
    mode = (seams.readMode ?? (() => loadRunChildMode()))();
  } catch (error) {
    return skip(`sweep.runChild.mode unreadable: ${reasonOf(error)}`);
  }
  const effective = runChildEffectiveMode(mode);
  if (effective.mode === "off") return { started: false, reason: "mode off" };
  options.selectedRegistryIntent = await qualifySelectedRegistryIntent(options.selectedRegistryIntent);
  let reservation: LearnedReservation | undefined;
  let probeChild: ChildProcess | undefined;
  let probeEnded = false;
  const nodeArgs = childHeapPolicyArgs();
  const runId = `probe-${sanitiseId(input.taskId)}-${clock()}-${randomBytes(2).toString("hex")}`;
  try {
    if (listEngines(input.stateRoot).length === 0) {
      await askForFirstEngine(input, seams, log);
      return skip("no engine tree has been built yet");
    }
    let mainSha: string;
    const repoDir = await engineRepoDir(input.repoDir);
    try {
      mainSha = (await (seams.mainSha ?? mainTipSha)(repoDir)).trim();
    } catch (error) {
      // Not erased: the skip row carries the reason. A tip that cannot be read is never answered with HEAD.
      return skip(reasonOf(error));
    }
    let engine = await newestCurrentEngine(input.stateRoot, mainSha, { repoDir, log, ...seams.engine });
    askForCurrentEngine(seams.refreshEngine, input, engine, mainSha, log);
    if (!engine) return skip("no current engine tree for main");
    const entry = (seams.launch ?? ((tree, args) => engineChildEntryArgv(tree.root, RUN_CHILD_ENTRY.name, RUN_CHILD_ENTRY.source, args, undefined, { log })))(engine, [], log);
    if (input.work) await requireDetachedWorkEntry(entry, input.work.kind);
    const admitted = await within(input.plan, seams.planWaitMs ?? PROBE_PLAN_WAIT_MS);
    if (!admitted) return skip("the run never read its plan");
    const snapshot = writePlanSnapshot(input.stateRoot, admitted.plan.tasks);

    const dir = runDir(input.stateRoot, runId);
    mkdirSync(dir, { recursive: true });
    const launch = { ...entry, argv: [...entry.argv, "--run-dir", dir, "--probe"] };
    log(CHILD_ENTRY_SPAWNED_STEP, childEntrySpawnedRow(RUN_CHILD_ENTRY.name, "--probe", launch));
    let peakMib: number | undefined;
    const base = seams.sampler ?? createTreePeakSampler();
    const sampler: TreePeakSampler = { ...base, finish: (id) => { peakMib = base.finish(id); return peakMib; } };
    reservation = (seams.reserve ?? ((entryKind, s) => openLearnedReservation(
      { workerClass: "run-child-probe", root: input.root, entryKind },
      { sampler: s, ...(seams.ledger ? { ledger: seams.ledger } : {}), ...(seams.store ? { store: seams.store } : {}) },
    )))(launch.kind, sampler);
    // The spec names the revision the engine's record holds under the pin, never the one resolved before the wait.
    const probeReservation = reservation;
    let pinnedProbe: Awaited<ReturnType<typeof pinEngineForRun>>;
    try {
      pinnedProbe = await pinEngineForRun(input.stateRoot, engine.sourceHash, runId, (pinned) => writeSpec(dir, {
        schema: RUN_CHILD_SCHEMA, taskId: input.taskId, runId, instance: defaultInstance(input.root).name,
        engine: pinned, planSnapshotPath: snapshot.path,
        reservationId: probeReservation.id ?? "", options,
        ...(input.work ? { work: input.work } : {}),
      } as RunChildSpec), seams.enginePin);
    } catch (error) {
      removeEmptyRunDir(dir);
      throw error;
    }
    if ("unavailable" in pinnedProbe) {
      removeEmptyRunDir(dir);
      reservation.releaseOccupancy();
      reservation = undefined;
      return skip(pinnedProbe.unavailable);
    }
    engine = { ...engine, sha: pinnedProbe.sha };
    inFlightRunDirs.add(dir);
    const child = probeChild = (seams.spawn ?? defaultProbeSpawn)(
      process.execPath, [...nodeArgs, ...launch.argv], { cwd: launch.cwd },
    );
    rankChildForOutOfMemory(child.pid, "worker", log);
    if (child.pid !== undefined) reservation.bindRoot(child.pid);
    const ended = await runProbe(child, sampler, seams.timeoutMs ?? PROBE_TIMEOUT_MS, seams.sampleMs ?? PROBE_SAMPLE_MS);
    probeEnded = true;
    inFlightRunDirs.delete(dir);
    const estimateMib = reservation.estimateMib;
    reservation.releaseOccupancy();
    reservation = undefined;
    const row: Record<string, unknown> = { node_args: nodeArgs, ...settleRow({ taskId: input.taskId, runId, dir, engine, launch, ended, peakMib, estimateMib, mode, effective, work: input.work }) };
    try {
      recordParentSettlement(dir, String(row.error ?? "probe ended without a terminal status"), child.pid, launch.kind);
    } catch (error) {
      const reason = reasonOf(error);
      row.settlement_error = reason;
    }
    log(RUN_CHILD_SHADOW_STEP, row);
    try {
      prunePlanSnapshots(input.stateRoot);
      pruneProbeRunDirs(input.stateRoot);
    } catch (error) {
      log(RUN_CHILD_SHADOW_SKIPPED_STEP, { task_id: input.taskId, reason: `pruning failed: ${reasonOf(error)}` });
    }
    return { started: true, row };
  } catch (error) {
    try {
      reservation?.releaseOccupancy();
    } catch (releaseError) {
      void releaseError; // Best effort: the original failure is the one to report.
    }
    const row = { node_args: nodeArgs, run_id: runId, task_id: input.taskId, contract: "unknown" satisfies RunChildFailureClass, error: reasonOf(error), mode, behaves_as: effective.mode };
    if (!probeChild || probeEnded) {
      const dir = runDir(input.stateRoot, runId);
      inFlightRunDirs.delete(dir);
      try { recordParentSettlement(dir, row.error, probeChild?.pid); }
      catch (settlementError) { log(RUN_CHILD_SHADOW_SKIPPED_STEP, { task_id: input.taskId, reason: `settlement failed: ${reasonOf(settlementError)}` }); }
    }
    log(RUN_CHILD_SHADOW_STEP, row);
    return { started: true, row };
  }
}

function settleRow(a: {
  taskId: string; runId: string; dir: string; engine: EngineRef; launch: EngineChildLaunch; ended: ChildEnd;
  peakMib: number | undefined; estimateMib: number | undefined; mode: RunChildMode; effective: { mode: string; fellBack: boolean };
  work?: DetachedWorkSpec;
}): Record<string, unknown> {
  const status = readStatus(a.dir);
  let raw: { loadMs?: unknown; maxRssBytes?: unknown; planTasks?: unknown; work?: unknown } = {};
  try {
    raw = JSON.parse(readFileSync(join(a.dir, "status.json"), "utf8")) as typeof raw;
  } catch (error) {
    void error; // Unreadable status: `contract` below says so; there is no load time to read.
  }
  let contract: RunChildFailureClass | "ok";
  let error: string | undefined;
  if (a.ended.spawnError !== undefined) {
    contract = "unknown";
    error = `spawn failed: ${a.ended.spawnError}`;
  } else if (!status.ok) {
    contract = status.reason === "contract_mismatch" ? "contract_mismatch" : "unknown";
    error = `status ${status.reason}: ${status.detail}`;
  } else if (status.value.state === "failed" || status.value.state === "aborted") {
    contract = failureClassOf(status.value.failure?.class ?? "unknown");
    error = status.value.failure?.message;
  } else if (status.value.state !== "done" || a.ended.code !== 0) {
    contract = "unknown";
    error = `probe ended in state ${status.value.state}, exit ${a.ended.code ?? a.ended.signal}`;
  } else if (a.work && !isDeepStrictEqual(raw.work, JSON.parse(JSON.stringify(a.work)))) {
    contract = "contract_mismatch";
    error = "probe did not round-trip its detached work envelope";
  } else {
    contract = "ok";
  }
  if (a.ended.timedOut) error = `probe timed out${error ? `: ${error}` : ""}`;
  const peakBytes = a.peakMib === undefined ? null : Math.round(a.peakMib * 1024 * 1024);
  return {
    run_id: a.runId,
    task_id: a.taskId,
    engine_sha: a.engine.sha,
    entry_kind: a.launch.kind,
    entry_reason: a.launch.reason,
    load_ms: typeof raw.loadMs === "number" ? raw.loadMs : null,
    tree_peak_bytes: peakBytes,
    // W1-T9087: the class estimate the probe was admitted under, so `auto` can ask whether the peak fit it.
    class_estimate_bytes: typeof a.estimateMib === "number" && Number.isFinite(a.estimateMib) ? Math.round(a.estimateMib * 1024 * 1024) : null,
    child_max_rss_bytes: typeof raw.maxRssBytes === "number" ? raw.maxRssBytes : null,
    plan_tasks: typeof raw.planTasks === "number" ? raw.planTasks : null,
    ...(a.work ? { work_kind: a.work.kind } : {}),
    exit_code: a.ended.code,
    contract,
    mode: a.mode,
    behaves_as: a.effective.mode,
    ...(a.effective.fellBack ? { mode_note: `sweep.runChild.mode ${a.mode} is not implemented yet; it behaves as shadow` } : {}),
    ...(error !== undefined ? { error: error.slice(0, 400) } : {}),
    ...(a.ended.stderr && contract !== "ok" ? { stderr_tail: a.ended.stderr } : {}),
  };
}

// ── the run child (W1-T9085, ADR 0007 A.1-A.4 and A.7) ──────────────────────────────────────────
// Under `sweep.runChild.mode: on` the daemon's `runOne` starts a detached child that runs `runTask` (src/run-child-main.ts) and
// settles from the files the child writes, never from a pipe. A child that cannot be started returns `started: false` with the
// reason, and the caller runs the task in-process exactly as before: `on` never costs a lane its run.

export const RUN_CHILD_SPAWNED_STEP = "run_child.spawned";
export const RUN_CHILD_FALLBACK_STEP = "run_child.fallback";
export const RUN_CHILD_LOST_STEP = "run_child.lost";
export const RUN_CHILD_ABORT_STEP = "run_child.abort";
export const RUN_CHILD_ADMISSION_WAITING_STEP = "run_child.admission_waiting";
export const RUN_CHILD_SPAWN_ABANDONED_STEP = "run_child.spawn_abandoned";
/** W1-T10000: one file per task whose admission wait a restart abandoned, carrying when that wait began. */
export const RUN_CHILD_ADMISSION_WAITS_DIR = "run-child-admission-waits";
export const RUN_CHILD_STDERR_FILE = "stderr.log";
/** BACKSTOP on a child's stderr.log: past it the daemon truncates the file, and the child's descriptor (O_APPEND) goes on writing. */
export const RUN_CHILD_STDERR_MAX_BYTES = 1024 * 1024;
/** How often the daemon re-reads a child's status when `fs.watch` says nothing: the fallback of ADR 0007 A.5. */
export const RUN_CHILD_POLL_MS = 2_000;
/** How often an abort re-reads the child's state. */
export const RUN_CHILD_ABORT_POLL_MS = 250;
/** Terminal run directories kept for inspection; older ones are removed. */
export const RUN_CHILD_RUN_DIRS_KEPT = 64;

/** `args` with `abort` chained into its own `signal`, so either one ends the worker's query. No `abort` returns `args` itself. */
export function chainAbortSignal<T extends { signal?: AbortSignal }>(args: T, abort: AbortSignal | undefined): T {
  if (abort === undefined) return args;
  return { ...args, signal: args.signal === undefined ? abort : AbortSignal.any([args.signal, abort]) };
}

/**
 * Whether a run starts a child: `sweep.runChild.mode` is `on`, or it is `auto` and {@link decideRunChildMode} answers `on` over
 * `evidence` (W1-T9087; no evidence reads as shadow). An unreadable policy is `on: false` WITH its reason: the run stays in-process.
 */
export function runChildModeIsOn(
  read: () => RunChildMode = () => loadRunChildMode(), evidence?: () => RunChildModeEvidence,
): { on: boolean; unreadable?: string } {
  try {
    const mode = read();
    if (mode === "auto") return { on: evidence !== undefined && decideRunChildMode(evidence()).to === "on" };
    return { on: mode === "on" };
  } catch (error) {
    return { on: false, unreadable: reasonOf(error) };
  }
}

/** The last `bytes` of `path`; empty when the file cannot be read (a child that never wrote has nothing to tell). */
export function readFileTail(path: string, bytes = STDERR_TAIL_BYTES): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = statSync(path).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } catch (error) {
    void error; // No stderr.log, or it vanished with its directory: there is no tail to report.
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Truncates `path` once it passes `max`. Returns whether it did. */
export function boundStderrLog(path: string, max = RUN_CHILD_STDERR_MAX_BYTES): boolean {
  try {
    if (statSync(path).size <= max) return false;
    truncateSync(path, 0);
    return true;
  } catch (error) {
    void error; // The file is gone with its directory; nothing to bound.
    return false;
  }
}

export interface SpawnRunChildInput {
  taskId: string;
  /** The reservation lane; the default is `implement`. */
  lane?: string;
  stateRoot: string;
  repoDir: string;
  root: string;
  /** The plan the run is admitted against: the daemon's coalesced sync. A rejection falls the run back to in-process. */
  plan: () => Promise<AdmittedPlan>;
  options: RunChildSpecOptions;
  log: Log;
  /** Aborting it aborts the child (as {@link abortRunChild}). */
  signal?: AbortSignal;
  /** W1-T10000: told once the engine is chosen and the run waits for its reservation, before any child exists. */
  onPending?: (pending: RunChildPending) => void;
  /** W1-T9114: set, the child hosts detached work (a review, a fix dispatch) and its spec names it for the boot's adoption. */
  work?: DetachedWorkSpec;
  /** Rechecks a fix's exact-head review claim after memory admission and before any run spec or child exists. */
  reviewInFlight?: () => string | undefined;
  /** W1-T15455: asked after a fix's memory admission and before any run spec or child exists: why the round yields to
   *  waiting reviews, or `undefined` to start it. */
  reviewPrecedence?: () => string | undefined;
  /** W1-T18968: asked last after a fix's memory admission, with the reservation it was granted: why the child would refuse
   *  itself on memory once started, or `undefined` to start it. */
  fixCapacity?: (reservationId: string | undefined) => FixCapacityHold | undefined;
  /** Synchronous final flow check after memory admission and engine pinning. */
  beforeLaunch?: (reservationPublished: boolean) => ReturnType<FlowWorkerLaunchCheck>;
}

/** A run waiting for its child's memory admission. `abort` abandons the wait; it resolves once the wait has ended. */
export interface RunChildPending {
  runId: string;
  abort: () => Promise<void>;
}

export interface SpawnRunChildPorts {
  /** Asked when no engine exists or the newest lags main; default {@link refreshEngineOnLag}. */
  refreshEngine?: EngineRefresh;
  mainSha?: (repoDir: string) => Promise<string>;
  engine?: Pick<NewestEngineOptions, "git" | "isCurrent">;
  /** The pin lock's wait and clock seams (engine-tree.ts pinEngineForRun); default the real ones. */
  enginePin?: EnginePinOptions;
  launch?: (engine: EngineRef, args: readonly string[], log: Log) => EngineChildLaunch;
  /** `offerPipe` adds fd 3 as a pipe, for the verified ops catalog blobs (W1-T13691). */
  spawn?: (command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; stderrFd: number; offerPipe?: true; verdictPipe?: true }) => ChildProcess;
  /** W1-T18827: the sandbox proofs served to a build on fd 4; default this daemon's own. */
  probeVerdicts?: ProbeVerdictCache;
  /** Admission and the reservation, in the daemon, before the spawn. The default is {@link reserveRunChild}. */
  reserve?: (entryKind: RunChildEntryKind, runId: string, admission: { signal: AbortSignal; sinceMs?: number }) => Promise<LearnedReservation>;
  /** W1-T10001: the fleet STOP/PAUSE hold, read again once the reservation admits and before the spawn. Default: the local flag files under `input.root`. */
  workerAdmissionHold?: () => { control: "STOP" | "PAUSE"; detail: string } | undefined;
  probe?: RunChildProbe;
  /** The framed ops catalog blobs for a task the public plan lacks. Defaults to {@link keptOpsCatalogBlobsForChildUncapped}. */
  opsOffer?: (taskId: string) => Buffer | undefined;
  env?: NodeJS.ProcessEnv;
  clock?: () => number;
  pollMs?: number;
  /** `false` leaves the poll as the only reader of the status file. */
  watch?: boolean;
  abort?: Omit<AbortRunChildPorts, "knownPid" | "probe" | "log">;
  /** W1-T13968: the run child's priority seams; default the real renice and IO class change ({@link lowerRunChildPriority}). */
  priority?: RunChildPriorityPorts;
  outOfMemory?: OutOfMemoryPriorityPorts;
}

/** W1-T13968: noted once per refusal kind ("nice" | "ionice") when the host will not lower a run child's priority. */
export const RUN_CHILD_PRIORITY_DEGRADED_STEP = "run_child.priority_degraded";
/** The ionice binaries a test child's wrapper looks for (test-slot.ts lowPriorityCommand), in its order. */
const RUN_CHILD_IONICE_PATHS = ["/usr/bin/ionice", "/bin/ionice"] as const;
/** A test child's IO class (test-slot.ts lowPriorityCommand): best-effort, lowest level. Never the idle class a garden takes,
 *  which can starve a suite into its own timeouts, and a run child runs suites. */
const RUN_CHILD_IONICE_CLASS = ["-c", "2", "-n", "7"] as const;
/** The refusal kinds this daemon has already noted, so a host that refuses writes one row per kind, not one per spawn. */
const notedPriorityRefusals = new Set<string>();

/** The public run-child entry point shares the test wrapper's synchronous procfs operation. */
export function rankChildForOutOfMemory(
  pid: number | undefined, kind: OutOfMemoryChildKind, log: Log, ports: OutOfMemoryPriorityPorts = {},
): string | undefined {
  return rankTestSlotChildForOutOfMemory(pid, kind, log, ports);
}

export type { OutOfMemoryChildKind, OutOfMemoryPriorityPorts } from "./test-slot.js";

export interface RunChildPriorityPorts {
  /** Default `os.setPriority`. */
  setPriority?: (pid: number, niceness: number) => void;
  /** The ionice binary, or `null` for none; default the first of the test child's paths that exists. */
  ionice?: string | null;
  exists?: (path: string) => boolean;
  /** Runs ionice; default {@link execFileRouted} with a 5 s timeout. */
  runIonice?: (file: string, args: readonly string[]) => Promise<unknown>;
  /** The refusal kinds already noted; default this process's set. */
  noted?: Set<string>;
}

/** The errno of a refusal: `os.setPriority`'s SystemError carries it in `info.code`, a spawn error in `code`. */
const noSuchProcess = (error: unknown): boolean => {
  const e = error as { code?: unknown; info?: { code?: unknown } } | null;
  return e?.code === "ESRCH" || e?.info?.code === "ESRCH";
};

/** ionice reports through its exit code and stderr, not an errno: only its "No such process" is a child already gone. */
const ioniceNoSuchProcess = (error: unknown): boolean => {
  const e = error as { stderr?: unknown; message?: unknown } | null;
  return noSuchProcess(error) || /no such process/i.test(`${String(e?.stderr ?? "")}\n${String(e?.message ?? "")}`);
};

/** A run child's CPU niceness: below the daemon, above housekeeping such as a garden pass. */
export const RUN_CHILD_NICENESS = 10;

/**
 * W1-T13968: lowers a run child the daemon just started to {@link RUN_CHILD_NICENESS} and a test
 * child's IO class, so the builds, fixes and reviews it starts never compete with the daemon's one-threaded loop on equal terms.
 * Its descendants (worker CLIs, git, tests) inherit both, and a test child's own `nice -n` still lowers it further, relative to
 * this. Nice, not a cap: an idle CPU is still the child's. NEVER throws and never delays the spawn: the IO class change runs
 * beside it, and a refusal is logged once per kind as {@link RUN_CHILD_PRIORITY_DEGRADED_STEP}, written on a later turn of the loop
 * (the returned promise settles once it is), and a log that throws is dropped. Each refusal is classed by its own
 * error: only "no such process" (ESRCH, a child already gone) is silent; EPERM, EACCES and any other refusal are noted, even when
 * the answer arrives after the child exited. It never lowers its own process: a pid that is this process, 0 (which setPriority
 * reads as the caller) or not a positive integer is skipped without a call or a row, so the daemon keeps its niceness for any caller.
 */
export function lowerRunChildPriority(pid: number, log: Log, opts: RunChildPriorityPorts = {}): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return Promise.resolve();
  const noted = opts.noted ?? notedPriorityRefusals;
  const written: Promise<void>[] = [];
  const refused = (how: "nice" | "ionice", error: unknown): void => {
    // Noted at once, so a second refusal writes no second row; only the synchronous ledger write waits, off the spawn path.
    if (noted.has(how)) return;
    noted.add(how);
    const row = { how, error: reasonOf(error), child_pid: pid };
    written.push(new Promise<void>((resolve) => {
      setImmediate(() => {
        try {
          log(RUN_CHILD_PRIORITY_DEGRADED_STEP, row);
        } catch (logError) {
          void logError; // The ledger is the only place this note reports to; a failing one leaves nothing else to tell.
        }
        resolve();
      });
    }));
  };
  const allWritten = (): Promise<void> => Promise.all(written).then(() => undefined);
  try {
    (opts.setPriority ?? osSetPriority)(pid, RUN_CHILD_NICENESS);
  } catch (error) {
    // A child already gone cannot be reniced, and that is not the host refusing; any other error is noted once.
    if (!noSuchProcess(error)) refused("nice", error);
  }
  const exists = opts.exists ?? existsSync;
  const ionice = opts.ionice === undefined ? RUN_CHILD_IONICE_PATHS.find((path) => exists(path)) : opts.ionice;
  if (ionice === undefined || ionice === null) return allWritten();
  const run = opts.runIonice ?? ((file, args) => execFileRouted(file, args, { encoding: "utf8", timeout: 5_000 }));
  return new Promise<unknown>((resolve) => { resolve(run(ionice, [...RUN_CHILD_IONICE_CLASS, "-p", String(pid)])); }).then(
    () => undefined,
    (error: unknown) => {
      // Classed by its own error, never by whether the pid still runs: a permission refusal read after the child exited is still one.
      if (!ioniceNoSuchProcess(error)) refused("ionice", error);
    },
  ).then(allWritten);
}

export interface RunChildHandle {
  started: true;
  runId: string;
  dir: string;
  pid: number;
  /** W1-T15712: the start `pid` had at launch, or the one its live status identity recorded (ADR 0007 section 4).
   *  Absent for a child already gone at that read. */
  startTicks?: string;
  reservationId?: string;
  /** Resolves the child's `RunResult`; rejects with the error the settle loop classifies, or with a lost run. */
  settled: Promise<RunResult>;
  readPhase?: () => string | undefined;
  abort(): Promise<AbortRunChildOutcome>;
  /** Receipt only after the daemon processes the outcome; an unwatched child is replayed at the next boot. */
  acknowledge?: (outcome: PromiseSettledResult<RunResult>) => void;
  /** Stop local observation without signalling the child or releasing its reservation. */
  detach?: () => void;
}

/** W1-T10001: a run child gone with a non-terminal status. `loss` is what {@link classifyRunChildLoss} names from the detail and stderr the `run_child.lost` row carries. */
export class RunChildLostError extends RmdError {
  readonly loss: ReturnType<typeof classifyRunChildLoss>;
  constructor(message: string, loss: ReturnType<typeof classifyRunChildLoss>) {
    super("child_process", GENERIC_EXIT_CODE, message, { loss });
    this.name = "RunChildLostError";
    this.loss = loss;
  }
}

/** W1-T10001: the outside kills a lane survives. An OOM kill or a container stop took the child, not the contract, so its task is offered again at once. Any other
 * loss also ends only its lane, but its task waits first (drain.ts laneDeliveryFailure, W1-T18443). */
export function runChildOutsideKill(err: unknown): "oom_kill" | "container_stop" | undefined {
  if (!(err instanceof RunChildLostError)) return undefined;
  return err.loss === "oom_kill" || err.loss === "container_stop" ? err.loss : undefined;
}

/** W1-T10001: a reservation admitted under a fleet hold released itself and spawned no child. */
export const RUN_CHILD_SPAWN_WITHHELD_STEP = "run_child.spawn_withheld";

/** W1-T18968: a fix child that would refuse itself on memory: the refusal's words and the numbers it was made on. */
export interface FixCapacityHold { detail: string; numbers: Readonly<Record<string, unknown>> }

/** W1-T10000: the wait for admission was abandoned. No claim was taken and no spec written, so nothing may run in-process. */
export type RunChildAbandoned = {
  started: false;
  abandoned: true;
  runId: string;
  waitedMs: number;
} & (
  { reason: "admission-abandoned" }
  /** Present when the post-admission review check withheld a fix child. */
  | { reason: "review-in-flight"; reviewRun: string }
  /** W1-T15455: present when the post-admission review precedence check withheld a fix child. */
  | { reason: "review-precedence"; detail: string }
  /** W1-T18968: present when the post-admission capacity check withheld a fix child. */
  | ({ reason: "fix-capacity" } & FixCapacityHold)
);

export type RunChildLaunch = { started: false; reason: string; abandoned?: undefined } | RunChildAbandoned | RunChildHandle;

function admissionWaitPath(stateRoot: string, taskId: string): string {
  return join(stateRoot, RUN_CHILD_ADMISSION_WAITS_DIR, `${sanitiseId(taskId)}.json`);
}

/** When the abandoned admission wait for `taskId` began, carried across a restart; `undefined` when none was carried. */
export function readCarriedAdmissionWait(stateRoot: string, taskId: string): number | undefined {
  let raw: string;
  try {
    raw = readFileSync(admissionWaitPath(stateRoot, taskId), "utf8");
  } catch (error) {
    void error; // ENOENT is the usual answer: no wait was abandoned for this task.
    return undefined;
  }
  try {
    const sinceMs = (JSON.parse(raw) as { sinceMs?: unknown }).sinceMs;
    return typeof sinceMs === "number" && Number.isFinite(sinceMs) ? sinceMs : undefined;
  } catch (error) {
    void error; // A torn file carries no position; the run queues from now, as it did before W1-T10000.
    return undefined;
  }
}

/** W1-T10000: the reservation wait. The caller is told the run is pending, and its abort abandons the wait. */
async function reserveWhilePending(
  input: SpawnRunChildInput, ports: SpawnRunChildPorts, entryKind: RunChildEntryKind, runId: string, clock: () => number, log: Log,
): Promise<{ held: LearnedReservation } | RunChildAbandoned> {
  const pending = new AbortController();
  const signal = pending.signal;
  const waitPath = admissionWaitPath(input.stateRoot, input.taskId);
  const carried = readCarriedAdmissionWait(input.stateRoot, input.taskId);
  const enteredMs = clock();
  const sinceMs = Math.min(enteredMs, carried ?? enteredMs);
  const carriedRow = carried === undefined ? {} : { carried_ms: enteredMs - sinceMs };
  const abandon = (): RunChildAbandoned => {
    const waitedMs = Math.max(0, clock() - sinceMs);
    let carryError: string | undefined;
    try {
      writeAtomic(waitPath, JSON.stringify({ taskId: input.taskId, runId, sinceMs }));
    } catch (error) {
      carryError = reasonOf(error); // ledgered on the abandoned row: the next spawn then queues from its own start
    }
    log(RUN_CHILD_SPAWN_ABANDONED_STEP, { task_id: input.taskId, run_id: runId, waited_ms: waitedMs, ...carriedRow,
      ...(carryError === undefined ? {} : { carry_error: carryError }) });
    return { started: false, abandoned: true, reason: "admission-abandoned", runId, waitedMs };
  };
  let ended!: () => void;
  const settled = new Promise<void>((resolve) => { ended = resolve; });
  log(RUN_CHILD_ADMISSION_WAITING_STEP, { task_id: input.taskId, run_id: runId, queue_length: waitingStarts().length, ...carriedRow });
  try {
    input.onPending?.({ runId, abort: () => { pending.abort(); return settled; } });
    const reservation = await (ports.reserve ?? ((kind, id, admission) => reserveRunChild(
      { lane: input.lane ?? "implement", root: input.root, runId: id, taskId: input.taskId, entryKind: kind, ...admission },
    )))(entryKind, runId, { signal, ...(carried === undefined ? {} : { sinceMs }) });
    if (!signal.aborted) return { held: reservation };
    reservation.releaseOccupancy();
    return abandon();
  } catch (error) {
    if (signal.aborted) return abandon();
    throw error;
  } finally {
    ended();
  }
}

export const defaultProbeSpawn: NonNullable<RunChildProbePorts["spawn"]> = (command, args, options) =>
  nodeSpawn(command, [...args], {
    cwd: options.cwd, env: withoutTestRunnerGuard(process.env), stdio: ["ignore", "ignore", "pipe"],
  });

export const defaultRunChildSpawn: NonNullable<SpawnRunChildPorts["spawn"]> = (command, args, options) => {
  const child = nodeSpawn(command, [...args], {
    cwd: options.cwd, env: withoutTestRunnerGuard(options.env), detached: true,
    stdio: ["ignore", "ignore", options.stderrFd, options.offerPipe ? "pipe" : "ignore", ...(options.verdictPipe ? ["pipe" as const] : [])],
  });
  // W1-T20369: a child that could not start has no pid, and spawnRunChild reports that. Its `error` event comes later.
  child.on("error", () => {});
  return child;
};

export const RUN_CHILD_OPS_BLOBS_UNSENT_STEP = "run_child.ops_blobs_unsent";

/** W1-T13691: write the offer to the child's fd 3 with the async stream API and end it. A failed write is ledgered once. */
function offerOpsCatalogBlobs(child: ChildProcess, payload: Buffer, row: { task_id: string; run_id: string }, log: Log): void {
  let recorded = false;
  const unsent = (reason: string): void => {
    if (recorded) return;
    recorded = true;
    log(RUN_CHILD_OPS_BLOBS_UNSENT_STEP, { ...row, reason });
  };
  const pipe = child.stdio?.[3];
  if (!pipe || !("write" in pipe)) return unsent("the child has no fd 3 pipe");
  pipe.on("error", (error: unknown) => unsent(reasonOf(error)));
  pipe.end(payload);
}

/**
 * W1-T12950: the run children of an instance split one installation share by the host worker budget the
 * daemon admits workers under. Loaded when a child starts, so the child entry does not load the sweep.
 */
async function runChildInstallationShareDivisor(): Promise<number> {
  const { DEFAULT_SWEEP_POLICY } = await import("./sweep.js");
  return DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget;
}

/**
 * Starts the run child for `input.taskId` and returns the handle its result settles through. Admission and the reservation happen
 * here, in the daemon, and the reservation is bound to the child's pid; the child is a process-group leader and `unref`'d.
 * NEVER rejects: a child that cannot be started returns `started: false` and ledgers `run_child.fallback`.
 */
export async function spawnRunChild(input: SpawnRunChildInput, ports: SpawnRunChildPorts = {}): Promise<RunChildLaunch> {
  const options = { ...input.options };
  if (options.selectedRegistryIntent !== undefined) options.selectedRegistryIntent = copySelectedRegistryIntent(options.selectedRegistryIntent);
  const clock = ports.clock ?? Date.now;
  const launchStartedAt = clock();
  const log: Log = (step, extra) => {
    try {
      input.log(step, extra);
    } catch (error) {
      void error; // The ledger is the only place a child reports to; a failing one leaves nothing else to tell.
    }
  };
  const runId = `${input.work ? `work-${sanitiseId(input.work.kind)}` : "run"}-${sanitiseId(input.taskId)}-${clock()}-${randomBytes(2).toString("hex")}`;
  const unavailable = (reason: string): RunChildLaunch => {
    log(RUN_CHILD_FALLBACK_STEP, { task_id: input.taskId, run_id: runId, reason });
    return { started: false, reason };
  };
  let reservation: LearnedReservation | undefined;
  let stderrFd: number | undefined;
  let child: ChildProcess;
  let dir: string;
  let launch: EngineChildLaunch;
  let engineSha = "";
  let replacedEngineSha: string | undefined;
  let engineMs = 0;
  let entryMs = 0;
  let planMs = 0;
  let admissionWaitMs = 0;
  let admittedAt = 0;
  let spawnedAt = 0;
  const nodeArgs = childHeapPolicyArgs();
  let startTicks: string | undefined;
  try {
    options.selectedRegistryIntent = await qualifySelectedRegistryIntent(options.selectedRegistryIntent);
    if (listEngines(input.stateRoot).length === 0) {
      await askForFirstEngine(input, ports, log);
      return unavailable("no engine tree has been built yet");
    }
    const chooseEngine = async (): Promise<EngineRef | undefined> => {
      const repoDir = await engineRepoDir(input.repoDir);
      const mainSha = (await (ports.mainSha ?? mainTipSha)(repoDir)).trim();
      const newest = await newestCurrentEngine(input.stateRoot, mainSha, { repoDir, log, ...ports.engine });
      askForCurrentEngine(ports.refreshEngine, input, newest, mainSha, log);
      return newest;
    };
    const entryOf = async (tree: EngineRef): Promise<EngineChildLaunch> => {
      const found = (ports.launch ?? ((ref, args) => engineChildEntryArgv(ref.root, RUN_CHILD_ENTRY.name, RUN_CHILD_ENTRY.source, args, undefined, { log })))(tree, [], log);
      if (input.work) await requireDetachedWorkEntry(found, input.work.kind);
      if (input.work?.recheck !== undefined) requireProofRecheckEngine(tree.root);
      return found;
    };
    let engine = await chooseEngine();
    if (!engine) return unavailable("no current engine tree for main");
    engineSha = engine.sha;
    const engineResolvedAt = clock();
    engineMs = engineResolvedAt - launchStartedAt;
    const entry = await entryOf(engine);
    const entryResolvedAt = clock();
    entryMs = entryResolvedAt - engineResolvedAt;
    const admitted = await input.plan();
    // W1-T13691: a task the public plan holds never reads the ops catalog, so its child is offered nothing.
    const kept = admitted.plan.tasks.some((task) => (task as { id?: unknown } | null)?.id === input.taskId)
      ? undefined : (ports.opsOffer ?? keptOpsCatalogBlobsForChildUncapped)(input.taskId);
    // W1-T15145: judge the offer ceiling before the spec says a pipe is offered or any byte reaches the child.
    // A refused offer is ledgered once with the ceiling it breached, and the child reads the catalog from GitHub as it would
    // with no offer (W1-T14368).
    const offer = kept && kept.length > OPS_CATALOG_MAX_OFFER_BYTES ? undefined : kept;
    if (kept && !offer) {
      log(RUN_CHILD_OPS_BLOBS_UNSENT_STEP, { task_id: input.taskId, run_id: runId,
        reason: `the offer of ${kept.length} bytes is above OPS_CATALOG_MAX_OFFER_BYTES (${OPS_CATALOG_MAX_OFFER_BYTES} bytes)` });
    }
    dir = runDir(input.stateRoot, runId);
    launch = { ...entry, argv: [...entry.argv, "--run-dir", dir] };
    log(CHILD_ENTRY_SPAWNED_STEP, childEntrySpawnedRow(RUN_CHILD_ENTRY.name, "run", launch));
    const admissionStartedAt = clock();
    planMs = admissionStartedAt - entryResolvedAt;
    const waited = await reserveWhilePending(input, ports, launch.kind, runId, clock, log);
    admittedAt = clock();
    admissionWaitMs = admittedAt - admissionStartedAt;
    if (!("held" in waited)) return waited;
    reservation = waited.held;
    // W1-T10001: the wait can outlast a PAUSE that began meanwhile; no child starts past it. It takes the abandoned path:
    // no claim, no run directory, no run.start, no strike, and never in-process under the hold.
    // W1-T14916: the same holds for a release of the caller's drain lock: a retired daemon starts no child, which would
    // inherit no spawn scope of its own.
    const retiredBy = workerSpawnRetiredBy();
    const hold = retiredBy !== undefined ? { control: "retired" as const, detail: retiredBy } : (ports.workerAdmissionHold ?? (() => {
      const stop = stopDetail(input.root);
      if (stop !== undefined) return { control: "STOP" as const, detail: stop };
      const pause = pauseDetail(input.root);
      return pause === undefined ? undefined : { control: "PAUSE" as const, detail: pause };
    }))();
    if (hold) {
      reservation.releaseOccupancy();
      reservation = undefined;
      log(RUN_CHILD_SPAWN_WITHHELD_STEP, { task_id: input.taskId, run_id: runId,
        hold: hold.control === "retired" ? `retired: ${hold.detail}` : `fleet ${hold.control} hold: ${hold.detail}` });
      return { started: false, abandoned: true, reason: "admission-abandoned", runId, waitedMs: 0 };
    }
    // A review may claim this head while the fix waits for memory. Recheck in the daemon, after admission,
    // before writing a run spec or starting a child; the child's own review mutex cannot see this claim.
    const reviewRun = input.work?.kind === "fix-dispatch" ? input.reviewInFlight?.() : undefined;
    if (reviewRun !== undefined) {
      reservation.releaseOccupancy();
      reservation = undefined;
      return { started: false, abandoned: true, reason: "review-in-flight", reviewRun, runId, waitedMs: admissionWaitMs };
    }
    // W1-T15455: the child's own claim never sees the review queue, so the daemon asks here whether reviews go first.
    const precedence = input.work?.kind === "fix-dispatch" ? input.reviewPrecedence?.() : undefined;
    if (precedence !== undefined) {
      reservation.releaseOccupancy();
      reservation = undefined;
      return { started: false, abandoned: true, reason: "review-precedence", detail: precedence, runId, waitedMs: admissionWaitMs };
    }
    // W1-T18968: the child asks this too, but only once it runs. A "no" here costs no start, and the granted memory goes
    // back at once, so no start behind it waits on a round that would not have run.
    const capacity = input.work?.kind === "fix-dispatch" ? input.fixCapacity?.(reservation.id) : undefined;
    if (capacity !== undefined) {
      reservation.releaseOccupancy();
      reservation = undefined;
      return { started: false, abandoned: true, reason: "fix-capacity", ...capacity, runId, waitedMs: admissionWaitMs };
    }
    // A held reservation spends any carried wait; a state root that refuses the removal fails the spawn like writeSpec would.
    rmSync(admissionWaitPath(input.stateRoot, input.taskId), { force: true });
    // Only now, with the reservation held: a waiting run leaves no spec-less directory behind (W1-T10000).
    mkdirSync(dir, { recursive: true });
    inFlightRunDirs.add(dir);
    // The spec names the revision the engine's record holds under the pin, never the one resolved before the wait.
    const runReservation = reservation;
    let pinned: Awaited<ReturnType<typeof pinEngineForRun>>;
    try {
      // No spec names the engine while the launch waits for memory, so a newer one can be published and this one removed.
      // The launch then moves to the newer one: a build that starts in the daemon instead holds every restart until it ends.
      const tried = new Set<string>();
      for (;;) {
        tried.add(engine.sourceHash);
        // The snapshot and the spec are written back to back, so a prune between them cannot take a snapshot a spec is about to name.
        const snapshot = writePlanSnapshot(input.stateRoot, admitted.plan.tasks);
        pinned = await pinEngineForRun(input.stateRoot, engine.sourceHash, runId, (current) => writeSpec(dir, {
          schema: RUN_CHILD_SCHEMA, taskId: input.taskId, runId, instance: defaultInstance(input.root).name,
          engine: current, planSnapshotPath: snapshot.path,
          reservationId: runReservation.id ?? "", options,
          ...(input.work ? { work: input.work } : {}),
          ...(offer ? { opsCatalogBlobsOffered: true } : {}),
          ...(input.work ? {} : { probeVerdictsServed: true }),
        } as RunChildSpec), ports.enginePin);
        if (!("unavailable" in pinned) || pinned.gone !== true) break;
        const newer = await chooseEngine();
        if (newer === undefined || tried.has(newer.sourceHash)) break;
        const newerEntry = await entryOf(newer);
        // The memory held was sized for this kind of entry (a bundle, or tsx from source, which needs more).
        if (newerEntry.kind !== launch.kind) break;
        replacedEngineSha ??= engineSha;
        engine = newer;
        launch = { ...newerEntry, argv: [...newerEntry.argv, "--run-dir", dir] };
      }
    } catch (error) {
      inFlightRunDirs.delete(dir);
      removeEmptyRunDir(dir);
      throw error;
    }
    if ("unavailable" in pinned) {
      inFlightRunDirs.delete(dir);
      removeEmptyRunDir(dir);
      throw new Error(pinned.unavailable);
    }
    engineSha = pinned.sha;
    const shareDivisor = await runChildInstallationShareDivisor();
    // W1-T14916: the pin and share waits can outlast the caller's drain release too, so the mark is read again at the
    // spawn itself. The abandoned path removes the prepared run directory (its spec and stderr name a run that never ran).
    let retiredAtSpawn = workerSpawnRetiredBy();
    const reservationPublished = reservation.published === true;
    const flowCheck = retiredAtSpawn !== undefined ? undefined : input.work === undefined
      ? flowWorkerLaunchHold("implement", reservationPublished) : input.beforeLaunch?.(reservationPublished);
    const flowHold = typeof flowCheck === "object" ? await flowCheck : flowCheck;
    if (typeof flowCheck === "object") retiredAtSpawn = workerSpawnRetiredBy();
    const spawnHold = retiredAtSpawn === undefined ? flowHold : `retired: ${retiredAtSpawn}`;
    if (spawnHold !== undefined) {
      inFlightRunDirs.delete(dir);
      rmSync(dir, { recursive: true, force: true });
      reservation.releaseOccupancy();
      reservation = undefined;
      log(RUN_CHILD_SPAWN_WITHHELD_STEP, { task_id: input.taskId, run_id: runId, hold: spawnHold });
      return { started: false, abandoned: true, reason: "admission-abandoned", runId, waitedMs: 0 };
    }
    stderrFd = openSync(join(dir, RUN_CHILD_STDERR_FILE), "a");
    // The daemon's growth percent rides the child's command line: NODE_OPTIONS refuses it (daemon-memory-policy.ts).
    spawnedAt = clock();
    child = (ports.spawn ?? defaultRunChildSpawn)(process.execPath, [...nodeArgs, ...launch.argv], {
      // W1-T13179: beside the divisor, the registry file this daemon read at its start and its wait bound.
      cwd: launch.cwd, env: withRunChildAllocator({ ...(ports.env ?? process.env), [INSTALLATION_SHARE_DIVISOR_ENV]: String(shareDivisor), ...runChildInstallationEnv() }),
      stderrFd, ...(offer ? { offerPipe: true as const } : {}), ...(input.work ? {} : { verdictPipe: true as const }),
    });
    if (child.pid === undefined) throw new Error("the run child has no pid (spawn failed)");
    rankChildForOutOfMemory(child.pid, "worker", log, ports.outOfMemory);
    void lowerRunChildPriority(child.pid, log, ports.priority);
    reservation.bindRoot(child.pid);
    startTicks = childIdentity(child.pid, ports.probe)?.startTicks;
    if (offer) offerOpsCatalogBlobs(child, offer, { task_id: input.taskId, run_id: runId }, log);
    const verdictPipe = input.work ? undefined : child.stdio?.[PROBE_VERDICTS_FD];
    if (verdictPipe instanceof Duplex) {
      serveProbeVerdicts(verdictPipe, ports.probeVerdicts ?? PROCESS_PROBE_VERDICTS);
      if (verdictPipe instanceof Socket) verdictPipe.unref(); // a build outlives its daemon, so it must not hold the daemon open
    }
  } catch (error) {
    inFlightRunDirs.delete(runDir(input.stateRoot, runId));
    try {
      reservation?.releaseOccupancy();
    } catch (releaseError) {
      void releaseError; // Best effort: the original failure is the one to report.
    }
    return unavailable(`the run child could not be started: ${reasonOf(error)}`);
  } finally {
    if (stderrFd !== undefined) closeSync(stderrFd);
  }
  child.unref();
  const pid = child.pid as number;
  let exited = false;
  child.once("exit", () => { exited = true; });
  const held = reservation as LearnedReservation;
  const abortPorts: AbortRunChildPorts = {
    ...ports.abort, knownPid: () => (exited ? undefined : pid), probe: ports.probe, log, clock: ports.abort?.clock ?? clock,
  };
  const abort = (): Promise<AbortRunChildOutcome> => abortRunChild(dir, abortPorts);
  log(RUN_CHILD_SPAWNED_STEP, {
    task_id: input.taskId, run_id: runId, child_pid: pid, entry_kind: launch.kind, entry_reason: launch.reason, engine_sha: engineSha,
    ...(replacedEngineSha === undefined ? {} : { replaced_engine_sha: replacedEngineSha }), node_args: nodeArgs,
  });
  const onAbort = (): void => {
    abort().catch((error: unknown) => log(RUN_CHILD_ABORT_STEP, { task_id: input.taskId, run_id: runId, error: reasonOf(error) }));
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  let detach: (() => void) | undefined;
  let heartbeatObserved = false;
  const settled = awaitRunChild({
    taskId: input.taskId, runId, dir, child, entryKind: launch.kind, probe: ports.probe, pollMs: ports.pollMs ?? RUN_CHILD_POLL_MS, watch: ports.watch !== false, log,
    onWatch: (stop) => { detach = stop; },
    onStatus: () => {
      if (heartbeatObserved) return;
      heartbeatObserved = true;
      log("run_child.launch_segments", {
        task_id: input.taskId, run_id: runId, lane: input.lane ?? "implement",
        engine_ms: engineMs, entry_ms: entryMs, entry_kind: launch.kind, entry_reason: launch.reason,
        plan_ms: planMs, admission_wait_ms: admissionWaitMs, setup_ms: spawnedAt - admittedAt,
        spawn_to_heartbeat_ms: clock() - spawnedAt,
      });
    },
    onEnd: () => {
      inFlightRunDirs.delete(dir);
      input.signal?.removeEventListener("abort", onAbort);
      try {
        held.releaseOccupancy();
        prunePlanSnapshots(input.stateRoot);
        pruneTerminalRunDirs(input.stateRoot, input.work ? "work-" : "run-", RUN_CHILD_RUN_DIRS_KEPT);
      } catch (error) {
        log(RUN_CHILD_FALLBACK_STEP, { task_id: input.taskId, run_id: runId, reason: `settle cleanup failed: ${reasonOf(error)}` });
      }
    },
  });
  return { started: true, runId, dir, pid, ...(startTicks === undefined ? {} : { startTicks }), reservationId: held.id, settled, abort, acknowledge: settlementReceipt(input.taskId, runId, log),
    detach: () => { input.signal?.removeEventListener("abort", onAbort); detach?.(); } };
}

/** The run ids this process has sent a stop to and still awaits. A child hears a stop only once its modules have loaded, so one
 *  stopped earlier leaves no status, and only the sender can say that it was not lost. */
const stopsSent = new Set<string>();

interface AwaitRunChild {
  taskId: string;
  runId: string;
  dir: string;
  child?: ChildProcess;
  entryKind?: RunChildEntryKind;
  probe?: RunChildProbe;
  pollMs: number;
  watch: boolean;
  log: Log;
  onEnd: () => void;
  onWatch?: (stop: () => void) => void;
  onStatus?: () => void;
}

/**
 * The daemon's `runOne` promise for one child: it settles from `status.json` (an `fs.watch` with a poll fallback) and from the
 * child's exit. A terminal `done` resolves its result; `failed` and `aborted` reject with the error the settle loop classifies
 * (`fromRunChildFailure`); a child gone with a non-terminal status is LOST: `run_child.lost` with its stderr tail, then a rejection,
 * the path a crashed in-process run takes. Timers and the watcher are `unref`'d, so they never hold the daemon open.
 */
function awaitRunChild(a: AwaitRunChild): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    let done = false;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let watcher: FSWatcher | undefined;
    const stderrPath = join(a.dir, RUN_CHILD_STDERR_FILE);
    const finish = (settle: () => void): void => {
      if (done) return;
      done = true;
      clearInterval(timer);
      watcher?.close();
      a.onEnd();
      settle();
      stopsSent.delete(basename(a.dir));
    };
    const lost = (detail: string): void => {
      if (done) return;
      let settlementError: string | undefined;
      const started = existsSync(join(a.dir, RUN_CHILD_STATUS_FILE)); // read before the parent writes that file itself
      const stoppedBeforeStart = !started && stopsSent.has(basename(a.dir)) ? { stopped_before_start: true } : {};
      try {
        recordParentSettlement(a.dir, detail, a.child?.pid, a.entryKind, a.probe);
      } catch (error) {
        const reason = reasonOf(error);
        settlementError = reason;
      }
      finish(() => {
        const stderrTail = readFileTail(stderrPath);
        a.log(RUN_CHILD_LOST_STEP, {
          task_id: a.taskId, run_id: a.runId, detail, exit_code: exit?.code ?? null, exit_signal: exit?.signal ?? null,
          stderr_tail: stderrTail, ...stoppedBeforeStart,
          ...(settlementError === undefined ? {} : { settlement_error: settlementError }),
        });
        const loss = classifyRunChildLoss({ detail, stderr_tail: stderrTail, ...stoppedBeforeStart });
        // W1-T9854: a child that could not load its modules never started. Its engine failed it, so the daemon waits and tries
        // again; the row above still counts it as lost. The message names no run: the daemon reports each cause once.
        const unloadable = started ? undefined : moduleLoadLoss(stderrTail);
        reject(unloadable === undefined
          ? new RunChildLostError(`run child ${a.runId} lost: ${detail}`, loss)
          : Object.assign(new RunChildLostError(`run child lost: ${unloadable}`, loss), { reasonClass: "blocked_toolchain" as const }));
      });
    };
    const settleTerminal = (status: RunChildStatus): void => {
      if (status.state === "done") {
        if (status.result) finish(() => resolve(status.result as RunResult));
        else lost("the child reported done without a result");
        return;
      }
      const settlement = fromRunChildFailure(status.failure ?? {
        class: status.state === "aborted" ? "aborted" : "unknown", reasonClass: status.state,
        message: `the run child ended ${status.state} without a failure`,
      });
      if (settlement.kind === "error") finish(() => reject(settlement.error));
      else lost(settlement.detail);
    };
    const check = (): void => {
      if (done) return;
      boundStderrLog(stderrPath);
      const read = readStatus(a.dir);
      if (read.ok) a.onStatus?.();
      if (read.ok && isTerminalState(read.value.state)) return settleTerminal(read.value);
      if (exit !== undefined) {
        return lost(`the child exited (${exit.code ?? exit.signal}) in state ${read.ok ? read.value.state : `unreadable: ${read.detail}`}`);
      }
      const classified = classifyRunDir(a.dir, a.probe);
      if (classified.kind === "lost" || classified.kind === "dead") {
        // The status was read BEFORE the pid probe: a child that wrote `done` and exited in between reads as gone. Re-read first.
        const settledSince = readStatus(a.dir);
        if (settledSince.ok) a.onStatus?.();
        if (settledSince.ok && isTerminalState(settledSince.value.state)) return settleTerminal(settledSince.value);
        lost(classified.detail ?? classified.kind);
      }
    };
    a.child?.once("exit", (code, signal) => { exit = { code, signal }; check(); });
    a.child?.once("error", (error) => {
      exit = { code: null, signal: null };
      lost(`spawn error: ${reasonOf(error)}`);
    });
    const timer = setInterval(check, a.pollMs);
    timer.unref();
    if (a.watch) {
      try {
        watcher = fsWatch(a.dir, () => check());
        watcher.unref();
        watcher.on("error", () => {}); // The poll above is the fallback; a watcher that errors is simply not a reader.
      } catch (error) {
        void error; // No watch support here: the poll above is the only reader, which is what it is for.
      }
    }
    a.onWatch?.(() => { done = true; clearInterval(timer); watcher?.close(); });
    check();
  });
}

export interface AbortRunChildPorts {
  /** The pid the caller started and has not seen exit; absent, the pid comes from a LIVE status (identity proven, never a bare pid). */
  knownPid?: () => number | undefined;
  /** Signals the process GROUP of `pgid`. The default is the worker containment's `killProcessGroup`. */
  kill?: (pgid: number, signal: NodeJS.Signals) => void;
  /** The run's learned teardown time (the yield-cost history). Absent, the abort waits for the status or the loss: no fixed timeout. */
  teardownMs?: () => number | undefined;
  wait?: (ms: number) => Promise<void>;
  clock?: () => number;
  pollMs?: number;
  probe?: RunChildProbe;
  log?: Log;
}

export type AbortRunChildOutcome =
  | { signalled: false; reason: string }
  | { signalled: true; ended: "terminal" | "lost"; killed: boolean };

/**
 * ADR 0007 A.7: SIGTERM to the child's process group. The child's handler stops at its next safe point, writes `aborted` and exits.
 * SIGKILL to the group follows only once the run's learned teardown time has passed without a terminal status; with no history it
 * never kills, and waits for the status or the loss. Resolves once the child has ended.
 */
export async function abortRunChild(dir: string, ports: AbortRunChildPorts = {}): Promise<AbortRunChildOutcome> {
  const kill = ports.kill ?? killProcessGroup;
  const clock = ports.clock ?? Date.now;
  const wait = ports.wait ?? ((ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  let pid = ports.knownPid?.();
  if (pid === undefined) {
    const classified = classifyRunDir(dir, ports.probe);
    if (classified.kind !== "live" || !classified.status) {
      return { signalled: false, reason: `the run directory is ${classified.kind}${classified.detail ? `: ${classified.detail}` : ""}` };
    }
    pid = classified.status.identity.pid;
  }
  const live = (): boolean => (ports.knownPid ? ports.knownPid() !== undefined : classifyRunDir(dir, ports.probe).kind === "live");
  const budgetMs = ports.teardownMs?.();
  kill(pid, "SIGTERM");
  stopsSent.add(basename(dir));
  const startedAt = clock(); // the teardown allowance runs from the signal, never from before it
  ports.log?.(RUN_CHILD_ABORT_STEP, { run_id: basename(dir), child_pid: pid, signal: "SIGTERM", teardown_ms: budgetMs ?? null });
  let killed = false;
  for (;;) {
    const status = readStatus(dir);
    if (status.ok && isTerminalState(status.value.state)) return { signalled: true, ended: "terminal", killed };
    if (!live()) return { signalled: true, ended: "lost", killed };
    if (!killed && budgetMs !== undefined && clock() - startedAt >= budgetMs) {
      kill(pid, "SIGKILL");
      killed = true;
      ports.log?.(RUN_CHILD_ABORT_STEP, { run_id: basename(dir), child_pid: pid, signal: "SIGKILL", waited_ms: clock() - startedAt });
    }
    await wait(ports.pollMs ?? RUN_CHILD_ABORT_POLL_MS);
  }
}

export interface AdoptedRunChild extends RunChildHandle {
  taskId: string;
  /** W1-T9114: set for a child that hosts detached work, never for a build run; the daemon keeps it out of the lane pool. */
  work?: DetachedWorkSpec;
}

function settlementReceipt(taskId: string, runId: string, log: Log): NonNullable<RunChildHandle["acknowledge"]> {
  let acknowledged = false;
  return (outcome) => {
    if (acknowledged) return;
    log("run_child.settled", { task_id: taskId, run_id: runId, outcome: outcome.status,
      ...(outcome.status === "fulfilled" ? { verdict: outcome.value.verdict } : {
        reason: reasonOf(outcome.reason), ...(outcome.reason instanceof RunChildLostError ? { loss: outcome.reason.loss } : {}),
      }) });
    acknowledged = true;
  };
}

/** W1-T14662: why {@link adoptRunChildren} would pass over a run directory; `live` says whether a misidentified one is counted. */
export type RunChildAdoptionRefusal =
  | { reason: "probe" | "settled" | "spec_unreadable" | "other_instance" }
  | { reason: "misidentified"; live: boolean; spec: RunChildSpec }
  | { reason: "work_malformed"; spec: RunChildSpec }
  | { reason: "unreadable"; spec: RunChildSpec; detail: string | undefined };

type RunChildAdoptionAssessment =
  | { refusal: RunChildAdoptionRefusal }
  | { refusal?: undefined; spec: RunChildSpec; classified: RunDirClassification; work: DetachedWorkSpec | undefined };

interface RunChildAdoptionQuestion { instance: string; settledRunIds: ReadonlySet<string>; probe?: RunChildProbe }

/** Boot adoption's guards over one run directory, in the order it has always read them; the reads ride on an adopted verdict. */
function assessRunChildAdoption(dir: string, input: RunChildAdoptionQuestion): RunChildAdoptionAssessment {
  const name = basename(dir);
  if (name.startsWith("probe-")) return { refusal: { reason: "probe" } };
  if (input.settledRunIds.has(name)) return { refusal: { reason: "settled" } };
  const spec = readSpec(dir);
  if (!spec.ok) return { refusal: { reason: "spec_unreadable" } };
  if (spec.value.instance !== input.instance) return { refusal: { reason: "other_instance" } };
  // A LIVE process under a directory whose spec names another run is a misidentified child; a dead one is only debris.
  if (spec.value.runId !== name) {
    return { refusal: { reason: "misidentified", live: classifyRunDir(dir, input.probe).kind === "live", spec: spec.value } };
  }
  const classified = classifyRunDir(dir, input.probe);
  const work = readWorkSpec(dir);
  // A spec naming work this reader cannot read is never adopted as a build run: that would give a review a lane.
  if (work === "malformed") return { refusal: { reason: "work_malformed", spec: spec.value } };
  if (classified.kind === "unreadable") return { refusal: { reason: "unreadable", spec: spec.value, detail: classified.detail } };
  return { spec: spec.value, classified, work };
}

/** W1-T14662: undefined when boot adoption would reattach the run in `dir`, else why not. Reads only; adopts nothing. */
export function runChildAdoptionRefusal(dir: string, input: RunChildAdoptionQuestion): RunChildAdoptionRefusal | undefined {
  return assessRunChildAdoption(dir, input).refusal;
}

/**
 * W1-T14662: a successor booting now would reattach this run child live with its reservation: run-child mode `on` or `auto`
 * (the modes whose boot adopts), a directory under the state root's `runs/`, the guards {@link adoptRunChildren} and
 * {@link adoptRunChildReservation} apply, and a live process. Reads only: nothing is adopted or reserved by asking.
 */
export function runChildHandsOver(
  dir: string, input: RunChildAdoptionQuestion & { mode: RunChildMode | undefined; stateRoot: string },
): boolean {
  // Boot adoption reads only `<state>/runs/`: a directory anywhere else is never reattached.
  if ((input.mode !== "on" && input.mode !== "auto") || dirname(dir) !== join(input.stateRoot, "runs")) return false;
  return runChildAdoptionRefusal(dir, input) === undefined && runChildReservationAdoptable(dir, input.probe) !== undefined;
}

/**
 * W1-T14662: the composition root's adoptability question for `DaemonDeps.runChildAdoptable`, built once per boot. The mode
 * is read at each ask (a successor reads it at its own boot); the instance name once, on the first ask.
 */
export function runChildAdoptableAt(boot: {
  stateRoot: string; readMode: () => RunChildMode | undefined; instance: () => string;
  settledRunIds: ReadonlySet<string>; probe?: RunChildProbe;
}): (dir: string) => boolean {
  let instance: string | undefined;
  return (dir) => runChildHandsOver(dir, { mode: boot.readMode(), stateRoot: boot.stateRoot,
    instance: instance ??= boot.instance(), settledRunIds: boot.settledRunIds, probe: boot.probe });
}

/** Reattach this instance's unfinished runs before boot sweeps can mistake their workers for orphans. */
export function adoptRunChildren(input: {
  stateRoot: string; instance: string; log: Log; settledRunIds: ReadonlySet<string>;
}, ports: { probe?: RunChildProbe; pollMs?: number; watch?: boolean; clock?: () => number;
  reserve?: typeof adoptRunChildReservation } = {}): AdoptedRunChild[] {
  const root = join(input.stateRoot, "runs");
  // W1-T9087: every pass ledgers what it saw, so `auto` can tell a boot that adopted every live child from one that never looked.
  const pass = { live: 0, adopted: 0, unreadable: 0, misidentified: 0 };
  const adopted: AdoptedRunChild[] = [];
  for (const entry of existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    const assessed = assessRunChildAdoption(dir, { instance: input.instance, settledRunIds: input.settledRunIds, probe: ports.probe });
    const refusal = assessed.refusal;
    if (refusal?.reason === "misidentified" && refusal.live) {
      pass.live += 1;
      pass.misidentified += 1;
      input.log("run_child.adoption_misidentified", { run_id: entry.name, spec_run_id: refusal.spec.runId, task_id: refusal.spec.taskId });
    }
    if (refusal?.reason === "work_malformed") {
      pass.unreadable += 1;
      input.log("run_child.adoption_unreadable", { task_id: refusal.spec.taskId, run_id: refusal.spec.runId, reason: "work spec malformed or of an unknown kind" });
    }
    if (refusal?.reason === "unreadable") {
      pass.unreadable += 1;
      input.log("run_child.adoption_unreadable", { task_id: refusal.spec.taskId, run_id: refusal.spec.runId, reason: refusal.detail });
    }
    if (assessed.refusal !== undefined) continue;
    const { classified, work } = assessed;
    const { taskId, runId } = assessed.spec;
    const pid = classified.status?.identity.pid ?? 0;
    const reservation = classified.kind === "live"
      ? (ports.reserve ?? adoptRunChildReservation)(dir, { ledger: { root: join(input.stateRoot, "..") } }, ports.probe) : undefined;
    if (classified.kind === "live") {
      pass.live += 1;
      pass.adopted += 1;
      input.log("run_child.adopted", {
        task_id: taskId, run_id: runId, pid, engine_sha: classified.status!.engineSha,
        age_ms: Math.max(0, (ports.clock ?? Date.now)() - statSync(dir).birthtimeMs),
      });
    }
    let detach: (() => void) | undefined;
    const settled = awaitRunChild({
      taskId, runId, dir, probe: ports.probe, pollMs: ports.pollMs ?? RUN_CHILD_POLL_MS,
      watch: ports.watch !== false, log: input.log, onWatch: (stop) => { detach = stop; }, onEnd: () => { reservation?.releaseOccupancy(); },
    });
    // Boot does more work before the pool attaches its handlers; retain the rejection on the handle.
    void settled.catch((error: unknown) => { void error; /* The pool owns and classifies this rejection. */ });
    const startTicks = classified.kind === "live" ? classified.status.identity.startTicks : undefined;
    adopted.push({ started: true, taskId, runId, dir, pid, ...(startTicks === undefined ? {} : { startTicks }), reservationId: assessed.spec.reservationId || undefined, settled,
      readPhase: () => readOwnedChildPhase(dir, runId), ...(work ? { work } : {}),
      acknowledge: settlementReceipt(taskId, runId, input.log), detach: () => detach?.(), abort: () => abortRunChild(dir, { probe: ports.probe, log: input.log }) });
  }
  input.log(RUN_CHILD_ADOPTION_PASS_STEP, pass);
  return adopted;
}

// ── W1-T9114: reviews and detached sweep actions as run children ──────────────────────────────────
// ADR 0007 A.6: the daemon "exits once its in-process work has drained (reviews and detached sweep actions)". A kind that runs as a
// run child under the same contract is drained by nothing: a booting daemon adopts it. WHERE a kind runs is read from the table
// below through `detachedWorkPlacement`, never from a list kept at the drain site.

/**
 * The detached-action kinds, restated here so this module takes no import edge to the sweep hub (the affected-suite reach census
 * counts type-only edges). The sweep's own `DetachedActionKind` is checked against `DETACHED_WORK_KINDS` by the inventory test.
 */
type DetachedActionKind = "fix-dispatch" | "retro" | "auto-triage" | "ci-learning" | "measurement-cadence" | "benchmark-cohort"
  | "light-pass-action" | "plan-task-move" | "test-probe" | "pass-upkeep";

/** Every in-process unit a restart drains today: the detached-action kinds, and the review registry. */
export type DetachedWorkKind = DetachedActionKind | "review";

/** Structural copy of the sweep's `DetachedWorkHost`: `installDetachedWorkHost` checks this value against the original. */
export interface DetachedWorkChildHost {
  hosts: ReadonlySet<string>;
  mode: () => "off" | "shadow" | "on";
  spawnReview: (input: {
    pr: { prNumber: number; headSha: string; taskId?: string; isPlanFiling?: boolean; excludeProviders?: readonly WorkerProviderId[] };
    reviewKey: string;
    reviewAttemptId: string | undefined;
    planLane?: boolean;
    admittedAtMs?: number;
    /** W1-T18278: the reading this review was chosen from showed no pass on the head. */
    noPassWhenChosen?: boolean;
    recheck?: ProofRecheck;
    beforeLaunch?: SpawnRunChildInput["beforeLaunch"];
  }) => Promise<{ runId: string; pid?: number; startTicks?: string; reservationId?: string; settled: Promise<unknown>; abort?: () => Promise<unknown>; readPhase?: () => string | undefined; acknowledge?: (outcome: PromiseSettledResult<never>) => void } | undefined>;
  /** W1-T18279: `spawnReview` for a proof re-check, which `recheck` names. */
  spawnRecheck: DetachedWorkChildHost["spawnReview"];
  /** Starts a fix child, refuses abandoned admission, or returns `undefined` when it stays in process. */
  spawnFix: (input: {
    pr: { prNumber: number; headSha: string; taskId?: string };
    fixKey: string;
    /** The typed decision envelope (sweep.ts `FixDispatchEnvelope`); this module only carries it into `spec.json`, plain JSON. */
    envelope: object;
    /** W1-T13440: told the run id and an abort while the child waits for its reservation. */
    onPending?: (pending: RunChildPending) => void;
    /** Re-reads the exact-head review claim in the daemon after child admission. */
    reviewInFlight?: () => string | undefined;
    /** W1-T15455: asked after child admission: why the round yields to waiting reviews, or `undefined`. */
    reviewPrecedence?: () => string | undefined;
    /** W1-T18968: asked after child admission: why the child would refuse itself on memory, or `undefined`. */
    fixCapacity?: SpawnRunChildInput["fixCapacity"];
    beforeLaunch?: SpawnRunChildInput["beforeLaunch"];
  }) => Promise<{ runId: string; pid?: number; settled: Promise<unknown>; acknowledge?: (outcome: PromiseSettledResult<never>) => void } | RunChildAbandoned | undefined>;
  spawnRetro: (input: { decision: Record<string, unknown> }) => ReturnType<DetachedWorkChildHost["spawnFix"]>;
}

/** `off`: everything in process. `shadow`: a probe round-trips the contract, the work stays in process. `on`: moved kinds are children. */
export type DetachedWorkMode = "off" | "shadow" | "on";

/** The review a detached child runs: `rmd review`'s options, `onPhase` included so its posted phase reaches status.json. */
export type DetachedReviewCommand = (prArg: string, rest: string[], opts: {
  executionMode: "semantic"; planOnlyFiling?: boolean; reviewAttemptId?: string; onPhase?: (phase: string) => void;
  excludeProviders?: readonly WorkerProviderId[]; noPassWhenChosen?: boolean;
}) => Promise<number>;

/**
 * W1-T3618 — reads reviewer-code freshness in FRONT of `next` (production: `reviewCommand`), so a
 * stale reading calls `next` zero times for the PR it guards: no worktree materializes, no proof
 * executes, no reviewer spawns. Previously this read happened LAST, inside `runReview`, after all
 * of that had already run.
 *
 * W1-T3697 — READS ONCE PER `call()`, NOT ONCE PER PASS. The original shape cached the first read
 * for the rest of the pass, on the reasoning that the fact "cannot change mid-pass" — but it can:
 * origin/main advances while a pass is still working through its PR list, and a pass that BEGINS
 * fresh and goes stale mid-flight is exactly the shape W1-T3618's own measurement recorded (four
 * withholds inside one cycle that began fresh at its top). A once-per-pass cache can only ever see
 * a pass that was ALREADY stale before its first PR — structurally rare — so the counter it drives
 * stayed at zero while the late W1-T228 guard kept discarding full-price verdicts underneath it.
 * Re-reading before every PR trades one `git fetch` per PR (cheap; `checkReviewerCodeFreshness`'s
 * own network call) for catching the transition the cache was blind to — the transition is exactly
 * what makes the expensive path (materialize + prove + spawn) worth skipping.
 *
 * `reviewCommand`'s own late guard (W1-T228, `reviewerCodePublicationRefusal`) is UNCHANGED and
 * stays the fail-closed floor for any PR this earlier gate misses; this is additive, not a
 * replacement. Extracted so a test can drive it against a counting fake, never a real `gh`/git call.
 * W1-T12824: the sweep and the run child's review both call it, through buildReviewerCodeFreshnessGate in src/run-task.ts.
 */
export type FreshTreeEntry = { kind: "bundle" | "tsx" | "unknown"; reason: string };
export type FreshTreeExit = { cause: string; signal?: string; errorClass?: string };

/** W1-T3723 — runs `rmd review` from a fresh worktree instead of skipping a stale-code PR. Returns `undefined` when it could not
 *  run at all, so the caller falls back to the original skip and W1-T3691's recurrence ladder stays the floor. W1-T4055: `onFailure`
 *  receives WHY, bounded. */
export type FreshTreeReview = (
  prArg: string,
  rest: string[],
  freshness: Extract<ReviewerCodeFreshness, { status: "stale" }>,
  onFailure?: (failure: string) => void,
  onEntry?: (entry: FreshTreeEntry) => void,
  onExit?: (exit: FreshTreeExit) => void,
  onPhase?: (phase: string) => void,
) => Promise<number | undefined>;

export type ReviewerCodeStartGate<D> = {
  call: (prArg: string, rest: string[], deps: D) => Promise<number>;
  /** The sha pair the FIRST time THIS PASS'S freshness reads came back stale (there can be many,
   *  one per `call()`), or `undefined` when every read so far came back fresh, no PR reached the
   *  gate this pass, or every stale-looking read was actually unreadable. */
  staleThisPass: () => { oldSha: string; newSha: string } | undefined;
  /** W1-T12227: the stale path alone. `undefined` when no fresh tree could run, so no reviewer started. */
  fromFreshTree: (prArg: string, rest: string[], deps: D, stale: StaleReviewerCode) => Promise<number | undefined>;
};

type StaleReviewerCode = Extract<ReviewerCodeFreshness, { status: "stale" }>;

/** W1-T12227: the one decision of where a review runs, taken on one reading before any reviewer spend. A stale reading
 *  runs it from a fresh tree; a fresh or unreadable one runs it in this process, with that reading as its start reading. */
export async function decideReviewPath<T>(
  readFreshness: () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>,
  inProcess: (start: ReviewerCodeFreshness) => Promise<T>,
  fromFreshTree: (stale: StaleReviewerCode) => Promise<T>,
): Promise<T> {
  const freshness = await readFreshness();
  return freshness.status === "stale" ? fromFreshTree(freshness) : inProcess(freshness);
}

const STALE_AT_OWN_START = "reviewer-stale-at-start";
const VERDICT_CAUSES: ReadonlySet<string> = new Set(["verdict-failure", "verdict-pending", "verdict-not-success"]);
const NO_VERDICT_CAUSES: ReadonlySet<string> = new Set(["closed-before-review", "left-to-person", "review-claim-held", "own-task-record-missing"]);

/** W1-T12226: `verdict` when the child posted its verdict status, `no_verdict` when it correctly had nothing to post. */
function freshTreeEndedAs(code: number, cause: string): "verdict" | "no_verdict" | "defect" {
  if (code === 0 || (code === 1 && VERDICT_CAUSES.has(cause))) return "verdict";
  return code === 2 && NO_VERDICT_CAUSES.has(cause) ? "no_verdict" : "defect";
}

export function reviewerCodeStartGate<D extends object>(
  readFreshness: () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>,
  log: (step: string, extra?: Record<string, unknown>) => void,
  next: (prArg: string, rest: string[], deps: D & { reviewStartFreshness?: ReviewerCodeFreshness }) => Promise<number>,
  childFlags: (deps: D) => string[],
  reviewFromFreshTree?: FreshTreeReview,
  /** W1-T17843: the caller's phase observer, so a review in a fresh tree reports to it as one in this process does. */
  phaseObserver: (deps: D) => ((phase: string) => void) | undefined = () => undefined,
): ReviewerCodeStartGate<D> {
  let firstStale: { oldSha: string; newSha: string } | undefined;
  const fromFreshTree: ReviewerCodeStartGate<D>["fromFreshTree"] = async (prArg, rest, reviewDeps, freshness) => {
    firstStale ??= { oldSha: freshness.codeSha, newSha: freshness.originMainSha };
    const staleFields = (read: typeof freshness) =>
      ({ pr: prArg, code_sha: read.codeSha, origin_main_sha: read.originMainSha, changed_paths: read.changedPaths?.length });
    const stale = staleFields(freshness);
    // MOVE THE WORK, NOT THE CODE. Six pull requests once sat unreviewed for over an hour
    // behind a one-commit lag, and the only recovery was a process restart that a
    // multi-instance host then refused. A review does not need this process's modules — it
    // needs FRESH ones, and a subprocess out of a worktree at origin/main has them.
    if (reviewFromFreshTree) {
      // W1-T4055 — WHY, NOT ONLY WHETHER. 52 of 53 fresh-tree reviews once exited non-zero with
      // nothing but an exit code ledgered; the cause is what the next fix needs.
      const childArgs = [...rest, ...childFlags(reviewDeps)];
      const attempt = async (read: typeof freshness) => {
        let failure: string | undefined;
        let entry: FreshTreeEntry = { kind: "unknown", reason: "launcher-did-not-report" };
        let exit: FreshTreeExit = { cause: "not-reported" };
        const code = await reviewFromFreshTree(prArg, childArgs, read, (why) => { failure = why; }, (choice) => { entry = choice; }, (ended) => { exit = ended; }, phaseObserver(reviewDeps));
        return { code, failure, entry, exit, stale: staleFields(read) };
      };
      let ran = await attempt(freshness);
      let retry: Record<string, unknown> = {};
      // W1-T12226: main moved after the tree was cut, so the child ended before its reviewer (W1-T12227). One newer tree, never a loop.
      if (ran.code !== undefined && ran.code !== 0 && ran.exit.cause === STALE_AT_OWN_START) {
        const again = await Promise.resolve(readFreshness()).catch((): undefined => undefined); // unreadable: keep the first child's end
        if (again?.status === "stale" && again.originMainSha !== freshness.originMainSha) {
          const second = await attempt(again);
          if (second.code !== undefined) { retry = { retried_after: STALE_AT_OWN_START, retry_of_origin_main_sha: freshness.originMainSha }; ran = second; }
        }
      }
      const { code, failure, entry, exit } = ran;
      if (code !== undefined) {
        const endedAs = freshTreeEndedAs(code, exit.cause);
        const why = code === 0 ? {} : {
          ...(endedAs === "defect" ? { failure: failure ?? "no failure reported" } : {}), exit_cause: exit.cause,
          ...(exit.signal === undefined ? {} : { exit_signal: exit.signal }),
          ...(exit.errorClass === undefined ? {} : { exit_error_class: exit.errorClass }),
        };
        log("review.ran_from_fresh_tree", {
          ...ran.stale, exit_code: code, ended_as: endedAs, entry_kind: entry.kind, entry_reason: entry.reason, ...why, ...retry,
        });
        return code;
      }
      // COULD NOT RUN — fall through to the original skip rather than judging with stale
      // code. W1-T3691's recurrence ladder still sees the skip and still escalates.
      const reason = failure ?? "no reason reported";
      log("review.skipped_stale_reviewer_code", { ...stale, fresh_tree: "unavailable", fresh_tree_reason: reason });
      return undefined;
    }
    log("review.skipped_stale_reviewer_code", stale);
    return undefined;
  };
  return {
    // Read fresh for THIS PR, immediately before the spend it guards — never cached across the pass (W1-T3697).
    // Operator ruling 2026-10-06: the reading is the review's START reading, which the post-time guard judges against.
    call: (prArg, rest, reviewDeps) => decideReviewPath(readFreshness,
      (start) => next(prArg, rest, { ...reviewDeps, reviewStartFreshness: start }),
      async (stale) => (await fromFreshTree(prArg, rest, reviewDeps, stale)) ?? 0),
    fromFreshTree,
    staleThisPass: () => firstStale,
  };
}

/** W1-T11151: a review as a run child's work. In a child, `reportReviewPhase` has no observer, so the phase writer is passed down. */
export async function runDetachedReview(work: DetachedWorkSpec, ctx: { runId: string; taskId: string; onPhase?: (phase: string) => void },
  review: DetachedReviewCommand): Promise<RunResult> {
  const inputs = work.inputs ?? {};
  let excludeProviders: WorkerProviderId[] | undefined;
  if (inputs.excludeProviders !== undefined) {
    if (!Array.isArray(inputs.excludeProviders) || inputs.excludeProviders.some((provider) => !isWorkerProviderId(provider))) {
      throw new Error("detached review has malformed provider exclusions");
    }
    excludeProviders = [...new Set(inputs.excludeProviders as WorkerProviderId[])];
  }
  // W1-T16175: the sweep's admission orders this child's proofs in the line for a slot. Their time runs from this start.
  const code = await reviewLanePr.admitted({}, work.admittedAtMs ?? inputs.admittedAtMs, () =>
    review(String(work.prNumber), typeof inputs.repo === "string" ? ["--repo", inputs.repo] : [], {
      executionMode: "semantic",
      ...(typeof inputs.planOnlyFiling === "boolean" ? { planOnlyFiling: inputs.planOnlyFiling } : {}),
      ...(typeof inputs.reviewAttemptId === "string" ? { reviewAttemptId: inputs.reviewAttemptId } : {}),
      ...(excludeProviders?.length ? { excludeProviders } : {}),
      ...(inputs.noPassWhenChosen === true ? { noPassWhenChosen: true } : {}),
      ...(ctx.onPhase === undefined ? {} : { onPhase: ctx.onPhase }),
    }), systemClock.now());
  if (code !== 0) {
    throw Object.assign(new Error(`detached review of PR #${work.prNumber} exited with code ${code}`), {
      code: String(code), reasonClass: code === 2 ? "review_withheld" : "review_failed",
    });
  }
  return { taskId: ctx.taskId, runId: ctx.runId, merged: false, verdict: "no_pr", costUsd: 0 };
}

export function readOwnedChildPhase(dir: string, runId: string): string | undefined {
  const status = readStatus(dir);
  return status.ok && status.value.runId === runId ? status.value.phase : undefined;
}

export interface DetachedWorkRow {
  kind: DetachedWorkKind;
  /** What the unit holds in the daemon's memory while it runs. */
  holds: string;
  /** Can the unit resume from files alone, so a booting daemon can adopt it without redoing it? */
  resumableFromFiles: boolean;
}

/** The inventory, as data. The drain cost of a kind is NOT stored here: it is measured from the ledger ({@link measureDrainCosts}). */
export const DETACHED_WORK_INVENTORY: Readonly<Record<DetachedWorkKind, DetachedWorkRow>> = {
  review: { kind: "review", holds: "the judgement's model call and the PR's diff, in the daemon heap", resumableFromFiles: true },
  // A fix dispatch moves through the governed producer: the sweep spawns it BEFORE taking the fix-branch claim and carries a typed,
  // serializable decision envelope (sweep.ts `FixDispatchEnvelope`: the PR view and the judged evidence, never the claim keeper, a
  // dependency function or the phase callback). The child rebuilds live dependencies, rechecks, and takes its own claim.
  "fix-dispatch": { kind: "fix-dispatch", holds: "the fix worker's handle and its admission or CI wait", resumableFromFiles: true },
  retro: { kind: "retro", holds: "a settle await on runAutomatedRetroSubprocess (W1-T2870)", resumableFromFiles: true },
  "auto-triage": { kind: "auto-triage", holds: "one triage run's await", resumableFromFiles: false },
  "ci-learning": { kind: "ci-learning", holds: "one learning pass's await", resumableFromFiles: false },
  "benchmark-cohort": { kind: "benchmark-cohort", holds: "one cohort's await", resumableFromFiles: false },
  "measurement-cadence": { kind: "measurement-cadence", holds: "the settle poll of a cadence that already runs out of process", resumableFromFiles: false },
  "light-pass-action": { kind: "light-pass-action", holds: "an action bound to the pass that started it", resumableFromFiles: false },
  // W1-T13681: the mover runs in its own process; a released tick loses nothing, since the next step converges.
  "plan-task-move": { kind: "plan-task-move", holds: "the await of one move-task step's child process", resumableFromFiles: false },
  // W1-T19785: a probe answers a question and writes nothing else, so a restart releases it and a later pass asks again.
  "test-probe": { kind: "test-probe", holds: "the await of one test probe of main or of a trial merge", resumableFromFiles: false },
  // Every stage finds its own work again from the ledger and GitHub, so a restart releases it and the next full pass starts one.
  "pass-upkeep": { kind: "pass-upkeep", holds: "one full pass's upkeep: fleet state, artifact listings and plan amendments", resumableFromFiles: false },
};

export const DETACHED_WORK_KINDS = Object.keys(DETACHED_WORK_INVENTORY) as DetachedWorkKind[];

/** W1-T18279: what a discriminate-only review reads, as the sweep chose it: the mode with its judged head, and the sweep's whole view
 *  of the pull request. Only the fields the spec's reader checks are named here. */
export interface ProofRecheck {
  mode: { kind: "discriminate-only"; judgedHeadSha: string };
  pr: { prNumber: number; prUrl: string; headSha: string };
}

function readProofRecheck(raw: unknown, work: DetachedWorkSpec): ProofRecheck | undefined {
  const { mode, pr } = (raw ?? {}) as { mode?: Partial<ProofRecheck["mode"]> | null; pr?: Partial<ProofRecheck["pr"]> | null };
  return work.kind === "review" && mode?.kind === "discriminate-only" &&
    typeof mode.judgedHeadSha === "string" && /^[0-9a-f]{40}$/i.test(mode.judgedHeadSha) &&
    typeof pr?.prUrl === "string" && pr.prNumber !== undefined && pr.prNumber === work.prNumber &&
    pr.headSha !== undefined && pr.headSha === work.headSha ? raw as ProofRecheck : undefined;
}

/** What a work child's `spec.json` carries beside the contract's own fields: the kind and the serializable inputs of the in-process call. */
export interface DetachedWorkSpec {
  kind: DetachedWorkKind;
  prNumber?: number;
  headSha?: string;
  admittedAtMs?: number;
  /** The review mutex key the child's review holds; adoption claims it again so the PR is not re-admitted. */
  reviewKey?: string;
  /** The fix-dispatch mutex key the child's fix holds. */
  fixKey?: string;
  /** W1-T18279: set, the review is a proof re-check. One that cannot be read makes the whole spec malformed, never a full review. */
  recheck?: ProofRecheck;
  inputs?: Record<string, unknown>;
}

/** The `work` of the spec in `dir`: `undefined` for a build run, `"malformed"` for a `work` this reader cannot read. */
export function readWorkSpec(dir: string): DetachedWorkSpec | "malformed" | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, "spec.json"), "utf8"));
  } catch (error) {
    void error; // The contract's own reader already read this file; a failure here is a torn rewrite, which adoption must not treat as a build run.
    return "malformed";
  }
  const work = (raw as { work?: unknown } | null)?.work;
  if (work === undefined) return undefined;
  if (typeof work !== "object" || work === null || Array.isArray(work)) return "malformed";
  const w = work as Record<string, unknown>;
  const kind = DETACHED_WORK_KINDS.find((k) => k === w.kind);
  if (kind === undefined) return "malformed";
  const out: DetachedWorkSpec = { kind };
  if (typeof w.prNumber === "number" && Number.isSafeInteger(w.prNumber)) out.prNumber = w.prNumber;
  if (typeof w.admittedAtMs === "number" && Number.isFinite(w.admittedAtMs)) out.admittedAtMs = w.admittedAtMs;
  for (const key of ["headSha", "reviewKey", "fixKey"] as const) if (typeof w[key] === "string") out[key] = w[key] as string;
  if (typeof w.inputs === "object" && w.inputs !== null && !Array.isArray(w.inputs)) out.inputs = w.inputs as Record<string, unknown>;
  if (w.recheck !== undefined) {
    const recheck = readProofRecheck(w.recheck, out);
    if (recheck === undefined) return "malformed";
    out.recheck = recheck;
  }
  return out;
}

/** What restarts of one kind cost the drain over a window: how many drains waited on it, and for how long in all. */
export interface DrainCost {
  drains: number;
  waitedMs: number;
  abandoned: number;
}
export type MeasuredDrainCosts = Partial<Record<DetachedWorkKind, DrainCost>>;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * The drain cost of each kind, read from the rows a drain already writes. A `*_drain.completed` row's `waited_on` names each unit
 * the drain waited on with `settled_after_ms` (or `abandoned`); an older row without it is attributed through the
 * `daemon.detached_action_abandoned` rows in its interval and, for reviews, through `in_flight_reviews`.
 * An action's age bounds its overlap with that interval; its lifetime before the drain is never drain cost.
 * A unit the drain RELEASED was not waited on and costs nothing. An unparseable line is skipped, and counted nowhere.
 */
export function measureDrainCosts(rows: ReadonlyArray<string | Record<string, unknown>>): MeasuredDrainCosts {
  const costs: MeasuredDrainCosts = {};
  const add = (kind: string, waitedMs: number, abandoned: boolean): void => {
    const known = DETACHED_WORK_KINDS.find((k) => k === kind);
    if (known === undefined) return;
    const cost = costs[known] ??= { drains: 0, waitedMs: 0, abandoned: 0 };
    cost.drains += 1;
    cost.waitedMs += waitedMs;
    if (abandoned) cost.abandoned += 1;
  };
  let abandonedSince: Array<{ kind: string; ageMs: number; at: number; runId: unknown }> = [];
  for (const entry of rows) {
    let row: Record<string, unknown>;
    if (typeof entry === "string") {
      try {
        row = JSON.parse(entry) as Record<string, unknown>;
      } catch (error) {
        void error; // A torn ledger line carries no row; the next one is read.
        continue;
      }
    } else row = entry;
    if (row === null || typeof row !== "object") continue;
    if (row.step === "daemon.freshness_drain.started" || row.step === "daemon.memory_drain.started") abandonedSince = [];
    if (row.step === "daemon.detached_action_abandoned") {
      abandonedSince.push({ kind: String(row.action_kind), ageMs: num(row.age_ms), at: Date.parse(String(row.ts)), runId: row.run_id });
      continue;
    }
    if (row.step !== "daemon.freshness_drain.completed" && row.step !== "daemon.memory_drain.completed") continue;
    const durationMs = num(row.duration_ms);
    if (Array.isArray(row.waited_on)) {
      for (const item of row.waited_on as Array<Record<string, unknown>>) {
        if (item === null || typeof item !== "object" || item.released === true) continue;
        const abandoned = item.abandoned === true;
        add(item.what === "review" ? "review" : String(item.kind), Math.min(durationMs, num(item.settled_after_ms) || (abandoned ? durationMs : 0)), abandoned);
      }
    } else {
      if (num(row.in_flight_reviews) > 0) add("review", durationMs, num(row.abandoned_in_flight_reviews) > 0);
      const endedAt = Date.parse(String(row.ts));
      const startedAt = endedAt - durationMs;
      for (const item of abandonedSince) {
        if (item.runId !== undefined && row.run_id !== undefined && item.runId !== row.run_id) continue;
        const timed = Number.isFinite(endedAt) && Number.isFinite(item.at);
        if (timed && (item.at < startedAt || item.at > endedAt)) continue;
        add(item.kind, Math.min(item.ageMs, timed ? item.at - startedAt : durationMs), true);
      }
    }
    abandonedSince = [];
  }
  return costs;
}

/**
 * W1-T13711: the kinds the newest `*_drain.completed` row's `detached_work_placement` names as "child". A kind that runs as a run
 * child never makes a drain wait, so its measured wait leaves the live ledger and it would fall back to the daemon process. Rotation
 * keeps the newest drain rows, and every drain writes this field again, so the placement carries across rotations and restarts.
 * A torn newest drain row, or one without the field, gives no kinds.
 */
export function priorChildPlacements(rows: ReadonlyArray<string | Record<string, unknown>>): ReadonlySet<DetachedWorkKind> {
  const drainStep = (step: unknown): boolean => step === "daemon.freshness_drain.completed" || step === "daemon.memory_drain.completed";
  for (let i = rows.length - 1; i >= 0; i--) {
    const entry = rows[i];
    let row: unknown = entry;
    if (typeof entry === "string") {
      if (!entry.includes("_drain.completed")) continue;
      try {
        row = JSON.parse(entry);
      } catch (error) {
        void error; // A torn line may be the newest drain row: it names no placement, so no kind is kept in a child on it.
        if (/"step"\s*:\s*"daemon\.(?:freshness|memory)_drain\.completed"/.test(entry)) return new Set();
        continue;
      }
    }
    if (row === null || typeof row !== "object" || !drainStep((row as Record<string, unknown>).step)) continue;
    const placed = (row as Record<string, unknown>).detached_work_placement;
    if (placed === null || typeof placed !== "object" || Array.isArray(placed)) return new Set();
    return new Set(DETACHED_WORK_KINDS.filter((kind) => (placed as Record<string, unknown>)[kind] === "child"));
  }
  return new Set();
}

export interface DetachedWorkEvidence {
  mode: DetachedWorkMode;
  /** The kinds a run-child entry can host in this process: what the composition root wired, not what the design intends. */
  hosted: ReadonlySet<DetachedWorkKind>;
  measured: MeasuredDrainCosts;
  /** W1-T13711: the kinds the newest drain row placed in a run child ({@link priorChildPlacements}). */
  priorChild?: ReadonlySet<DetachedWorkKind>;
}

export interface DetachedWorkPlacement {
  kind: DetachedWorkKind | string;
  placement: "process" | "child";
  /** Why, in words a drain row can carry. */
  reason: string;
}

/** A kind moves when the mode is on, an entry hosts it, and the ledger measures a non-zero drain wait or the last drain placed it in a child. */
export function detachedWorkPlacement(
  kind: DetachedWorkKind | string, evidence: DetachedWorkEvidence, inventory: Readonly<Record<string, DetachedWorkRow>> = DETACHED_WORK_INVENTORY,
): DetachedWorkPlacement {
  const stay = (reason: string): DetachedWorkPlacement => ({ kind, placement: "process", reason });
  const row = inventory[kind];
  // An unknown kind is work this process owns: the restart waits for it.
  if (row === undefined) return stay("not in the inventory");
  if (evidence.mode === "off") return stay("run-child mode is off");
  if (evidence.mode === "shadow") return stay("run-child mode is shadow: a probe round-trips the contract and the work stays in process");
  const known = DETACHED_WORK_KINDS.find((k) => k === kind);
  const waitedMs = known === undefined ? 0 : evidence.measured[known]?.waitedMs ?? 0;
  const prior = waitedMs <= 0 && known !== undefined && evidence.priorChild?.has(known) === true;
  if (waitedMs <= 0 && !prior) return stay("it never held a drain over the measured window");
  if (known === undefined || !evidence.hosted.has(known)) return stay("no run-child entry hosts it yet");
  if (prior) return { kind, placement: "child", reason: "it ran as a run child at the last drain" };
  return { kind, placement: "child", reason: `it held drains for ${waitedMs} ms over the measured window` };
}

/**
 * The kinds this process has a run-child entry for. A review is hosted: `runDetachedWork` (src/run-task.ts) takes the PR number and
 * the review's flags from the spec. A fix dispatch is hosted too: `runDetachedWork` takes the typed decision envelope from the spec,
 * rebuilds the sweep's live dependencies, rechecks the PR and the task, and calls the same `dispatchFix` the sweep calls in process.
 */
export const HOSTED_DETACHED_WORK_KINDS: ReadonlySet<DetachedWorkKind> = new Set<DetachedWorkKind>(["review", "fix-dispatch", "retro"]);

/**
 * `sweep.runChild.mode` as detached work reads it: `auto` is decided from the ledger evidence the build runs use (W1-T9087).
 * W1-T11341: that evidence is the tracker this process's boot folds (`bootRunChildMode`), which read the union once and has
 * observed every run-child row since. Re-reading the union on each spawn held core's loop 34 s in one 11-04 stall. Only a
 * process no boot handed a tracker (a one-shot command, a test) still reads the union, as before.
 */
export function detachedWorkModeNow(
  stateRoot: string, read: () => RunChildMode = () => loadRunChildMode(), readUnion: typeof readRunChildModeUnion = readRunChildModeUnion,
  tracker: Pick<RunChildModeTracker, "evidence"> | undefined = bootRunChildModeTracker(stateRoot),
): DetachedWorkMode {
  const policy = readRunChildPolicy(read);
  if (policy.mode === undefined) return "off";
  if (policy.mode !== "auto") return runChildModeFor(policy.mode, emptyRunChildModeEvidence()).mode;
  try {
    const evidence = tracker?.evidence() ?? (() => {
      const union = readUnion(stateRoot);
      return createRunChildModeTracker(runChildModeWindow(union.rows), undefined, union.unread).evidence();
    })();
    const decision = runChildModeFor("auto", evidence);
    // Build runs retain `on` after W1-T9089. Detached work still has an in-process path and must demote on contract loss, until
    // a later child or probe round-trips the contract. 2026-12-29: one lost review child at 17:40Z kept every repair inside the
    // daemon for the rest of that boot and the whole next one, and a restart waited to its limit for two of them.
    const seen = decision.decision?.evidence;
    if (seen && ((seen.lost > 0 && evidence.lossUnanswered !== false) || seen.misidentified > 0)) return "shadow";
    return decision.mode;
  } catch (error) {
    void error; // An evidence read that throws decides nothing: the work stays in process, as under mode off.
    return "off";
  }
}

export interface DetachedWorkHostInput {
  stateRoot: string;
  /** The managed checkout the engine trees are cut from. */
  repoDir: string;
  root: string;
  /** The repository name a review is run against (`--repo`). */
  repo: string;
  log: Log;
  /** The ledger rows the measured drain cost is read from. */
  readLedger: () => ReadonlyArray<Record<string, unknown>>;
  readMode?: () => RunChildMode;
  /** W1-T11341: the evidence `auto` decides from; the boot's own tracker for `stateRoot` by default. */
  tracker?: RunChildModeTracker;
  /** The union read a host with no boot tracker falls back to; injectable so a test can count it. */
  readUnion?: typeof readRunChildModeUnion;
  spawn?: typeof spawnRunChild;
  probe?: typeof startRunChildProbe;
  selectedRegistryIntent?: RunChildSpecOptions["selectedRegistryIntent"];
}

/**
 * The production host the sweep's review path asks (src/lib/sweep.ts `installDetachedWorkHost`), and the drain reads through
 * `detachedWorkPlacement`. Under `shadow` it starts one probe at a time that round-trips the contract and records its cost, and the
 * review stays in process. Under `on` it starts the review as a run child on its own reservation, only where the inventory and the
 * measured drain cost say so; a child that cannot start is `undefined`, and the review runs in process as before.
 */
export function createDetachedWorkHost(input: DetachedWorkHostInput): DetachedWorkChildHost {
  const intent = copySelectedRegistryIntent(input.selectedRegistryIntent);
  const options = (): RunChildSpecOptions => ({ selectedRegistryIntent: intent });
  const tracker = (): RunChildModeTracker | undefined => input.tracker ?? bootRunChildModeTracker(input.stateRoot);
  const mode = (): DetachedWorkMode => detachedWorkModeNow(input.stateRoot, input.readMode, input.readUnion, tracker());
  // The rows this host writes are evidence too: the tracker observes them as the daemon's own log does for its builds.
  const log: Log = (step, extra) => {
    input.log(step, extra);
    tracker()?.observe(step, extra);
  };
  let probing = false;
  const ledgerEvidence = (): Pick<DetachedWorkEvidence, "measured" | "priorChild"> => {
    const rows = input.readLedger();
    return { measured: measureDrainCosts(rows), priorChild: priorChildPlacements(rows) };
  };
  return {
    hosts: HOSTED_DETACHED_WORK_KINDS,
    mode,
    async spawnReview({ pr, reviewKey, reviewAttemptId, planLane, admittedAtMs = reviewLanePr.admittedAtMs(), noPassWhenChosen, recheck, beforeLaunch }) {
      // W1-T11162: a plan-only filing is lint and grep proofs, so it never pays for a run child's start.
      if (pr.isPlanFiling === true) {
        log("review.placement", { pr_number: pr.prNumber, head_sha: pr.headSha, placement: "in-process", reason: "plan-only-filing" });
        return undefined;
      }
      const current = mode();
      const work: DetachedWorkSpec = {
        kind: "review", prNumber: pr.prNumber, headSha: pr.headSha, reviewKey, ...(recheck === undefined ? {} : { recheck }),
        ...(admittedAtMs === undefined ? {} : { admittedAtMs }),
        // W1-T16175: an older child engine reads the admission from inputs.
        inputs: { repo: input.repo, ...(reviewAttemptId !== undefined ? { reviewAttemptId } : {}),
          ...(admittedAtMs === undefined ? {} : { admittedAtMs }),
          ...(planLane === undefined ? {} : { planLane }),
          ...(noPassWhenChosen === true ? { noPassWhenChosen } : {}),
          ...(typeof pr.isPlanFiling === "boolean" ? { planOnlyFiling: pr.isPlanFiling } : {}),
          ...(pr.excludeProviders?.length ? { excludeProviders: [...pr.excludeProviders] } : {}) },
      };
      if (current === "shadow") {
        if (!probing && recheck === undefined) {
          probing = true;
          void (input.probe ?? startRunChildProbe)({
            taskId: `review-PR${pr.prNumber}`, stateRoot: input.stateRoot, repoDir: input.repoDir, root: input.root,
            plan: Promise.resolve({ plan: { tasks: [] } }), options: options(), log, work,
          }, { readMode: () => "shadow" }).finally(() => { probing = false; });
        }
        return undefined;
      }
      if (current !== "on") return undefined;
      const placement = detachedWorkPlacement("review", { mode: current, hosted: HOSTED_DETACHED_WORK_KINDS, ...ledgerEvidence() });
      if (placement.placement !== "child") return undefined;
      const launch = await (input.spawn ?? spawnRunChild)({
        taskId: pr.taskId ?? `PR-${pr.prNumber}`, lane: "review", stateRoot: input.stateRoot, repoDir: input.repoDir, root: input.root,
        plan: async () => ({ plan: { tasks: [] } }), options: options(), log, work, beforeLaunch,
      });
      if (!launch.started) return undefined;
      // W1-T15116: the launched child's pid and start, so the sweep's memory.high admission reads that child's own tree RSS.
      return { runId: launch.runId, pid: launch.pid, startTicks: launch.startTicks, reservationId: launch.reservationId, settled: launch.settled, acknowledge: launch.acknowledge,
        abort: () => launch.abort(), readPhase: () => readOwnedChildPhase(launch.dir, launch.runId) };
    },
    spawnRecheck(input) { return this.spawnReview(input); },
    async spawnFix({ pr, fixKey, envelope, onPending, reviewInFlight, reviewPrecedence, fixCapacity, beforeLaunch }) {
      // A fix has no shadow probe of its own: the review's probe already round-trips the contract. Only `on` moves it.
      if (mode() !== "on") return undefined;
      const placement = detachedWorkPlacement("fix-dispatch", { mode: "on", hosted: HOSTED_DETACHED_WORK_KINDS, ...ledgerEvidence() });
      if (placement.placement !== "child") return undefined;
      const work: DetachedWorkSpec = { kind: "fix-dispatch", prNumber: pr.prNumber, headSha: pr.headSha, fixKey, inputs: { repo: input.repo, envelope } };
      const launch = await (input.spawn ?? spawnRunChild)({
        taskId: pr.taskId ?? `PR-${pr.prNumber}`, lane: "sweep-fix", stateRoot: input.stateRoot, repoDir: input.repoDir, root: input.root,
        plan: async () => ({ plan: { tasks: [] } }), options: options(), log, work, ...(onPending === undefined ? {} : { onPending }),
        ...(reviewInFlight === undefined ? {} : { reviewInFlight }), beforeLaunch,
        ...(reviewPrecedence === undefined ? {} : { reviewPrecedence }), ...(fixCapacity === undefined ? {} : { fixCapacity }),
      });
      if (!launch.started) return launch.abandoned ? launch : undefined;
      return { runId: launch.runId, settled: launch.settled, acknowledge: launch.acknowledge };
    },
    async spawnRetro({ decision }) {
      if (mode() !== "on") return undefined;
      const placement = detachedWorkPlacement("retro", { mode: "on", hosted: HOSTED_DETACHED_WORK_KINDS, ...ledgerEvidence() });
      if (placement.placement !== "child") return undefined;
      const work: DetachedWorkSpec = { kind: "retro", inputs: { decision } };
      const launch = await (input.spawn ?? spawnRunChild)({
        taskId: "DAEMON", lane: "retro", stateRoot: input.stateRoot, repoDir: input.repoDir, root: input.root,
        plan: async () => ({ plan: { tasks: [] } }), options: options(), log, work,
      });
      if (!launch.started) return launch.abandoned ? launch : undefined;
      return { runId: launch.runId, pid: launch.pid, settled: launch.settled, acknowledge: launch.acknowledge };
    },
  };
}
