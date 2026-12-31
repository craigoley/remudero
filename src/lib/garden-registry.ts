/**
 * W1-T5114 — every gardener pass runs OFF the daemon's event loop.
 *
 * MEASURED 2026-10-01: eleven daemon ticks spent 4,344 s reaching admission, and the silent-loop gaps that
 * ended in a gardener's scorecard totalled ~1,620 s (config 839, hot-file 405, host-resource 117, plan 105,
 * test 80, ci-friction 72). Each garden's starter ran its synchronous pass on the thread that admits builds.
 *
 * Here a pass is a CHILD PROCESS (`rmd garden run <name>`) awaited on exit, so the loop only waits for a
 * process exit event. The child builds the garden from the same registry the daemon names
 * (`buildRegisteredGarden`, run-task.ts), appends to the same ledger as the daemon (it inherits the daemon's
 * actor marker), and logs every scorecard, judged and failure row exactly as the in-process pass did.
 * Pacing that used to live in each starter's closure (a minimum interval, the test garden's hourly evidence
 * refresh) stays in the parent, because a child starts fresh every pass.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { BoundedOutput } from "./bounded-file-tail.js";
import { redactProofOutput } from "./proofExecutor.js";
import { RmdError } from "./errors.js";
import { inboxGardenerMode } from "./inbox-retirement.js";
import { execFileRouted } from "./spawn-helper.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir, setPriority as osSetPriority } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CHILD_ENTRY_SPAWNED_STEP, childEntryArgv, childEntrySpawnedRow } from "./child-entry-argv.js";
import { checkoutHeadStamp } from "./checkout-head.js";
import { CI_FRICTION_LEDGER_STEPS, ciFrictionRoundsFromLedger, ciFrictionShadowJournalName, gitCiFrictionOwnerSearch, journaledAddedByPr, priceCiFrictionCauses, readCiFrictionLedgerRecords, readGateFireRateReport, withoutBirthRounds, type CiFrictionGit } from "./ci-friction-gardener.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { GARDEN_LEDGER_BUCKET_MS, gardenLedgerBucket, gardenPassDue, type GardenerDeps } from "./gardener.js";
import { ghJsonAsync, ghTextAsync } from "./github-transport.js";
import { runFlakeIncidentGardener } from "./flake-incident-gardener.js";
import { FLOW_GARDENER_FAILED_STEP, FLOW_WOULD_FILE_STEP, flowCiGateReader, flowCiReader, flowOpenQueueReader, flowPassDue, runFlowGardener, type AdmissionFlowInput } from "./flow-gardener.js";
import { ACTIONS_MINUTES_FAILED_STEP, actionsMinutesDue, runActionsMinutesPass, type ActionsMinutesPorts } from "./actions-minutes.js";
import { FLEET_STANDARD_FAILED_STEP, fleetStandardDue, runFleetStandardPass, type FleetStandardPorts } from "./fleet-standard.js";
import { HOST_RESOURCE_MIN_INTERVAL_MS } from "./host-resource-gardener.js";
import { OVERSEER_MIN_INTERVAL_MS } from "./gardener-overseer.js";
import { readOriginMainSha } from "./inbox.js";
import { plainLanguageGardenSpec, PROSE_LOAD_SCRIPT, runPlainLanguageGarden } from "./plain-language-gardener.js";
import {
  ISSUE_REVALIDATION_FAILED_STEP, ISSUE_REVALIDATION_MIN_INTERVAL_MS, runIssueRevalidationGarden, type IssueRevalidationPolicy, type IssueRevalidationPorts,
} from "./issue-revalidation-garden.js";
import { ledgerRotationEntries, readLedgerUnionRawLinesAsync } from "./ledger-union.js";
import { parseLedger } from "./retro.js";
import { SCOUT_MIN_INTERVAL_MS } from "./scout-gardener.js";
import {
  readCoverageShardLogsAsync, readSelectorShadowChangedPaths, readSelectorShadowRunsAsync, runSelectorShadowGardener,
  selectorShadowFlakeLedger,
} from "./selector-shadow-gardener.js";
import { escalateAsync, ghIssueGatewayAsync, type AsyncIssueGateway } from "./escalate.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { countMainMerges, runRefreshShortRunMisses } from "./refresh-short-run-misses.js";
import { SELF_SYNC_GUARD_ENV } from "./self-sync.js";
import { awaitMemoryAdmission, endDeferralStreak, type AdmissionPorts } from "./host-memory-admission.js";
import { readHostLoad, TEST_RUN_HEADROOM_CORES, type HostLoad } from "./test-slot.js";
import { daemonOwnedProcess, openLearnedReservation, type LearnedReservation } from "./host-memory-learning.js";
import { recordShadowMemoryVerdict } from "./host-memory-shadow.js";
import { writeAtomic, writeAtomicAsync } from "./fs-race-safe.js";
import { randomUUID } from "node:crypto";
import { GARDENER_RUNTIME_FILE, medianMs, parseGardenerRuntime, standingDueInterval, type DueInterval, type GardenerRuntimeEvent } from "./gardener-runtime.js";
import { GARDENER_ORIGIN_ENV, gardenerOriginEnv } from "./worker-containment.js";
import { GARDEN_CPU_FD_ENV, GARDEN_CPU_FD, GARDEN_CPU_REPORT_MAX_BYTES, parseGardenChildCpu, type GardenChildCpu } from "./garden-child-cpu.js";
import { CONFLICT_GARDEN_REPORT, runConflictGarden, type ConflictGardenPorts, type ConflictGardenPr } from "./conflict-gardener.js";

/** The gardens the daemon runs off its loop, in the order its `gardens` list has always wired them. */
export const REGISTERED_GARDEN_NAMES = [
  "plan",
  "gate",
  "test",
  "config",
  "export",
  "ci-friction",
  "selector-shadow",
  "evidence-coverage",
  "overseer",
  // W1-T5361: the machine-filing judge, in the slot its in-process starter held (its git work froze the loop).
  "machine-judge",
  "host-resource",
  "backlog",
  // W1-T5454: the scout files the recurring failure-shaped ledger step no task or scorecard covers.
  "scout",
  // W1-T5904: the daily flow report, which files a PR stage that slowed past its baseline.
  "flow",
  "flow-remedy",
  // W1-T7421: the fix lane's own defects, clustered once a UTC day and drafted as one remedy per class.
  "fix-lane",
  // W1-T5420: append the formerly separate knowledge starter; existing registered slots stay unchanged.
  "knowledge",
  // W1-T8864: every open issue re-checked against current evidence, shadow-first.
  "issue-revalidation",
  "inbox",
  "review-replay",
  // W1-T9925: an LLM judge re-ranks queued tasks by measured cost of delay and is scored on its own predictions.
  "queue-judge",
  // Operator ruling 2026-10-30: the plan Architect amends a task its fix lane stood down on, through a reviewed plan PR.
  "redesign",
  // W1-T13750: work held by a known transient refusal is re-probed on the events that can clear it, then re-run
  // through its own path (the operator's own refused `rmd approve`, or the action's own next pass).
  "stuck-state",
  "efficiency",
  "papercuts",
  // A Claude release the watch cleared is tried, adopted, rolled back and pruned from committed evidence.
  "model-adoption",
  "docs",
] as const;

export type RegisteredGardenName = (typeof REGISTERED_GARDEN_NAMES)[number];
type PacedGardenName = RegisteredGardenName | "conflict";

/** Operator 2026-11-01 ("something that manages this running as a part of rmd on any repo its managing"): the
 *  gardens that also run on a non-self managed target, over THAT repository. Every other garden stays self-only. */
export const PER_TARGET_GARDEN_NAMES: readonly RegisteredGardenName[] = ["flow", "issue-revalidation", "ci-friction"];

/** Disabled Inbox mode is represented consistently in starters, due probes and runtime health. */
export function registeredGardenEnabled(name: RegisteredGardenName, isSelf: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return (isSelf || PER_TARGET_GARDEN_NAMES.includes(name)) && (name !== "inbox" || inboxGardenerMode(env) !== "off");
}

/** The child's flag naming the managed repository a per-target garden's pass reads (`owner/repo`). */
export const GARDEN_REPO_FLAG = "--repo";

/** The child's flag naming the plan file a per-target garden's pass reads: the daemon's own (`--plan` or derived). */
export const GARDEN_PLAN_FLAG = "--plan";

/** The extra child args a garden's pass carries on this target: the repository and the plan the daemon reads (absolute,
 *  so an explicit relative `--plan` survives the child's cwd), only for a per-target garden on a non-self target, so a
 *  self pass's argv is exactly what it always was. */
export function registeredGardenTargetArgs(name: RegisteredGardenName, target: { owner: string; repo: string; isSelf: boolean; planPath?: string }): string[] {
  if (target.isSelf || !PER_TARGET_GARDEN_NAMES.includes(name)) return [];
  return [GARDEN_REPO_FLAG, `${target.owner}/${target.repo}`, ...(target.planPath === undefined ? [] : [GARDEN_PLAN_FLAG, resolve(target.planPath)])];
}

/** The issue-revalidation policy on a target. No per-target block exists in plan/policy.yaml, so a non-self
 *  target is never above SHADOW: its verdicts are ledgered and nothing is written to its GitHub. "off" stays off. */
export function issueRevalidationPolicyForTarget(policy: IssueRevalidationPolicy, isSelf: boolean): IssueRevalidationPolicy {
  return isSelf || policy.mode !== "act" ? policy : { ...policy, mode: "shadow" };
}

export function isRegisteredGardenName(name: string): name is RegisteredGardenName {
  return (REGISTERED_GARDEN_NAMES as readonly string[]).includes(name);
}

/** The ledger step one row per pass carries, so a slow gardener is named rather than inferred from loop lag. */
export const GARDEN_PASS_STEP = "garden.pass";

/** A garden's due probe threw; its pass runs anyway and reports the failure itself. */
export const GARDEN_DUE_FAILED_STEP = "garden.due_failed";

/** W1-T16662: a due pass held by a container-recycle PAUSE (`outcome: "deferred"`, once per garden per PAUSE), or a
 *  pause read that threw, after which the pass is scheduled as before (`outcome: "read-failed"`, once per streak). */
export const GARDEN_RECYCLE_PAUSE_STEP = "garden.recycle_pause";

/** W1-T16662: how soon a garden held by a recycle PAUSE asks again, so its pass starts soon after the PAUSE lifts
 *  rather than at its next regular tick, up to an hour later. */
export const RECYCLE_PAUSE_RETRY_MS = 60_000;

/** The child's flag for "this pass also refreshes its hourly evidence" (the test garden's feed). */
export const GARDEN_HOURLY_FLAG = "--hourly";

/** A resource hold did not start a process; it is neither a signal exit nor a successful pass. */
export type GardenPassOutcome = number | null | { kind: "deferred"; reason: "memory-budget-shortfall" | "admission-rank" };
/** W1-T9761, W1-T9975: the garden's own pass cadence, its DUE INTERVAL (from a completed pass to the first ask of its
 *  next one; admission and pass-pool wait are not in it), and whether this is its first ask in this process, when a
 *  restart's wait is seeded. "measured" is this process's own median of two or more intervals (joined to the carried
 *  one), "carried" the previous generation's, "scheduled" the timer interval when neither exists. `samples` is the
 *  number of intervals behind the figure. */
export interface GardenDeferral { cadenceMs: number; cadenceBasis: "measured" | "carried" | "scheduled"; samples: number; firstAsk: boolean }
/** Runs ONE pass. The optional admitted notification means a successfully spawned child,
 * not ownership of a pool slot or a memory grant; injected process producers must signal it explicitly. */
export type GardenPassSpawn = (name: RegisteredGardenName, args: readonly string[], signal: {
  readonly stopped: boolean; readonly passId?: string; admitted?: () => void; readonly deferral?: GardenDeferral;
  onFailedExit?: (evidence: GardenFailedExitEvidence) => void;
  /** W1-T15616: told the CPU the child reported for its pass, before the pass settles. */
  onCpu?: (cpu: GardenChildCpu) => void;
}) => Promise<GardenPassOutcome>;

type GardenFailedExitEvidence = { stderr: string; failure_class: string };

/** The run id a garden's admission rows and deferral streak carry. */
export function gardenRunId(name: string): string {
  return `garden-${name}`;
}

/** The median of this process's own due intervals, or the scheduled interval while fewer than two are measured. Pure. */
export function gardenCadence(intervalsMs: readonly number[], scheduledMs: number): Pick<GardenDeferral, "cadenceMs" | "cadenceBasis" | "samples"> {
  if (intervalsMs.length < 2) return { cadenceMs: scheduledMs, cadenceBasis: "scheduled", samples: intervalsMs.length };
  return { cadenceMs: medianMs(intervalsMs)!, cadenceBasis: "measured", samples: intervalsMs.length };
}

/** A restart's carried due interval joined to the loop's own deferral: own intervals stand once there are two, the carried
 *  one below that, and the scheduled interval only with neither. Pure. */
export function gardenCadenceWithCarried(own: GardenDeferral, carried: DueInterval | undefined): Pick<GardenDeferral, "cadenceMs" | "cadenceBasis" | "samples"> {
  const standing = standingDueInterval(own.cadenceBasis === "measured" ? { medianMs: own.cadenceMs, samples: own.samples } : undefined, carried);
  return standing === undefined ? { cadenceMs: own.cadenceMs, cadenceBasis: own.cadenceBasis, samples: own.samples } :
    { cadenceMs: standing.interval.medianMs, cadenceBasis: standing.basis, samples: standing.interval.samples };
}

/** Share a small host budget across all garden starters. A busy garden keeps its own pending
 * pass rather than spawning a second child, while queued passes from other gardens wait here. */
export function boundedGardenPassSpawn(spawnPass: GardenPassSpawn, width: number): GardenPassSpawn {
  if (!Number.isInteger(width) || width < 1) throw new Error("garden pass width must be a positive integer");
  type Pending = {
    name: RegisteredGardenName;
    args: readonly string[];
    signal: Parameters<GardenPassSpawn>[2];
    resolve: (exit: GardenPassOutcome) => void;
    reject: (error: unknown) => void;
  };
  const pending: Pending[] = [];
  let active = 0;
  const admit = (): void => {
    while (active < width && pending.length > 0) {
      const next = pending.shift()!;
      if (next.signal.stopped) {
        next.resolve(null);
        continue;
      }
      active += 1;
      // An asynchronous turn keeps a synchronous throwing spawn inside the same settle path.
      Promise.resolve()
        .then(() => {
          if (next.signal.stopped) return null;
          return spawnPass(next.name, next.args, next.signal);
        })
        .then(next.resolve, next.reject)
        .finally(() => {
          active -= 1;
          admit();
        });
    }
  };
  return (name, args, signal) => new Promise<GardenPassOutcome>((resolve, reject) => {
    pending.push({ name, args, signal, resolve, reject });
    admit();
  });
}

/** W1-T15725: the share charged to a garden no pass of which has reported its CPU yet: half the one-core floor, so a cold
 *  start admits two passes at once, as the fixed width of two did. */
export const UNMEASURED_GARDEN_CPU_SHARE = 0.5;

/** Each garden's last measured CPU share, beside the ledger, so a restarted daemon does not charge every garden as
 *  unmeasured again. MEASURED 2026-12-26: after a restart, two passes that used about 0.05 of a core each were charged half
 *  a core each, and fourteen gardens waited 18 minutes behind them on a loaded host. */
export const GARDEN_CPU_SHARES_FILE = "garden-cpu-shares.json";

/** The shares an earlier daemon saved. A missing file is a first boot; an unreadable one is logged, and both charge every
 *  garden as unmeasured. An entry that names no garden, or holds no share, is left out. */
function savedGardenCpuShares(path: string, log: (step: string, extra?: Record<string, unknown>) => void): Map<RegisteredGardenName, number> {
  const shares = new Map<RegisteredGardenName, number>();
  try {
    for (const [name, share] of Object.entries(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)) {
      if (isRegisteredGardenName(name) && typeof share === "number" && Number.isFinite(share) && share >= 0) shares.set(name, share);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log("garden.telemetry_failed", { reason: "cpu-shares-unreadable", error: String((error as Error)?.message ?? error) });
  }
  return shares;
}

/** W1-T15725: the cores the garden lane may fill: what the host has left after its headroom and the load the running
 *  passes do not account for, and never less than one core, so a garden always runs. Pure. */
export function gardenCpuBudget(load: HostLoad, runningShare: number): number {
  const cores = Number.isFinite(load.cores) && load.cores >= 1 ? Math.floor(load.cores) : 1;
  const busy = Number.isFinite(load.load1) && load.load1 > 0 ? load.load1 : 0;
  return Math.max(1, cores - TEST_RUN_HEADROOM_CORES - Math.max(0, busy - runningShare));
}

/** The minute over which the host's load is averaged. A pass's CPU share is averaged over at least as long, so the two compare,
 *  and a line that waits for room reads the load again this often. */
const GARDEN_LOAD_WINDOW_MS = 60_000;

/**
 * W1-T15725: share the host across all garden starters by MEASURED CPU, not a count of passes. #2026-12-02 05:38-06:36Z:
 * export (47 s of CPU in 2,580 s) and gate (148 s in 2,338 s) held both slots of the fixed width of two while test
 * waited 46 min for a 7.7 s pass. Each pass is charged its garden's CPU share from its last pass (CPU over the time from
 * its process start to its settle, or over {@link GARDEN_LOAD_WINDOW_MS} when it was shorter), and passes start in queue order while the running shares fit
 * {@link gardenCpuBudget}. The first pass that does not fit waits until a running pass settles or the host has more room,
 * and no later pass starts ahead of it, so none starves; with nothing running, the first pass always starts. A busy garden
 * keeps its own pending pass, so its timer never asks again: the line looks by itself. With a `stateDir`, the shares outlive the
 * daemon ({@link GARDEN_CPU_SHARES_FILE}). 2026-12-31: passes that used about 0.1 of a core stood up to 46 minutes behind four or
 * five others like them. A pass that finds nothing to do spends two seconds starting, so it was charged most of a core, and so
 * was that garden's next pass however long it ran.
 */
export function cpuShareGardenPassSpawn(spawnPass: GardenPassSpawn, opts: {
  load?: () => HostLoad; nowMs?: () => number; stateDir?: string; log?: (step: string, extra?: Record<string, unknown>) => void;
} = {}): GardenPassSpawn {
  const load = opts.load ?? readHostLoad;
  const log = opts.log ?? (() => {});
  const sharesPath = opts.stateDir === undefined ? undefined : join(opts.stateDir, GARDEN_CPU_SHARES_FILE);
  const nowMs = opts.nowMs ?? Date.now;
  type Pending = {
    name: RegisteredGardenName;
    args: readonly string[];
    signal: Parameters<GardenPassSpawn>[2];
    resolve: (exit: GardenPassOutcome) => void;
    reject: (error: unknown) => void;
  };
  const pending: Pending[] = [];
  const shares = sharesPath === undefined ? new Map<RegisteredGardenName, number>() : savedGardenCpuShares(sharesPath, log);
  let saving = Promise.resolve();
  /** One write at a time, so an older set of shares never replaces a newer one. */
  const save = (path: string): void => {
    saving = saving.then(() => writeAtomicAsync(path, JSON.stringify(Object.fromEntries(shares)) + "\n"))
      .catch((error: unknown) => log("garden.telemetry_failed", { reason: "cpu-shares-write-failed", error: String((error as Error)?.message ?? error) }));
  };
  const running = new Set<{ share: number }>();
  const runningShare = (): number => [...running].reduce((sum, pass) => sum + pass.share, 0);
  const start = (next: Pending, share: number): void => {
    const slot = { share };
    running.add(slot);
    let startedMs: number | undefined;
    let cpuMs: number | undefined;
    const outer = next.signal;
    const signal: Parameters<GardenPassSpawn>[2] = {
      get stopped() { return outer.stopped; },
      ...(outer.passId === undefined ? {} : { passId: outer.passId }),
      ...(outer.deferral === undefined ? {} : { deferral: outer.deferral }),
      ...(outer.onFailedExit === undefined ? {} : { onFailedExit: outer.onFailedExit }),
      admitted: () => { startedMs ??= nowMs(); outer.admitted?.(); },
      onCpu: (cpu) => { cpuMs = cpu.cpuMs + (cpu.descendantCpuMs ?? 0); outer.onCpu?.(cpu); },
    };
    // An asynchronous turn keeps a synchronous throwing spawn inside the same settle path.
    Promise.resolve()
      .then(() => (outer.stopped ? null : spawnPass(next.name, next.args, signal)))
      .then(next.resolve, next.reject)
      .finally(() => {
        running.delete(slot);
        const elapsedMs = startedMs === undefined ? 0 : nowMs() - startedMs;
        if (cpuMs !== undefined && elapsedMs > 0) {
          shares.set(next.name, cpuMs / Math.max(elapsedMs, GARDEN_LOAD_WINDOW_MS));
          if (sharesPath !== undefined) save(sharesPath);
        }
        admit();
      });
  };
  let recheck: ReturnType<typeof setTimeout> | undefined;
  const admit = (): void => {
    clearTimeout(recheck);
    if (pending.length === 0) return;
    const room = gardenCpuBudget(load(), runningShare());
    while (pending.length > 0) {
      const next = pending[0]!;
      if (next.signal.stopped) {
        pending.shift();
        next.resolve(null);
        continue;
      }
      const share = shares.get(next.name) ?? UNMEASURED_GARDEN_CPU_SHARE;
      if (running.size > 0 && runningShare() + share > room) {
        recheck = setTimeout(admit, GARDEN_LOAD_WINDOW_MS);
        recheck.unref?.();
        return;
      }
      pending.shift();
      start(next, share);
    }
  };
  return (name, args, signal) => new Promise<GardenPassOutcome>((resolve, reject) => {
    pending.push({ name, args, signal, resolve, reject });
    admit();
  });
}

/** Each garden's own pacing, carried over from its former in-process starter. */
interface GardenSchedule {
  /** The timer period, from the daemon's poll interval. */
  intervalFor: (intervalMs: number) => number;
  /** A tick inside this much time since the last pass started is skipped. */
  minIntervalMs: number;
  /** The test garden refreshes its CI evidence once per ledger bucket (an hour). */
  hourly: boolean;
}

const sameInterval = (intervalMs: number) => intervalMs;

/** The flow garden reports once a UTC day; an hourly due probe finds the new day without a child per poll. */
const FLOW_DUE_PROBE_INTERVAL_MS = 60 * 60 * 1000;
/** How soon a pass refused at admission asks again. A garden's first ask after a restart ranks as brand new; its real
 *  wait counts from the second (W1-T18671), so that second ask must not wait for an hourly timer another restart resets. */
export const DEFERRAL_RETRY_MS = 5 * 60_000;

/** Recover the efficiency pass's measured history and filings if its local state is lost. */
export function efficiencyReceipts(rows: readonly Record<string, unknown>[]) {
  const samples: Array<{ source: string; at: number; minutes: number; steps: string[] }> = [];
  const filed = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.source !== "string") continue;
    if (row.step === "efficiency.filed" && typeof row.filing === "string") filed.set(row.source, row.filing);
    if (row.step !== "efficiency.sample" || typeof row.since !== "string" || typeof row.waste_minutes !== "number" ||
        !Number.isFinite(row.waste_minutes) || row.waste_minutes < 0 || !Array.isArray(row.steps)) continue;
    const at = Date.parse(row.since);
    if (Number.isFinite(at)) samples.push({ source: row.source, at, minutes: row.waste_minutes,
      steps: row.steps.filter((step): step is string => typeof step === "string") });
  }
  return { samples, filed };
}

export function gardenSchedule(name: RegisteredGardenName): GardenSchedule {
  if (name === "efficiency") return { intervalFor: i => Math.max(i, GARDEN_LEDGER_BUCKET_MS), minIntervalMs: GARDEN_LEDGER_BUCKET_MS, hourly: false };
  if (name === "inbox") return { intervalFor: i => Math.max(i, 15 * 60_000), minIntervalMs: 15 * 60_000, hourly: false };
  if (name === "host-resource") {
    return { intervalFor: (i) => Math.max(1_000, Math.min(i, HOST_RESOURCE_MIN_INTERVAL_MS)), minIntervalMs: HOST_RESOURCE_MIN_INTERVAL_MS, hourly: false };
  }
  if (name === "flow-remedy") return { intervalFor: sameInterval, minIntervalMs: HOST_RESOURCE_MIN_INTERVAL_MS, hourly: false };
  if (name === "overseer") return { intervalFor: (i) => Math.max(i, OVERSEER_MIN_INTERVAL_MS), minIntervalMs: 0, hourly: false };
  if (name === "scout") return { intervalFor: (i) => Math.max(i, SCOUT_MIN_INTERVAL_MS), minIntervalMs: 0, hourly: false };
  if (name === "flow" || name === "fix-lane" || name === "papercuts" || name === "docs") return { intervalFor: (i) => Math.max(i, FLOW_DUE_PROBE_INTERVAL_MS), minIntervalMs: 0, hourly: false };
  if (name === "issue-revalidation") {
    return { intervalFor: (i) => Math.max(i, ISSUE_REVALIDATION_MIN_INTERVAL_MS), minIntervalMs: ISSUE_REVALIDATION_MIN_INTERVAL_MS, hourly: false };
  }
  return { intervalFor: sameInterval, minIntervalMs: 0, hourly: name === "test" };
}

/**
 * ADAPTIVE PACING for a garden whose result depends on something no cheap local probe can see (GitHub's CI
 * runs, a model's verdicts). Each pass records whether it found anything new. While passes keep finding
 * nothing, the garden waits half its quiet span before the next one, so the wait grows with the
 * quiet, up to {@link GARDEN_LONGEST_WAIT_MS}, and a pass that finds something snaps it back to every poll. A cheap
 * `inputs` stamp (a commit, a file's mtime) snaps it back without waiting for a pass at all.
 * OBSERVED 2026-10-09 on the fleet host: selector-shadow passed 42 times an hour (about 35 s each), and 5
 * of them saw a new CI run; machine-judge passed 43 times an hour and ledgered nothing at all.
 */
export const GARDEN_QUIET_BACKOFF_DIVISOR = 2;
/** Operator ruling 2026-12-28: gardeners set their own pace, and none of them waits longer than this. */
export const GARDEN_LONGEST_WAIT_MS = 6 * 60 * 60_000;

export interface GardenPacing {
  lastPassAt: string;
  /** The last pass that found something new; the quiet span runs from here to `lastPassAt`. */
  lastNewAt: string;
  /** The cheap inputs stamp the last pass saw, when the garden has one. */
  inputs?: string;
}

/** A pacing record's file. `repository` (`owner/repo`) keys a per-target garden's record on a non-self target, so
 *  two targets never share one; the self repo's record keeps its unkeyed name. */
export function gardenPacingPath(stateDir: string, name: PacedGardenName, repository?: string): string {
  const key = repository === undefined ? "" : `-${repository.toLowerCase().replace(/[^a-z0-9._-]+/g, "__")}`;
  return join(stateDir, `${name}${key}-garden-pacing.json`);
}

/** The recorded pacing; an absent or damaged record is none, so the next poll runs a pass. */
export function readGardenPacing(stateDir: string, name: PacedGardenName, repository?: string): GardenPacing | undefined {
  try {
    const parsed = JSON.parse(readFileSync(gardenPacingPath(stateDir, name, repository), "utf8")) as Partial<GardenPacing>;
    if (!Number.isFinite(Date.parse(String(parsed.lastPassAt))) || !Number.isFinite(Date.parse(String(parsed.lastNewAt)))) return undefined;
    if (parsed.inputs !== undefined && typeof parsed.inputs !== "string") return undefined;
    return parsed as GardenPacing;
  } catch {
    // deliberate: no readable record means nothing has slowed this garden down yet.
    return undefined;
  }
}

/** How long a paced garden waits after its last pass: half its quiet span, and never more than the operator allows. */
export function gardenQuietWaitMs(pacing: GardenPacing): number {
  const quiet = Math.max(0, Date.parse(pacing.lastPassAt) - Date.parse(pacing.lastNewAt));
  return Math.min(quiet / GARDEN_QUIET_BACKOFF_DIVISOR, GARDEN_LONGEST_WAIT_MS);
}

/** Whether the paced garden is due: no record, changed inputs, or half its quiet span has passed. */
function gardenQuietSpanDue(pacing: GardenPacing, clock: Clock): boolean {
  const last = Date.parse(pacing.lastPassAt); // expiring-fixture: exempt -- written by recordGardenPacing from the injected clock; tests derive it from that clock.
  return clock.now() - last >= gardenQuietWaitMs(pacing);
}

export function gardenPacingDue(stateDir: string, name: RegisteredGardenName, opts: { clock?: Clock; inputs?: () => string; repository?: string } = {}): boolean {
  const pacing = readGardenPacing(stateDir, name, opts.repository);
  if (pacing === undefined) return true;
  if (name === "host-resource" || name === "flow-remedy") {
    const elapsed = (opts.clock ?? systemClock).now() - Date.parse(pacing.lastPassAt);
    if (elapsed < HOST_RESOURCE_MIN_INTERVAL_MS) return false;
    if (name === "host-resource" && elapsed >= FLOW_DUE_PROBE_INTERVAL_MS) return true;
    return opts.inputs === undefined || opts.inputs() !== pacing.inputs;
  }
  if (opts.inputs !== undefined && opts.inputs() !== pacing.inputs) return true;
  return gardenQuietSpanDue(pacing, opts.clock ?? systemClock);
}

export async function gardenPacingDueAsync(stateDir: string, name: PacedGardenName, opts: { clock?: Clock; inputs?: () => string | Promise<string> } = {}): Promise<boolean> {
  const pacing = readGardenPacing(stateDir, name);
  if (pacing === undefined) return true;
  if (name === "host-resource" || name === "flow-remedy") {
    const elapsed = (opts.clock ?? systemClock).now() - Date.parse(pacing.lastPassAt);
    if (elapsed < HOST_RESOURCE_MIN_INTERVAL_MS) return false;
    if (name === "host-resource" && elapsed >= FLOW_DUE_PROBE_INTERVAL_MS) return true;
    return opts.inputs === undefined || await opts.inputs() !== pacing.inputs;
  }
  if (opts.inputs !== undefined && await opts.inputs() !== pacing.inputs) return true;
  return gardenQuietSpanDue(pacing, opts.clock ?? systemClock);
}

/** Record one finished pass of a paced garden: `found` is whether it found anything new. */
export function recordGardenPacing(stateDir: string, name: PacedGardenName, found: boolean, opts: { clock?: Clock; inputs?: string; repository?: string } = {}): void {
  const at = (opts.clock ?? systemClock).iso();
  const prior = readGardenPacing(stateDir, name, opts.repository);
  const pacing: GardenPacing = { lastPassAt: at, lastNewAt: found || prior === undefined ? at : prior.lastNewAt,
    ...(opts.inputs === undefined ? {} : { inputs: opts.inputs }) };
  writeAtomic(gardenPacingPath(stateDir, name, opts.repository), JSON.stringify(pacing) + "\n");
}

/** W1-T19794: the gardens that keep their own pace: a pass that finds nothing new makes the next one wait longer, also when
 *  main moved. Operator ruling 2026-12-28; stuck-state, host-resource and gate stay out of it by the same ruling. These
 *  were chosen by replaying their recorded passes; plan, backlog, redesign and machine-judge stay out, since tasks wait on them. */
export const OWN_PACE_GARDENS: ReadonlySet<RegisteredGardenName> = new Set<RegisteredGardenName>(["ci-friction", "config", "scout"]);

/** Rows a pass writes whether or not it learned anything. A row that is not listed counts as a finding, so a new one never
 *  slows its garden down unseen. */
const ROUTINE_GARDEN_ROWS: ReadonlySet<string> = new Set([
  "github_app.token_refreshed", "run_child.main_thread_cpu", "private_records.off",
  "ci-friction.stage", "ci-friction.own_red_dropped", "ci-friction.own_red_unread", "ci-friction.pass", "ci-friction.plan_destination",
  "config.randomised_recommendations_unread",
  "scout.repeats_read",
]);

/** Whether a row says its pass found something new. A scorecard is written by every pass, so it counts only with a filing,
 *  or with one that was refused or failed and has to be tried again. */
export function gardenRowIsFinding(step: string, row: Record<string, unknown> = {}): boolean {
  if (!step.endsWith(".scorecard")) return !ROUTINE_GARDEN_ROWS.has(step);
  return typeof row.pr_url === "string" || [row.waiting, row.filing_failed, row.landing_refused, row.mint_timed_out].some((told) => told !== undefined);
}

/** W1-T19794: the switch that gives every garden, or with `-<name>` one garden, the pace its inputs alone set. */
export const GARDEN_OWN_PACE_OFF = "GARDEN_OWN_PACE_OFF";

/** Whether `name` keeps its own pace: it is one of {@link OWN_PACE_GARDENS} and no switch file turns that off. */
export function gardenKeepsOwnPace(stateDir: string, name: RegisteredGardenName): boolean {
  return OWN_PACE_GARDENS.has(name) && ![GARDEN_OWN_PACE_OFF, `${GARDEN_OWN_PACE_OFF}-${name}`].some((off) => existsSync(join(stateDir, off)));
}

/** Whether the garden's own pace holds a pass whose inputs changed: its last passes found nothing and half that quiet
 *  span has not passed yet. */
export function gardenOwnPaceHolds(stateDir: string, name: RegisteredGardenName, clock: Clock = systemClock): boolean {
  if (!gardenKeepsOwnPace(stateDir, name)) return false;
  const pacing = readGardenPacing(stateDir, name);
  return pacing !== undefined && !gardenQuietSpanDue(pacing, clock);
}

/** What a `garden.pass` row says about the pace: whether the pass found something, and how long the garden waits after it. */
export interface GardenPaceFields { found: boolean; wait_ms?: number }

/** W1-T19794: the pace a garden's newest pass recorded, or undefined when that pass, begun at `startedMs`, recorded none.
 *  `wait_ms` is there only for a garden that keeps its own pace, since no other one waits. */
export function gardenPaceFields(stateDir: string, name: RegisteredGardenName, startedMs: number): GardenPaceFields | undefined {
  const pacing = readGardenPacing(stateDir, name);
  if (pacing === undefined || Date.parse(pacing.lastPassAt) < startedMs) return undefined;
  return { found: pacing.lastNewAt === pacing.lastPassAt, ...(gardenKeepsOwnPace(stateDir, name) ? { wait_ms: Math.round(gardenQuietWaitMs(pacing)) } : {}) };
}

/** Persistent low-yield pacing at the same production pass/probe boundary. Capture inputs BEFORE
 *  awaiting the child, so a mid-pass change remains due; a rejected pass writes no completion. */
export function lowYieldGardenPass(
  stateDir: string, name: "host-resource" | "flow-remedy",
  pass: (() => void | Promise<void>) & { due?: () => boolean | Promise<boolean> },
  opts: { clock?: Clock; inputs: () => string },
): (() => Promise<void>) & { due: () => boolean | Promise<boolean> } {
  const run = async (): Promise<void> => {
    const startedAt = (opts.clock ?? systemClock).now();
    const inputs = opts.inputs();
    await pass();
    recordGardenPacing(stateDir, name, true, { clock: fixedClock(startedAt), inputs });
  };
  return Object.assign(run, { due: () => gardenPacingDue(stateDir, name, opts) && (pass.due?.() ?? true) });
}

/** W1-T12939: the garden passes a daemon has started and not yet seen settle, shared by every garden's off-loop. */
export interface GardenFlightRegistry {
  /** Record a pass as started; the returned function records it settled (idempotent). */
  enter: (name: RegisteredGardenName, startedMs: number) => () => void;
  /** The passes in flight now, oldest first. */
  live: () => Array<{ name: RegisteredGardenName; startedMs: number }>;
}

export function createGardenFlightRegistry(): GardenFlightRegistry {
  const passes = new Set<{ name: RegisteredGardenName; startedMs: number }>();
  return {
    enter: (name, startedMs) => {
      const pass = { name, startedMs };
      passes.add(pass);
      return () => { passes.delete(pass); };
    },
    live: () => [...passes].sort((a, b) => a.startedMs - b.startedMs),
  };
}

/** W1-T12939: the garden children and the judge call a paused daemon still owns, for its `daemon.pause` census.
 *  `judgeStartedMs` is when the CI escalation judge's running call started, or undefined when none runs. */
export function gardenAndJudgeUnits(flight: GardenFlightRegistry, judgeStartedMs: number | undefined, nowMs: number): Array<{ kind: string; name: string; age_ms: number }> {
  return [
    ...flight.live().map((pass) => ({ kind: "garden-child", name: pass.name as string, age_ms: Math.max(0, nowMs - pass.startedMs) })),
    ...(judgeStartedMs === undefined ? [] : [{ kind: "judge-call", name: "ci-escalation", age_ms: Math.max(0, nowMs - judgeStartedMs) }]),
  ];
}

/**
 * Start one registered garden: a pass at once, then one per interval, never two at once. The `running`
 * flag skips a tick while that garden's pass is still in flight, exactly as each in-process starter did.
 */
export interface GardenOffLoopWiring {
  /** W1-T12939: the passes in flight, for a paused daemon's census. Each pass enters at its start and leaves at its settle. */
  flight?: GardenFlightRegistry;
  spawnPass: GardenPassSpawn;
  log: (step: string, extra?: Record<string, unknown>) => void;
  clock?: Clock;
  /** Whether a pass would do anything ({@link gardenPassDue}). Absent, every tick spawns. A pass that would
   *  skip costs a file read here instead of a whole child process; a probe that throws spawns the pass. */
  due?: () => boolean | Promise<boolean>;
  observe?: (event: GardenerRuntimeEvent) => void;
  /** W1-T16662: whether a container-recycle PAUSE holds the fleet now. The PAUSE lets in-flight work finish and halts
   *  new work, and a garden pass that starts under it is new work the recycle then waits for. Absent, or a read that
   *  throws, schedules passes as before; an operator PAUSE is never a recycle PAUSE. */
  recyclePaused?: () => boolean;
  /** W1-T19794: what the pass that just ended left in its pacing record ({@link gardenPaceFields}), for its `garden.pass` row. */
  pace?: (startedMs: number) => GardenPaceFields | undefined;
}

export function startGardenOffLoop(name: RegisteredGardenName, intervalMs: number, wiring: GardenOffLoopWiring): { stop: () => void } {
  const clock = wiring.clock ?? systemClock;
  const schedule = gardenSchedule(name);
  const timerIntervalMs = schedule.intervalFor(intervalMs);
  const timerAnchorMs = clock.now();
  const signal = { stopped: false };
  let running = false;
  let lastStartMs = -Infinity;
  /** The gap the last start imposes: the schedule's own after a pass that ran, the retry delay after a refused ask. */
  let minGapMs = schedule.minIntervalMs;
  let reportedBucket: number | undefined;
  let idleBucket: number | undefined;
  let deferredRetry: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;
  // W1-T16662: one deferral row per PAUSE and one read-failure row per streak, not one per tick.
  let recycleDeferred = false;
  let recycleReadFailed = false;
  // W1-T9975: each completed pass's due interval, and the open due period's first ask.
  const dueIntervalsMs: number[] = [];
  let lastCompletionMs: number | undefined;
  let periodFirstAskMs: number | undefined;
  let asked = false;
  const observe = (event: GardenerRuntimeEvent): void => {
    try { wiring.observe?.(event); }
    catch { wiring.log("garden.telemetry_failed", { name, reason: "observer-failed" }); }
  };
  const nextRegularCheck = (now: number): number => {
    const earliest = Math.max(now, lastStartMs + minGapMs);
    const ticks = Math.max(1, Math.ceil((earliest - timerAnchorMs) / timerIntervalMs));
    const next = timerAnchorMs + ticks * timerIntervalMs;
    return next <= now ? next + timerIntervalMs : next;
  };
  const clearDeferredRetry = (): void => {
    if (deferredRetry === undefined) return;
    clearTimeout(deferredRetry.timer);
    deferredRetry = undefined;
  };
  const event = (phase: GardenerRuntimeEvent["phase"], fields: Partial<GardenerRuntimeEvent> = {}): GardenerRuntimeEvent => ({
    name, phase, observedAt: clock.iso(), passId: null,
    nextDueAt: fixedClock(Math.min(nextRegularCheck(clock.now()), deferredRetry?.at ?? Infinity)).iso(),
    queueMs: null, executionMs: null, exit: null, reason: null, ...fields,
  });
  const idle = (bucket: number): void => {
    const lowYield = name === "host-resource" || name === "flow-remedy";
    if (!lowYield || idleBucket !== bucket) observe(event("idle", { reason: "inputs-unchanged" }));
    idleBucket = bucket;
    asked = true;
    endDeferralStreak(gardenRunId(name)); // a garden that is not due no longer asks
  };
  const deferral = (): GardenDeferral => {
    const firstAsk = !asked;
    asked = true;
    return { ...gardenCadence(dueIntervalsMs, Math.max(timerIntervalMs, schedule.minIntervalMs)), firstAsk };
  };
  const runPass = (bucket: number, hourly: boolean): void => {
    running = true;
    const startedMs = clock.now();
    lastStartMs = startedMs;
    minGapMs = schedule.minIntervalMs;
    periodFirstAskMs ??= startedMs; // a deferred re-ask of the same due period does not open a new one
    const passId = randomUUID();
    let admittedMs: number | undefined;
    let failedExit: GardenFailedExitEvidence | undefined;
    let cpu: GardenChildCpu | undefined;
    let settled = false;
    const leaveFlight = wiring.flight?.enter(name, startedMs);
    observe(event("queued", { passId, nextDueAt: null }));
    const passSignal = {
      passId,
      deferral: deferral(),
      get stopped() { return signal.stopped; },
      onFailedExit: (evidence: GardenFailedExitEvidence) => { if (!settled) failedExit = evidence; },
      onCpu: (reported: GardenChildCpu) => { if (!settled) cpu = reported; },
      admitted: () => {
        if (settled || admittedMs !== undefined) return;
        admittedMs = clock.now();
        observe(event("running", { passId, nextDueAt: null, queueMs: Math.max(0, admittedMs - startedMs) }));
      },
    };
    const settle = (outcome: GardenPassOutcome, error?: string, report?: GardenReportError): void => {
      settled = true;
      leaveFlight?.();
      const deferred = typeof outcome === "object" && outcome !== null;
      const exit = report ? report.childExit : deferred ? null : outcome;
      running = false;
      if (hourly && exit === 0 && error === undefined) reportedBucket = bucket;
      // One completion timestamp for both destinations: the logger's own latency
      // is not child execution, and the persisted card can correlate this row.
      const finishedMs = clock.now();
      let dueIntervalMs: number | undefined;
      if (deferred) {
        // Refused before any child started: only the retry delay holds the next ask.
        minGapMs = Math.min(schedule.minIntervalMs, DEFERRAL_RETRY_MS);
        scheduleRetry(finishedMs, DEFERRAL_RETRY_MS);
      } else {
        if (lastCompletionMs !== undefined && periodFirstAskMs !== undefined) {
          dueIntervalMs = Math.max(0, periodFirstAskMs - lastCompletionMs);
          dueIntervalsMs.push(dueIntervalMs);
        }
        lastCompletionMs = finishedMs;
        periodFirstAskMs = undefined;
      }
      const queueMs = admittedMs === undefined ? null : Math.max(0, admittedMs - startedMs);
      const executionMs = deferred || admittedMs === undefined ? null : Math.max(0, finishedMs - admittedMs);
      const cpuFields = cpu === undefined ? {} : { cpuMs: cpu.cpuMs, descendantCpuMs: cpu.descendantCpuMs };
      wiring.log(GARDEN_PASS_STEP, { name, passId, ms: finishedMs - startedMs, queueMs, executionMs, exit, ...cpuFields,
        ...(exit === 0 ? wiring.pace?.(startedMs) : {}),
        ...(deferred ? { reason: outcome.reason } : {}), ...(error === undefined ? {} : { error }),
        ...(report ? { signal: report.signal, output_retention: report.retained.evidence,
          stderr: report.retained.chunks.join("") } : failedExit) });
      const phase = deferred ? "idle" : error !== undefined || (exit !== null && exit !== 0) ? "failed" : exit === 0 ? "completed" : "cancelled";
      observe(event(phase, { passId, exit,
        queueMs, executionMs, ...(dueIntervalMs === undefined ? {} : { dueIntervalMs }), ...cpuFields,
        reason: deferred ? outcome.reason : report ? "process-failed" : error !== undefined ? "spawn-failed" : exit === 0 ? "process-completed" : exit === null ? "signal-or-cancelled" : "process-failed" }));
    };
    let pass: Promise<GardenPassOutcome>;
    try {
      pass = wiring.spawnPass(name, hourly ? [GARDEN_HOURLY_FLAG] : [], passSignal);
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      settle(null, error);
      return;
    }
    pass.then(
      (exit) => settle(exit),
      (e: unknown) => settle(null, String((e as Error)?.message ?? e), e instanceof GardenReportError ? e : undefined),
    );
  };
  /** W1-T16662: whether a container-recycle PAUSE holds this due pass. Only a read that reports the recycle's own PAUSE
   *  holds it; a read that throws is ledgered once per streak and the pass is scheduled as before. */
  const recycleHolds = (): boolean => {
    if (!wiring.recyclePaused) return false;
    let paused: boolean;
    try {
      paused = wiring.recyclePaused();
      recycleReadFailed = false;
    } catch (error) {
      if (!recycleReadFailed) {
        wiring.log(GARDEN_RECYCLE_PAUSE_STEP, { name, outcome: "read-failed", error: String((error as Error)?.message ?? error) });
      }
      recycleReadFailed = true;
      return false;
    }
    if (!paused) {
      recycleDeferred = false;
      return false;
    }
    if (!recycleDeferred) wiring.log(GARDEN_RECYCLE_PAUSE_STEP, { name, outcome: "deferred", reason: "recycle-pause" });
    recycleDeferred = true;
    scheduleRetry(clock.now(), RECYCLE_PAUSE_RETRY_MS);
    return true;
  };
  const start = (bucket: number, hourly: boolean): void => {
    if (recycleHolds()) return;
    runPass(bucket, hourly);
  };
  const tick = (): void => {
    if (running || signal.stopped || clock.now() - lastStartMs < minGapMs) return;
    clearDeferredRetry();
    const bucket = gardenLedgerBucket(clock);
    const hourly = schedule.hourly && bucket !== reportedBucket;
    if (!hourly && wiring.due) {
      try {
        const due = wiring.due();
        if (due && typeof (due as Promise<boolean>).then === "function") {
          running = true;
          Promise.resolve(due).then((isDue) => {
            running = false;
            if (signal.stopped) return;
            if (!isDue) { idle(bucket); return; }
            start(bucket, hourly);
          }, (error: unknown) => {
            running = false;
            wiring.log(GARDEN_DUE_FAILED_STEP, { name, error: String((error as Error)?.message ?? error) });
            if (!signal.stopped) start(bucket, hourly);
          });
          return;
        }
        if (!due) { idle(bucket); return; }
      } catch (error) {
        wiring.log(GARDEN_DUE_FAILED_STEP, { name, error: String((error as Error)?.message ?? error) });
      }
    }
    start(bucket, hourly);
  };
  /** Ask again `delayMs` after `fromMs` when that comes before the next regular tick, without moving the timer. */
  const scheduleRetry = (fromMs: number, delayMs: number): void => {
    if (signal.stopped || deferredRetry !== undefined) return;
    const at = fromMs + delayMs;
    if (at >= nextRegularCheck(fromMs)) return;
    const timer = setTimeout(() => {
      deferredRetry = undefined;
      tick();
    }, delayMs);
    timer.unref?.();
    deferredRetry = { at, timer };
  };
  tick();
  const timer = setInterval(tick, timerIntervalMs);
  timer.unref?.();
  return {
    stop: () => {
      signal.stopped = true;
      clearDeferredRetry();
      clearInterval(timer);
    },
  };
}

/** Each garden's last completed pass and measured due interval in the runtime file the previous daemon generation left;
 *  none when unreadable. */
function priorGardenRuntime(stateDir: string): Map<string, { completedMs?: number; interval?: DueInterval }> {
  const out = new Map<string, { completedMs?: number; interval?: DueInterval }>();
  try {
    for (const g of parseGardenerRuntime(JSON.parse(readFileSync(join(stateDir, GARDENER_RUNTIME_FILE), "utf8"))).gardens) {
      out.set(g.name, { ...(g.lastCompletedAt === null ? {} : { completedMs: Date.parse(g.lastCompletedAt) }),
        ...(g.dueIntervalMedianMs === null ? {} : { interval: { medianMs: g.dueIntervalMedianMs, samples: g.dueIntervalSamples } }) });
    }
  } catch {
    // deliberate: no readable runtime file means no earlier pass to seed a wait from; the streak starts at its first ask.
  }
  return out;
}

/**
 * BACKSTOP (W1-T5365): the V8 heap a garden child may hold. Without it a child inherited node's default, measured at
 * 8,240 MB in the daemon container on 2026-10-03, and two may run at once (~16 GB on a 15 GiB host; this bounds them
 * at ~8 GB). On 2026-10-02 (research/loop-stall.md §1a) backlog reached 1.75 GB RSS + 2.0 GB swap and ci-friction
 * 2.4 GB RSS + 1.25 GB swap, both holding the 1.37 GB ledger union as objects, and the daemon spent 38% of its
 * main-thread samples on swap-in. The PRIMARY CONTROL is each garden reading only the steps it needs (W1-T5363,
 * W1-T5364, W1-T5474); a garden that outgrows this fails its own pass. W1-T5474 filtered the last unfiltered reader,
 * config-gardener's 60-day union read (3,163 MB of heap over 2.85M rows, dead under a 1,536 MB cap), to the steps it
 * prices: MEASURED 2026-10-03 on the live corpus, 79,826 rows at a 211 MB heap peak, so 2048 MB holds it with room.
 */
export const GARDEN_CHILD_HEAP_LIMIT_MB = 2048;

/** A garden child's CPU niceness: the lowest there is, so a housekeeping pass yields to the daemon and to the proofs a green
 *  pull request waits for. Those start 10 below whatever started them. MEASURED 2026-12-23 on a full host: gardens at 10 took
 *  about 0.6 of the 1.1 cores left for low-priority work while proofs stood in line. Not a cap: an idle core is still theirs. */
export const GARDEN_CHILD_NICENESS = 19;

/** Noted once per refusal kind ("nice" | "ionice") when the host will not lower a garden child's priority. */
export const GARDEN_PRIORITY_DEGRADED_STEP = "garden.priority_degraded";

/** The `garden.pass` error prefix for a child that died of its heap cap, so it never reads as an ordinary failure. */
export const GARDEN_HEAP_EXHAUSTED = "heap_exhausted";

const HEAP_EXHAUSTED_STDERR = /heap out of memory/;
const GARDEN_ERROR_CLASS = /^[ \t]*([A-Za-z0-9_]*(?:Error|Exception)|[A-Z][A-Z0-9_]+|error|fatal):/m;
/** PRIMARY CONTROL: match worker report retention; valid telemetry alone exceeds the old 8 KiB excerpt. */
export const GARDEN_OUTPUT_BYTES = 256 * 1024;

/** A failed report keeps the child's observed exit separate from the evidence failure. */
class GardenReportError extends RmdError {
  constructor(message: string, readonly childExit: number | null, readonly signal: NodeJS.Signals | null,
    readonly retained: ReturnType<BoundedOutput["finish"]>) {
    super("gardener", 1, message);
  }
}

/** The harness tree this module runs from: where the precompiled run-task entry for a garden child lives. */
const HARNESS_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TSX_LOADER_FLAG = /^(?:--import|--require|-r|--loader|--experimental-loader)$/;

/** `execArgv` without the tsx loader flags (`--import tsx`, `--require .../tsx/...`, either spelling). */
function withoutTsxLoader(execArgv: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const flag = execArgv[i]!;
    const inline = /^(--import|--require|--loader|--experimental-loader)=(.*)$/.exec(flag);
    if (inline) {
      if (!/tsx/.test(inline[2]!)) kept.push(flag);
    } else if (TSX_LOADER_FLAG.test(flag) && /tsx/.test(execArgv[i + 1] ?? "")) {
      i++;
    } else {
      kept.push(flag);
    }
  }
  return kept;
}

/**
 * Resolve the garden's run-task entry and loader together. Explicit callers can supply an invocation
 * or a source fallback for a missing bundle. The daemon lets the resolver supply both.
 */
export function gardenChildNodeArgv(
  name: string,
  args: readonly string[],
  heapLimitMb: number,
  fallback: { execArgv: readonly string[]; entry?: string } | undefined,
  implicit: boolean,
  log: (step: string, extra?: Record<string, unknown>) => void,
  root: string = HARNESS_ROOT,
): string[] {
  const cap = `--max-old-space-size=${heapLimitMb}`;
  const childArgs = ["garden", "run", name, ...args];
  const explicit = fallback?.entry === undefined ? undefined : [...fallback.execArgv, cap, fallback.entry, ...childArgs];
  if (!implicit && explicit) return explicit;
  const launch = childEntryArgv(root, "run-task", "src/run-task.ts", childArgs, undefined, { log });
  log(CHILD_ENTRY_SPAWNED_STEP, childEntrySpawnedRow("run-task", `garden run ${name}`, launch));
  if (launch.kind === "tsx" && explicit) return explicit;
  return [...(fallback ? withoutTsxLoader(fallback.execArgv) : []), cap, ...launch.argv];
}

/** W1-T16903: the garden children this process started and has not reaped. A pass runs its git reads synchronously, so
 *  it cannot watch for its parent's death; the parent ends them as it exits instead, and a restart never leaves an
 *  orphaned pass running beside its successor's (the unit journal resumes the cut-off pass, W1-T14708). */
const liveGardenChildren = new Set<ChildProcess>();
let gardenChildrenEndWithProcess = false;
/** Sends SIGTERM to every garden child this process started and has not reaped. A process "exit" runs it; a daemon
 *  that dies by its own re-raised signal never reaches "exit", so its signal path calls it first (daemon exitOnSignal). */
export function endLiveGardenPasses(): void {
  for (const live of liveGardenChildren) live.kill("SIGTERM");
}
function endGardenChildrenOnExit(child: ChildProcess): void {
  liveGardenChildren.add(child);
  child.once("close", () => liveGardenChildren.delete(child));
  if (gardenChildrenEndWithProcess) return;
  gardenChildrenEndWithProcess = true;
  process.once("exit", endLiveGardenPasses);
}

/**
 * The production pass: `rmd garden run <name>` in a child with its own entry and loader. It uses
 * this source tree and inherits the config root, state and ledger actor. Self-sync is
 * skipped in the child: the parent already decided which code it runs. The child runs under
 * {@link GARDEN_CHILD_HEAP_LIMIT_MB}, niced, and in the idle IO class where an `ionice` binary exists. In a
 * daemon-owned process each child also holds a "garden" host-memory reservation for its lifetime (about 1 GB each,
 * 2-3 at once, measured 2026-10-10 and unreserved until now). Under an enforced garden budget (operator 2026-10-14) a
 * child that would not fit is DEFERRED, not waited for: no child starts, memory_budget.enforce_defer names it, the pass
 * resolves null, and with no pacing recorded the garden stays due for its next tick.
 */
export function childGardenPassSpawn(
  opts: {
    execPath?: string;
    execArgv?: readonly string[];
    entry?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    heapLimitMb?: number;
    setPriority?: (pid: number, priority: number) => void;
    ionice?: string;
    log?: (step: string, extra?: Record<string, unknown>) => void;
    /** The state root whose ledger the budget reads. Default: the config default, `~/Remudero`. */
    root?: string;
    /** Opens the child's reservation. Default: a learned "garden" reservation in a daemon-owned process, else none. */
    reserve?: () => LearnedReservation | undefined;
    /** The enforce-mode admission's ports (tests). */
    admission?: Partial<AdmissionPorts>;
  } = {},
): GardenPassSpawn {
  const execPath = opts.execPath ?? process.execPath;
  const explicit = opts.execArgv !== undefined || opts.entry !== undefined
    ? { execArgv: opts.execArgv ?? [], entry: opts.entry }
    : undefined;
  const heapLimitMb = opts.heapLimitMb ?? GARDEN_CHILD_HEAP_LIMIT_MB;
  const setPriority = opts.setPriority ?? osSetPriority;
  const log = opts.log ?? ((step, extra) => void process.stderr.write(`${JSON.stringify({ step, ...extra })}\n`));
  const noted = new Set<string>();
  const firstRefusal = (how: "nice" | "ionice"): boolean => !noted.has(how) && noted.add(how).has(how);
  const refusal = (how: "nice" | "ionice", e: unknown) => ({ how, error: String((e as Error)?.message ?? e) });
  const root = opts.root ?? join(homedir(), "Remudero");
  const reserve = opts.reserve ??
    (() => (daemonOwnedProcess() ? openLearnedReservation({ workerClass: "garden", root }) : undefined));
  // Read BEFORE this generation's runtime writer replaces the file: the last generation's completed passes.
  const prior = priorGardenRuntime(join(root, "state"));
  return async (name, args, signal) => {
    const earlier = prior.get(name);
    const d = signal.deferral === undefined ? undefined : { ...signal.deferral, ...gardenCadenceWithCarried(signal.deferral, earlier?.interval) };
    const last = d?.firstAsk ? earlier?.completedMs : undefined;
    const admission = await awaitMemoryAdmission({ workerClass: "garden", root, taskId: "GARDEN", runId: gardenRunId(name), reserve,
      onShortfall: "defer", ...(d ? { deferral: { cadenceMs: d.cadenceMs, cadenceBasis: d.cadenceBasis, samples: d.samples,
        ...(last === undefined ? {} : { dueSinceMs: last + d.cadenceMs }) } } : {}) }, opts.admission);
    if (admission.kind === "deferred") return { kind: "deferred", reason: admission.basis === "rank" ? "admission-rank" : "memory-budget-shortfall" };
    const reservation = "reservation" in admission ? admission.reservation :
      admission.kind === "error" && admission.reservationAttempted ? undefined : reserve();
    // The same counterfactual row a worker start writes, so a garden start's fit is measured before any ruling.
    if (reservation) {
      recordShadowMemoryVerdict({ workerClass: "garden", reservationId: reservation.id, estimateMib: reservation.estimateMib, root,
        taskId: "GARDEN", runId: `garden-${name}` }, opts.admission);
    }
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      if (admission.kind === "admitted") admission.endAged?.();
      reservation?.releaseOccupancy();
    };
    if (signal.stopped) {
      release();
      return null;
    }
    return new Promise<number | null>((resolve, reject) => {
      const nodeArgv = gardenChildNodeArgv(name, args, heapLimitMb, explicit, explicit === undefined, log);
      const child = spawn(execPath, nodeArgv, {
        cwd: opts.cwd,
        env: { ...(opts.env ?? process.env), [SELF_SYNC_GUARD_ENV]: "1",
          [GARDENER_ORIGIN_ENV]: gardenerOriginEnv(name, signal.passId), [GARDEN_CPU_FD_ENV]: String(GARDEN_CPU_FD) },
        // W1-T15616: fd 3 carries the child's one-line CPU report (lib/garden-child-cpu.ts).
        stdio: ["ignore", "ignore", "pipe", "pipe"],
      });
      endGardenChildrenOnExit(child);
      child.once("spawn", () => signal.admitted?.());
      const stderr = new BoundedOutput(GARDEN_OUTPUT_BYTES);
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      let stderrFailure: { state: "unreadable" | "malformed"; reason: string } | undefined;
      let stderrBytes = 0;
      let heapSuffix = "";
      let heapExhaustedSeen = false;
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        // The fatal signature is ASCII; decoding failures must not erase a heap verdict.
        const captured = heapSuffix + chunk.toString("latin1");
        heapExhaustedSeen ||= HEAP_EXHAUSTED_STDERR.test(captured);
        heapSuffix = captured.slice(-32);
        if (stderrFailure) return;
        try {
          stderr.push(decoder.decode(chunk, { stream: true }));
        } catch (error) {
          stderrFailure = { state: "malformed", reason: String((error as Error)?.message ?? error).slice(0, 240) };
        }
      });
      child.stderr?.once("error", (error) => {
        stderrFailure = { state: "unreadable", reason: error.message.slice(0, 240) };
      });
      let cpuReport = "";
      const cpuPipe = child.stdio[GARDEN_CPU_FD] as NodeJS.ReadableStream | null | undefined;
      cpuPipe?.on("data", (chunk: Buffer) => {
        // One bounded line; a longer one fails the parse and the row carries no CPU.
        if (cpuReport.length <= GARDEN_CPU_REPORT_MAX_BYTES) cpuReport += chunk.toString("utf8");
      });
      cpuPipe?.on("error", () => { cpuReport = ""; }); // a broken report pipe is no report; the pass still settles

      let lowered: Promise<void> = Promise.resolve();
      const pid = child.pid;
      if (pid !== undefined) {
        reservation?.bindRoot(pid);
        try {
          setPriority(pid, GARDEN_CHILD_NICENESS);
        } catch (e) {
          if (firstRefusal("nice")) log(GARDEN_PRIORITY_DEGRADED_STEP, refusal("nice", e));
        }
        lowered = execFileRouted(opts.ionice ?? "ionice", ["-c", "3", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 }).then(
          () => undefined,
          (e: Error) => {
            // A child that already exited cannot be re-classed; that is not the host refusing.
            if (child.exitCode === null && child.signalCode === null && firstRefusal("ionice")) {
              log(GARDEN_PRIORITY_DEGRADED_STEP, refusal("ionice", e));
            }
          },
        );
      }
      child.once("error", (error) => {
        release();
        reject(error);
      });
      child.once("close", (code, childSignal) => {
        release();
        const cpu = parseGardenChildCpu(cpuReport.trim());
        if (cpu) signal.onCpu?.(cpu);
        if (!stderrFailure) {
          try { stderr.push(decoder.decode()); }
          catch (error) {
            stderrFailure = { state: "malformed", reason: String((error as Error)?.message ?? error).slice(0, 240) };
          }
        }
        const retained = stderr.finish();
        if (stderrFailure) retained.evidence = { ...retained.evidence, ...stderrFailure, fileBytes: stderrBytes };
        void lowered.then(() => {
          if (childSignal !== null && heapExhaustedSeen) {
            reject(new GardenReportError(`${GARDEN_HEAP_EXHAUSTED}: garden ${name} exceeded its ${heapLimitMb} MB heap cap (${childSignal})`, code, childSignal, retained));
          } else if (retained.evidence.state !== "complete") {
            reject(new GardenReportError(`garden ${name}: incomplete stderr output (${retained.evidence.state})`, code, childSignal, retained));
          } else {
            if (code !== null && code !== 0 && signal.onFailedExit) {
              const stderr = redactProofOutput(retained.chunks.join(""));
              signal.onFailedExit({ stderr, failure_class: GARDEN_ERROR_CLASS.exec(stderr)?.[1] ?? "exit-only" });
            }
            resolve(code);
          }
        }).catch(reject);
      });
    }).catch((error: unknown) => {
      release(); // A spawn that threw synchronously never reached "error" or "close".
      throw error;
    });
  };
}

/** The GitHub reads a selector-shadow pass makes; each absent one goes through the gh transport. */
type SelectorShadowGhReads = NonNullable<Parameters<typeof readCoverageShardLogsAsync>[3]>;

/** test-with-retry.mjs names a shard's first-pass failing files on this line (GitHub prefixes a timestamp). */
const MAIN_FAILED_FILES = /^(?:\S+Z )?FLAKE-RETRY-FILES: retrying \d+ failed file\(s\)(?: uninstrumented)? — (.+)$/;

/**
 * W1-T5409: test files failing in main's own CI at a sha. On main the coverage shards skip their run
 * (W1-T1033), so the failures are read from the eight `ci-shard (k/8)` jobs, and every
 * `test-slow-shard (k/n)` job, of the newest completed
 * main run at that sha, through the same jobs/logs API the PR-run reader uses. No completed run is
 * no result (`undefined`); a malformed or incomplete read throws, which the guard ledgers as
 * `selector-shadow.base_unread`. A green run is `[]` without reading any job log.
 */
export function selectorShadowMainFailures(
  owner: string, repo: string, io: SelectorShadowGhReads = {},
): (baseSha: string) => Promise<readonly string[] | undefined> {
  const readJson = io.readJson ?? ghJsonAsync;
  const readText = io.readText ?? ((args: string[]) => ghTextAsync(args, { maxBuffer: 16 * 1024 * 1024 }));
  return async (baseSha) => {
    const listed = await readJson(["api", `repos/${owner}/${repo}/actions/workflows/ci.yml/runs?branch=main&head_sha=${baseSha}&per_page=20`,
      "--jq", "{workflow_runs: [.workflow_runs[] | {id, status, conclusion}]}"]) as { workflow_runs?: Array<{ id?: number; status?: string; conclusion?: string | null }> } | null;
    if (!listed || !Array.isArray(listed.workflow_runs) || listed.workflow_runs.some((r) => !Number.isInteger(r.id))) {
      throw new Error(`selector shadow: GitHub returned no main CI runs for ${baseSha}`);
    }
    const run = listed.workflow_runs.find((r) => r.status === "completed" && r.conclusion !== "cancelled" && r.conclusion !== "skipped");
    if (run === undefined) return undefined;
    if (run.conclusion === "success") return [];
    const body = await readJson(["api", `repos/${owner}/${repo}/actions/runs/${run.id}/jobs?per_page=100`]) as
      { total_count?: number; jobs?: Array<{ id?: number; name?: string; status?: string; conclusion?: string | null }> } | null;
    if (!body || !Array.isArray(body.jobs) || typeof body.total_count !== "number" || body.total_count > body.jobs.length) {
      throw new Error(`selector shadow: incomplete job list for main run ${run.id}`);
    }
    const shards = body.jobs.filter((job) => /^ci-shard \([1-8]\/8\)$/.test(job.name ?? ""));
    if (shards.length !== 8 || shards.some((job) => job.status !== "completed" || !Number.isInteger(job.id))) {
      throw new Error(`selector shadow: main run ${run.id} lacks eight completed test shards`);
    }
    // A slow-tier file runs on main only in test-slow-shard, so its failure is never in a ci-shard log.
    const slow = body.jobs.filter((job) => /^test-slow-shard \(\d+\/\d+\)$/.test(job.name ?? ""));
    if (slow.some((job) => job.status !== "completed" || !Number.isInteger(job.id))) {
      throw new Error(`selector shadow: main run ${run.id} has an incomplete slow-tier shard`);
    }
    const files = new Set<string>();
    for (const job of [...shards, ...slow].filter((j) => j.conclusion === "failure")) {
      for (const line of (await readText(["api", `repos/${owner}/${repo}/actions/jobs/${job.id}/logs`])).split(/\r?\n/)) {
        const named = MAIN_FAILED_FILES.exec(line);
        if (named) for (const file of named[1]!.split(", ")) if (file.trim()) files.add(file.trim());
      }
    }
    return [...files].sort();
  };
}

/** W1-T13114: a GitHub 5xx or network blip on a CI-log read is transient. It used to surface at once as
 *  `selector-shadow.cache_failed` (the run's log read as empty); retry it a few times first. A failure that persists
 *  still throws, so the caller still records `cache_failed`. */
const TRANSIENT_GH_READ = /HTTP 5\d\d|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i;
export async function retryTransientGhRead<T>(read: () => Promise<T>, delayMs = 500, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const detail = `${String((error as Error)?.message ?? error)} ${String((error as { stderr?: string })?.stderr ?? "")}`;
      if (attempt >= attempts || !TRANSIENT_GH_READ.test(detail)) throw error;
      await new Promise((resolveSleep) => setTimeout(resolveSleep, delayMs * attempt));
    }
  }
}

/** W1-T4439/W1-T5409: one selector-shadow pass as the daemon builds it — the PR runs, their changed
 *  paths, main's failures at each run's base sha and (W1-T5925) a bounded replay of older failing runs,
 *  all read through `io` (absent: the gh transport). */
export function selectorShadowGardenPass(
  d: GardenerDeps, owner: string, repo: string, mintTaskId: (filingBranch: string) => string,
  io: SelectorShadowGhReads & { retryDelayMs?: number; readZip?: (args: string[]) => Buffer; issues?: AsyncIssueGateway } = {},
): (() => Promise<void>) & { due: () => boolean | Promise<boolean> } {
  const pass = async (): Promise<void> => {
    // New evidence is a newly complete CI run stored, or a replay slice of history read; nothing else in
    // this pass changes without one of them.
    let found = false;
    // W1-T9551: one main-CI read per base sha per pass, shared by the selector-shadow guard and the flake-incident classifier.
    const mainReads = new Map<string, Promise<readonly string[] | undefined>>();
    const readMain = selectorShadowMainFailures(owner, repo, io);
    const mainFailures = (baseSha: string): Promise<readonly string[] | undefined> => {
      let read = mainReads.get(baseSha);
      if (read === undefined) mainReads.set(baseSha, read = readMain(baseSha));
      return read;
    };
    try {
      const runs = await readSelectorShadowRunsAsync(owner, repo, undefined, {
        readJson: io.readJson,
        cachePath: join(d.stateDir, "selector-shadow-log-cache.json"),
        readLog: (args) => {
          const runId = Number(args[2]);
          const delay = io.retryDelayMs;
          return retryTransientGhRead(() => readCoverageShardLogsAsync(owner, repo, runId, {
            ...(io.readJson ? { readJson: io.readJson } : {}),
            ...(io.readText ? { readText: io.readText } : {}),
          }), delay);
        },
        warn: (message) => d.log("selector-shadow.cache_failed", { message }),
        onFlakes: selectorShadowFlakeLedger(d.log),
      });
      const report = await runSelectorShadowGardener(d, () => runs, (miss) => readSelectorShadowChangedPaths(owner, repo, miss, io.readJson), mintTaskId,
        undefined, undefined, mainFailures,
        { replay: { owner, repo, readJson: io.readJson, readText: io.readText } });
      found = report.observations.appended > 0 || (report.replayPass?.attempted ?? 0) > 0;
    } catch (e) {
      d.log("selector-shadow.gardener_failed", { error: String((e as Error)?.message ?? e) });
    }
    // W1-T6406: the flake-incident garden runs in the pass that ledgers its evidence, on the same checkout,
    // so it needs no second child process and no second garden branch form. It reads the ledger union, so
    // a failed run read above does not stop it from judging what earlier passes recorded.
    try {
      await runFlakeIncidentGardener(d, {
        mintTaskId,
        readChangedPaths: (baseSha, headSha) => readSelectorShadowChangedPaths(owner, repo, { baseSha, headSha }, io.readJson),
        mainFailures,
      });
    } catch (e) {
      d.log("flake_incident.gardener_failed", { error: String((e as Error)?.message ?? e) });
    }
    // W1-T17961: the same reads of main's failures price the short run, whose skipped tests nothing else watches.
    // W1-T18396: when they break main too often it switches every run back to the whole suite and says so once.
    try {
      await runRefreshShortRunMisses({ owner, repo, stateDir: d.stateDir, log: d.log, mainFailures, readJson: io.readJson, readZip: io.readZip, clock: d.clock,
        mainMerges: (since, until) => countMainMerges(d.repoRoot, since, until),
        escalate: (notice) => escalateAsync(notice, { issues: io.issues ?? ghIssueGatewayAsync(owner, repo),
          ledgerPath: join(d.stateDir, LEDGER_FILENAME), runId: notice.taskId }) });
    } catch (e) {
      d.log("refresh_short_run.gardener_failed", { error: String((e as Error)?.message ?? e) });
    }
    try {
      recordGardenPacing(d.stateDir, "selector-shadow", found, { clock: d.clock });
    } catch (e) {
      d.log("selector-shadow.pacing_failed", { error: String((e as Error)?.message ?? e) });
    }
  };
  return Object.assign(pass, { due: () => gardenPacingDue(d.stateDir, "selector-shadow", { clock: d.clock }) });
}

/** An established ledger uses the shared rotation digests. A fresh instance may only have live rows.
 *  An archive rotated away mid-read is read once more; one still on disk and unreadable is the failure. */
async function readShadowCiFrictionLedger(stateDir: string) {
  if (ledgerRotationEntries(readdirSync(stateDir), stateDir).length > 0) return readCiFrictionLedgerRecords(stateDir);
  const stepNames = CI_FRICTION_LEDGER_STEPS.map((step) => JSON.stringify(step));
  const keep = (line: string): boolean => line.includes('"head_sha"') || stepNames.some((step) => line.includes(step));
  let read = await readLedgerUnionRawLinesAsync(stateDir, { refuseIncomplete: true, keep });
  if (!read.ok && read.unread.every((path) => !existsSync(path))) {
    read = await readLedgerUnionRawLinesAsync(stateDir, { refuseIncomplete: true, keep });
  }
  const unreadable = read.ok ? [] : read.unread.filter((path) => existsSync(path));
  if (unreadable.length > 0) throw new Error(`ci-friction ledger union unreadable: unread ledger file(s): ${unreadable.join(", ")}`);
  return parseLedger(read.rawLines.join("\n"));
}

export function ciFrictionShadowPass(stateDir: string, checkout: string, repository: string, log: GardenerDeps["log"], git: CiFrictionGit): (() => Promise<void>) & { due: () => boolean } {
  const name = "ci-friction";
  const checkoutInput = (clock: Clock) => {
    const main = readOriginMainSha(checkout);
    return { ref: main ?? "HEAD", stamp: `${main ?? checkoutHeadStamp(checkout, clock)}:${gardenLedgerBucket(clock)}` };
  };
  const due = (inputs: string) => readGardenPacing(stateDir, name, repository)?.inputs !== inputs;
  const pass = async (): Promise<void> => {
    const clock = fixedClock(systemClock.now());
    const { ref, stamp: inputs } = checkoutInput(clock);
    if (!due(inputs)) return;
    try {
      const records = await readShadowCiFrictionLedger(stateDir);
      const history = gitCiFrictionOwnerSearch(git, ref);
      const rounds = withoutBirthRounds(ciFrictionRoundsFromLedger(records), journaledAddedByPr(history, stateDir, ciFrictionShadowJournalName(repository), log));
      const priced = priceCiFrictionCauses(rounds, readGateFireRateReport(stateDir), clock.now());
      log("ci-friction.scorecard", { repository, mode: "shadow", causes: priced.length,
        total_minutes: Math.round(priced.reduce((total, cause) => total + cause.minutes, 0) * 10) / 10, priced });
      recordGardenPacing(stateDir, name, true, { clock, inputs, repository });
    } catch (error) {
      log("ci-friction.gardener_failed", { repository, error: String((error as Error)?.message ?? error) });
    }
  };
  return Object.assign(pass, { due: () => due(checkoutInput(systemClock).stamp) });
}

/** W1-T5904: one daily flow pass as the daemon builds it — the ledger union, GitHub's CI timings through
 *  `io` (absent: the gh transport) and the shared filing path. Its due probe skips a reported day. */
export interface FlowGardenIo extends Pick<SelectorShadowGhReads, "readJson"> {
  admission?: AdmissionFlowInput; shadow?: boolean;
  /** W1-T18358: the self pass's watch on billed Actions minutes; a managed target's shadow pass never runs it. */
  minutes?: Pick<ActionsMinutesPorts, "handoff" | "openIncidentOrigins" | "escalate" | "closeIssue">;
  /** W1-T18666: the self pass's daily check of every registered repository; a managed target's shadow pass never runs it. */
  standard?: Pick<FleetStandardPorts, "registryText" | "escalate" | "closeIssue">;
}
export function flowGardenPass(
  d: GardenerDeps, owner: string, repo: string, mintTaskId: (filingBranch: string) => string, io: FlowGardenIo = {},
): (() => Promise<void>) & { due: () => boolean | Promise<boolean> } {
  const shadowRepository = io.shadow ? `${owner}/${repo}` : undefined;
  const minutes = io.shadow ? undefined : io.minutes;
  const standard = io.shadow || io.standard === undefined ? undefined
    : { ...io.standard, stateDir: d.stateDir, clock: d.clock, log: d.log, readJson: io.readJson ?? ((args: string[]) => ghJsonAsync(args)) };
  // W1-T12044: the self pass also hosts the daily plain-language garden, on the flow checkout, whose every land is a new task file.
  const plain = io.shadow || !existsSync(join(d.repoRoot, PROSE_LOAD_SCRIPT)) ? undefined : plainLanguageGardenSpec(d, { mintTaskId });
  const pass = async (): Promise<void> => {
    const deps: GardenerDeps = shadowRepository === undefined ? d
      : { ...d, log: (step, extra = {}) => d.log(step, { ...extra, repository: shadowRepository }) };
    try {
      const queueReaderEnabled = io.shadow || io.readJson !== undefined || (io.admission !== undefined && io.admission.readCorpus === undefined);
      const shadow = shadowRepository === undefined ? undefined : {
        repository: shadowRepository,
        logCandidate: (day: string, key: string, slowest: number[]) => deps.log(FLOW_WOULD_FILE_STEP, { day, mode: "shadow", key, slowest }),
      };
      await runFlowGardener(deps, { mintTaskId, readCi: flowCiReader(owner, repo, io.readJson),
        readCiGates: flowCiGateReader(owner, repo, io.readJson),
        ...(queueReaderEnabled ? { readOpenQueue: flowOpenQueueReader(owner, repo, io.readJson, d.clock) } : {}), admission: io.admission }, { shadow });
    } catch (e) {
      deps.log(FLOW_GARDENER_FAILED_STEP, { error: String((e as Error)?.message ?? e) });
    }
    if (plain !== undefined) {
      try {
        await runPlainLanguageGarden(plain, d);
      } catch (e) {
        d.log(`${plain.name}.gardener_failed`, { error: String((e as Error)?.message ?? e) });
      }
    }
    if (standard !== undefined && fleetStandardDue(standard, d.clock)) {
      try {
        await runFleetStandardPass(standard);
      } catch (e) {
        d.log(FLEET_STANDARD_FAILED_STEP, { stage: "pass", error: String((e as Error)?.message ?? e) });
      }
    }
    if (minutes === undefined || !actionsMinutesDue(d.stateDir, d.clock)) return;
    try {
      await runActionsMinutesPass({ ...minutes, stateDir: d.stateDir, clock: d.clock, log: d.log, readJson: io.readJson ?? ((args) => ghJsonAsync(args)) });
    } catch (e) {
      d.log(ACTIONS_MINUTES_FAILED_STEP, { stage: "pass", error: String((e as Error)?.message ?? e) });
    }
  };
  return Object.assign(pass, { due: () => flowPassDue(d.stateDir, d.clock, shadowRepository) || (plain !== undefined && gardenPassDue(plain, d)) ||
    (minutes !== undefined && actionsMinutesDue(d.stateDir, d.clock)) || (standard !== undefined && fleetStandardDue(standard, d.clock)) });
}

/** The conflict pass stays beside the full sweep's snapshot, claims and broker. */
export const conflictGardenPass: <Pr extends ConflictGardenPr>(stateDir: string, ports: ConflictGardenPorts<Pr>) => Promise<void> =
async function conflictGardenPass(stateDir, ports) {
  const clock = ports.clock;
  const { prs, mainSha } = ports.snapshot();
  const inputs = JSON.stringify([mainSha, prs.map(pr => [pr.prNumber, pr.headSha, pr.mergeableState, pr.mergeConflictSource, pr.checksState])
    .sort((a, b) => Number(a[0]) - Number(b[0]))]);
  if (!await gardenPacingDueAsync(stateDir, "conflict", { clock, inputs: () => inputs })) return;
  let found = false;
  await runConflictGarden({ ...ports, record: row => {
    ports.record(row);
    if (row.step === CONFLICT_GARDEN_REPORT) found = row.new_evidence === true;
  } });
  recordGardenPacing(stateDir, "conflict", found, { clock: ports.clock, inputs });
};

/** W1-T8864: one issue-revalidation pass as the daemon builds it. Paced: a pass whose verdicts all match
 *  the previous ones widens the wait (never under the garden's hourly floor), and a changed verdict snaps
 *  it back. A pass never throws: a failure is ledgered as `issue_revalidation.failed`. `repository` keys the pacing
 *  record of a non-self managed target ({@link gardenPacingPath}); absent, it is the self repo's. */
export function issueRevalidationGardenPass(
  stateDir: string, ports: IssueRevalidationPorts, clock?: Clock, repository?: string,
): (() => Promise<void>) & { due: () => boolean | Promise<boolean> } {
  const pass = async (): Promise<void> => {
    let found = false;
    try {
      found = (await runIssueRevalidationGarden(ports)).found;
    } catch (e) {
      ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "pass", error: String((e as Error)?.message ?? e) });
    }
    try {
      recordGardenPacing(stateDir, "issue-revalidation", found, { clock, repository });
    } catch (e) {
      ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "pacing", error: String((e as Error)?.message ?? e) });
    }
  };
  return Object.assign(pass, { due: () => gardenPacingDue(stateDir, "issue-revalidation", { clock, repository }) });
}
