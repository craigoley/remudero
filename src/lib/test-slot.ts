/**
 * test-slot — a test-suite run on the shared fleet host takes a HOST-WIDE slot, at LOW priority,
 * with a BOUNDED concurrency, so one operator or worker coverage run cannot starve reviews/serve.
 *
 * MEASURED 2026-10-06: an operator session's coverage run (7+ `node --test` processes) took the
 * 8-core host to load ~33 and review width collapsed to 1. Three causes, one per tier below:
 * (1) no `--test-concurrency` anywhere in src/, so Node ran cores−1 files at once, each spawning
 * git/tsx; (2) the coverage lock (`coverageGateLockDir`) is keyed by checkout realpath in a
 * container-local /tmp, so two checkouts — or host and container — never saw each other;
 * (3) nothing lowered a test child's priority (only `childGardenPassSpawn` used nice).
 *
 * LEGACY tiered fallback (private v1 coordination instead requires an admitted lease):
 *   free slot        → run at {@link testRunConcurrency}, niced;
 *   all slots live   → wait (and say so), re-checking every poll; unless RMD_TEST_SLOTS fixes the pool, a slot is
 *                      open only while the live holders' granted CPU and the non-test load leave one worker (W1-T9952);
 *   memory short     → a run that names its peak waits while the host's memory headroom cannot hold it plus the live
 *                      holders' named peaks — the CPU-derived count is the most slots, memory decides how many of them
 *                      are open, and a run with no other holder always goes;
 *   a dead holder    → reclaimed (same host: pid probe; other host/container: boot id, then lease);
 *   wait past bound  → `wait_bound_exceeded`: run UNSLOTTED at concurrency 1 — slow, never deadlocked;
 *   slot dir unusable → `slot_unavailable`: run unslotted at the load-derived concurrency.
 */
import { execFileSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync, futimesSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, statfsSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync, type Stats } from "node:fs";
import { availableParallelism, hostname, loadavg, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { setTimeout as sleepAsync } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import { configPath, loadConfig } from "./config.js";
import { appendLedger } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { execFileRouted } from "./spawn-helper.js";
import { isHolderStale, reclaimStaleLock, writeAtomic } from "./fs-race-safe.js";
import { sameHost } from "./host-identity.js";
import { readTestSlotRecordText, sharedTestSlotDir, STATIC_RECORD, staticRecordNameFromEnv, staticRecordUnchanged,
  TEST_SLOT_DIR_ENV, TEST_SLOT_PARENT_ENV } from "./static-record-launch.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import { observeSlotCapacity, publishSlotCapacity, retireOwnedSlotCapacity, SlotCapacityCleanupError } from "./test-slot-capacity.js";
import { acquireSlotMutation, createGuardHolderProbe, slotMutationPending, type GuardHolderEvidence, type OrphanGuardRecovery } from "./test-slot-mutation.js";
import { observeTestSlotParent } from "./test-slot-parent.js";
import { describeQueuePosition, estimateQueueEta, readHoldHistory, readTestSlotQueue, recordTestSlotHold, takeTestSlotTicket, testSlotQueueDir,
  type HoldRecord, type OwnTicket, type QueueEta, type QueueHolderView, type QueuedTicket, type TestSlotTicket, type TicketJudge } from "./test-slot-queue.js";

export { HOST_SCRATCH_RMD_DIR, TEST_SLOT_DIR_ENV, TEST_SLOT_PARENT_ENV } from "./static-record-launch.js";
/** Overrides the host-wide slot count. */
export const TEST_SLOTS_ENV = "RMD_TEST_SLOTS";
/** Added to the niceness of whatever starts a test child: 10 for a proof of a review the daemon runs, above housekeeping. */
export const TEST_RUN_NICENESS = 10;
/** Cores left for the daemon, serve and reviews before any test concurrency is granted. */
export const TEST_RUN_HEADROOM_CORES = 2;
/** BACKSTOP — a waiter normally leaves when a holder releases; this fires only when every holder
 *  has run longer than a whole local coverage run (~20-40 min at the old concurrency), and then
 *  degrades to concurrency 1 rather than refusing or deadlocking. */
export const TEST_SLOT_WAIT_BOUND_MS = 45 * 60_000;
/** A holder in ANOTHER container/host/pid namespace cannot be pid-probed. On one kernel (equal boot ids) a record
 *  this silent is only AGED — a diagnostic bound, never a release (W1-T11809); it still frees a record only where
 *  a boot id is missing on either side (macOS), outside the Linux same-kernel seam. */
export const TEST_SLOT_LEASE_MS = 90 * 60_000;
const TEST_SLOT_POLL_MS = 5_000;
/** W1-T18338: how long an ended hold waits before it asks again for its slot's guard, which another process holds for milliseconds. */
const TEST_SLOT_RELEASE_RETRY_MS = 250;
/** A release that keeps failing asks less and less often, down to once a minute, so a lasting disk fault adds no load. */
const TEST_SLOT_RELEASE_RETRY_MAX_MS = 60_000;
/** BACKSTOP: an exiting process has no later turn, so it waits here for the guard, at most a second in all. */
const TEST_SLOT_EXIT_RELEASE_TRIES = 100;
/** Covered descendants inherit the existing parent claim, including the reservation nonce and process start. */
export const TEST_SLOT_RUN_ENV = TEST_SLOT_PARENT_ENV;
/** A beating lease's cadence. A record names it only while a live event loop really beats it. */
export const TEST_SLOT_HEARTBEAT_MS = 60_000;
/** Missed recorded beats before a waiter logs one silence observation. Silence is never quiescence. */
export const TEST_SLOT_SILENT_BEATS = 3;
/** A guard older than this many times the longest hold this waiter measured itself may be probed as orphaned. */
export const MUTATION_GUARD_HOLD_FACTOR = 1000;
const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

/**
 * W1-T15479 — the host's total memory in bytes: `MemTotal` from /proc/meminfo on Linux, else undefined. A static stage
 * whose own peak exceeds it can never fit, however long it waits.
 */
export function readMemoryTotal(read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  platform: NodeJS.Platform = process.platform): number | undefined {
  if (platform !== "linux") return undefined;
  try {
    const kb = /^MemTotal:\s*(\d+)\s*kB\s*$/m.exec(read("/proc/meminfo"))?.[1];
    return kb === undefined ? undefined : Number(kb) * 1024;
  } catch {
    // An unreadable /proc/meminfo leaves the total unknown, and an unknown total decides nothing.
    return undefined;
  }
}

/**
 * Bytes this host can still hand a new process tree before it thrashes: the host's `MemAvailable`, and under a bounded
 * cgroup v2 (a daemon container) its `memory.high`/`memory.max` less what it cannot drop — the smaller one; on darwin,
 * the handed-in `vm_stat` reading. Undefined where none reads: memory then closes no slot.
 */
export function readMemoryHeadroom(read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  darwin: { platform?: NodeJS.Platform; vmStat?: () => string | undefined } = {}): number | undefined {
  const { host, container } = readMemoryRoom(read, darwin);
  return host === undefined || container === undefined ? host ?? container?.free : Math.min(host, container.free);
}

/** The two readings {@link readMemoryHeadroom} takes the smaller of: what the host can hand out, and what this container can still hold. */
export interface MemoryRoom { host?: number; container?: { free: number; limit: number } }

export function readMemoryRoom(read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  darwin: { platform?: NodeJS.Platform; vmStat?: () => string | undefined } = {}): MemoryRoom {
  const readings: number[] = [];
  // W1-T9952: macOS has neither file; its reading is vm_stat's reclaimable pages, read only on darwin and only through
  // a reader the caller hands in, so no daemon-loop caller of this default ever spawns (test-slot admission does).
  if ((darwin.platform ?? process.platform) === "darwin" && darwin.vmStat !== undefined) {
    const pages = parseVmStatHeadroom(darwin.vmStat());
    if (pages !== undefined) readings.push(pages);
  }
  try {
    const kb = /^MemAvailable:\s*(\d+)\s*kB\s*$/m.exec(read("/proc/meminfo"))?.[1];
    if (kb !== undefined) readings.push(Number(kb) * 1024);
  } catch {
    // No /proc (macOS): the host reading is skipped.
  }
  const host = readings.length === 0 ? {} : { host: Math.min(...readings) };
  try {
    const current = Number(read("/sys/fs/cgroup/memory.current").trim());
    const bounds = ["memory.high", "memory.max"].map((name) => Number(read(`/sys/fs/cgroup/${name}`).trim())).filter(Number.isFinite);
    const limit = Math.min(...bounds);
    if (Number.isFinite(current) && bounds.length > 0) return { ...host, container: { free: limit - current + droppableCacheBytes(read), limit } };
  } catch {
    // No cgroup v2 here (a host process, macOS): the host reading alone stands.
  }
  return host;
}

/** The darwin `vm_stat` report, or undefined when it cannot be read (bounded spawn; memory then closes no slot). */
export function readVmStat(file = "/usr/bin/vm_stat"): string | undefined {
  try {
    return execFileSync(file, [], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    // Absent or failed vm_stat is today's darwin behaviour: no memory reading, and the lease note says "unread".
    return undefined;
  }
}

/** {@link readVmStat} without blocking the event loop: the async acquisition's darwin reading. */
export async function readVmStatAsync(file = "/usr/bin/vm_stat"): Promise<string | undefined> {
  try {
    return (await execFileRouted(file, [], { encoding: "utf8", timeout: 5_000 })).stdout;
  } catch {
    // Absent, failed or over its loop-time budget: no reading, exactly as the sync reader's catch.
    return undefined;
  }
}

/** Free + inactive + purgeable + speculative pages times the page size; undefined without a page size or free count. */
export function parseVmStatHeadroom(report: string | undefined): number | undefined {
  if (report === undefined) return undefined;
  const pageSize = Number(/page size of (\d+) bytes/.exec(report)?.[1]);
  const pages = (name: string): number | undefined => {
    const n = /^Pages (\w+):\s+(\d+)\.?\s*$/gm;
    for (let m = n.exec(report); m !== null; m = n.exec(report)) if (m[1] === name) return Number(m[2]);
    return undefined;
  };
  const free = pages("free");
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0 || free === undefined) return undefined;
  return (free + (pages("inactive") ?? 0) + (pages("purgeable") ?? 0) + (pages("speculative") ?? 0)) * pageSize;
}

/** Clean, non-shmem page cache the kernel drops before it would OOM; none counted without a readable breakdown. */
function droppableCacheBytes(read: (path: string) => string): number {
  try {
    const stat = read("/sys/fs/cgroup/memory.stat");
    const field = (name: string): number => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
    return Math.max(0, field("file") - field("shmem") - field("file_dirty") - field("file_writeback"));
  } catch {
    // No breakdown: every charged byte counts as held, the conservative reading.
    return 0;
  }
}

/** Starting prior for a `node --test` file child's peak. OBSERVED 2026-10-10 in the core daemon container: a worker's
 *  default-concurrency run held 7–8 file children at 300–570 MB RSS each, 2.8 GB for the tree. An estimate, not a limit. */
export const TEST_FILE_PEAK_BYTES = 512 * 1024 ** 2;

/** How many test files `headroom` holds: a scalar peak or the selection's largest overlapping peaks, at least one.
 *  CPU caps it at admission. Undefined with no reading (macOS): memory then sizes nothing. */
export function memoryTestConcurrency(headroom: number | undefined, perFileBytes: number | readonly number[] = TEST_FILE_PEAK_BYTES): number | undefined {
  if (headroom === undefined || !Number.isFinite(headroom)) return undefined;
  if (typeof perFileBytes === "number") return perFileBytes > 0 ? Math.max(1, Math.floor(headroom / perFileBytes)) : undefined;
  const peaks = [...perFileBytes].sort((a, b) => b - a);
  let bytes = 0;
  let count = 0;
  for (const peak of peaks) {
    if (!Number.isFinite(peak) || peak <= 0) return undefined;
    bytes += peak;
    if (bytes > headroom) break;
    count += 1;
  }
  return Math.max(1, count);
}

export interface TestFileSize {
  path: string;
  bytes: number;
  basis: "file-p90" | "class-tail" | "prior";
  samples: number;
}

/** Host load facts, injectable so a test fixes them. */
export interface HostLoad {
  cores: number;
  /** The one-minute load average. */
  load1: number;
  /** W1-T16278: PSI `some avg10` of /proc/pressure/cpu when it reads; {@link cpuAdmission} then follows it, not load1. */
  cpuStallPercent?: number;
}

export type CpuValue = number | "UNKNOWN";
export interface CpuObservationReaders {
  readFile?: (path: string) => string;
  allowedCpus?: () => number;
  cgroupNamespace?: () => string | undefined;
  load?: () => readonly number[];
  pressure?: () => string;
  platform?: NodeJS.Platform;
  clock?: Clock;
}
export interface CpuCapacity {
  allowedCpus: CpuValue;
  allowedCpuSource: "os.availableParallelism (online affinity)";
  visibleQuotas: { path: string; cores: CpuValue | "max"; quota: CpuValue | "max"; period: CpuValue }[];
  effectiveCores: CpuValue;
  capacityBasis: "allowed-online-and-visible-cgroup-v2" | "unknown";
  unknownReasons: string[];
}
export interface CpuObservation extends CpuCapacity {
  observedAt: string;
  load: { source: "os.loadavg()[0]"; scope: "system"; observedAt: string; load1: CpuValue;
    perEffectiveCore: CpuValue; unknownReasons: string[] };
  psiSome: { source: "/proc/pressure/cpu some avg10"; scope: "system"; observedAt: string;
    avg10: CpuValue; unknownReasons: string[] };
}

/** A partial cgroup view is diagnostic only: a hidden parent can impose a tighter quota. */
export function effectiveCpuCapacity(readers: CpuObservationReaders = {}): CpuCapacity {
  const read = readers.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const unknownReasons: string[] = [], visibleQuotas: CpuCapacity["visibleQuotas"] = [];
  let allowedCpus: CpuValue = "UNKNOWN";
  try {
    const count = (readers.allowedCpus ?? availableParallelism)();
    if (Number.isSafeInteger(count) && count > 0) allowedCpus = count;
    else unknownReasons.push("allowed online CPUs: invalid affinity count");
  } catch (error) {
    // Affinity failures remain UNKNOWN with their reason in the observation.
    unknownReasons.push(`allowed online CPUs: ${String(error)}`);
  }
  const readRequired = (path: string): string | undefined => {
    try { return read(path); }
    catch (error) {
      // A required read failure invalidates capacity; retain the path and error for the receipt.
      unknownReasons.push(`${path}: ${String(error)}`); return undefined;
    }
  };
  if ((readers.platform ?? process.platform) !== "linux") unknownReasons.push("cgroup-v2 quota unsupported on this platform");
  else {
    try {
      const namespace = (readers.cgroupNamespace ?? readCgroupNamespace)();
      // Linux UAPI linux/nsfs.h: CGROUP_NS_INIT_INO = 0xEFFFFFFB. A namespace can hide parents even at mount root /.
      if (namespace === undefined) unknownReasons.push("/proc/self/ns/cgroup: namespace visibility UNKNOWN");
      else if (namespace !== `cgroup:[${0xEFFFFFFB}]`) unknownReasons.push(`/proc/self/ns/cgroup: parent quotas hidden or unproven (${namespace})`);
    } catch (error) {
      // Namespace read failures leave ancestor visibility UNKNOWN and preserve the error.
      unknownReasons.push(`/proc/self/ns/cgroup: ${String(error)}`);
    }
    const cgroup = readRequired("/proc/self/cgroup"), mountinfo = readRequired("/proc/self/mountinfo");
    if (cgroup !== undefined && mountinfo !== undefined) {
      const leaf = /^0::(\/[^\n]*)$/m.exec(cgroup)?.[1];
      const decode = (path: string): string => path.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
      const mounts = mountinfo.split("\n").filter(line => line.includes(" - cgroup2 ")).map(line => {
        const fields = line.split(" ");
        return { root: decode(fields[3] ?? ""), mount: decode(fields[4] ?? "") };
      }).filter(({ root, mount }) => root.startsWith("/") && mount.startsWith("/") && leaf !== undefined &&
        (root === "/" || leaf === root || leaf.startsWith(root + "/")));
      const mounted = mounts.sort((a, b) => a.root.length - b.root.length)[0];
      if (leaf === undefined || leaf.split("/").includes("..") || mounted === undefined) {
        unknownReasons.push("cgroup-v2 leaf or visible mount cannot be resolved");
      } else {
        if (mounted.root !== "/") unknownReasons.push("parent cgroup quotas hidden above the visible root");
        const relative = posix.relative(mounted.root, leaf);
        let directory = posix.join(mounted.mount, relative);
        for (;;) {
          const path = posix.join(directory, "cpu.max"), text = readRequired(path);
          const quota = text === undefined ? null : /^(max|[0-9]+)\s+([0-9]+)$/.exec(text.trim());
          const period = Number(quota?.[2]), limit = quota?.[1] === "max" ? "max" : Number(quota?.[1]);
          if (quota === null || !Number.isSafeInteger(period) || period <= 0 ||
              (limit !== "max" && (!Number.isSafeInteger(limit) || limit <= 0))) {
            if (text !== undefined) unknownReasons.push(`${path}: malformed cpu.max`);
            visibleQuotas.push({ path, quota: "UNKNOWN", period: "UNKNOWN", cores: "UNKNOWN" });
          } else visibleQuotas.push({ path, quota: limit, period, cores: limit === "max" ? "max" : limit / period });
          if (directory === mounted.mount) break;
          directory = posix.dirname(directory);
        }
      }
    }
  }
  const effectiveCores = unknownReasons.length > 0 || allowedCpus === "UNKNOWN" ? "UNKNOWN" :
    Math.min(allowedCpus, ...visibleQuotas.flatMap(quota => typeof quota.cores === "number" ? [quota.cores] : []));
  return { allowedCpus, allowedCpuSource: "os.availableParallelism (online affinity)", visibleQuotas, effectiveCores,
    capacityBasis: effectiveCores === "UNKNOWN" ? "unknown" : "allowed-online-and-visible-cgroup-v2", unknownReasons };
}

/** What a lease records, and what {@link emptyPoolCpuShort} judges an empty pool on; it never changes a run's width. */
export function readCpuObservation(readers: CpuObservationReaders = {}): CpuObservation {
  const observedAt = (readers.clock ?? systemClock).iso(), capacity = effectiveCpuCapacity(readers);
  const platform = readers.platform ?? process.platform;
  const loadReasons: string[] = [], psiReasons: string[] = [];
  let load1: CpuValue = "UNKNOWN", avg10: CpuValue = "UNKNOWN";
  try {
    if (platform === "win32") loadReasons.push("one-minute load is unsupported on win32");
    else {
      const value = (readers.load ?? loadavg)()[0];
      if (value !== undefined && Number.isFinite(value) && value >= 0) load1 = value;
      else loadReasons.push("one-minute load is unsupported or malformed");
    }
  } catch (error) {
    // An unavailable load is UNKNOWN, with its error carried to the receipt.
    loadReasons.push(`one-minute load: ${String(error)}`);
  }
  try {
    if (platform !== "linux") psiReasons.push(`CPU PSI some avg10 is unsupported on ${platform}`);
    else {
      const text = (readers.pressure ?? (() => (readers.readFile ?? ((path: string) => readFileSync(path, "utf8")))("/proc/pressure/cpu")))();
      const some = /^some avg10=([0-9]+(?:\.[0-9]+)?)(?: |$)/m.exec(text)?.[1];
      if (some !== undefined && Number(some) <= 100) avg10 = Number(some);
      else psiReasons.push("CPU PSI some avg10 is unsupported or malformed");
    }
  } catch (error) {
    // An unavailable PSI reading is UNKNOWN, with its error carried to the receipt.
    psiReasons.push(`CPU PSI some avg10: ${String(error)}`);
  }
  const perEffectiveCore = load1 === "UNKNOWN" || capacity.effectiveCores === "UNKNOWN" ? "UNKNOWN" : load1 / capacity.effectiveCores;
  return { ...capacity, observedAt,
    load: { source: "os.loadavg()[0]", scope: "system", observedAt, load1, perEffectiveCore,
      unknownReasons: [...loadReasons, ...(capacity.effectiveCores === "UNKNOWN" ? capacity.unknownReasons : [])] },
    psiSome: { source: "/proc/pressure/cpu some avg10", scope: "system", observedAt, avg10, unknownReasons: psiReasons } };
}

export function readHostLoad(readPressure: () => HostPressure | undefined = readHostPressure): HostLoad {
  const load: HostLoad = { cores: availableParallelism(), load1: loadavg()[0] ?? 0 };
  const stall = readPressure()?.cpuStallPercent;
  if (stall !== undefined) load.cpuStallPercent = stall;
  return load;
}

/** One host-pressure reading a run's width follows (W1-T11939); each field is undefined where it could not be read. */
export interface HostPressure {
  cores: number;
  /** PSI `some avg10` of /proc/pressure/cpu: the percent of the last 10 s some runnable task waited for a CPU. */
  cpuStallPercent?: number;
  /** The one-minute load average. */
  load1?: number;
}

/** The host's CPU pressure now, or undefined when nothing could be read — the caller then keeps its width. */
export function readHostPressure(read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  load: () => readonly number[] = loadavg, cores: () => number = availableParallelism): HostPressure | undefined {
  const count = cores();
  if (!Number.isFinite(count) || count < 1) return undefined;
  let cpuStallPercent: number | undefined;
  try {
    const some = /^some avg10=(\d+(?:\.\d+)?) /m.exec(read("/proc/pressure/cpu"))?.[1];
    if (some !== undefined && Number(some) <= 100) cpuStallPercent = Number(some);
  } catch {
    // No PSI here (macOS, a kernel without it, a masked /proc): the load average below decides alone.
  }
  const load1 = load()[0];
  const sample: HostPressure = { cores: Math.floor(count) };
  if (cpuStallPercent !== undefined) sample.cpuStallPercent = cpuStallPercent;
  if (load1 !== undefined && Number.isFinite(load1) && load1 >= 0) sample.load1 = load1;
  return sample.cpuStallPercent === undefined && sample.load1 === undefined ? undefined : sample;
}

/** W1-T12004 — the CPU reading a static stage waits on beside another live static holder: review capacity's tier. */
export interface StaticCpuReading {
  tier: "calm" | "hold" | "shed";
  /** PSI `full avg10`, the starvation signal the review shed decides on. */
  fullPct: number;
  somePct?: number;
  /** This container's cpu.weight share from the host tuner's cpu-weights.json; unread, the tier holds and never sheds. */
  weightShare?: number;
  /** The review policy's `cpuPsiLowPct` row, and the line above which `full` is the shed tier. */
  lowPct: number;
  shedLinePct?: number;
}

/** Where {@link readStaticCpuPressure} reads; each default is the review lane's own source. */
export interface StaticCpuPorts {
  read?: (path: string) => string;
  /** The instance state directory (`<root>/state`) holding cpu-weights.json; default the configured root's. */
  stateDir?: () => string | undefined;
  /** Default `sweep.reviewCapacity.cpuPsiLowPct` in this install's plan/policy.yaml (policy.ts `installPolicyPath`). */
  lowPct?: () => number | undefined;
  nowMs?: () => number;
}

let policyCpuPsiLowPct: { value: number | undefined } | undefined;
function readPolicyCpuPsiLowPct(): number | undefined {
  if (policyCpuPsiLowPct) return policyCpuPsiLowPct.value;
  let value: unknown;
  try {
    // Keep the policy read local and dependency-free: test-slot is in worker entry graphs, where
    // an external `yaml` import would need to exist beside every generated bundle.
    const text = readFileSync(fileURLToPath(new URL("../../plan/policy.yaml", import.meta.url)), "utf8");
    const line = /^\s+cpuPsiLowPct:\s*\{\s*value:\s*([0-9]+(?:\.[0-9]+)?)/m.exec(text);
    value = line ? Number(line[1]) : undefined;
  } catch (error) {
    // No readable policy row: no low line, so the stage is judged on memory alone, as a host with no reading is.
    void error;
  }
  policyCpuPsiLowPct = { value: typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined };
  return policyCpuPsiLowPct.value;
}

function configuredStateDir(): string | undefined {
  try { return existsSync(configPath()) ? join(loadConfig().root, "state") : undefined; }
  catch (error) {
    // An unloadable config names no root: the share is unread, so the tier holds and never sheds.
    void error;
    return undefined;
  }
}

/**
 * W1-T12004 — the CPU observation review capacity judges (review-capacity.ts `readReviewHostObservation`, lane-governor.ts
 * `readCpuWeightShare`, `cpuPressureTier`), read from the same places and judged by the same rule: `full` PSI beyond the
 * larger of the low line and what the cpu.weight share predicts, plus one low-line width, is the shed tier. Both modules
 * reach this one at load (lane-governor.ts reads its constants), so importing them here would close an import ring; a
 * test pins this to `cpuPressureTier`. Undefined when no PSI `full` or no low line reads: memory then judges alone.
 */
export function readStaticCpuPressure(ports: StaticCpuPorts = {}): StaticCpuReading | undefined {
  const read = ports.read ?? ((path: string) => readFileSync(path, "utf8"));
  const tryRead = (path: string): string | undefined => {
    try { return read(path); }
    catch (error) {
      // An absent pressure or weights file is an unread input, as review capacity reads it.
      void error;
      return undefined;
    }
  };
  const pressure = tryRead("/sys/fs/cgroup/cpu.pressure") ?? tryRead("/proc/pressure/cpu");
  const avg10 = (kind: "some" | "full"): number | undefined => {
    const match = new RegExp(`^${kind}\\s+[^\\n]*\\bavg10=(\\d+(?:\\.\\d+)?)\\b`, "m").exec(pressure ?? "");
    return match ? Number(match[1]) : undefined;
  };
  const fullPct = avg10("full"), somePct = avg10("some"), lowPct = (ports.lowPct ?? readPolicyCpuPsiLowPct)();
  if (fullPct === undefined || !Number.isFinite(fullPct) || lowPct === undefined || !Number.isFinite(lowPct)) return undefined;
  const weightShare = staticCpuWeightShare(ports, tryRead);
  const reading: StaticCpuReading = { tier: "hold", fullPct, ...(somePct === undefined ? {} : { somePct }),
    ...(weightShare === undefined ? {} : { weightShare }), lowPct };
  if (weightShare === undefined || !(weightShare > 0)) return reading;
  const share = Math.min(1, weightShare);
  const some = somePct !== undefined && Number.isFinite(somePct) && somePct >= fullPct ? somePct : 0;
  reading.shedLinePct = Math.max(lowPct, (1 - share) * some) + lowPct;
  reading.tier = fullPct > reading.shedLinePct ? "shed" : fullPct > lowPct ? "hold" : "calm";
  return reading;
}

/** lane-governor.ts `readCpuWeightShare`: own weight over the running weights, from a record no older than twice its own interval. */
function staticCpuWeightShare(ports: StaticCpuPorts, tryRead: (path: string) => string | undefined): number | undefined {
  const dir = (ports.stateDir ?? configuredStateDir)();
  const text = dir === undefined ? undefined : tryRead(join(dir, "cpu-weights.json"));
  let record: unknown;
  try { record = text ? JSON.parse(text) : undefined; }
  catch (error) {
    // A torn record is an unread share, as the review lane's reader treats it.
    void error;
  }
  if (typeof record !== "object" || record === null) return undefined;
  const { self, weights, updated_at_s: at, previous_updated_at_s: before } = record as Record<string, unknown>;
  if (typeof self !== "string" || typeof weights !== "object" || weights === null) return undefined;
  if (typeof at !== "number" || typeof before !== "number" || !(at > before)) return undefined;
  if ((ports.nowMs ?? Date.now)() / 1000 - at > 2 * (at - before)) return undefined;
  const values = Object.values(weights as Record<string, unknown>);
  const own = (weights as Record<string, unknown>)[self];
  if (!values.every((w) => typeof w === "number") || typeof own !== "number" || !Number.isFinite(own) || own <= 0) return undefined;
  const total = (values as number[]).filter((w) => Number.isFinite(w) && w > 0).reduce((sum, w) => sum + w, 0);
  return total <= 0 ? undefined : Math.min(1, own / Math.max(total, own));
}

/**
 * How many children a pressure-following run keeps in flight (W1-T11939): the cores the host is not stalling on —
 * PSI's stall share when it reads, else the load average less this run's own `inFlight` children — never below one,
 * and with no ceiling but the host's own core count. A missing sample keeps `current` (at least one), never zero.
 */
export function pressureWidth(sample: HostPressure | undefined, current: number, inFlight = 0): number {
  const kept = Math.max(1, Number.isFinite(current) ? Math.floor(current) : 1);
  if (sample === undefined || !Number.isFinite(sample.cores) || sample.cores < 1) return kept;
  const cores = Math.floor(sample.cores);
  if (sample.cpuStallPercent !== undefined) return Math.max(1, Math.floor(cores * (1 - sample.cpuStallPercent / 100)));
  if (sample.load1 !== undefined) return Math.max(1, Math.floor(cores - Math.max(0, sample.load1 - inFlight)));
  return kept;
}

/** One reading of the host's cumulative CPU ticks (the first line of /proc/stat). */
export interface HostCpuTimes {
  atMs: number;
  /** Ticks idle, waiting on I/O, or running low-priority (nice) work: what a niced proof can have. */
  yielding: number;
  total: number;
}

/** PSI's avg10 window: CPU given up is measured over the same span the stall reading covers (W1-T18014). */
const HOST_CPU_WINDOW_MS = 10_000;

/** The host's CPU ticks now, or undefined where /proc/stat does not read as expected (macOS, a masked /proc). */
export function readHostCpuTimes(nowMs: number, read: (path: string) => string = (path) => readFileSync(path, "utf8")): HostCpuTimes | undefined {
  let line: string | undefined;
  try {
    line = /^cpu +(\d+(?: \d+){7,})/.exec(read("/proc/stat"))?.[1];
  } catch {
    return undefined; // no /proc/stat here: the stall reading decides alone
  }
  if (line === undefined) return undefined;
  // user nice system idle iowait irq softirq steal; the guest columns after them are already inside user and nice.
  const ticks = line.split(" ").slice(0, 8).map(Number);
  return { atMs: nowMs, yielding: ticks[1]! + ticks[3]! + ticks[4]!, total: ticks.reduce((sum, n) => sum + n, 0) };
}

/** Cores idle or on low-priority work between two readings; undefined when the counters have not moved. */
export function givenUpCores(from: HostCpuTimes | undefined, to: HostCpuTimes | undefined, cores: number): number | undefined {
  if (from === undefined || to === undefined || to.total <= from.total) return undefined;
  return cores * Math.min(1, Math.max(0, to.yielding - from.yielding) / (to.total - from.total));
}

/** W1-T15002: the step one CPU admission wait writes, with its reading, the host-wide in-flight count and its wait. */
export const PROOF_CPU_ADMISSION_WAIT_STEP = "proof.cpu_admission_wait";
/** How often a waiting proof re-reads CPU pressure; PSI's avg10 moves within seconds. */
export const PROOF_CPU_ADMISSION_POLL_MS = 1_000;
/** W1-T18129: the step a CPU wait writes when it starts and while it lasts, with its place in line and who is ahead. */
export const PROOF_CPU_WAITING_STEP = "proof.cpu_admission_waiting";
/** How often a wait that lasts writes {@link PROOF_CPU_WAITING_STEP} again. */
const PROOF_CPU_WAITING_ROW_MS = 5 * 60_000;
/** A waiter beats its ticket this often; one silent for {@link TEST_SLOT_SILENT_BEATS} of these is passed over. */
const PROOF_CPU_LINE_BEAT_MS = 5_000;

/** One reading a proof child's CPU admission rests on (W1-T15002). */
export interface ProofCpuReading {
  admit: boolean;
  /** Undefined when /proc/pressure/cpu could not be read: the child is admitted as before, with no lease. */
  sample?: HostPressure;
  /** Live proof and test-child leases host-wide, before this one. */
  inFlight: number;
  /** {@link pressureWidth}, or {@link givenUpCores} rounded down when that is more. */
  width: number;
  /** {@link givenUpCores} at this reading, where two CPU readings were at hand (W1-T18014). */
  givenUp?: number;
}

export interface ProofCpuAdmissionPorts {
  /** The host-wide lease directory; it defaults beside the shared test slots ({@link resolveTestSlotDir}). */
  dir?: string;
  readPressure?: () => HostPressure | undefined;
  /** Defaults to {@link readHostCpuTimes}; a caller that injects `readPressure` alone reads no real CPU times. */
  readCpuTimes?: (nowMs: number) => HostCpuTimes | undefined;
  clock?: Clock;
  sleep?: (ms: number) => Promise<unknown>;
  pollMs?: number;
  pid?: number;
  pidNs?: string;
  isPidAlive?: (pid: number) => boolean;
  log?: (step: string, fields: Record<string, unknown>) => void;
  /** Ends the wait when its review or fix round is stopped (W1-T18129). */
  signal?: AbortSignal;
  /** When this caller's turn counts from: the time its review was admitted. Default: when it first asks. */
  turnAtMs?: number;
}

/** A held CPU admission; `release` removes its lease and is safe to call twice. */
export interface ProofCpuAdmission { release(): void }

/** W1-T18129: one proof's place in the host-wide line for CPU. */
export interface ProofCpuLine {
  /** A CPU place for this proof, or undefined while it waits. A caller that waits keeps its turn. */
  tryTake(): ProofCpuAdmission | undefined;
  /** When this proof's turn counts from: its review's admission. Undefined: from when it asks. */
  readonly turnAtMs?: number;
  /** Stop waiting, so nobody waits behind this proof. Asking again takes the same turn back. */
  leave(): void;
}

function proofCpuLeaseDir(ports: ProofCpuAdmissionPorts): string {
  return ports.dir ?? join(resolveTestSlotDir().dir, "proof-cpu");
}

/** A lease counts while its holder beats it, and a holder in this pid namespace only while its pid lives. */
function liveProofCpuLeases(dir: string, ports: ProofCpuAdmissionPorts, nowMs: number): number {
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; /* no lease directory yet: nothing is in flight */ }
  const silentMs = TEST_SLOT_HEARTBEAT_MS * TEST_SLOT_SILENT_BEATS;
  const ownNs = ports.pidNs ?? readPidNamespace();
  const alive = ports.isPidAlive ?? defaultIsPidAlive;
  let live = 0;
  for (const name of names) {
    const path = join(dir, name);
    try {
      const held = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; pidNs?: unknown };
      const dead = typeof held.pid === "number" && ownNs !== undefined && held.pidNs === ownNs && !alive(held.pid);
      if (dead || nowMs - statSync(path).mtimeMs > silentMs) { unlinkSync(path); continue; }
      live++;
    } catch {
      // A lease being written or removed right now is skipped, never counted twice and never an error.
    }
  }
  return live;
}

/**
 * Whether one more proof child starts now: while the host's unstalled cores exceed the live leases (no fixed count).
 * W1-T18014: PSI's stall share counts low-priority work that waits, so on a full host it reads about 90% whatever the
 * mix is. `givenUp`, the cores idle or on such work, admits a proof that share alone would hold; it never holds one.
 */
export function readProofCpuAdmission(ports: ProofCpuAdmissionPorts = {}, givenUp?: (cores: number) => number | undefined): ProofCpuReading {
  const sample = (ports.readPressure ?? readHostPressure)();
  if (sample?.cpuStallPercent === undefined) return { admit: true, inFlight: 0, width: pressureWidth(sample, 1) };
  const inFlight = liveProofCpuLeases(proofCpuLeaseDir(ports), ports, (ports.clock ?? systemClock).now());
  const spare = givenUp?.(Math.floor(sample.cores));
  const width = Math.max(pressureWidth(sample, 1), Math.floor(spare ?? 0));
  return { admit: width > inFlight, sample, inFlight, width, ...(spare !== undefined ? { givenUp: spare } : {}) };
}

function holdProofCpuLease(ports: ProofCpuAdmissionPorts): ProofCpuAdmission {
  const dir = proofCpuLeaseDir(ports);
  const path = join(dir, `${ports.pid ?? process.pid}-${randomUUID()}.json`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify({ pid: ports.pid ?? process.pid, pidNs: ports.pidNs ?? readPidNamespace(), host: hostname() }),
      { flag: "wx", mode: 0o600 });
  } catch {
    // A lease that cannot be written leaves this child uncounted by others; the child itself still runs, as before.
    return { release() {} };
  }
  const beat = setInterval(() => { try { const now = (ports.clock ?? systemClock).date(); utimesSync(path, now, now); } catch { /* removed */ } },
    TEST_SLOT_HEARTBEAT_MS);
  beat.unref();
  return { release() { clearInterval(beat); try { unlinkSync(path); } catch { /* already gone */ } } };
}

/**
 * W1-T18129 — THE WAIT FOR CPU IS A LINE, IN ORDER OF TURN, HOST-WIDE. OBSERVED 2026-12-23: seven reviews in five
 * containers sat in their proofs for 25 to 57 minutes with no row. Every waiter looked once a second and whoever looked first
 * after a place opened took it, so under steady work one proof could wait for ever.
 *
 * Each waiter now holds a ticket beside the leases, and starts once the free places outnumber the waiters ahead of it.
 * The oldest review goes first: every proof of a review counts from the time the review was admitted, so a review with
 * ten proofs does not start again at the end of the line ten times. There is no wait limit: a proof that gave up would
 * lose its turn and could repeat that for ever, while in a line that moves its turn comes.
 *
 * Nobody blocks the line by ending: a ticket that has not beaten for three beats is passed over, whatever container or pid
 * wrote it. A waiter that was only slow beats again and is back at its own place. A line that cannot be read orders nobody.
 * What admits a proof, {@link readProofCpuAdmission}, is unchanged, and so is an unreadable PSI: it admits at once.
 */
export function proofCpuLine(ports: ProofCpuAdmissionPorts = {}): ProofCpuLine {
  const clock = ports.clock ?? systemClock, pid = ports.pid ?? process.pid, dir = proofCpuLeaseDir(ports);
  const readTimes = ports.readCpuTimes ?? (ports.readPressure === undefined ? readHostCpuTimes : () => undefined);
  const judge: TicketJudge = { now: () => clock.now(), hostname, bootId: () => readBootId(), pidNamespace: () => ports.pidNs ?? readPidNamespace(),
    isPidAlive: ports.isPidAlive ?? defaultIsPidAlive, silentBeats: TEST_SLOT_SILENT_BEATS };
  const times: HostCpuTimes[] = [];
  let firstAskedMs: number | undefined, ticket: OwnTicket | undefined, beatMs = 0, rowMs: number | undefined, lineError: string | undefined;
  /** W1-T18487: how long a CPU place stood free while this proof waited, and the last look that found one free. */
  let placeFreeMs = 0, freeSinceMs: number | undefined;
  const sampleTimes = (): void => {
    const now = readTimes(clock.now());
    if (now === undefined) return;
    times.push(now);
    while (times.length > 2 && now.atMs - times[1]!.atMs >= HOST_CPU_WINDOW_MS) times.shift();
  };
  /** Runs one step on the line's files; a failure is named on the next row and leaves this proof unordered, as before. */
  const onLine = <T>(step: () => T, unread: T): T => {
    try { return step(); }
    catch (error) {
      // Kept for this wait's next row as `line_error`; the proof then waits on the pressure rule alone.
      lineError = String(error);
      return unread;
    }
  };
  const turnMs = (t: TestSlotTicket): number => Date.parse(t.turnAt ?? t.arrivedAt);
  const waitersAhead = (): TestSlotTicket[] => onLine(() => {
    const nowMs = clock.now();
    if (ticket !== undefined && nowMs - beatMs >= PROOF_CPU_LINE_BEAT_MS) { ticket.beat(clock.iso()); beatMs = nowMs; }
    // The beat decides for a waiter of this container too: a live process whose loop stands still takes no place.
    const line = readTestSlotQueue(dir, judge, () => {}, ticket?.name).filter(t => t.name === ticket?.name ||
      nowMs - Date.parse(t.ticket.heartbeatAt) <= TEST_SLOT_SILENT_BEATS * t.ticket.heartbeatIntervalMs);
    line.sort((a, b) => turnMs(a.ticket) - turnMs(b.ticket) || (a.name < b.name ? -1 : 1));
    const own = line.findIndex(t => t.name === ticket?.name);
    // Not in line yet: whoever waits there goes first, except a waiter whose turn comes after this one's.
    return (own === -1 ? line.filter(t => turnMs(t.ticket) <= Math.min(ports.turnAtMs ?? Infinity, firstAskedMs!)) : line.slice(0, own)).map(t => t.ticket);
  }, []);
  const join = (): void => onLine(() => {
    const at = clock.iso();
    ticket = takeTestSlotTicket(dir, { pid, host: hostname(), bootId: readBootId(), pidNs: judge.pidNamespace(), label: "proof-cpu",
      arrivedAt: fixedClock(firstAskedMs!).iso(), heartbeatAt: at, heartbeatIntervalMs: PROOF_CPU_LINE_BEAT_MS,
      ...(ports.turnAtMs === undefined ? {} : { turnAt: fixedClock(Math.min(ports.turnAtMs, firstAskedMs!)).iso() }) });
    beatMs = clock.now();
  }, undefined);
  const leave = (): void => {
    const own = ticket;
    ticket = undefined;
    times.length = 0;
    onLine(() => own?.drop(), undefined);
  };
  return {
    turnAtMs: ports.turnAtMs,
    leave() { freeSinceMs = undefined; leave(); },
    tryTake() {
      firstAskedMs ??= clock.now();
      if (times.length > 0) sampleTimes();
      const reading = readProofCpuAdmission(ports, times.length < 2 ? undefined : (cores) => givenUpCores(times[0], times.at(-1), cores));
      const ahead = reading.sample?.cpuStallPercent === undefined ? [] : waitersAhead();
      const nowMs = clock.now();
      if (freeSinceMs !== undefined) placeFreeMs += nowMs - freeSinceMs;
      freeSinceMs = reading.width > reading.inFlight ? nowMs : undefined;
      const readings = { cpu_stall_percent: reading.sample?.cpuStallPercent, cores: reading.sample?.cores,
        width: reading.width, in_flight: reading.inFlight, wait_ms: nowMs - firstAskedMs, place_free_ms: placeFreeMs,
        ...(reading.givenUp !== undefined ? { given_up_cores: Math.round(reading.givenUp * 100) / 100 } : {}) };
      if (reading.sample?.cpuStallPercent === undefined) { leave(); return { release() {} }; }
      if (reading.width > reading.inFlight + ahead.length) {
        if (rowMs !== undefined) ports.log?.(PROOF_CPU_ADMISSION_WAIT_STEP, readings);
        // The lease first, then the ticket: a waiter behind may count this proof twice for a moment, never zero times.
        const held = holdProofCpuLease(ports);
        leave();
        return held;
      }
      if (times.length === 0) sampleTimes();
      if (ticket === undefined) join();
      if (rowMs === undefined || nowMs - rowMs >= PROOF_CPU_WAITING_ROW_MS) {
        rowMs = nowMs;
        ports.log?.(PROOF_CPU_WAITING_STEP, { ...readings, position: ahead.length + 1,
          ahead: ahead.slice(0, 5).map(t => ({ host: t.host, pid: t.pid, turn_at: t.turnAt ?? t.arrivedAt })),
          ...(lineError === undefined ? {} : { line_error: lineError }) });
      }
      return undefined;
    },
  };
}

/**
 * W1-T15002 — a proof sandbox or test child waits while host CPU pressure leaves no unstalled core across every proof
 * child in flight host-wide, and starts on the first reading that shows one free at its turn ({@link proofCpuLine}).
 */
export async function acquireProofCpuAdmission(ports: ProofCpuAdmissionPorts = {}): Promise<ProofCpuAdmission> {
  const line = proofCpuLine(ports);
  try {
    for (;;) {
      ports.signal?.throwIfAborted();
      const admission = line.tryTake();
      if (admission !== undefined) return admission;
      await (ports.sleep ?? sleepAsync)(ports.pollMs ?? PROOF_CPU_ADMISSION_POLL_MS);
    }
  } finally { line.leave(); }
}

/** An UNSLOTTED caller's share divisor: `RMD_TEST_SLOTS`, else one per four cores, at least one. The slot pool itself
 *  is measured ({@link cpuAdmission}) unless `RMD_TEST_SLOTS` fixes it. */
export function defaultTestSlots(cores: number, env: NodeJS.ProcessEnv = process.env): number {
  return configuredTestSlots(env) ?? Math.max(1, Math.floor(cores / 4));
}

/** The pool an operator fixed with `RMD_TEST_SLOTS`, or undefined: the pool is then sized by measured capacity. */
export function configuredTestSlots(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const configured = Number(env[TEST_SLOTS_ENV]);
  return Number.isSafeInteger(configured) && configured >= 1 ? configured : undefined;
}

/** The most slot indexes a measured pool walks: the cores left after headroom, at least one (each run takes a worker). */
export function testSlotCeiling(cores: number): number {
  return Math.max(1, (Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 1) - TEST_RUN_HEADROOM_CORES);
}

/** The CPU inputs that admit (or hold) one more run in a measured pool, named in its lease note (W1-T9952). */
export interface CpuAdmission {
  cores: number;
  headroomCores: number;
  /** Worker counts the live holders were granted. */
  granted: number;
  /** The busy cores less the holders' grants, floored at 0, so a test run is never counted twice. Busy cores are
   *  cores x CPU stall share when PSI reads (W1-T16278), else load1. */
  nonTestLoad: number;
  /** Usable cores left after the grants and the non-test load; a run is admitted while this is at least 1. */
  left: number;
  /** This run's grant: {@link testRunConcurrency} over what is left, shared with `contenders` waiting runs. */
  concurrency: number;
}

export function cpuAdmission(load: HostLoad, granted: number, contenders = 1): CpuAdmission {
  const cores = Number.isFinite(load.cores) && load.cores >= 1 ? Math.floor(load.cores) : 1;
  // W1-T16278: load1 counts uninterruptible I/O waits and every cgroup's runnable queue, so on the busy Azure host it
  // sat at 24-37 on 8 cores for hours while PSI read ~65% stall, and a one-worker review proof waited 6 h. Measured
  // CPU pressure decides when it reads; load1 decides only where no pressure file is readable.
  const stall = load.cpuStallPercent;
  const busy = stall !== undefined && Number.isFinite(stall) && stall >= 0
    ? Math.floor(cores * Math.min(stall, 100) / 100)
    : Number.isFinite(load.load1) && load.load1 > 0 ? Math.floor(load.load1) : 0;
  const nonTestLoad = Math.max(0, busy - granted);
  const left = cores - TEST_RUN_HEADROOM_CORES - granted - nonTestLoad;
  const concurrency = testRunConcurrency({ cores: left + TEST_RUN_HEADROOM_CORES, load1: 0 }, contenders);
  return { cores, headroomCores: TEST_RUN_HEADROOM_CORES, granted, nonTestLoad, left, concurrency: Math.max(1, Math.min(concurrency, cores - 1)) };
}

/** The file scripts/calibrate-suite-admission.mjs writes beside the slot records, and the schema it stamps on it. */
const SUITE_ADMISSION_CALIBRATION_FILE = "suite-admission-calibration.json";
const SUITE_ADMISSION_CALIBRATION_SCHEMA = "rmd-suite-admission-calibration/v1";

/** W1-T12302's saturation lines: the highest reading a green run had where every timed-out run read higher. */
export interface SuiteAdmissionLines { loadPerEffectiveCore: CalibratedLine; psiSomeAvg10: CalibratedLine }
export interface CalibratedLine { line: CpuValue; reason?: string }

/** The calibrated lines in `dir`, each UNKNOWN with its reason where none can be used. Read without the script's zod schema:
 *  this module is in worker entry graphs, where an external import would have to exist beside every bundle. */
export function readSuiteAdmissionLines(dir: string): SuiteAdmissionLines {
  const unknown = (reason: string): CalibratedLine => ({ line: "UNKNOWN", reason });
  let record: Record<string, unknown> | null;
  try {
    record = JSON.parse(readTestSlotRecordText(join(dir, SUITE_ADMISSION_CALIBRATION_FILE)) ?? "null") as Record<string, unknown> | null;
  } catch (error) {
    // No usable file is no line: UNKNOWN never refuses, and the reason reaches the admission note.
    const missing = unknown(`unreadable calibration: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
    return { loadPerEffectiveCore: missing, psiSomeAvg10: missing };
  }
  const lineOf = (key: keyof SuiteAdmissionLines, ceiling: number): CalibratedLine => {
    if (record?.schema !== SUITE_ADMISSION_CALIBRATION_SCHEMA) return unknown("wrong calibration schema");
    const measure = record[key] as { line?: unknown; reason?: unknown; counts?: Record<string, unknown> } | null | undefined;
    const line = measure?.line, counts = measure?.counts;
    if (typeof line === "number" && line >= 0 && line <= ceiling && Number(counts?.green) > 0 && Number(counts?.timedOut) > 0 &&
      counts?.unusableGreen === 0 && counts.unusableTimedOut === 0) return { line };
    return unknown(line === "UNKNOWN" && typeof measure?.reason === "string" ? measure.reason : "malformed calibration line");
  };
  return { loadPerEffectiveCore: lineOf("loadPerEffectiveCore", Number.MAX_VALUE), psiSomeAvg10: lineOf("psiSomeAvg10", 100) };
}

/** One judgement of an empty pool's CPU (W1-T12303): what was read, the lines it was held to, and each input that was not known. */
export interface EmptyPoolCpu {
  /** Why a suite waits though nobody holds a slot; absent when it may start. */
  short?: string;
  effectiveCores: CpuValue;
  capacityBasis: CpuCapacity["capacityBasis"];
  /** Usable cores left for this run, {@link CpuAdmission.left} over the effective capacity. */
  headroomCores: CpuValue;
  loadPerEffectiveCore: CpuValue;
  loadLine: CpuValue;
  psiSomeAvg10: CpuValue;
  psiSomeLine: CpuValue;
  unknown: string[];
}

/**
 * W1-T12303 — whether the host is too busy for a suite although no run holds a slot. It takes positive evidence twice:
 * less than one worker's headroom, AND a reading over its calibrated line. An unknown input never counts as over a line,
 * and without the capacity or the load per core the headroom is unknown too, so the pool opens as it did before.
 */
export function emptyPoolCpuShort(cpu: CpuObservation, lines: SuiteAdmissionLines): EmptyPoolCpu {
  const { effectiveCores, capacityBasis } = cpu, { load1, perEffectiveCore } = cpu.load, avg10 = cpu.psiSome.avg10;
  const headroomCores = effectiveCores === "UNKNOWN" || perEffectiveCore === "UNKNOWN" || load1 === "UNKNOWN" ? "UNKNOWN"
    : cpuAdmission({ cores: effectiveCores, load1, ...(avg10 === "UNKNOWN" ? {} : { cpuStallPercent: avg10 }) }, 0).left;
  const named = (name: string, value: CpuValue, reasons: readonly (string | undefined)[]): string[] =>
    value === "UNKNOWN" ? [`${name} (${reasons.filter(Boolean).join("; ") || "no reason given"})`] : [];
  const judged: EmptyPoolCpu = {
    effectiveCores, capacityBasis, headroomCores, loadPerEffectiveCore: perEffectiveCore, loadLine: lines.loadPerEffectiveCore.line,
    psiSomeAvg10: avg10, psiSomeLine: lines.psiSomeAvg10.line,
    unknown: [
      ...named("effective capacity", effectiveCores, cpu.unknownReasons),
      ...named("load per effective core", perEffectiveCore, cpu.load.unknownReasons),
      ...named("CPU PSI some avg10", avg10, cpu.psiSome.unknownReasons),
      ...named("calibrated load line", lines.loadPerEffectiveCore.line, [lines.loadPerEffectiveCore.reason]),
      ...named("calibrated CPU PSI line", lines.psiSomeAvg10.line, [lines.psiSomeAvg10.reason]),
    ],
  };
  const over = (value: CpuValue, line: CpuValue): boolean => value !== "UNKNOWN" && line !== "UNKNOWN" && value > line;
  if (headroomCores !== "UNKNOWN" && headroomCores < 1 &&
    (over(perEffectiveCore, judged.loadLine) || over(avg10, judged.psiSomeLine))) {
    judged.short = `CPU saturated with no slot held: ${describeEmptyPoolCpu(judged)}`;
  }
  return judged;
}

/** The judgement's inputs on one line, the unknown ones named. */
function describeEmptyPoolCpu(cpu: EmptyPoolCpu): string {
  const shown = (value: CpuValue): string => value === "UNKNOWN" ? value : String(Math.round(value * 100) / 100);
  return `effective capacity ${shown(cpu.effectiveCores)} core(s) (${cpu.capacityBasis}), headroom ${shown(cpu.headroomCores)} core(s), ` +
    `load per effective core ${shown(cpu.loadPerEffectiveCore)} (line ${shown(cpu.loadLine)}), ` +
    `CPU PSI some avg10 ${shown(cpu.psiSomeAvg10)} (line ${shown(cpu.psiSomeLine)})` +
    (cpu.unknown.length > 0 ? `; UNKNOWN: ${cpu.unknown.join(", ")}` : "");
}

/**
 * A run's `--test-concurrency`: cores minus headroom minus what the host is already running, and
 * never more than this run's share of the slots — so every slot busy at once still leaves
 * {@link TEST_RUN_HEADROOM_CORES} free. Always at least 1, always below the core count.
 */
export function testRunConcurrency(load: HostLoad, slots = 1): number {
  const cores = Number.isFinite(load.cores) && load.cores >= 1 ? Math.floor(load.cores) : 1;
  const busy = Number.isFinite(load.load1) && load.load1 > 0 ? Math.floor(load.load1) : 0;
  const usable = cores - TEST_RUN_HEADROOM_CORES;
  const share = Math.ceil(usable / Math.max(1, slots));
  return Math.max(1, Math.min(share, usable - busy, cores - 1));
}

/** `args` with an explicit `--test-concurrency=<n>` right after `--test` (replacing any already there). */
export function testRunArgv(args: readonly string[], concurrency: number): string[] {
  const kept = args.filter((arg) => !arg.startsWith("--test-concurrency"));
  const at = kept.indexOf("--test");
  const flag = `--test-concurrency=${Math.max(1, Math.floor(concurrency))}`;
  if (at === -1) return [flag, ...kept];
  return [...kept.slice(0, at + 1), flag, ...kept.slice(at + 1)];
}

/** Which binaries exist, injectable so a test fixes the host. */
export type BinaryProbe = (path: string) => boolean;
const NICE_PATHS = ["/usr/bin/nice", "/bin/nice"];
const IONICE_PATHS = ["/usr/bin/ionice", "/bin/ionice"];

export interface LowPriorityCommand {
  file: string;
  args: string[];
  /** What actually lowered the child: `nice+ionice`, `nice`, or `none` (no binary — said so). */
  priority: "nice+ionice" | "nice" | "none";
}

export type OutOfMemoryChildKind = "worker" | "test" | "typecheck" | "log-read";
export interface OutOfMemoryPriorityPorts {
  platform?: NodeJS.Platform;
  read?: (path: string) => string;
  write?: (path: string, value: string) => void;
  noted?: Set<string>;
}

const outOfMemoryRanks = { daemon: 0, worker: 1, test: 2, typecheck: 3, "log-read": 3 } as const;
const notedOutOfMemoryRefusals = new Set<string>();

/** Raise only the child, dividing the daemon's remaining kernel raise range evenly by redo cost. */
export function rankTestSlotChildForOutOfMemory(
  pid: number | undefined, kind: OutOfMemoryChildKind, log: (step: string, fields?: Record<string, unknown>) => void, ports: OutOfMemoryPriorityPorts = {},
): string | undefined {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return undefined;
  const refused = (reason: string, detail: { error: string }): string => {
    const noted = ports.noted ?? notedOutOfMemoryRefusals;
    if (!noted.has(reason)) {
      noted.add(reason);
      try {
        log("run_child.priority_degraded", { how: "oom_score_adj", kind, reason, ...detail, child_pid: pid });
      } catch (logError) {
        void logError; // A failed ledger must not prevent the already-spawned child from running.
      }
    }
    return reason;
  };
  if ((ports.platform ?? process.platform) !== "linux") return refused("unsupported-platform", { error: "oom_score_adj requires Linux" });
  try {
    const read = ports.read ?? ((path: string) => readFileSync(path, "utf8"));
    const score = (path: string): number => {
      const raw = read(path).trim();
      const value = Number(raw);
      if (!/^-?\d+$/.test(raw) || !Number.isInteger(value) || value < -1000 || value > 1000) {
        throw Object.assign(new Error(`invalid oom_score_adj at ${path}`), { code: "invalid-score" });
      }
      return value;
    };
    const parent = score(`/proc/${process.pid}/oom_score_adj`);
    const path = `/proc/${pid}/oom_score_adj`;
    const inherited = score(path);
    if (parent === 1000) return refused("raise-range-exhausted", { error: "no higher rank fits below the kernel ceiling" });
    let daemon = parent;
    if (kind === "test") {
      // CLI wrappers can sit between a run child and this caller. Find the actual run entry,
      // whose argv is produced by spawnRunChild, rather than assuming this caller is a worker.
      const seen = new Set<number>();
      for (let ancestor = process.pid; ancestor > 0 && !seen.has(ancestor);) {
        seen.add(ancestor);
        const argv = read(`/proc/${ancestor}/cmdline`).split("\0");
        const ppid = Number(/^PPid:\s*(\d+)$/m.exec(read(`/proc/${ancestor}/status`))?.[1]);
        if (!Number.isSafeInteger(ppid) || ppid < 0) throw new Error("unavailable parent identity");
        if (argv.includes("--run-dir") && argv.some(arg => /(?:^|\/)run-child(?:-main\.ts|\.mjs)$/.test(arg))) {
          if (ppid === 0) throw new Error("run child's daemon is unavailable");
          daemon = score(`/proc/${ppid}/oom_score_adj`);
          break;
        }
        ancestor = ppid;
      }
    }
    const target = daemon + Math.floor((1000 - daemon) * outOfMemoryRanks[kind] / outOfMemoryRanks.typecheck);
    if (target <= daemon) return refused("raise-range-exhausted", { error: "no higher rank fits below the kernel ceiling" });
    if (target > inherited) (ports.write ?? writeFileSync)(path, String(target));
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return refused(typeof code === "string" ? code : "unavailable", { error: String((error as Error | null)?.message ?? error) });
  }
}

// Node's constructor notification lets us observe the real spawn without changing any caller's
// argv, options or spawn implementation. Commands remain reusable; GC retires unused descriptions.
const testPriorityCommands = new Map<string, number>();
const retiredTestPriorityCommand = new FinalizationRegistry<string>(key => {
  const remaining = testPriorityCommands.get(key)! - 1;
  if (remaining === 0) testPriorityCommands.delete(key);
  else testPriorityCommands.set(key, remaining);
});
channel("child_process").subscribe(message => {
  const child = (message as { process: ChildProcess }).process;
  child.once("spawn", () => {
    const key = JSON.stringify([child.spawnfile, ...child.spawnargs.slice(1)]);
    if (testPriorityCommands.has(key)) {
      rankTestSlotChildForOutOfMemory(child.pid, "test", (step, fields) => writeTestSlotLedgerRow({ step, ...fields }));
    }
  });
});

/**
 * `file args` re-spelled to start under `nice -n 10` (and `ionice -c 2 -n 7`, best-effort lowest,
 * where it exists — never the idle class, which can starve a suite into its own timeouts). The
 * wrapper execs the same pid, so the spawn's result, signals and process group are unchanged.
 * A test child only — never the daemon or serve themselves.
 */
export function lowPriorityCommand(file: string, args: readonly string[], exists: BinaryProbe = existsSync): LowPriorityCommand {
  const nice = NICE_PATHS.find((path) => exists(path));
  let command: LowPriorityCommand = { file, args: [...args], priority: "none" };
  if (nice !== undefined) {
    const niced = ["-n", String(TEST_RUN_NICENESS), file, ...args];
    const ionice = IONICE_PATHS.find((path) => exists(path));
    command = ionice === undefined ? { file: nice, args: niced, priority: "nice" }
      : { file: ionice, args: ["-c", "2", "-n", "7", nice, ...niced], priority: "nice+ionice" };
  }
  const key = JSON.stringify([command.file, ...command.args]);
  testPriorityCommands.set(key, (testPriorityCommands.get(key) ?? 0) + 1);
  retiredTestPriorityCommand.register(command.args, key);
  return command;
}

/** The node executable and argv inside a {@link lowPriorityCommand} wrapper (identity when unwrapped). */
export function unwrapLowPriority(file: string, args: readonly string[]): { file: string; args: string[] } {
  let rest = [file, ...args];
  if (/ionice$/.test(rest[0] ?? "") && rest[1] === "-c") rest = rest.slice(5);
  if (/nice$/.test(rest[0] ?? "") && rest[1] === "-n") rest = rest.slice(3);
  return { file: rest[0] ?? file, args: rest.slice(1) };
}

/** Where the slot directory resolves, and why. */
export interface TestSlotDir {
  dir: string;
  scope: "configured" | "host-scratch" | "local" | "test-process";
}

let testProcessSlotDir: string | undefined;
let testFileSlotScope: string | undefined;
const testFileSlotDirs = new Map<string, string>();

/** Select the owning file before a pooled test runs; repeated and nested tests retain its state. */
export function setTestFileSlotScope(file: string): void {
  testFileSlotScope = file;
  testProcessSlotDir = testFileSlotDirs.get(file);
}

/** The process's TMPDIR at load, so a test that later points TMPDIR at a fixture never receives the slot dir. */
const TEST_PROCESS_TMP_ROOT = tmpdir();

/**
 * The shared slot directory: `RMD_TEST_SLOT_DIR` when set (the scratch bind every container
 * carries); else the host's own `/mnt/scratch/rmd/test-slots` when that mount is there; else a
 * `/tmp` directory shared by every process of this container/machine — narrower, and named so.
 * A test process (NODE_TEST_CONTEXT) never resolves the host's real dir unless one is configured.
 */
export function resolveTestSlotDir(
  env: NodeJS.ProcessEnv = process.env,
  isDir?: (path: string) => boolean,
): TestSlotDir {
  const shared = sharedTestSlotDir(env, isDir);
  if (shared) return shared;
  // Native suite children retain private fixture admission even when their author owns a slot.
  testProcessSlotDir ??= mkdtempSync(join(TEST_PROCESS_TMP_ROOT, `${RMD_TMP_PREFIX}test-slots-`));
  if (testFileSlotScope !== undefined) testFileSlotDirs.set(testFileSlotScope, testProcessSlotDir);
  return { dir: testProcessSlotDir, scope: "test-process" };
}

/** One slot's holder record. */
export interface TestSlotHolder {
  pid: number;
  host: string;
  /** The kernel boot id — shared by every container on one host, so it survives the host check. */
  bootId?: string;
  startedAt: string;
  heartbeatAt: string;
  label: string;
  ownerNonce?: string;
  processStart?: string;
  concurrency?: number;
  /** The holder's pid namespace (`/proc/self/ns/pid`); a different one makes its pid unprobeable from here. */
  pidNs?: string;
  /** The peak the holder's run named ({@link TestSlotOptions.memoryBytes}); a later costed run reserves room for it. */
  memoryBytes?: number;
  /** A passed pull request's merge waits for this run ({@link TestSlotOptions.holdsMerge}). */
  holdsMerge?: true;
  filePeaks?: readonly TestFileSize[];
  ownershipProtocol?: "private-capacity-v1";
  /** A private owner has finished its work; same-uid recovery need not wait for its long-lived parent to exit. */
  releaseRequestedAt?: string;
  /** Present only while a live event loop beats this record at this cadence; absent keeps the pid judgment. */
  heartbeatIntervalMs?: number;
  /** Cadence at withdrawal, retained only for judging the final beat's age. */
  withdrawnHeartbeatIntervalMs?: number;
  /** The OS owner of this reservation; missing ownership never authorizes tree-based recovery. */
  ownerUid?: number;
  /** Sticky once work uses a marker: withdrawing a cadence must not restore parent-pid-only recovery. */
  workIdentity?: "reservation-marker-v1";
  /** Scope observed before publication (dedicated: only our group and our own ancestors); shared or unproven never ends. */
  cgroupScope?: { path: string; dedicated: boolean; reason?: string; dev?: number; ino?: number; cgroupNs?: string };
}

/** Identity a complete run monitor must name in its terminal evidence. */
export interface TestSlotReservationIdentity {
  host: string;
  bootId: string;
  pidNs: string;
  ownerUid: number;
  pid: number;
  processStart: string;
  ownerNonce: string;
  startedAt: string;
}

export function testSlotReservationIdentity(held: TestSlotHolder): TestSlotReservationIdentity | undefined {
  if (!held.ownerNonce || !held.processStart || !held.bootId || !held.pidNs ||
      !Number.isSafeInteger(held.ownerUid) || held.ownerUid! < 0 || !Number.isSafeInteger(held.pid) || held.pid < 1 ||
      !Number.isFinite(Date.parse(held.startedAt))) return undefined;
  return { host: held.host, bootId: held.bootId, pidNs: held.pidNs, ownerUid: held.ownerUid!, pid: held.pid,
    processStart: held.processStart, ownerNonce: held.ownerNonce, startedAt: held.startedAt };
}

/** Whether the reserved process tree ended. Only `ended` frees capacity; `unknown` names what it could not see. */
export interface ReservedTreeEvidence {
  state: "ended" | "live" | "unknown";
  coverage: string;
  reason: string;
  /** Positive coverage of the entire run, including reparented/detached work, bound to this generation. */
  complete?: boolean;
  reservation?: TestSlotReservationIdentity;
  /** W1-T14253: this ONE scan was complete and quiescent: no process started since the owner carried its marker and
   *  none was unreadable, or (`endedSession`, W1-T19776) each unreadable one is unrelated. A fact about one scan, never an end on its own ({@link quiescentScanEvidence}). */
  quiescentScan?: { scanned: number; endedSession?: { unrelated: number } };
  /** W1-T14253: the kept first quiescent scan a `proc-scan-quiescent` release still waits on. */
  firstScanAt?: string;
  /** W1-T14253: how many complete scans, and how far apart, a `proc-scan-quiescent` release rests on. */
  scans?: number;
  spacingMs?: number;
}

function verifiedTerminalEvidence(held: TestSlotHolder, evidence: ReservedTreeEvidence): boolean {
  const identity = testSlotReservationIdentity(held);
  return evidence.state === "ended" && evidence.complete === true && identity !== undefined &&
    evidence.reservation !== undefined && Object.entries(identity).every(([key, value]) =>
      evidence.reservation![key as keyof TestSlotReservationIdentity] === value);
}

function observeReservedTree(held: TestSlotHolder, probe: (held: TestSlotHolder) => ReservedTreeEvidence): ReservedTreeEvidence {
  try {
    const evidence = probe(structuredClone(held));
    if (evidence.state !== "ended" || verifiedTerminalEvidence(held, evidence)) return evidence;
    return { state: "unknown", coverage: evidence.coverage, reason: "terminal evidence has incomplete coverage or a different reservation identity" };
  } catch (error) {
    return { state: "unknown", coverage: "none", reason: `process-tree probe failed: ${String(error)}` };
  }
}

/** W1-T14253: where a dead owner's first quiescent scan is kept between polls, which may be separate processes:
 *  beside its slot record, so every waiter and the owner lane that re-read the record find it. */
export function quiescentScanPath(slotPath: string): string {
  return `${slotPath}.quiescent-scan.json`;
}

interface QuiescentScanRecord { reservation: TestSlotReservationIdentity; firstScanAt: string; scanned: number }

/** The kept first scan, read only from a regular file this uid owns, never through a link. Anything else, or a body that
 *  does not parse, is no kept scan: the poll then keeps a new first scan, so a bad record only delays a release. */
function readQuiescentScan(path: string): QuiescentScanRecord | undefined {
  let fd: number;
  // Owner-only mode, as readTestSlotRecordText: no O_CREAT, so it creates nothing (CodeQL js/insecure-temporary-file).
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600); }
  catch { return undefined; /* absent, a link or unopenable: no kept scan, so this poll keeps a fresh first one */ }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.size > 4096) return undefined;
    return JSON.parse(readFileSync(fd, "utf8")) as QuiescentScanRecord;
  } catch { return undefined; /* unreadable or not JSON: no kept scan, which delays a release and never makes one */ }
  finally { closeSync(fd); }
}

/** Keep a first scan by exclusive create and rename. False when it cannot be kept, which withholds: no later scan can
 *  then find a first one to pair with. */
function keepQuiescentScan(path: string, record: QuiescentScanRecord): boolean {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* never created */ }
    return false;
  }
}

/** Void a kept first scan. A failed unlink cannot let one stand where it should not: a path that is not this uid's
 *  regular file is never read as a scan, and a regular file this uid cannot unlink sits in a directory where the slot
 *  record's own unlink, which every release ends in, fails the same way. */
function clearQuiescentScan(path: string): void {
  try { unlinkSync(path); } catch { /* absent, or not removable: see above */ }
}

/**
 * W1-T14253 — the `proc-scan-quiescent` evidence class, for a lease that records no dedicated cgroup scope. One /proc
 * scan cannot end a reservation: a descendant can replace its environment or fork while the scan runs. Two complete
 * quiescent scans can, as a weaker class than scope evidence. They must be separated by the lease's own heartbeat
 * interval, or by the default poll interval after a withdrawn heartbeat becomes stale. The first scan is kept
 * beside the slot record ({@link quiescentScanPath}), keyed by the
 * exact reservation identity, and any scan that is not quiescent voids it. The owner pid, boot, namespace and uid
 * checks stay with the callers. INVARIANT scope-evidence-unchanged: a recorded dedicated scope never takes this class.
 */
function quiescentScanEvidence(slotPath: string, held: TestSlotHolder, evidence: ReservedTreeEvidence, clock: Clock,
  isPidAlive: (pid: number) => boolean): ReservedTreeEvidence {
  const keptPath = quiescentScanPath(slotPath);
  const nowMs = clock.now();
  const identity = testSlotReservationIdentity(held);
  const endedSession = evidence.quiescentScan?.endedSession;
  const cadence = endedSession === undefined ? held.heartbeatIntervalMs ?? withdrawnScanSpacing(held, nowMs, isPidAlive)
    : endedSessionScanSpacing(held, nowMs);
  if (evidence.state !== "unknown" || evidence.quiescentScan === undefined || held.cgroupScope?.dedicated === true ||
      identity === undefined || cadence === undefined || !Number.isSafeInteger(cadence) || cadence < 1) {
    clearQuiescentScan(keptPath);
    return evidence;
  }
  const kept = readQuiescentScan(keptPath);
  const firstAt = Date.parse(kept?.firstScanAt ?? "");
  const sameReservation = kept !== undefined && Object.entries(identity).every(([key, value]) =>
    kept.reservation?.[key as keyof TestSlotReservationIdentity] === value);
  const interval = held.heartbeatIntervalMs === undefined || endedSession !== undefined ? "poll interval" : "recorded heartbeat";
  const pending = (firstScanAt: string): ReservedTreeEvidence => ({ ...evidence, firstScanAt,
    reason: `first quiescent scan at ${firstScanAt}; a second complete scan one ${interval} (${cadence}ms) later releases` });
  if (sameReservation && firstAt >= Date.parse(held.heartbeatAt) && firstAt <= nowMs) {
    const spacingMs = nowMs - firstAt;
    if (spacingMs < cadence) return pending(kept.firstScanAt);
    if (endedSession !== undefined) return { state: "ended", complete: true, coverage: "login-session-ended", reservation: identity, scans: 2, spacingMs,
      reason: `the owner's login session scope is gone, and two scans ${spacingMs}ms apart found no process carrying the reservation marker ` +
        `(${evidence.quiescentScan.scanned} read, ${endedSession.unrelated} unreadable and unrelated to that session)` };
    return { state: "ended", complete: true, coverage: "proc-scan-quiescent", reservation: identity, scans: 2, spacingMs,
      reason: `two complete scans ${spacingMs}ms apart, at least one ${interval} (${cadence}ms), found no process ` +
        `carrying the reservation marker and none unreadable (${kept.scanned} then ${evidence.quiescentScan.scanned} scanned)` };
  }
  const firstScanAt = clock.iso();
  if (!keepQuiescentScan(keptPath, { reservation: identity, firstScanAt, scanned: evidence.quiescentScan.scanned })) {
    return { ...evidence, reason: `${evidence.reason}; the first quiescent scan could not be kept beside the slot record, so none can release it` };
  }
  return pending(firstScanAt);
}

/** W1-T15110: the default poll interval separates quiet scans after a withdrawn beat goes stale. */
export const TEST_SLOT_WITHDRAWN_SCAN_SPACING_MS = TEST_SLOT_POLL_MS;
function withdrawnScanSpacing(held: TestSlotHolder, nowMs: number, isPidAlive: (pid: number) => boolean): number | undefined {
  if (held.workIdentity !== "reservation-marker-v1") return undefined;
  const heartbeat = held.withdrawnHeartbeatIntervalMs ?? TEST_SLOT_HEARTBEAT_MS;
  if (!Number.isSafeInteger(heartbeat) || heartbeat < 1 ||
      !(nowMs - Date.parse(held.heartbeatAt) > TEST_SLOT_SILENT_BEATS * heartbeat)) return undefined;
  // PID reuse can satisfy the general stale-holder predicate. This fallback still requires a dead recorded PID.
  return isPidAlive(held.pid) ? undefined : TEST_SLOT_WITHDRAWN_SCAN_SPACING_MS;
}
/** W1-T19776: the scan spacing once the owner's login session ended and its last beat is stale. The scan compared the kernel
 *  start of the process that now has the recorded pid, so a reused number is no reason to keep the slot. */
function endedSessionScanSpacing(held: TestSlotHolder, nowMs: number): number | undefined {
  const heartbeat = held.heartbeatIntervalMs ?? held.withdrawnHeartbeatIntervalMs ?? TEST_SLOT_HEARTBEAT_MS;
  if (!Number.isSafeInteger(heartbeat) || heartbeat < 1) return undefined;
  return nowMs - Date.parse(held.heartbeatAt) > TEST_SLOT_SILENT_BEATS * heartbeat ? TEST_SLOT_WITHDRAWN_SCAN_SPACING_MS : undefined;
}

/** Seams for {@link probeReservedTree}; every field defaults to this host. */
export interface ReservedTreeProbeHost {
  platform?: NodeJS.Platform;
  bootId?: string;
  pidNs?: string;
  hostname?: () => string;
  list?: () => string[];
  read?: (path: string) => string;
  readCgroup?: (path: string) => string;
  /** Test seam for the descriptor-pinned cgroup v2 directory read. The default opens it with O_NOFOLLOW. */
  withCgroupDirectory?: <T>(path: string, use: (pinnedPath: string, identity: { dev: number; ino: number }) => T) => T;
  cgroupNamespace?: string;
  ownerUid?: number;
  /** W1-T12890: the procfs instance behind every /proc path. Defaults to {@link readProcfsView} unless `read` is a
   *  synthetic /proc, which vouches for its own view. No production caller injects `read`. */
  procfsView?: () => ProcfsView;
  /** W1-T17075: /proc/self/mountinfo, read by the three scanners that prove a process absent. */
  mountinfo?: () => string;
}

/** W1-T17075: whether the /proc listing can stand behind a claim that a process is absent. */
export type ProcfsListingVerdict = { complete: true } | { complete: false; reason: string };

/** W1-T12890: what the mounted /proc says about itself, read beside (never through) the probe's file reads. */
export interface ProcfsView {
  /** /proc/self/mountinfo. */
  mountinfo: string;
  /** "major:minor" of stat("/proc").dev: the superblock the probe's paths resolve into. */
  procDev: string;
  /** statfs("/proc").f_type; PROC_SUPER_MAGIC is 0x9fa0. */
  procMagic: number;
  /** readlink("/proc/self"): the caller's pid as this procfs instance numbers it. */
  selfLink: string;
  /** The caller's pid in its own active pid namespace. */
  selfPid: number;
  /** /proc/self/status, for its NSpid line. */
  selfStatus: string;
}

/** Read the real {@link ProcfsView}; throws when any part is unreadable. */
export function readProcfsView(): ProcfsView {
  const dev = statSync("/proc", { bigint: true }).dev;
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return { mountinfo: readFileSync("/proc/self/mountinfo", "utf8"), procDev: `${major}:${minor}`,
    procMagic: Number(statfsSync("/proc").type), selfLink: readlinkSync("/proc/self"), selfPid: process.pid,
    selfStatus: readFileSync("/proc/self/status", "utf8") };
}

const unescapeMountPath = (path: string): string =>
  path.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/**
 * W1-T12890 — why `view` cannot stand for the caller's own pid namespace with every process visible, or undefined
 * when it can. /proc must be one procfs superblock mounted from its root, with no hidepid and no subset, and no mount
 * covering a pid entry, /proc/self or /proc/thread-self. Any multiple mounts at /proc are ambiguous, including
 * stacked mounts whose parent relation appears to leave one visible. /proc/self must name the caller by its own-
 * namespace pid, and its NSpid must hold that one entry. Other mounts under unrelated /proc subtrees are harmless.
 *
 * W1-T17075 — given a probe host instead, the narrower question the scanners ask: does a hidepid mount hide processes
 * from this listing? It adds no other refusal, so an unhidden /proc keeps every scanner verdict.
 */
export function verifyProcfsView(view: ProcfsView): string | undefined;
export function verifyProcfsView(host: ReservedTreeProbeHost): ProcfsListingVerdict;
export function verifyProcfsView(subject: ProcfsView | ReservedTreeProbeHost): string | undefined | ProcfsListingVerdict {
  return typeof subject.mountinfo === "string" ? verifyProcfsRoot(subject as ProcfsView)
    : verifyProcfsListing(subject as ReservedTreeProbeHost);
}

/** W1-T17075: refuses an unreadable table, no /proc mount, or a hidepid other than off on any mount at /proc. */
function verifyProcfsListing(host: ReservedTreeProbeHost): ProcfsListingVerdict {
  const refused = (why: string): ProcfsListingVerdict => ({ complete: false, reason: `procfs view unverified: ${why}` });
  let table: string;
  try { table = (host.mountinfo ?? (() => readFileSync("/proc/self/mountinfo", "utf8")))(); }
  catch (error) { return refused(`mount table unreadable: ${String(error)}`); }
  // Field 5 is the mount point, field 6 the mount options; the super options end the part after " - ".
  const roots = table.split("\n").map(line => line.split(" ")).filter(fields => fields[4] === "/proc");
  if (roots.length === 0) return refused("no mount at /proc");
  for (const fields of roots) {
    const separator = fields.indexOf("-");
    if (separator < 6 || fields.length !== separator + 4) return refused("malformed mountinfo line for /proc");
    const hidden = [...fields[5]!.split(","), ...fields[separator + 3]!.split(",")]
      .find(option => option.startsWith("hidepid=") && !/^hidepid=(0|off)$/.test(option));
    if (hidden !== undefined) return refused(`/proc is mounted with ${hidden}: some processes are invisible`);
  }
  return { complete: true };
}

function verifyProcfsRoot(view: ProcfsView): string | undefined {
  if (view.procMagic !== 0x9fa0) return `/proc is not procfs (f_type 0x${view.procMagic.toString(16)})`;
  const mounts: Array<{ id: string; parent: string; device: string; root: string; point: string; fstype: string;
    mountOptions: string[]; superOptions: string[]; }> = [];
  for (const [index, line] of view.mountinfo.split("\n").entries()) {
    if (line === "") continue;
    const [left, right] = line.split(" - ");
    const head = left?.split(" ") ?? [];
    const tail = right?.split(" ") ?? [];
    if (head.length < 6 || tail.length !== 3 || !/^[0-9]+$/.test(head[0]!) || !/^[0-9]+$/.test(head[1]!) ||
        !/^[0-9]+:[0-9]+$/.test(head[2]!) || !head[4]!.startsWith("/") || tail[0] === "" ||
        // W1-T17038: a bind-mounted namespace file (docker's /run/docker/netns/*) has the root "net:[4026532483]".
        !(head[3]!.startsWith("/") || (tail[0] === "nsfs" && /^[a-z_]+:\[[0-9]+\]$/.test(head[3]!)))) {
      return `malformed mountinfo line ${index + 1}`;
    }
    mounts.push({ id: head[0]!, parent: head[1]!, device: head[2]!, root: unescapeMountPath(head[3]!),
      point: unescapeMountPath(head[4]!), fstype: tail[0]!, mountOptions: head[5]!.split(","),
      superOptions: tail[2]!.split(",") });
  }
  // Mountinfo can describe stacked roots in either order. Their parent relation is not enough to prove which
  // process table the probe's paths resolve into, so every multi-mount /proc root is ambiguous on both routes:
  // a bubblewrap procfs mounted over an existing /proc is unknown, never live or ended.
  const roots = mounts.filter(mount => mount.point === "/proc");
  if (roots.length !== 1) {
    return `${roots.length} mounts at /proc: the pid root is ${roots.length === 0 ? "absent" : "overlaid or duplicated"}`;
  }
  const root = roots[0]!;
  if (root.device !== view.procDev) return `the /proc mount is device ${root.device}, but stat(/proc) is ${view.procDev}`;
  if (root.fstype !== "proc" || root.root !== "/") return `/proc is ${root.fstype} rooted at ${root.root}, not a procfs root`;
  const hidden = [...root.mountOptions, ...root.superOptions].find(option =>
    /^(hidepid|subset)(?:=|$)/.test(option) && !/^hidepid=(0|off)$/.test(option));
  if (hidden !== undefined) return `/proc is mounted with ${hidden}: some processes are invisible`;
  const covered = mounts.find(mount => /^\/proc\/([0-9]+|self|thread-self)(\/|$)/.test(mount.point));
  if (covered !== undefined) return `a mount covers ${covered.point}`;
  if (!/^[0-9]+$/.test(view.selfLink) || view.selfLink !== String(view.selfPid)) {
    return `/proc/self names ${view.selfLink}, not this process ${view.selfPid}: /proc is another pid namespace's`;
  }
  const ids = nsPids(view.selfStatus);
  if (ids?.length !== 1 || ids[0] !== view.selfLink) {
    return `/proc/self NSpid is ${ids?.join(" ") ?? "absent"}: /proc is another pid namespace's`;
  }
  return undefined;
}

/** W1-T15112: the kernel's fixed inode for the initial pid namespace (PROC_PID_INIT_INO, 0xEFFFFFFC), as
 *  `readlink /proc/self/ns/pid` prints it. Only a waiter here can see every namespace's members and starts. A one-entry
 *  NSpid is not enough: NSpid counts from the namespace of the /proc mount, so any container with its own /proc reads
 *  one entry while seeing nothing of its siblings. */
export const INITIAL_PID_NAMESPACE = "pid:[4026531836]";
const goneProcess = (error: unknown): boolean => ["ENOENT", "ESRCH"].includes(String((error as NodeJS.ErrnoException)?.code));
const nsPids = (status: string): string[] | undefined => /^NSpid:[ \t]*([0-9]+(?:[ \t]+[0-9]+)*)[ \t]*$/m.exec(status)?.[1]?.split(/[ \t]+/);
/** Field 22 of a /proc/<pid>/stat line: kernel start ticks since boot, one clock for every pid namespace. */
const kernelStartOf = (raw: string): string | undefined => {
  const start = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
  return raw.includes(")") && /^[0-9]+$/.test(start ?? "") ? start : undefined;
};

/** Field 3 of a /proc/<pid>/stat line: the process state letter (R, S, D, Z, ...). */
const kernelStateOf = (raw: string): string | undefined =>
  raw.includes(")") ? raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[0] : undefined;

/** W1-T18337: an exited process that its parent never reaped. A first thread that ended reads Z too while others still run. */
const ranToItsEnd = (stat: string): boolean =>
  kernelStateOf(stat) === "Z" && /^[01]$/.test(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[17] ?? "");

/**
 * W1-T17038: true when a process whose namespace link this user may not read is still proven outside the recorded
 * namespace by its world-readable NSpid and cgroup: it is in the initial namespace, or its cgroup names exactly one
 * docker container and that is not the recorded owner's. A throw is the caller's, and proves nothing.
 */
function outsideRecordedNamespace(pid: string, held: TestSlotHolder, read: (path: string) => string): boolean {
  const ids = nsPids(read(`/proc/${pid}/status`));
  if (ids === undefined) return false;
  if (ids.length === 1) return true;
  const containers = [...read(`/proc/${pid}/cgroup`).matchAll(/docker[-/]([0-9a-f]{64})\b/g)].map(match => match[1]!);
  return /^[0-9a-f]{12}$/.test(held.host) && containers.length === 1 && !containers[0]!.startsWith(held.host);
}

/**
 * W1-T18016: true when a listed process is gone by the time it is read. It cannot hide a live namespace: while a pid
 * namespace has any member its init lives, and an init that outlives the scan is in the listing and read there. If the
 * gone process was that init, the kernel ended every member with it.
 */
function exitedDuringScan(pid: string, read: (path: string) => string): boolean {
  try { read(`/proc/${pid}/status`); return false; }
  catch (error) {
    // Only "no such process" proves an exit; a refused or failed read is false, so the caller keeps the hold.
    return goneProcess(error);
  }
}

/** Namespace-id reuse or complete absence proves the old namespace's whole tree ended (W1-T12504). */
export function probeRecordedPidNamespace(held: TestSlotHolder, host: ReservedTreeProbeHost = {}): ReservedTreeEvidence {
  const evidence = (state: ReservedTreeEvidence["state"], reason: string): ReservedTreeEvidence => ({
    state, coverage: "pid-namespace-ended", reason,
  });
  const unknown = (reason: string) => evidence("unknown", reason);
  if ((host.platform ?? process.platform) !== "linux") return unknown("pid namespace probe requires linux");
  const boot = "bootId" in host ? host.bootId : readBootId();
  if (!held.bootId || !boot || held.bootId !== boot) return unknown("boot identity unproven");
  if (!/^pid:\[[0-9]+\]$/.test(held.pidNs ?? "")) return unknown("recorded pid namespace missing or invalid");
  if (!/^proc:[0-9]+$/.test(held.processStart ?? "")) return unknown("recorded kernel process start missing or invalid");
  const ownerStart = BigInt(held.processStart!.slice(5));
  const read = host.read ?? ((path: string) => path.endsWith("/ns/pid") ? readlinkSync(path) : readFileSync(path, "utf8"));
  const judgeInit = (pid: string): ReservedTreeEvidence => {
    const start = kernelStartOf(read(`/proc/${pid}/stat`));
    if (start === undefined) return unknown(`namespace init ${pid} has unparseable stat`);
    return evidence(BigInt(start!) > ownerStart ? "ended" : "live",
      `namespace init ${pid} start ${start} ${BigInt(start!) > ownerStart ? ">" : "<="} owner start ${ownerStart}`);
  };
  // W1-T12890: neither route may read /proc until /proc is proven to be the waiter's whole namespace.
  const viewOf = host.procfsView ?? (host.read === undefined ? readProcfsView : undefined);
  const observeView = (): { proven: true; key: string } | { proven: false; reason: string } => {
    if (viewOf === undefined) return { proven: true, key: "synthetic /proc" };
    let view: ProcfsView;
    try { view = viewOf(); } catch (error) { return { proven: false, reason: `procfs view unreadable: ${String(error)}` }; }
    const refused = verifyProcfsView(view);
    return refused === undefined ? { proven: true, key: `${view.procDev}\n${view.mountinfo}` } :
      { proven: false, reason: `procfs-view-unproven: ${refused}; recover this slot from a host-namespace sweep; the check is deliberately not loosened` };
  };
  try {
    const waiterNs = read("/proc/self/ns/pid");
    if (waiterNs === held.pidNs) {
      const view = observeView();
      if (!view.proven) return unknown(view.reason);
      // A custom read seam without procfsView is itself the documented synthetic-procfs proof. The real host
      // and explicit view fixtures additionally bind pid 1 to the waiter and record before comparing its start.
      if (viewOf !== undefined && read("/proc/1/ns/pid") !== held.pidNs) {
        return unknown("procfs pid 1 namespace does not match waiter and record");
      }
      return judgeInit("1");
    }
    // W1-T15112: a container with its own /proc reads a one-entry NSpid too, yet sees none of a sibling's members.
    if (waiterNs !== INITIAL_PID_NAMESPACE) return unknown(`waiter is not in the initial pid namespace (${waiterNs}): another namespace's members are invisible from here`);
    const nspid = nsPids(read("/proc/self/status"));
    if (nspid?.length !== 1) return unknown("waiter is not an ancestor of the recorded pid namespace");
    const viewBefore = observeView();
    if (!viewBefore.proven) return unknown(viewBefore.reason);
    const pids = (host.list ?? (() => readdirSync("/proc")))().filter(name => /^[0-9]+$/.test(name));
    const deadline = performance.now() + 2_000;
    let member = false;
    const unreadable: string[] = [];
    for (const pid of pids) {
      if (performance.now() >= deadline) return unknown("incomplete: pid namespace observation exceeded its bound");
      try {
        if (read(`/proc/${pid}/ns/pid`) !== held.pidNs) continue;
        member = true;
        const ids = nsPids(read(`/proc/${pid}/status`));
        if (ids?.at(-1) !== "1") continue;
        const result = judgeInit(pid);
        if (read(`/proc/${pid}/ns/pid`) !== held.pidNs) return unknown(`namespace init ${pid} changed during observation`);
        return result;
      } catch (error) {
        // W1-T17038: the sweep's non-root user cannot read another user's link, so decide from what it can read.
        try { if (outsideRecordedNamespace(pid, held, read)) continue; }
        catch { /* Reason: the fallback could not read this entry either, so only a proven exit below can excuse it. */ }
        if (exitedDuringScan(pid, read)) continue;
        unreadable.push(`${pid}: ${String(error)}`);
      }
    }
    if (unreadable.length > 0) return unknown(`incomplete: unreadable process entries: ${unreadable.slice(0, 5).join("; ")}`);
    if (member) return unknown("recorded namespace member found but init unreadable or absent");
    const viewAfter = observeView();
    if (!viewAfter.proven) return unknown(viewAfter.reason);
    if (viewAfter.key !== viewBefore.key) return unknown("incomplete: the procfs view changed during the scan");
    return evidence("ended", "no process member in the recorded pid namespace after a complete scan");
  } catch (error) {
    return unknown(`pid namespace observation unreadable: ${String(error)}`);
  }
}

/** The processes carrying one reservation's marker, or why the scan proves nothing (W1-T15114). */
export type ReservationMarkerScan = { complete: true; scanned: number; carriers: readonly string[] } | { complete: false; reason: string };

/**
 * W1-T15114: every process on this boot started at or after the owner, read from the initial pid namespace (the only
 * one that sees every namespace's members), checked for this reservation's marker. Complete only when the waiter is
 * in the initial namespace, /proc lists pid 1, and every such process's stat and environment was read.
 * A process may fork a marker-inheriting child after the listing, so a vanished entry or a newly listed PID
 * leaves the scan incomplete.
 * Carriers are the pids still holding the marker.
 */
export function scanReservationMarkers(held: TestSlotHolder, host: ReservedTreeProbeHost = {}): ReservationMarkerScan {
  const unknown = (reason: string): ReservationMarkerScan => ({ complete: false, reason });
  if ((host.platform ?? process.platform) !== "linux") return unknown("reservation marker scan requires linux");
  const view = verifyProcfsView(host);
  if (!view.complete) return unknown(view.reason);
  if (!/^proc:[0-9]+$/.test(held.processStart ?? "")) return unknown("recorded kernel process start missing or invalid");
  const ownerStart = BigInt(held.processStart!.slice(5));
  const read = host.read ?? ((path: string) => path.endsWith("/ns/pid") ? readlinkSync(path) : readFileSync(path, "utf8"));
  const markerPrefix = `${TEST_SLOT_RUN_ENV}=`;
  try {
    if (read("/proc/self/ns/pid") !== INITIAL_PID_NAMESPACE || nsPids(read("/proc/self/status"))?.length !== 1) {
      return unknown("waiter is not in the initial pid namespace");
    }
    const listPids = () => (host.list ?? (() => readdirSync("/proc")))().filter(name => /^[0-9]+$/.test(name));
    const pids = new Set(listPids());
    if (!pids.has("1")) return unknown("incomplete: /proc lists no pid 1");
    const deadline = performance.now() + 2_000;
    const carriers: string[] = [];
    let scanned = 0;
    for (const pid of pids) {
      if (performance.now() >= deadline) return unknown("incomplete: reservation marker scan exceeded its bound");
      let start: string | undefined;
      let environ: string;
      try {
        start = kernelStartOf(read(`/proc/${pid}/stat`));
        if (start === undefined) return unknown(`incomplete: /proc/${pid}/stat unparseable`);
        if (BigInt(start) < ownerStart) continue;
        environ = read(`/proc/${pid}/environ`);
        // A PID can exit and be reused after the first stat read. Do not combine the old
        // process's start with the replacement's environment and call that a complete scan.
        const afterStart = kernelStartOf(read(`/proc/${pid}/stat`));
        if (afterStart === undefined) return unknown(`incomplete: /proc/${pid}/stat unparseable after environment read`);
        if (afterStart !== start) return unknown(`incomplete: /proc/${pid} changed during marker scan`);
        // An exited, unreaped process has no memory left, so its environment reads empty whatever it carried, and a
        // child it forked after the listing may still hold the marker: an unreadable environment proves nothing.
        if (kernelStateOf(read(`/proc/${pid}/stat`)) === "Z" && environ === "") {
          return unknown(`incomplete: /proc/${pid} is a zombie whose environment cannot be read`);
        }
      } catch (error) {
        // A listed process may have forked a marker-inheriting child before it vanished; absence is not complete.
        if (goneProcess(error)) return unknown(`incomplete: /proc/${pid} vanished during marker scan`);
        return unknown(`incomplete: /proc/${pid} unreadable: ${String(error)}`);
      }
      scanned += 1;
      const marker = environ.split("\0").find(entry => entry.startsWith(markerPrefix));
      if (marker === undefined) continue;
      let claim: { nonce?: unknown; pid?: unknown; start?: unknown };
      try { claim = JSON.parse(marker.slice(markerPrefix.length)); }
      catch (error) { /* an unparseable marker may be this reservation's: incomplete */ return unknown(`incomplete: /proc/${pid} carries a malformed reservation marker (${String(error)})`); }
      if (claim?.nonce === held.ownerNonce && claim.pid === held.pid && claim.start === held.processStart) carriers.push(pid);
    }
    if (listPids().some(pid => !pids.has(pid))) return unknown("incomplete: process table grew during reservation marker scan");
    return { complete: true, scanned, carriers };
  } catch (error) {
    // The waiter's own namespace or the process table could not be read: the scan proves nothing.
    return unknown(`reservation marker scan unreadable: ${String(error)}`);
  }
}

/** How many listings {@link probeOwnerInLiveContainer} takes before a container that keeps forking is left unjudged. */
const LIVE_CONTAINER_SCAN_ROUNDS = 5;

/**
 * W1-T18329 — did the owner end while its container lived on? OBSERVED 2026-12-23: a site process died holding the only open
 * slot at 10:16Z. Its container kept running, so {@link probeRecordedPidNamespace} saw a live init and
 * {@link ownerContainerGone} a live container. Waiters elsewhere cannot probe that pid, and the site daemon was parked with
 * no waiter of its own, so eight waiters in three containers stood still.
 *
 * The host's initial namespace lists every process of every container on one kernel clock. "ended" needs a scan that read
 * every process of that container started at or after the owner, and found neither the owner (its start time and its pid in
 * its own namespace) nor a process that carries this reservation's marker. A reused pid has another start time. A process
 * that exits mid-scan can have left a child, so the table is listed again until it shows nothing new; a child keeps its
 * parent's cgroup. What this user may not read in that container leaves the answer unknown. Silence is never read here.
 */
export function probeOwnerInLiveContainer(held: TestSlotHolder, host: ReservedTreeProbeHost = {}): ReservedTreeEvidence {
  const evidence = (state: ReservedTreeEvidence["state"], reason: string): ReservedTreeEvidence => ({
    state, coverage: "owner-ended-in-live-container", reason, ...(state === "ended" ? { complete: true, reservation: testSlotReservationIdentity(held) } : {}),
  });
  const unknown = (reason: string) => evidence("unknown", reason);
  if ((host.platform ?? process.platform) !== "linux") return unknown("live container scan requires linux");
  const boot = "bootId" in host ? host.bootId : readBootId();
  if (!held.bootId || !boot || held.bootId !== boot) return unknown("boot identity unproven");
  if (!/^[0-9a-f]{12}$/.test(held.host)) return unknown(`recorded host ${JSON.stringify(held.host)} is not a docker short id`);
  if (!/^proc:[0-9]+$/.test(held.processStart ?? "") || !held.ownerNonce) return unknown("recorded owner identity missing or invalid");
  const ownerStart = BigInt(held.processStart!.slice(5));
  const read = host.read ?? ((path: string) => path.endsWith("/ns/pid") ? readlinkSync(path) : readFileSync(path, "utf8"));
  const list = () => (host.list ?? (() => readdirSync("/proc")))().filter(name => /^[0-9]+$/.test(name));
  try {
    if (read("/proc/self/ns/pid") !== INITIAL_PID_NAMESPACE || nsPids(read("/proc/self/status"))?.length !== 1) {
      return unknown("waiter is not in the initial pid namespace");
    }
    const deadline = performance.now() + 2_000;
    const judged = new Set<string>();
    let checked = 0;
    for (let round = 0; round < LIVE_CONTAINER_SCAN_ROUNDS; round += 1) {
      const pids = list();
      // A hidepid mount hides other users' processes, pid 1 among them: an absence there proves nothing.
      if (!pids.includes("1")) return unknown("incomplete: /proc lists no pid 1");
      let grew = false;
      for (const pid of pids) {
        if (performance.now() >= deadline) return unknown("incomplete: live container scan exceeded its bound");
        try {
          const stat = read(`/proc/${pid}/stat`), start = kernelStartOf(stat);
          if (start === undefined) return unknown(`incomplete: /proc/${pid}/stat unparseable`);
          const key = `${pid}@${start}`;
          if (judged.has(key)) continue;
          grew = true;
          // W1-T18337: a zombie runs nothing, be it the owner itself, and the kernel refuses its environment to every reader.
          // OBSERVED 2026-12-23: one unreaped esbuild kept this scan incomplete. Its children are listed by themselves.
          if (BigInt(start) >= ownerStart && !ranToItsEnd(stat) && !outsideRecordedNamespace(pid, held, read)) {
            const inner = nsPids(read(`/proc/${pid}/status`))?.at(-1);
            if (inner === undefined) return unknown(`incomplete: /proc/${pid}/status has no readable namespace pid`);
            if (BigInt(start) === ownerStart && inner === String(held.pid)) return evidence("live", `owner pid ${held.pid} still runs in container ${held.host}`);
            const environ = read(`/proc/${pid}/environ`);
            const after = read(`/proc/${pid}/stat`);
            if (kernelStartOf(after) !== start) return unknown(`incomplete: /proc/${pid} changed during the scan`);
            if (environ === "" && !ranToItsEnd(after)) return unknown(`incomplete: /proc/${pid} shows no environment`);
            if (environ.includes(held.ownerNonce)) return evidence("live", `pid ${pid} in container ${held.host} still carries this reservation`);
            checked += 1;
          }
          judged.add(key);
        } catch (error) {
          if (!goneProcess(error)) return unknown(`incomplete: /proc/${pid} unreadable: ${String(error)}`);
          // Gone now: a child it left shows in the next listing.
          grew = true;
        }
      }
      if (!grew) {
        return evidence("ended", `no process of container ${held.host} is owner pid ${held.pid} started at ${held.processStart}, and none of ` +
          `${checked} started since carries its reservation`);
      }
    }
    return unknown("incomplete: the container kept starting processes during the scan");
  } catch (error) {
    return unknown(`live container scan unreadable: ${String(error)}`);
  }
}

/** Every kernel start on this boot, or why the scan proves nothing (W1-T12822). */
export type ProcessStartScan = { complete: true; starts: ReadonlySet<string> } | { complete: false; reason: string };

export type RecordedOwnerScan = { complete: true; live: boolean } | { complete: false; reason: string };

/** Resolve a matching boot start tick to the recorded namespace-local PID before calling it a live owner. */
export function scanRecordedOwner(held: TestSlotHolder, host: ReservedTreeProbeHost = {}): RecordedOwnerScan {
  const unknown = (reason: string): RecordedOwnerScan => ({ complete: false, reason });
  if ((host.platform ?? process.platform) !== "linux") return unknown("recorded owner scan requires linux");
  const view = verifyProcfsView(host);
  if (!view.complete) return unknown(view.reason);
  if (!/^proc:[0-9]+$/.test(held.processStart ?? "") || !/^pid:\[[0-9]+\]$/.test(held.pidNs ?? "") ||
      !Number.isSafeInteger(held.pid) || held.pid < 1) return unknown("recorded owner identity missing or invalid");
  const read = host.read ?? ((path: string) => path.endsWith("/ns/pid") ? readlinkSync(path) : readFileSync(path, "utf8"));
  try {
    if (read("/proc/self/ns/pid") !== INITIAL_PID_NAMESPACE || nsPids(read("/proc/self/status"))?.length !== 1) {
      return unknown("waiter is not in the initial pid namespace");
    }
    const pids = (host.list ?? (() => readdirSync("/proc")))().filter(name => /^[0-9]+$/.test(name));
    if (!pids.includes("1")) return unknown("incomplete: /proc lists no pid 1");
    const deadline = performance.now() + 2_000;
    const ownerStart = held.processStart;
    for (const pid of pids) {
      if (performance.now() >= deadline) return unknown("incomplete: recorded owner scan exceeded its bound");
      let start: string | undefined;
      try { start = kernelStartOf(read(`/proc/${pid}/stat`)); }
      catch (error) {
        if (goneProcess(error)) continue;
        return unknown(`incomplete: /proc/${pid}/stat unreadable: ${String(error)}`);
      }
      if (start === undefined) return unknown(`incomplete: /proc/${pid}/stat unparseable`);
      if (`proc:${start}` !== ownerStart) continue;
      try {
        if (read(`/proc/${pid}/ns/pid`) !== held.pidNs) continue;
        const ids = nsPids(read(`/proc/${pid}/status`));
        if (ids === undefined) return unknown(`incomplete: /proc/${pid}/status has no readable namespace PID`);
        if (ids.at(-1) === String(held.pid)) return { complete: true, live: true };
      } catch (error) {
        if (goneProcess(error)) continue;
        return unknown(`incomplete: /proc/${pid} owner identity unreadable: ${String(error)}`);
      }
    }
    return { complete: true, live: false };
  } catch (error) {
    return unknown(`recorded owner scan unreadable: ${String(error)}`);
  }
}

/** Complete only from the initial pid namespace, bounded, and with every listed stat read or gone mid-scan. */
export function scanProcessStarts(host: ReservedTreeProbeHost = {}): ProcessStartScan {
  const unknown = (reason: string): ProcessStartScan => ({ complete: false, reason });
  if ((host.platform ?? process.platform) !== "linux") return unknown("process start scan requires linux");
  const view = verifyProcfsView(host);
  if (!view.complete) return unknown(view.reason);
  const read = host.read ?? ((path: string) => path.endsWith("/ns/pid") ? readlinkSync(path) : readFileSync(path, "utf8"));
  try {
    // W1-T15112: only the initial namespace sees every start on the boot; a sibling container's own /proc does not.
    if (read("/proc/self/ns/pid") !== INITIAL_PID_NAMESPACE) return unknown("waiter is not in the initial pid namespace");
    if (nsPids(read("/proc/self/status"))?.length !== 1) return unknown("waiter is not in the initial pid namespace");
    const pids = (host.list ?? (() => readdirSync("/proc")))().filter(name => /^[0-9]+$/.test(name));
    // A hidepid mount hides other users' processes, pid 1 among them: an absence there proves nothing.
    if (!pids.includes("1")) return unknown("incomplete: /proc lists no pid 1");
    const deadline = performance.now() + 2_000;
    const starts = new Set<string>();
    for (const pid of pids) {
      if (performance.now() >= deadline) return unknown("incomplete: process start scan exceeded its bound");
      let raw: string;
      try { raw = read(`/proc/${pid}/stat`); }
      catch (error) {
        if (goneProcess(error)) continue;
        return unknown(`incomplete: /proc/${pid}/stat unreadable: ${String(error)}`);
      }
      const start = kernelStartOf(raw);
      if (start === undefined) return unknown(`incomplete: /proc/${pid}/stat unparseable`);
      starts.add(`proc:${start}`);
    }
    return { complete: true, starts };
  } catch (error) {
    return unknown(`process start scan unreadable: ${String(error)}`);
  }
}

/** W1-T15480 — the pid namespace of every process this scanner's own /proc lists, or why the listing proves nothing. */
export type PidNamespaceListing = { complete: true; namespaces: ReadonlySet<string> } | { complete: false; reason: string };

/**
 * Complete only when /proc lists pid 1 and every listed process's namespace was read or the process is gone.
 * W1-T19350: a Codex worker's launcher hides its /proc links from its own user, and one was enough to prove nothing. Its
 * status stays readable: a single NSpid, in a listing that shows this scanner with a single one too, is this namespace.
 */
export function listPidNamespaces(host: ReservedTreeProbeHost = {}): PidNamespaceListing {
  const read = host.read ?? ((path: string) => path.endsWith("/ns/pid") ? readlinkSync(path) : readFileSync(path, "utf8"));
  const inThisNamespace = (pid: string): boolean => nsPids(read(`/proc/${pid}/status`))?.length === 1;
  try {
    const pids = (host.list ?? (() => readdirSync("/proc")))().filter(name => /^[0-9]+$/.test(name));
    // A hidepid mount hides other users' processes: an absence there proves nothing.
    if (!pids.includes("1")) return { complete: false, reason: "incomplete: /proc lists no pid 1" };
    const namespaces = new Set<string>();
    for (const pid of pids) {
      try { namespaces.add(read(`/proc/${pid}/ns/pid`)); }
      catch (error) {
        if (goneProcess(error)) continue;
        try {
          if (inThisNamespace("self") && inThisNamespace(pid)) { namespaces.add(read("/proc/self/ns/pid")); continue; }
        } catch (unread) {
          if (goneProcess(unread)) continue;
          // Neither its namespace nor its status was read: it may be in any namespace, so the listing proves nothing.
        }
        return { complete: false, reason: `incomplete: /proc/${pid}/ns/pid unreadable: ${String(error)}` };
      }
    }
    return { complete: true, namespaces };
  } catch (error) {
    return { complete: false, reason: `pid namespace listing unreadable: ${String(error)}` };
  }
}

const dedicatedScopePath = (path: unknown): path is string => typeof path === "string" &&
  /^\/(?:[^/\0\n]+\/)*[^/\0\n]+\.scope$/.test(path) && !path.split("/").some(part => part === "." || part === "..");
/** A systemd-logind login scope: sshd, the shell and the agent CLI are the owner's ancestors yet outlive it (W1-T10870). */
const loginSessionScopePath = (path: string): boolean => /\/user-[0-9]+\.slice\/session-[A-Za-z0-9]+\.scope$/.test(path);

/**
 * W1-T19776 — did the login session that held the owner end? The kernel removes a cgroup only when it holds no process, and
 * logind does not use a session number twice in one boot. The answer needs the host's own cgroup view: in a container's
 * view the path is missing while the session lives, and there /proc/1/cgroup does not name init.scope.
 */
function ownerLoginSessionEnded(held: TestSlotHolder, read: (path: string) => string, readCgroup: (path: string) => string): boolean {
  const scope = held.cgroupScope;
  if (held.workIdentity !== "reservation-marker-v1" || scope?.dedicated !== false || !dedicatedScopePath(scope.path) ||
      !loginSessionScopePath(scope.path)) return false;
  try {
    if (read("/proc/1/cgroup").trim() !== "0::/init.scope") return false;
    readCgroup("/sys/fs/cgroup/init.scope/cgroup.events");
  } catch {
    // Collapses "cannot read" into "no proof of the host's own view": the slot is kept, never freed.
    return false;
  }
  try { readCgroup(`/sys/fs/cgroup${scope.path}/cgroup.events`); return false; }
  catch (error) {
    // Only an absent scope ended; any other failure (EACCES, EIO) proves nothing and keeps the slot.
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** W1-T19776: groups that a user may not move a session's process into: the kernel's root group, init.scope, a system
 *  service, a container and another login session. A systemd-run job lands in another group, so it is not unrelated. */
const unrelatedToLoginSession = (cgroup: string): boolean =>
  /^0::\/(?:init\.scope|system\.slice\/(?:[^/\n]+\.service(?:\/[^\n]*)?|docker-[0-9a-f]{64}\.scope(?:\/[^\n]*)?))?$/.test(cgroup) ||
  (cgroup.startsWith("0::") && loginSessionScopePath(cgroup.slice(3)));

/** Keep the directory descriptor open while its identity and cgroup.events are observed. */
function withCgroupDirectory<T>(path: string, host: ReservedTreeProbeHost,
  use: (pinnedPath: string, identity: { dev: number; ino: number }) => T): T {
  if (host.withCgroupDirectory) return host.withCgroupDirectory(path, use);
  const fullPath = "/sys/fs/cgroup" + path;
  const fd = openSync(fullPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd), pinnedPath = "/proc/self/fd/" + fd;
    if (!st.isDirectory() || realpathSync(pinnedPath) !== fullPath || statfsSync(pinnedPath).type !== 0x63677270) {
      throw new Error("cgroup directory identity/backend unavailable");
    }
    return use(pinnedPath, { dev: st.dev, ino: st.ino });
  } finally { closeSync(fd); }
}

/**
 * Record our cgroup v2 membership. A scope is dedicated when every member is in our process group or is one of our
 * own ancestors: a builder's `systemd-run --scope timeout … job.sh` puts the wrapper `timeout`s (each takes a new
 * group) and the job script in the scope with the owner (W1-T10251). Any other member makes the scope shared.
 */
export function readTestSlotCgroup(host: ReservedTreeProbeHost = {}): TestSlotHolder["cgroupScope"] {
  if ((host.platform ?? process.platform) !== "linux") return undefined;
  const read = host.read ?? ((path: string) => readFileSync(path, "utf8"));
  const readCgroup = host.readCgroup ?? read;
  const statFields = (raw: string): string[] | undefined => raw.includes(") ") ? raw.slice(raw.lastIndexOf(") ") + 2).trim().split(/\s+/) : undefined;
  let path = "";
  try {
    path = /^0::([^\n]+)$/m.exec(read("/proc/self/cgroup"))?.[1] ?? "";
    if (!dedicatedScopePath(path)) return { path, dedicated: false, reason: "not a dedicated cgroup v2 scope" };
    if (loginSessionScopePath(path)) return { path, dedicated: false, reason: "a login session scope outlives the owner's work" };
    const self = statFields(read("/proc/self/stat"));
    const group = self?.[2];
    if (!/^[1-9][0-9]*$/.test(group ?? "")) throw new Error("owner process group unproven");
    const members = readCgroup(`/sys/fs/cgroup${path}/cgroup.procs`).trim().split(/\s+/);
    if (!members.includes(String(process.pid))) throw new Error("scope does not contain this owner");
    let ancestors: Set<string> | undefined;
    const ancestorsOfOwner = (): Set<string> => {
      const chain = new Set<string>();
      // The parent chain ends at pid 0; an unreadable link throws below, which records the scope as unproven.
      for (let parent = self?.[1]; parent !== undefined && /^[1-9][0-9]*$/.test(parent) && !chain.has(parent);) {
        chain.add(parent);
        parent = statFields(read(`/proc/${parent}/stat`))?.[1];
      }
      return chain;
    };
    for (const pid of members) {
      if (!/^[1-9][0-9]*$/.test(pid)) throw new Error("invalid scope member");
      const member = statFields(read(`/proc/${pid}/stat`));
      if (member?.[2] === group) continue;
      if (member !== undefined && (ancestors ??= ancestorsOfOwner()).has(pid)) continue;
      return { path, dedicated: false, reason: "scope contains another process group" };
    }
    const scope = { path, dedicated: true } as NonNullable<TestSlotHolder["cgroupScope"]>;
    // Existing membership fixtures model only /proc and cgroup.procs. Keep those as legacy records unless
    // they explicitly provide the descriptor seam; production writers always take the verified default.
    if ((host.read !== undefined || host.readCgroup !== undefined) && host.withCgroupDirectory === undefined) return scope;
    const cgroupNs = host.cgroupNamespace ?? readCgroupNamespace();
    if (!cgroupNs) return scope;
    return withCgroupDirectory(path, host, (_pinned, identity) => ({ ...scope, ...identity, cgroupNs }));
  } catch (error) {
    return { path, dedicated: false, reason: `scope dedication unproven: ${String(error)}` };
  }
}

/** Probe the exact cgroup v2 tree identity recorded by a dedicated owner. */
export function probeCgroupIdentity(held: TestSlotHolder, host: ReservedTreeProbeHost = {}): ReservedTreeEvidence {
  const unknown = (reason: string): ReservedTreeEvidence => ({ state: "unknown", coverage: "cgroup-identity", reason });
  const scope = held.cgroupScope;
  if ((host.platform ?? process.platform) !== "linux") return unknown("cgroup identity probe requires Linux cgroup v2");
  if (!scope || scope.dedicated !== true || !dedicatedScopePath(scope.path) || loginSessionScopePath(scope.path) ||
      !Number.isSafeInteger(scope.dev) || scope.dev! < 0 || !Number.isSafeInteger(scope.ino) || scope.ino! < 0 ||
      typeof scope.cgroupNs !== "string" || scope.cgroupNs.length === 0) return unknown("complete dedicated cgroup identity is absent");
  const uid = host.ownerUid ?? process.getuid?.();
  if (!sameHost(held.host, (host.hostname ?? hostname)()) || held.ownerUid === undefined || uid === undefined || held.ownerUid !== uid) {
    return unknown("host or owner uid differs");
  }
  const bootId = "bootId" in host ? host.bootId : readBootId();
  if (!held.bootId || !bootId || held.bootId !== bootId) return unknown("boot identity differs or is unreadable");
  const cgroupNs = host.cgroupNamespace ?? readCgroupNamespace();
  if (!cgroupNs || cgroupNs !== scope.cgroupNs) return unknown("cgroup namespace differs or is unreadable");
  const reservation = testSlotReservationIdentity(held);
  if (reservation === undefined) return unknown("reservation identity is incomplete");
  try {
    return withCgroupDirectory(scope.path, host, (pinnedPath, identity) => {
      if (identity.dev !== scope.dev || identity.ino !== scope.ino) return unknown("cgroup directory dev/ino changed");
      const read = host.readCgroup ?? host.read ?? ((path: string) => readFileSync(path, "utf8"));
      const events = read(pinnedPath + "/cgroup.events");
      const populations = [...events.matchAll(/^populated ([01])$/gm)];
      if (populations.length !== 1) return unknown("cgroup.events population is unreadable or unparsable");
      if (populations[0]![1] === "1") return { state: "live", coverage: "cgroup-identity", reason: "pinned cgroup still reports populated 1" };
      return { state: "ended", complete: true, coverage: "cgroup-identity", reason: "pinned cgroup reports populated 0", reservation };
    });
  } catch (error) {
    return { state: "unknown", coverage: "cgroup-identity", reason: "pinned cgroup identity unavailable: " + String(error) };
  }
}

function probeCgroupScope(held: TestSlotHolder, ownerStart: number, read: (path: string) => string,
  readCgroup: (path: string) => string, pinnedHost?: ReservedTreeProbeHost): ReservedTreeEvidence | undefined {
  if (held.cgroupScope?.dedicated !== true || !dedicatedScopePath(held.cgroupScope.path) ||
      loginSessionScopePath(held.cgroupScope.path)) return undefined;
  const unknown = (reason: string): ReservedTreeEvidence => ({ state: "unknown", coverage: "cgroup-scope", reason });
  try {
    const raw = read(`/proc/${held.pid}/stat`);
    const start = raw.slice(raw.lastIndexOf(") ") + 2).trim().split(/\s+/)[19];
    if (!raw.includes(") ") || !/^[1-9][0-9]*$/.test(start ?? "")) return unknown("owner process start unreadable");
    if (Number(start) === ownerStart) return { state: "live", coverage: "cgroup-scope", reason: "recorded owner is alive" };
    if (pinnedHost) return { state: "live", coverage: "cgroup-scope", reason: "recorded PID is still in use" };
  } catch (error) {
    if (!goneProcess(error)) {
      const reason = `owner death unproven: ${String(error)}`;
      return unknown(reason);
    }
  }
  if (pinnedHost) {
    const scope = held.cgroupScope;
    try {
      return withCgroupDirectory(scope.path, pinnedHost, (pinnedPath, identity) => {
        if (identity.dev !== scope.dev || identity.ino !== scope.ino) return unknown("cgroup directory dev/ino changed");
        const entries = [...readCgroup(pinnedPath + "/cgroup.events").matchAll(/^populated ([01])$/gm)];
        if (entries.length !== 1) return unknown("pinned scope population is unparsable");
        if (entries[0]![1] === "1") {
          return { state: "live", coverage: "cgroup-identity", reason: "pinned cgroup reports populated 1" };
        }
        return { state: "ended", complete: true, coverage: "cgroup-identity", reason: "pinned cgroup reports populated 0",
          reservation: testSlotReservationIdentity(held) };
      });
    } catch (error) {
      const reason = `pinned scope quiescence unproven: ${String(error)}`;
      return unknown(reason);
    }
  }
  const scope = `/sys/fs/cgroup${held.cgroupScope.path}`;
  let reason: string;
  try {
    const procs = readCgroup(`${scope}/cgroup.procs`).trim();
    if (procs !== "") return { state: "live", coverage: "cgroup-scope", reason: "dedicated scope still holds processes" };
    // populated covers descendant cgroups too; an empty parent's procs alone is insufficient.
    const populated = /^populated ([01])$/m.exec(readCgroup(`${scope}/cgroup.events`))?.[1];
    if (populated === "1") return { state: "live", coverage: "cgroup-scope", reason: "dedicated scope still holds descendant work" };
    if (populated !== "0") return unknown("dedicated scope population unreadable");
    reason = "owner gone and dedicated scope is empty";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const reason = `scope quiescence unproven: ${String(error)}`;
      return unknown(reason);
    }
    reason = "owner gone and dedicated scope is absent";
  }
  return { state: "ended", complete: true, coverage: "cgroup-scope", reason, reservation: testSlotReservationIdentity(held) };
}

/**
 * Exact-tree evidence for one reservation (W1-T9928). The tree is the recorded owner (pid + kernel start)
 * plus every process carrying this reservation's parent claim, which reparented and detached descendants
 * inherit. Seeing a marker proves live work; its absence cannot prove complete coverage: exec can
 * replace an environment, and a process can fork during a scan. Without an independent complete run
 * monitor this probe returns `unknown` when it sees no live work. A recorded dedicated cgroup scope
 * supplies complete coverage once the owner is gone and the scope is absent or unpopulated. A complete scan
 * that sees no live work and no unreadable process says so in `quiescentScan` (W1-T14253): still `unknown`. Once the owner's
 * login session ended, an unreadable process that cannot come from it does not make the scan incomplete (W1-T19776).
 */
export function probeReservedTree(held: TestSlotHolder, host: ReservedTreeProbeHost = {}): ReservedTreeEvidence {
  const platform = host.platform ?? process.platform;
  const unknown = (reason: string, coverage = "none"): ReservedTreeEvidence => ({ state: "unknown", coverage, reason });
  if (platform !== "linux") return unknown(`no exact-tree probe on ${platform}`);
  if (!testSlotReservationIdentity(held) || !/^proc:[0-9]+$/.test(held.processStart ?? "")) return unknown("owner identity unknown: no complete reservation identity or kernel process start");
  if (!sameHost(held.host, (host.hostname ?? hostname)()) || held.ownerUid !== process.getuid?.()) return unknown("host or owner uid differs");
  const bootId = "bootId" in host ? host.bootId : readBootId();
  const pidNs = "pidNs" in host ? host.pidNs : readPidNamespace();
  if (held.bootId === undefined || held.bootId !== bootId) return unknown("boot identity unproven");
  if (held.pidNs === undefined || held.pidNs !== pidNs) return unknown("pid namespace differs or is unrecorded");
  const ownerStart = Number(held.processStart!.slice("proc:".length));
  if (!Number.isSafeInteger(ownerStart) || ownerStart < 1) return unknown("invalid kernel process start");
  const read = host.read ?? ((path: string) => readFileSync(path, "utf8"));
  const recordedScope = held.cgroupScope;
  const recordedCgroupNs = recordedScope?.dedicated === true && held.heartbeatIntervalMs === undefined &&
    held.workIdentity === "reservation-marker-v1" ? recordedScope.cgroupNs : undefined;
  const cgroupNs = recordedCgroupNs ? ("cgroupNamespace" in host ? host.cgroupNamespace : readCgroupNamespace()) : undefined;
  // A waiter-relative missing path cannot end a scope from another namespace.
  const pinnedHost = recordedCgroupNs && cgroupNs !== recordedCgroupNs ? host : undefined;
  const scopeEvidence = probeCgroupScope(held, ownerStart, read, host.readCgroup ?? read, pinnedHost);
  if (scopeEvidence && scopeEvidence.state !== "unknown") return scopeEvidence;
  let pids: string[];
  try { pids = (host.list ?? (() => readdirSync("/proc")))().filter(name => /^[0-9]+$/.test(name)); }
  catch (error) { return unknown(`process table unreadable: ${String(error)}`); }
  const markerPrefix = `${TEST_SLOT_RUN_ENV}=`;
  const unreadable: string[] = [];
  const endedSession = ownerLoginSessionEnded(held, read, host.readCgroup ?? read) ? { unrelated: 0 } : undefined;
  const deadline = performance.now() + 2_000;
  let scanned = 0;
  for (const pid of pids) {
    if (performance.now() >= deadline) return unknown("incomplete: process-tree observation exceeded its bound", "proc-environ (incomplete)");
    let start: number;
    try {
      const raw = read(`/proc/${pid}/stat`);
      start = Number(raw.slice(raw.lastIndexOf(") ") + 2).trim().split(/\s+/)[19]);
      if (!raw.includes(") ") || !Number.isSafeInteger(start)) throw new Error("unparseable stat");
    } catch (error) {
      if (!goneProcess(error)) {
        const reason = `${pid}: process identity unreadable (${String(error)})`;
        unreadable.push(reason);
      }
      continue;
    }
    if (Number(pid) === held.pid && start === ownerStart) return { state: "live", coverage: "proc-environ", reason: `owner pid ${pid} is alive with its recorded start` };
    if (start < ownerStart) continue;
    let environ: string;
    try { environ = read(`/proc/${pid}/environ`); }
    catch (error) {
      if (!goneProcess(error)) {
        const reason = `${pid}: environment unreadable (${String(error)})`;
        if (endedSession !== undefined) {
          try {
            if (unrelatedToLoginSession(read(`/proc/${pid}/cgroup`).trim())) { endedSession.unrelated += 1; continue; }
          } catch (cgroupError) {
            // No proof that it is unrelated: the process stays unreadable, which keeps the slot.
            unreadable.push(`${reason}; cgroup unreadable (${String(cgroupError)})`);
            continue;
          }
        }
        unreadable.push(reason);
      }
      continue;
    }
    const marker = environ.split("\0").find(entry => entry.startsWith(markerPrefix));
    if (marker !== undefined) {
      try {
        const claim = JSON.parse(marker.slice(markerPrefix.length));
        if (claim?.nonce === held.ownerNonce && claim.pid === held.pid && claim.start === held.processStart) {
          return { state: "live", coverage: "proc-environ", reason: `covered descendant pid ${pid} still carries the reservation marker` };
        }
      } catch (error) {
        const reason = `${pid}: malformed reservation marker (${String(error)})`;
        unreadable.push(reason);
      }
    }
    scanned += 1;
  }
  if (unreadable.length > 0) return unknown(`incomplete: ${unreadable.length} process(es) started since the owner could not be read (pid ${unreadable.slice(0, 5).join(",")})`, "proc-environ (incomplete)");
  return { ...unknown(`none of ${scanned} process(es) carries the marker; marker absence does not prove complete process-tree quiescence`, "proc-environ (incomplete)"),
    quiescentScan: { scanned, ...(endedSession === undefined ? {} : { endedSession }) } };
}

/** What a beating process needs to rewrite exactly one reservation; the lease's own identity, never a new one. */
export interface TestSlotHeartbeatHandle {
  path: string;
  ownerNonce: string;
  pid: number;
  processStart: string;
  host: string;
  intervalMs: number;
  bootId?: string;
  pidNs?: string;
  ownerUid?: number;
  /** Every covered step descendant inherits this, so {@link probeReservedTree} can see it after its parent dies. */
  coverageEnvironment: Record<string, string>;
}

/**
 * One beat under the slot's mutation guard: rewrites heartbeatAt (and states the cadence, or withdraws it)
 * in place, only while the record still names this exact owner. A busy guard defers; drift is `lost`.
 */
export function beatTestSlot(handle: TestSlotHeartbeatHandle, opts: { withdraw?: boolean; clock?: Clock } = {}): "beat" | "withdrawn" | "deferred" | "lost" {
  if (!Number.isSafeInteger(handle.intervalMs) || handle.intervalMs < 1) throw new Error("heartbeat cadence must be a positive safe integer");
  const mutation = acquireSlotMutation(handle.path);
  if (mutation.state !== "acquired") return "deferred";
  try {
    let fd: number;
    try { fd = openSync(handle.path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "lost";
      throw error;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || (st.mode & 0o077) === 0 || st.size < 1 || st.size > 1024 * 1024) return "lost";
      const bytes = Buffer.alloc(st.size);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return "lost";
      const held = parseTestSlotHolder(bytes.toString("utf8"));
      if (!held || held.ownerNonce !== handle.ownerNonce || held.pid !== handle.pid || held.processStart !== handle.processStart ||
          held.bootId !== handle.bootId || held.pidNs !== handle.pidNs || held.ownerUid !== handle.ownerUid ||
          st.uid !== process.getuid?.() || held.ownerUid !== st.uid ||
          !sameHost(held.host, handle.host) || held.releaseRequestedAt !== undefined || held.ownershipProtocol !== undefined) return "lost";
      const when = (opts.clock ?? systemClock).date();
      const next: TestSlotHolder = { ...held, heartbeatAt: when.toISOString(), workIdentity: "reservation-marker-v1" };
      delete next.heartbeatIntervalMs;
      delete next.withdrawnHeartbeatIntervalMs;
      if (opts.withdraw) next.withdrawnHeartbeatIntervalMs = handle.intervalMs;
      else next.heartbeatIntervalMs = handle.intervalMs;
      const body = Buffer.from(JSON.stringify(next));
      let offset = 0;
      while (offset < body.length) {
        const written = writeSync(fd, body, offset, body.length - offset, offset);
        if (written < 1) throw new Error("test slot heartbeat write made no progress");
        offset += written;
      }
      ftruncateSync(fd, body.length);
      futimesSync(fd, when, when);
      return opts.withdraw ? "withdrawn" : "beat";
    } finally { closeSync(fd); }
  } finally { mutation.release(); }
}

/**
 * Beat a reservation on an unref'd interval of THIS process's live event loop (W1-T9928). `stop(true)`
 * withdraws the cadence once the step ends; the permanent work identity still requires exact-tree
 * evidence before reclaiming. A failed or deferred beat is a diagnostic, never a release.
 */
export function startTestSlotHeartbeat(handle: TestSlotHeartbeatHandle,
  log: (row: Record<string, unknown>) => void = row => void process.stderr.write(`${JSON.stringify(row)}\n`)): { stop(coveredWorkEnded: boolean): void } {
  // Publish the protected identity before any child can start. A deferred or lost first beat is NOT admission.
  const initial = beatTestSlot(handle);
  if (initial !== "beat") throw new Error(`cannot start covered work: initial heartbeat ${initial}`);
  let stopped = false;
  const tick = (): void => {
    if (stopped) return;
    try {
      if (beatTestSlot(handle) !== "lost") return;
      stopped = true;
      clearInterval(timer);
      log({ step: "test_slot.heartbeat_lost", path: handle.path, reason: "reservation no longer names this owner; beating stopped" });
    } catch (error) {
      log({ step: "test_slot.heartbeat_failed", path: handle.path, error: String(error) });
    }
  };
  const timer = setInterval(tick, handle.intervalMs);
  timer.unref?.();
  return {
    stop(coveredWorkEnded: boolean): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (!coveredWorkEnded) {
        log({ step: "test_slot.heartbeat_stopped", path: handle.path, reason: "covered work may outlive the step; cadence kept for exact-tree judgment" });
        return;
      }
      try { beatTestSlot(handle, { withdraw: true }); }
      catch (error) { log({ step: "test_slot.heartbeat_withdraw_failed", path: handle.path, error: String(error) }); }
    },
  };
}

/** Kernel-derived start identity and parent, including on hosts without /proc. */
export function testSlotProcessFacts(pid: number,
  read = (path: string) => readFileSync(path, "utf8"),
  ps = (id: number) => execFileSync("ps", ["-p", String(id), "-o", "ppid=", "-o", "lstart="],
    { encoding: "utf8", timeout: 1_000, maxBuffer: 4_096 }),
): { start: string; parent: number } | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    const raw = read(`/proc/${pid}/stat`);
    const fields = raw.slice(raw.lastIndexOf(") ") + 2).trim().split(/\s+/);
    if (raw.includes(") ") && /^[0-9]+$/.test(fields[19] ?? "") && /^[0-9]+$/.test(fields[1] ?? "")) {
      return { start: `proc:${fields[19]}`, parent: Number(fields[1]) };
    }
  } catch { /* A non-/proc host uses its actual kernel ps result below. */ }
  try {
    const match = ps(pid).trim().match(/^([0-9]+)\s+(\S.*)$/);
    if (match) return { start: `ps:${match[2]}`, parent: Number(match[1]) };
  } catch { /* Unknown identity never permits borrowing a parent's slot. */ }
  return undefined;
}

/** Bounded ancestry measurement; production borrowing always uses the actual defaults. */
export function testSlotHasAncestor(pid: number, childPid = process.pid, factsFor = testSlotProcessFacts): boolean {
  let child = childPid;
  const seen = new Set<number>();
  for (let depth = 0; depth < 64 && child > 1 && !seen.has(child); depth += 1) {
    seen.add(child);
    const facts = factsFor(child);
    if (!facts) return false;
    if (facts.parent === pid) return true;
    child = facts.parent;
  }
  return false;
}

function inheritedTestSlot(dir: string, requirePrivate = false): { lease?: TestSlotLease; rejected?: string } {
  const raw = process.env[TEST_SLOT_PARENT_ENV];
  if (!raw) return {};
  // A `node --test` file (NODE_TEST_CONTEXT) inherits only a claim on its OWN `RMD_TEST_SLOT_DIR` that passes every
  // check in parentTestSlotClaim (W1-T10762); any other claim stays silent there, exactly as before, so a fixture never
  // adopts a real author's lease (#10197).
  const ownDir = process.env.NODE_TEST_CONTEXT ? process.env[TEST_SLOT_DIR_ENV] ?? "" : undefined;
  const inherited = parentTestSlotClaim(raw, dir, requirePrivate, ownDir);
  return ownDir === undefined || inherited.lease ? inherited : {};
}

/** A parent claim's live-ancestor checks; a defined `ownDir` (a test file's) must also be `dir` itself. */
function parentTestSlotClaim(raw: string, dir: string, requirePrivate: boolean, ownDir: string | undefined): { lease?: TestSlotLease; rejected?: string } {
  try {
    if (ownDir !== undefined && (!ownDir || realpathSync(ownDir) !== realpathSync(dir))) return { rejected: "not-own-slot-directory" };
    const claim = JSON.parse(raw);
    if (!claim || typeof claim.path !== "string" || typeof claim.nonce !== "string" ||
        !Number.isSafeInteger(claim.pid) || typeof claim.start !== "string" || !Number.isSafeInteger(claim.concurrency) ||
        !/^slot-[1-9][0-9]*\.json$/.test(claim.path.split("/").at(-1) ?? "")) return { rejected: "malformed-claim" };
    if (realpathSync(join(claim.path, "..")) !== realpathSync(dir)) return { rejected: "different-slot-directory" };
    const held = parseTestSlotHolder(readFileSync(claim.path, "utf8"));
    if (!held || held.releaseRequestedAt !== undefined || held.pid !== claim.pid || held.ownerNonce !== claim.nonce ||
        held.processStart !== claim.start || !sameHost(held.host, hostname()) ||
        held.concurrency !== claim.concurrency || !Number.isSafeInteger(held.concurrency) || held.concurrency! < 1) return { rejected: "different-holder" };
    if (requirePrivate && held.ownershipProtocol !== "private-capacity-v1") return { rejected: "private-protocol-required" };
    if (testSlotProcessFacts(held.pid)?.start !== held.processStart) return { rejected: "dead-or-reused-owner" };
    if (!testSlotHasAncestor(held.pid)) return { rejected: "owner-is-not-an-ancestor" };
    const verifyParent = () => {
      const current = parseTestSlotHolder(readFileSync(claim.path, "utf8"));
      if (!current || (requirePrivate && current.ownershipProtocol !== "private-capacity-v1") || current.releaseRequestedAt !== undefined || current.pid !== held.pid || current.ownerNonce !== held.ownerNonce ||
          current.processStart !== held.processStart || testSlotProcessFacts(held.pid)?.start !== held.processStart) {
        throw new Error("inherited parent test slot lost its live owner; nested completion refused");
      }
    };
    return { lease: { outcome: "acquired", concurrency: held.concurrency!, waitedMs: 0,
      note: `inherited live parent test slot (${claim.path}); --test-concurrency=${held.concurrency}`,
      childEnvironment: { [TEST_SLOT_PARENT_ENV]: raw, [TEST_SLOT_DIR_ENV]: dir,
        NODE_COMPILE_CACHE: join(dir, "node-compile-cache") },
      refresh: verifyParent, release: verifyParent } };
  } catch (error) {
    const reason = `unreadable-parent-claim: ${String((error as Error)?.message ?? error)}`;
    return { rejected: reason };
  }
}

/** A namespace link is unavailable off Linux; callers treat absence as unproven, never as a release signal. */
function readNamespace(path: string): string | undefined {
  try { return readlinkSync(path); }
  catch {
    // Namespace absence is unproven; callers must never treat it as evidence that the owner ended.
    return undefined;
  }
}

/** This process's pid namespace, or undefined off Linux. A sandboxed worker (Codex's bwrap) gets its own. */
export function readPidNamespace(path = "/proc/self/ns/pid"): string | undefined {
  return readNamespace(path);
}

/** This process's cgroup namespace, or undefined where the kernel does not expose it. */
export function readCgroupNamespace(path = "/proc/self/ns/cgroup"): string | undefined {
  return readNamespace(path);
}

export function readBootId(path: string = BOOT_ID_PATH): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    // No /proc (macOS): the boot rung is skipped and the lease rung alone ages a foreign holder.
    return undefined;
  }
}

/** A stored holder record, or null when it names no holder; a malformed `cgroupScope` is dropped, never trusted. */
export function parseTestSlotHolder(raw: string): TestSlotHolder | null {
  try {
    const h = JSON.parse(raw);
    if (typeof h !== "object" || h === null) return null;
    if (!Number.isSafeInteger(h.pid) || typeof h.host !== "string" || typeof h.startedAt !== "string" ||
        typeof h.heartbeatAt !== "string" || !Number.isFinite(Date.parse(h.heartbeatAt))) return null;
    const scope = h.cgroupScope;
    if (scope !== undefined && (typeof scope !== "object" || scope === null || typeof scope.path !== "string" || typeof scope.dedicated !== "boolean")) {
      delete h.cgroupScope; // Unproven scope evidence is no evidence: the holder stays live-by-default.
    } else if (scope !== undefined && (scope.dev !== undefined || scope.ino !== undefined || scope.cgroupNs !== undefined) &&
      (!Number.isSafeInteger(scope.dev) || scope.dev < 0 || !Number.isSafeInteger(scope.ino) || scope.ino < 0 ||
        typeof scope.cgroupNs !== "string" || scope.cgroupNs.length === 0)) {
      delete scope.dev; delete scope.ino; delete scope.cgroupNs; // Partial identity remains legacy scope metadata only.
    }
    return h as TestSlotHolder;
  } catch {
    // An unparseable record names no holder at all; reclaimStaleLock treats null as reclaimable.
    return null;
  }
}

function readTestSlotHolder(path: string, expected?: { dev: number; ino: number }): TestSlotHolder | null {
  const text = readTestSlotRecordText(path, expected);
  return text === null ? null : parseTestSlotHolder(text);
}

/** Recheck after the audit callback too: telemetry cannot give a replacement or late beat deletion authority. */
function unlinkObservedTestSlot(path: string, expected: Stats, held: TestSlotHolder): void {
  const current = lstatSync(path);
  if (!current.isFile() || (current.mode & 0o077) === 0 || current.uid !== expected.uid ||
      current.dev !== expected.dev || current.ino !== expected.ino ||
      JSON.stringify(readTestSlotHolder(path, expected)) !== JSON.stringify(held)) {
    throw new Error("reservation identity or heartbeat changed before release; re-observe");
  }
  unlinkSync(path);
}

/** Harden EVERY reopen in the shared identity/bytes reclaimer, not just a prior inspection.
 * A private replacement never inherits the old inode's deletion authority, even with identical JSON.
 */
function reclaimPrivateTestSlot(path: string, expected: { dev: number; ino: number; uid: number },
  isStale: (holder: TestSlotHolder) => boolean, onReclaim: () => void, unpublishedCreation = false) {
  const same = (st: Stats): boolean => st.isFile() && st.dev === expected.dev &&
    st.ino === expected.ino && st.uid === expected.uid && st.uid === process.getuid?.() && (st.mode & 0o077) === 0;
  const boundedRead = (fd: number): string => {
    const before = fstatSync(fd);
    if (!same(before) || (before.size < 1 && !unpublishedCreation) || before.size > 1024 * 1024) throw new Error("private reservation identity or bound changed");
    const bytes = Buffer.alloc(before.size); let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n < 1) throw new Error("private reservation truncated during recovery");
      offset += n;
    }
    const after = fstatSync(fd);
    if (!same(after) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("private reservation changed during recovery");
    return bytes.toString("utf8");
  };
  const safeOpen = (name: Parameters<typeof openSync>[0]): number => {
    if (!Number.isInteger(constants.O_NOFOLLOW) || !Number.isInteger(constants.O_NONBLOCK)) throw new Error("safe private recovery flags unavailable");
    const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { if (!same(fstatSync(fd))) throw new Error("private reservation inode replaced before recovery"); }
    catch (error) { closeSync(fd); throw error; }
    return fd;
  };
  let authorizedBytes: string | undefined;
  return reclaimStaleLock(path, {
    // Null is reclaimable in the shared helper: wrap it so private UNKNOWN is never free.
    parseHolder: raw => ({ holder: parseTestSlotHolder(raw), raw }),
    isStale: current => {
      const allowed = current.holder !== null ? isStale(current.holder) : unpublishedCreation;
      if (allowed) authorizedBytes = current.raw;
      return allowed;
    },
    onReclaim, onLostReclaim: () => {},
  }, {
    openSync: safeOpen,
    // The shared reclaimer calls this seam only as readFileSync(fd, "utf8"); it never requests a Buffer.
    readFileSync: boundedRead as unknown as typeof readFileSync, closeSync, fstatSync, statSync: lstatSync,
    unlinkSync: name => {
      // The generic audit callback ran BEFORE this final check. The mutation guard
      // serializes cooperating writers; POSIX still supplies no arbitrary-actor inode CAS.
      const fd = safeOpen(name);
      try { if (boundedRead(fd) !== authorizedBytes) throw new Error("private reservation bytes replaced before unlink"); }
      finally { closeSync(fd); }
      if (!same(lstatSync(name))) throw new Error("private reservation replaced before unlink");
      unlinkSync(name);
    },
  });
}

/** The exact reservation an owner lane asks to release: the identity it observed, never a pattern. */
export interface OwnerReleaseRequest {
  ownerNonce: string;
  pid: number;
  processStart: string;
}

export type OwnerReleaseResult =
  | { outcome: "released"; evidence: ReservedTreeEvidence }
  | { outcome: "refused" | "deferred" | "held"; reason: string };

/**
 * An identity-checked, owner-assisted release of one legacy reservation after its covered work ended
 * (W1-T9928). Refused while the owner process or any covered descendant is observed live, when the record
 * lacks or differs from the requested identity (PID reuse, a replaced reservation), and for private-capacity-v1
 * records. A record that changes during release is held for re-observation. Nothing is signalled.
 */
export function releaseTestSlotForOwner(path: string, request: OwnerReleaseRequest, opts: {
  treeProbe?: (held: TestSlotHolder) => ReservedTreeEvidence;
  isPidAlive?: (pid: number) => boolean;
  hostname?: () => string;
  bootId?: () => string | undefined;
  pidNamespace?: () => string | undefined;
  log?: (line: string) => void;
  /** W1-T14253: when this observation is, for the `proc-scan-quiescent` spacing. */
  clock?: Clock;
} = {}): OwnerReleaseResult {
  const log = opts.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const mutation = acquireSlotMutation(path);
  if (mutation.state !== "acquired") return { outcome: "deferred", reason: "slot mutation pending; re-observe" };
  try {
    const st = lstatSync(path);
    if (!st.isFile() || (st.mode & 0o077) === 0) return { outcome: "refused", reason: "private or non-file reservation: owner-lane release required" };
    const held = readTestSlotHolder(path, st);
    if (!held || !testSlotReservationIdentity(held)) return { outcome: "refused", reason: "owner identity unknown" };
    if (held.ownerUid !== st.uid || held.ownerUid !== process.getuid?.() ||
        !sameHost(held.host, (opts.hostname ?? hostname)()) || held.bootId !== (opts.bootId ?? readBootId)() ||
        held.pidNs !== (opts.pidNamespace ?? readPidNamespace)() || held.ownershipProtocol !== undefined) {
      return { outcome: "refused", reason: "reservation host, boot, namespace or owner identity is unproven" };
    }
    if (held.ownerNonce !== request.ownerNonce || held.pid !== request.pid || held.processStart !== request.processStart) {
      return { outcome: "refused", reason: "reservation identity differs from the request: PID reuse or a replaced reservation" };
    }
    const facts = testSlotProcessFacts(held.pid);
    if (facts?.start === held.processStart || (facts === undefined && (opts.isPidAlive ?? defaultIsPidAlive)(held.pid))) {
      return { outcome: "refused", reason: `owner pid ${held.pid} is alive` };
    }
    const evidence = quiescentScanEvidence(path, held, observeReservedTree(held, opts.treeProbe ?? probeReservedTree), opts.clock ?? systemClock, opts.isPidAlive ?? defaultIsPidAlive);
    // W1-T14253: a kept first quiescent scan is not a refusal; the same request one recorded heartbeat later releases.
    if (evidence.firstScanAt !== undefined) return { outcome: "deferred", reason: evidence.reason };
    if (!verifiedTerminalEvidence(held, evidence)) return { outcome: "refused", reason: `covered work is not proven ended: ${evidence.reason}` };
    const result = reclaimStaleLock(path, {
      parseHolder: raw => ({ holder: parseTestSlotHolder(raw) }),
      isStale: current => current.holder !== null && JSON.stringify(current.holder) === JSON.stringify(held),
      onReclaim: () => log(JSON.stringify({ step: "test_slot.owner_release", path, pid: held.pid, label: held.label,
        ownerNonce: held.ownerNonce, processStart: held.processStart, bootId: held.bootId, pidNs: held.pidNs,
        reservation: testSlotReservationIdentity(held),
        evidence: evidence.state, coverage: evidence.coverage, reason: evidence.reason, scans: evidence.scans, spacing_ms: evidence.spacingMs })),
      onLostReclaim: () => {},
    }, {
      openSync, readFileSync, closeSync, fstatSync, statSync: lstatSync,
      unlinkSync: () => unlinkObservedTestSlot(path, st, held),
    });
    if (result.outcome === "reclaimed") {
      clearQuiescentScan(quiescentScanPath(path));
      return { outcome: "released", evidence };
    }
    return { outcome: "held", reason: "reservation changed during release; re-observe" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { outcome: "refused", reason: "no reservation at this path" };
    return { outcome: "held", reason: `release could not verify the reservation: ${String(error)}` };
  } finally { mutation.release(); }
}

/** Every container this host's docker daemon knows, running or stopped, or why that list is incomplete. */
export type ContainerCensus = { complete: true; ids: string[]; hostnames: string[] } | { complete: false; reason: string };

/**
 * The default census: `docker ps -aq --no-trunc`, then each container's configured hostname. W1-T16277: a container
 * that exits and is removed between the listing and `docker inspect` is reported by inspect as "no such object"; that
 * id is gone, not unknown, so it is dropped. The listing is then read once more on every path: the census is complete
 * only when every id in the second listing was inspected. Any other failure, or an id first seen in the second listing, is incomplete.
 */
export function dockerContainerCensus(run: (args: string[]) => string = args =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] })): ContainerCensus {
  const list = (): string[] | undefined => {
    const ids = run(["ps", "-aq", "--no-trunc"]).split("\n").map(line => line.trim()).filter(Boolean);
    return ids.every(id => /^[0-9a-f]{64}$/.test(id)) ? ids : undefined;
  };
  const lines = (text: string): string[] => text.split("\n").map(line => line.trim()).filter(Boolean);
  try {
    const listed = list();
    if (listed === undefined) return { complete: false, reason: "docker ps printed a line that is not a full container id" };
    let ids = listed;
    let hostnames: string[];
    try {
      hostnames = ids.length === 0 ? [] : lines(run(["inspect", "--format", "{{.Config.Hostname}}", ...ids]));
    } catch (error) {
      const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown };
      const errText = typeof stderr === "string" ? stderr : "";
      const gone = new Set([...errText.matchAll(/no such object: ([0-9a-f]{64})\b/gi)].map(m => m[1]!.toLowerCase()));
      const otherErrors = lines(errText).filter(line => !/no such object: [0-9a-f]{64}\b/i.test(line));
      if (gone.size === 0 || otherErrors.length > 0 || typeof stdout !== "string") throw error;
      ids = ids.filter(id => !gone.has(id));
      hostnames = lines(stdout);
    }
    if (hostnames.length !== ids.length) return { complete: false, reason: `docker inspect named ${hostnames.length} hostname(s) for ${ids.length} container(s)` };
    // W1-T16277: always re-read, so a container created during the inspect cannot hide behind a complete census.
    const relisted = list();
    if (relisted === undefined) return { complete: false, reason: "docker ps printed a line that is not a full container id" };
    const inspected = new Set(ids);
    const unseen = relisted.filter(id => !inspected.has(id));
    if (unseen.length > 0) return { complete: false, reason: `docker ps listed ${unseen.length} container(s) that were not inspected` };
    return { complete: true, ids, hostnames };
  } catch (error) { return { complete: false, reason: `docker census failed: ${String(error)}` }; }
}

/**
 * W1-T15858: a record's owner container is gone when its recorded host is a docker short id (the default hostname)
 * that no container on this host, running or stopped, carries as its id prefix or its hostname. A container's pid
 * namespace cannot outlive the container, so on the same boot this ends the namespace without reading /proc.
 */
export function ownerContainerGone(held: TestSlotHolder, census: ContainerCensus): ReservedTreeEvidence {
  const evidence = (state: ReservedTreeEvidence["state"], reason: string): ReservedTreeEvidence => ({
    state, coverage: "owner-container-gone", reason,
    ...(state === "ended" ? { complete: true, reservation: testSlotReservationIdentity(held) } : {}),
  });
  if (!/^[0-9a-f]{12}$/.test(held.host)) return evidence("unknown", `recorded host ${JSON.stringify(held.host)} is not a docker short id`);
  if (!census.complete) return evidence("unknown", census.reason);
  if (census.ids.some(id => id.startsWith(held.host)) || census.hostnames.includes(held.host)) {
    return evidence("live", `container ${held.host} still exists on this host`);
  }
  return evidence("ended", `no container among ${census.ids.length} on this host, running or stopped, is ${held.host}`);
}

/** One slot record's outcome in {@link sweepEndedNamespaceTestSlots}. */
export interface NamespaceSweepRow {
  slot: string;
  outcome: "released" | "kept" | "skipped";
  reason: string;
  /** W1-T18016: silent for {@link NAMESPACE_SWEEP_STUCK_MS} or more and still neither proven ended nor seen alive. */
  stuck?: true;
}

/** W1-T18016: how long a slot must be silent before the sweep runs its proof. Terminal evidence decides, never age, so a
 *  record that states no cadence is judged after one beat's time, not after {@link TEST_SLOT_LEASE_MS}. */
export const NAMESPACE_SWEEP_SILENT_MS = TEST_SLOT_HEARTBEAT_MS;

/** W1-T18016: past this silence a slot the sweep cannot judge is reported, no longer kept without a word. */
export const NAMESPACE_SWEEP_STUCK_MS = 5 * 60_000;

/**
 * W1-T15858 — free the slots of a container that is gone, from the host's initial pid namespace. A waiter inside a
 * container cannot see a sibling container's processes (W1-T15112), so a record whose owner container was recreated
 * stays UNKNOWN to every waiter and holds the slot forever. The host's own namespace can see every namespace, so it
 * runs the SAME proof an initial-namespace waiter runs ({@link probeRecordedPidNamespace}: no process is a member of
 * the recorded namespace after a complete scan, or its init started after the owner) and releases on "ended". When that
 * proof is inconclusive (a non-root host cannot read every /proc entry), it asks docker whether the owner container
 * still exists ({@link ownerContainerGone}). W1-T18329: when the container lives on, it asks whether the owner itself still
 * runs there ({@link probeOwnerInLiveContainer}).
 * Nothing new counts as evidence; heartbeat silence alone never releases. Only a foreign hold on this boot silent past
 * {@link NAMESPACE_SWEEP_SILENT_MS} is judged, each under the slot mutation guard, and the unlink re-checks the exact
 * inode and bytes. It takes no slot.
 */
export function sweepEndedNamespaceTestSlots(dir: string, opts: {
  host?: ReservedTreeProbeHost;
  hostname?: () => string;
  bootId?: () => string | undefined;
  pidNamespace?: () => string | undefined;
  clock?: Clock;
  log?: (line: string) => void;
  /** Taken once per sweep, only when a record's namespace proof is inconclusive. */
  containerCensus?: () => ContainerCensus;
} = {}): NamespaceSweepRow[] {
  const log = opts.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const clock = opts.clock ?? systemClock;
  const boot = (opts.bootId ?? readBootId)();
  const waiterNs = (opts.pidNamespace ?? readPidNamespace)();
  const names = readdirSync(dir).filter(name => /^slot-[1-9][0-9]*\.json$/.test(name)).sort();
  let census: ContainerCensus | undefined;
  const takeCensus = (): ContainerCensus => census ??= (opts.containerCensus ?? dockerContainerCensus)();
  return names.map((name): NamespaceSweepRow => {
    const path = join(dir, name);
    const row = (outcome: NamespaceSweepRow["outcome"], reason: string): NamespaceSweepRow => ({ slot: name, outcome, reason });
    const mutation = acquireSlotMutation(path);
    if (mutation.state !== "acquired") return row("kept", "slot mutation pending; re-observe");
    try {
      const st = lstatSync(path);
      if (!st.isFile() || (st.mode & 0o077) === 0) return row("skipped", "private or non-file reservation: owner-lane release required");
      const held = readTestSlotHolder(path, st);
      if (!held || !testSlotReservationIdentity(held) || held.ownershipProtocol !== undefined) return row("skipped", "owner identity unknown");
      if (!boot || held.bootId !== boot) return row("skipped", "record is not of this boot: waiters judge an earlier boot themselves");
      const age = judgeTestSlotHoldAge(held, { hostname: (opts.hostname ?? hostname)(), bootId: boot, pidNs: waiterNs,
        slotDir: dir, slot: Number(name.slice(5, -5)) }, clock.now());
      if (age === undefined) return row("skipped", "owner is local to this namespace: its own waiters judge it");
      const boundMs = Math.min(age.boundMs, NAMESPACE_SWEEP_SILENT_MS);
      if (age.silentMs <= boundMs) return row("kept", `foreign hold within its bound (${age.silentMs} ms silent of ${boundMs})`);
      const namespace = probeRecordedPidNamespace(structuredClone(held), opts.host ?? {});
      const container = namespace.state === "unknown" ? ownerContainerGone(held, takeCensus()) : namespace;
      // W1-T18329: the container lives on, so ask whether the owner itself does.
      const owner = container.state === "ended" ? container : probeOwnerInLiveContainer(structuredClone(held), opts.host ?? {});
      const evidence = owner.state === "ended" ? owner : container;
      if (evidence.state !== "ended") {
        const kept = row("kept", `owner not proven gone: pid namespace probe: ${namespace.reason}` +
          (evidence === namespace ? "" : `; container census: ${evidence.reason}`) + `; owner scan: ${owner.reason}`);
        return owner.state === "unknown" && age.silentMs >= NAMESPACE_SWEEP_STUCK_MS ? { ...kept, stuck: true } : kept;
      }
      const result = reclaimStaleLock(path, {
        parseHolder: raw => ({ holder: parseTestSlotHolder(raw) }),
        isStale: current => current.holder !== null && JSON.stringify(current.holder) === JSON.stringify(held),
        onReclaim: () => log(JSON.stringify({ step: "test_slot.reclaimed_quiescent", label: "namespace-sweep", slot: name, pid: held.pid,
          holder: held.label, host: held.host, ownerNonce: held.ownerNonce, processStart: held.processStart, bootId: held.bootId,
          pidNs: held.pidNs, reservation: testSlotReservationIdentity(held), coverage: evidence.coverage, reason: evidence.reason,
          silentMs: age.silentMs })),
        onLostReclaim: () => {},
      }, {
        openSync, readFileSync, closeSync, fstatSync, statSync: lstatSync,
        unlinkSync: () => unlinkObservedTestSlot(path, st, held),
      });
      if (result.outcome !== "reclaimed") return row("kept", "reservation changed during the sweep; re-observe");
      clearQuiescentScan(quiescentScanPath(path));
      return row("released", evidence.reason);
    } catch (error) {
      // Never a release: any failure, a vanished record included, keeps what is there and names the error.
      return row("kept", `sweep could not verify the reservation: ${String(error)}`);
    } finally { mutation.release(); }
  });
}

/** Seams for {@link acquireTestSlot}; every field defaults to the real host. */
export interface TestSlotOptions {
  /** Explicit ceiling; it only lowers CPU/memory-derived capacity. */
  maxConcurrency?: number;
  dir?: string;
  /** Source-only opt-in. Default writers remain legacy until reader-first fleet qualification. */
  ownershipProtocol?: "private-capacity-v1";
  /** Required coordination remains fail-closed even when a directory cannot be inspected. */
  privateCoordinationRequired?: boolean;
  /** Default-off mode-bit entry protection check. Requires an explicit dir, private writer and an existing
   * parent; never creates or widens it. Not an ACL/ancestor audit or a live adoption switch. */
  privateParentPolicy?: "require-entry-protection";
  slots?: number;
  waitBoundMs?: number;
  pollMs?: number;
  clock?: Clock;
  sleep?: (ms: number) => void;
  hostname?: () => string;
  bootId?: () => string | undefined;
  isPidAlive?: (pid: number) => boolean;
  pidNamespace?: () => string | undefined;
  /** Native default; explicit Linux fixtures must not turn two missing namespaces into a local pid proof. */
  platform?: NodeJS.Platform;
  pid?: number;
  load?: () => HostLoad;
  cpuObservationReaders?: CpuObservationReaders;
  log?: (line: string) => void;
  /** Join the FIFO waiter queue (W1-T9950). Default: on for the host's resolved shared slot dir; off for an
   *  injected `dir` or a per-test-process dir, whose owner (a fixture) owns nothing beside it to clean up. */
  queue?: boolean;
  /** A ticket {@link enqueueTestSlot} already took (W1-T9951): the acquisition waits in ITS place, never a new one. */
  ticket?: OwnTicket;
  /** The suite work this run was priced at, in ms (the capacity verdict's `costMs`), written on the ticket it takes:
   *  waiters are admitted cheapest first, each aged by its wait ({@link testSlotAdmissionOrder}). Unset, the run is
   *  ordered as the median of the priced waiters. A ticket handed in through `ticket` keeps the price it was taken with. */
  costMs?: number;
  /** The human line a queued waiter prints when where it stands changes; default stderr unless `log` is injected. */
  say?: (line: string) => void;
  /** W1-T18129: this run also needs a place in the CPU line. It takes both at once: it waits for CPU with no slot in hand,
   *  and for a slot with no CPU place in hand. The lease then carries the place, which its caller releases. */
  proofCpu?: ProofCpuLine;
  /** Which priority binaries exist, for the caller's {@link lowPriorityCommand}. */
  binaryExists?: BinaryProbe;
  /** This run's expected peak (bytes). Set, a slot opens to it only while the memory headroom holds it plus every
   *  other live holder's named peak; unset, memory sizes nothing (today's count-only admission). */
  memoryBytes?: number;
  /** A passed pull request's merge waits for this run. While a static stage says so and waits, the host memory projection
   *  charges its named peak, so no newer start takes the room it waits for. In the test-slot line it stands level with reviews. */
  holdsMerge?: true;
  /** A test run's per-file peak (bytes). Set, the run is sized by memory too: its concurrency is the smaller of the
   *  CPU-derived count and what the headroom, less the live holders' named peaks, holds at this much per file; its
   *  record names concurrency × this as its peak, and a slot opens to it while the headroom holds one file beside them. */
  perFileBytes?: number;
  /** Learned sizes of the selection; a concurrent wave reserves its largest file peaks. */
  filePeaks?: readonly TestFileSize[];
  /** The host's memory headroom in bytes; default {@link readMemoryHeadroom}, with the driver's vm_stat report on darwin. */
  memoryHeadroom?: () => number | undefined;
  /** W1-T15479 — the host's total memory in bytes; default {@link readMemoryTotal} on this options' platform. */
  memoryTotal?: () => number | undefined;
  /** W1-T12004 — the host's CPU tier a static stage waits on beside another live static holder; default {@link readStaticCpuPressure}. */
  cpuPressure?: () => StaticCpuReading | undefined;
  /** The darwin `vm_stat` report the driver reads once per poll when no `memoryHeadroom` is injected (W1-T9952);
   *  default {@link readVmStat} (sync driver) or {@link readVmStatAsync} (async driver). */
  vmStat?: () => string | undefined;
  /** Exact-tree evidence for a cadence-bearing holder whose owner pid is gone; default {@link probeReservedTree}. */
  treeProbe?: (held: TestSlotHolder) => ReservedTreeEvidence;
  /** Exact pinned cgroup evidence for a complete foreign-pid-namespace owner identity. */
  cgroupIdentityProbe?: (held: TestSlotHolder) => ReservedTreeEvidence;
  pidNamespaceProbe?: (held: TestSlotHolder) => ReservedTreeEvidence;
  /** Every kernel start on this boot, for a static record or an aged slot hold from another namespace; default {@link scanProcessStarts}. */
  processStartScan?: () => ProcessStartScan;
  /** Resolves equal kernel start ticks to the recorded namespace-local PID; default {@link scanRecordedOwner}. */
  recordedOwnerScan?: (held: TestSlotHolder) => RecordedOwnerScan;
  /** W1-T15114: the processes carrying an aged hold's marker; default {@link scanReservationMarkers}. */
  reservationMarkerScan?: (held: TestSlotHolder) => ReservationMarkerScan;
  /** W1-T15480: the pid namespace of every process in this scanner's own /proc; default {@link listPidNamespaces}. */
  pidNamespaceListing?: () => PidNamespaceListing;
  /** This waiter's cgroup namespace, named in an aged hold's diagnostic; default {@link readCgroupNamespace}. */
  cgroupNamespace?: () => string | undefined;
  /** Whether any process holds a mutation guard open; default {@link defaultGuardHolderProbe}. */
  guardProbe?: (guardPath: string, guard: Stats) => GuardHolderEvidence;
  /** Where an aged-hold or withheld-reclaim row (W1-T15113), and a wait's start and its end without a slot (W1-T16241), are
   *  also written; default the live ledger ({@link writeTestSlotLedgerRow}), for a wait only in the host's shared directory.
   *  A caller that knows the waiting run names it here. */
  ledger?: (row: Record<string, unknown>) => void;
}

/** W1-T15113: the default ledger writer. Without an installed config there is no live ledger to name, so it writes nothing. */
export function writeTestSlotLedgerRow(row: Record<string, unknown>): void {
  if (!existsSync(configPath())) return;
  appendLedger(ledgerPathFor(loadConfig()), { run_id: `TEST-SLOT-${process.pid}`, task_id: "HARNESS", lane: "harness", ...row, step: String(row.step) });
}

/** A held slot (or the named reason none is held), plus the concurrency the run should use. */
export interface TestSlotLease {
  cpuObservation?: CpuObservation;
  outcome: "acquired" | "wait_bound_exceeded" | "slot_unavailable";
  /** False is NOT_RUN, never permission to use the legacy unslotted fallback. */
  executionAllowed?: boolean;
  concurrency: number;
  waitedMs: number;
  /** One line for the step detail: the run says whether it waited, and on whom. */
  note: string;
  /** Only a positively identified real descendant may borrow this owner; absent for unslotted runs. */
  childEnvironment?: Record<string, string>;
  /** Lets a process with a live event loop beat this legacy reservation while its owner blocks. */
  heartbeat?: TestSlotHeartbeatHandle;
  /** W1-T18021: whether a review proof waits for a slot now, so a long background run can give this one back between two
   *  pieces of its work. Absent when no slot is held; false when this lease's line cannot be read. */
  reviewWaits?(): boolean;
  /** W1-T18129: the CPU place taken with the slot, when the run asked for one. `release` below leaves it held. */
  proofCpu?: ProofCpuAdmission;
  refresh(): void;
  release(): void;
}

/** W1-T12303: nobody held a slot, but the host's CPU stayed over its calibrated line to the wait bound, so nothing may run.
 *  Kept out of {@link TestSlotLease}'s own outcomes while callers map only those: each meets this one at `executionAllowed`. */
type OverCapacityLease = Omit<TestSlotLease, "outcome" | "executionAllowed"> & { outcome: "over_capacity"; executionAllowed: false };

/** Explicit NOT_RUN for private coordination or unproven covered work survives every launch boundary. */
export function testSlotExecutionAllowed(lease: TestSlotLease): boolean {
  return lease.executionAllowed !== false;
}

/** The blocking poll sleep a synchronous admission waits with; also the per-worktree typecheck lock's (W1-T15169), whose
 *  only caller is `npm run typecheck`'s own process (scripts/typecheck.mjs), never the daemon loop or a serve route. */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** W1-T18340: what each slot this process still holds does when the process exits. */
const slotsHeldAtExit = new Set<() => void>();
const releaseSlotsAtExit = (): void => { for (const releaseHeld of [...slotsHeldAtExit]) releaseHeld(); };
/** One listener serves every held slot; it goes with the last one. */
function releaseSlotAtExit(releaseHeld: () => void): () => void {
  if (slotsHeldAtExit.size === 0) process.on("exit", releaseSlotsAtExit);
  slotsHeldAtExit.add(releaseHeld);
  return () => {
    if (slotsHeldAtExit.delete(releaseHeld) && slotsHeldAtExit.size === 0) process.removeListener("exit", releaseSlotsAtExit);
  };
}

/** Same host and pid namespace: the holder's pid names a process here. */
function holderPidProbeable(held: TestSlotHolder, opts: Required<Pick<TestSlotOptions, "hostname" | "pidNamespace">>): boolean {
  const myNs = opts.pidNamespace();
  // Same hostname but another pid namespace (two sandboxed workers in one container): the pid probe would read a
  // live peer as dead, so it is judged like a foreign host's holder — by boot id.
  return sameHost(held.host, opts.hostname()) && !(held.pidNs !== undefined && myNs !== undefined && held.pidNs !== myNs);
}

/**
 * Is `held` dead? Same host → the shared pid/start-time predicate. Another host or container →
 * its pid means nothing here, so: a different kernel boot id is dead by construction; an EQUAL boot id
 * (same kernel) is never dead by heartbeat age — a live owner blocked for hours stops beating too (W1-T11809).
 * TRAP: isHolderStale alone would call ANY container-id-shaped foreign host stale from inside a
 * container (it assumes an earlier boot of the same cell) — on a shared mount that is a live peer.
 */
function testSlotHolderStale(held: TestSlotHolder, now: number, opts: Required<Pick<TestSlotOptions, "hostname" | "bootId" | "isPidAlive" | "pidNamespace">>): boolean {
  if (holderPidProbeable(held, opts)) return isHolderStale(held, { isPidAlive: opts.isPidAlive, hostname: opts.hostname });
  const mine = opts.bootId();
  if (held.bootId !== undefined && mine !== undefined) return held.bootId !== mine;
  // No boot id on one side (macOS, or a legacy record): outside the Linux same-kernel seam, the lease still frees.
  return now - Date.parse(held.heartbeatAt) > TEST_SLOT_LEASE_MS;
}

/**
 * W1-T13811: a same-host, same-pid-namespace record written under an EARLIER kernel boot has no live owner,
 * because that boot ended every process it held. Undefined (equal, missing or unreadable boot ids, or another
 * namespace) keeps today's rules, so an equal boot id still needs exact-tree terminal evidence.
 */
function earlierBootEvidence(held: TestSlotHolder, currentBoot: string | undefined, pidNs: string | undefined): ReservedTreeEvidence | undefined {
  if (!held.bootId || !currentBoot || held.bootId === currentBoot || held.pidNs === undefined || held.pidNs !== pidNs) return undefined;
  return { state: "ended", complete: true, coverage: "earlier-boot",
    reason: `recorded under boot ${held.bootId}, which ended; the current boot is ${currentBoot}` };
}

/**
 * W1-T12295: a same-host marker holder on darwin, where no boot id, pid namespace or tree probe exists. W1-T19781: the
 * waiter may be another account of this Mac, which sees every pid and its start. The record's file must be its owner's.
 * Undefined keeps today's rules. A gone or reused owner pid ends it only once its beat is past the lease.
 */
function darwinMarkerOwnerEvidence(held: TestSlotHolder, fileUid: number | undefined, pidStale: boolean, now: number,
  waiter: { platform: NodeJS.Platform; hostname: string; bootId: string | undefined; pidNs: string | undefined }): ReservedTreeEvidence | undefined {
  if (waiter.platform !== "darwin" || held.bootId !== undefined || waiter.bootId !== undefined || held.pidNs !== undefined ||
      waiter.pidNs !== undefined || !sameHost(held.host, waiter.hostname) || held.ownerUid === undefined || held.ownerUid !== fileUid ||
      !held.processStart || held.ownershipProtocol !== undefined) return undefined;
  const kept = (reason: string): ReservedTreeEvidence => ({ state: "unknown", coverage: "darwin-owner-pid", reason });
  if (!pidStale || testSlotProcessFacts(held.pid)?.start === held.processStart) return kept(`owner pid ${held.pid} is alive with its recorded start`);
  if (!(now - Date.parse(held.heartbeatAt) > TEST_SLOT_LEASE_MS)) return kept(`owner pid ${held.pid} gone; last beat inside the lease, covered work may still run`);
  return { state: "ended", complete: true, coverage: "darwin-owner-pid", reason: `owner pid ${held.pid} gone or reused; last beat past the lease` };
}

/** What a waiter (or doctor) knows about itself and the slot it read, for {@link judgeTestSlotHoldAge}. */
export interface TestSlotWaiterFacts {
  hostname: string;
  bootId?: string;
  pidNs?: string;
  cgroupNs?: string;
  slotDir: string;
  slot: number;
  /** The W1-T11807 cgroup-identity probe's reason, when that probe ran and could not prove the tree ended. */
  probeReason?: string;
  namespaceProbeReason?: string;
}

/** A foreign hold this side cannot observe: AGED once silent past its bound. A diagnostic, never a release. */
export interface TestSlotHoldAge {
  aged: boolean;
  slot: number;
  holder: string;
  host: string;
  ownerUid: number | null;
  pidNs: { record: string | null; waiter: string | null };
  cgroupNs: { record: string | null; waiter: string | null };
  bootIdMatch: boolean | null;
  startedAt: string;
  heartbeatAt: string;
  ageMs: number;
  silentMs: number;
  boundMs: number;
  missingEvidence: string[];
  /** The W1-T11808 owner-lane command for exactly this reservation. */
  recoveryCommand: string;
  /** {@link recoveryCommand} plus where to run it, as one pasteable shell line. */
  recovery: string;
}

const shellWord = (value: string): string => /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
const ageText = (ms: number): string => {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h${minutes % 60}m` : `${minutes}m`;
};

/**
 * Judge a hold whose owner this side cannot observe: undefined when the record is local (the pid probe judges it)
 * or a different boot id proves it ended; otherwise its age, what evidence is missing and the owner-lane recovery.
 * AGED is silence past {@link TEST_SLOT_SILENT_BEATS} recorded beats, or {@link TEST_SLOT_LEASE_MS} with no cadence.
 */
export function judgeTestSlotHoldAge(held: TestSlotHolder, waiter: TestSlotWaiterFacts, now: number): TestSlotHoldAge | undefined {
  const foreignPidNs = held.pidNs !== undefined && waiter.pidNs !== undefined && held.pidNs !== waiter.pidNs;
  const foreignHost = !sameHost(held.host, waiter.hostname);
  if (!foreignHost && !foreignPidNs) return undefined;
  const bootIdMatch = held.bootId !== undefined && waiter.bootId !== undefined ? held.bootId === waiter.bootId : null;
  if (bootIdMatch === false) return undefined;
  const cadence = held.heartbeatIntervalMs;
  const boundMs = cadence !== undefined && Number.isSafeInteger(cadence) && cadence > 0 ? TEST_SLOT_SILENT_BEATS * cadence : TEST_SLOT_LEASE_MS;
  const silentMs = now - Date.parse(held.heartbeatAt), ageMs = now - Date.parse(held.startedAt);
  const scope = held.cgroupScope;
  const missingEvidence: string[] = [];
  if (foreignHost) missingEvidence.push("host differs: owner pid unprobeable from here");
  if (foreignPidNs) missingEvidence.push("pid namespace differs: owner pid unprobeable from here");
  if (bootIdMatch === null) missingEvidence.push("boot id unknown on one side: same kernel unproven");
  if (scope?.dev === undefined || scope.ino === undefined || scope.cgroupNs === undefined) missingEvidence.push("no pinned cgroup identity recorded");
  else if (waiter.cgroupNs !== undefined && scope.cgroupNs !== waiter.cgroupNs) missingEvidence.push("cgroup namespace differs");
  if (waiter.probeReason !== undefined) missingEvidence.push(`cgroup identity probe: ${waiter.probeReason}`);
  if (waiter.namespaceProbeReason !== undefined) missingEvidence.push(`pid namespace probe: ${waiter.namespaceProbeReason}`);
  if (held.ownerUid === undefined) missingEvidence.push("no owner uid recorded");
  const recoveryCommand = ["node", "--import", "tsx", "scripts/test-slot-owner-release.mjs", "--slot-dir", waiter.slotDir, "--slot", String(waiter.slot),
    "--nonce", held.ownerNonce ?? "<unrecorded>", "--pid", String(held.pid), "--start", held.processStart ?? "<unrecorded>"].map(shellWord).join(" ");
  const runAs = `run as uid ${held.ownerUid ?? "<unrecorded>"} inside pid namespace ${held.pidNs ?? "<unrecorded>"}${foreignHost ? ` on ${held.host}` : ""}`;
  return {
    aged: !(silentMs <= boundMs), slot: waiter.slot, holder: held.label, host: held.host, ownerUid: held.ownerUid ?? null,
    pidNs: { record: held.pidNs ?? null, waiter: waiter.pidNs ?? null }, cgroupNs: { record: scope?.cgroupNs ?? null, waiter: waiter.cgroupNs ?? null },
    bootIdMatch, startedAt: held.startedAt, heartbeatAt: held.heartbeatAt, ageMs, silentMs, boundMs, missingEvidence,
    recoveryCommand, recovery: `${recoveryCommand} # ${runAs}`,
  };
}

/**
 * Take one of the host-wide slots for a test-suite run, waiting (bounded) while all are live.
 * Ordinary acquisition runs at its named concurrency. Invalid explicit ceilings and
 * wider inherited owners refuse before work; they never edit another owner or raise capacity.
 * Legacy-only outcomes retain fallback. Private-required failures are explicit NOT_RUN;
 * callers must honor executionAllowed before starting work or recording admission.
 */
export function acquireTestSlot(label: string, opts: TestSlotOptions = {}): TestSlotLease {
  const darwin = darwinHeadroom(opts);
  const read = opts.vmStat ?? readVmStat;
  // A report is taken lazily, at most once per poll, and only when admission asks for memory.
  let report: string | undefined, taken = false;
  darwin.feed(() => taken ? report : (taken = true, report = read()));
  const acquisition = testSlotAcquisition(label, darwin.opts);
  let next = acquisition.next();
  while (!next.done) {
    try {
      (opts.sleep ?? sleepSync)(next.value);
      taken = false;
      next = acquisition.next();
    } catch (error) {
      next = acquisition.throw(error);
    }
  }
  return next.value;
}

/** `signal` ends the wait and leaves the line when the work that waits is stopped (W1-T18129). */
export async function acquireTestSlotAsync(label: string, opts: Omit<TestSlotOptions, "sleep"> & { signal?: AbortSignal } = {}): Promise<TestSlotLease> {
  const darwin = darwinHeadroom(opts);
  // The event loop keeps turning: the report is awaited before each poll, never spawned synchronously inside one.
  const refresh = async (): Promise<void> => {
    if (!darwin.active) return;
    const report = opts.vmStat ? opts.vmStat() : await readVmStatAsync();
    darwin.feed(() => report);
  };
  const acquisition = testSlotAcquisition(label, darwin.opts);
  await refresh();
  let next = acquisition.next();
  while (!next.done) {
    await sleepAsync(next.value);
    if (opts.signal?.aborted) {
      acquisition.return(undefined as never); // Runs the acquisition's own cleanup: its tickets go before the throw.
      opts.signal.throwIfAborted();
    }
    await refresh();
    next = acquisition.next();
  }
  return next.value;
}

/** W1-T9952: on darwin, with no injected `memoryHeadroom`, admission's memory reading is the driver's vm_stat report. */
function darwinHeadroom(opts: TestSlotOptions): { active: boolean; opts: TestSlotOptions; feed(report: () => string | undefined): void } {
  const platform = opts.platform ?? process.platform;
  if (opts.memoryHeadroom !== undefined || platform !== "darwin") return { active: false, opts, feed: () => {} };
  let report: () => string | undefined = () => undefined;
  return { active: true, feed: next => { report = next; },
    opts: { ...opts, memoryHeadroom: () => readMemoryHeadroom(undefined, { platform, vmStat: () => report() }) } };
}

/** A ticket with the suite work its run was priced at; the queue module writes and reads back every field it is handed. */
export type PricedTestSlotTicket = TestSlotTicket & { costMs?: number };

/** The label a review proof takes its slot under (review.ts); its waiter goes ahead of other work (W1-T18020). */
export const REVIEW_PROOF_SLOT_LABEL = "review-vitest-proof";

/**
 * W1-T18020: how long work that is not a review waits before reviews stop going ahead of it: two thirds of the wait
 * bound. Past that bound the run starts with NO slot, on top of the slot holder, so its turn has to come first. The last
 * third is room for the review proof then running (three minutes at most) several times over.
 */
const REVIEWS_FIRST_UNTIL_WAITED_MS = TEST_SLOT_WAIT_BOUND_MS * 2 / 3;

/** The price a ticket carries: a finite positive number of ms, or nothing. An unpriced run is never handed a number here. */
function ticketPrice(costMs: unknown): { costMs?: number } {
  return typeof costMs === "number" && Number.isFinite(costMs) && costMs > 0 ? { costMs } : {};
}

/**
 * The order the live waiters are admitted in, first to last (W1-T11915).
 *
 * OBSERVED 2026-11-09: one author preflight of 74 minutes waited 24 of them for a slot, and a plan-only change that
 * needs a few minutes of suites was refused after 45 minutes behind heavier runs. The queue was strict arrival order,
 * so a small run paid the whole runtime of every larger run that arrived before it.
 *
 * RULE: the lowest `costMs / (1 + waitedMs)` goes first. Cost is the suite work the run was priced at; the wait is this
 * clock's `now` less the ticket's own `arrivedAt`, and the one is a millisecond of that same clock, there so a wait of
 * zero divides. Shortest expected job first, each cost divided by its own wait: a run N times costlier than another
 * goes ahead of it once it has waited N times as long, so a long wait is never passed over for good and no wait
 * ceiling is involved. A ticket with no price is ordered as the median of the prices the live tickets carry; when none
 * carries one every cost is the same whichever number stands for it, and the order is the waits alone, which is
 * arrival order. Equal scores keep arrival order (the ticket names').
 *
 * REVIEWS FIRST (W1-T18020): a review proof goes ahead of every other waiter that has waited less than
 * {@link REVIEWS_FIRST_UNTIL_WAITED_MS}. Work past that bound goes ahead of every review, in arrival order whatever its
 * price. The rule above orders the rest, and the whole line when no review waits.
 * OBSERVED 2026-12-22: four review proofs, none priced, stood behind one background check that holds its slot for up to
 * an hour, while the 13 newest review proofs held theirs for 32 seconds at most.
 *
 * A MERGE CHECK STANDS LEVEL WITH REVIEWS (W1-T18592): a passed pull request's merge waits for it, so its ticket carries the
 * reviews' mark and it takes its turn among them by when it came. OBSERVED 2026-12-24: such a check waited 22 minutes here.
 *
 * THE OLDEST REVIEW FIRST (W1-T18487): review proofs go by their review's turn, as in the line for CPU
 * ({@link proofCpuLine}). OBSERVED 2026-12-23: here they went by each proof's own arrival, so the first in this line could be
 * a young review's proof, far back in the line for CPU. It kept the open slot from the older reviews behind it.
 */
export function testSlotAdmissionOrder(live: readonly QueuedTicket[], now: number): QueuedTicket[] {
  const price = (t: QueuedTicket): number | undefined => ticketPrice((t.ticket as PricedTestSlotTicket).costMs).costMs;
  const priced = live.map(price).filter((ms): ms is number => ms !== undefined).sort((a, b) => a - b);
  const mid = priced.length >> 1;
  const median = priced.length === 0 ? 1 : priced.length % 2 === 1 ? priced[mid]! : (priced[mid - 1]! + priced[mid]!) / 2;
  const reviewWaits = live.some(t => t.ticket.reviewProof === true);
  const waitedMs = (t: QueuedTicket): number => Math.max(0, now - Date.parse(t.ticket.arrivedAt));
  const turnMs = (t: QueuedTicket): number => Date.parse(t.ticket.turnAt ?? t.ticket.arrivedAt);
  return live.map(t => {
    if (!reviewWaits) return { t, group: 0, score: (price(t) ?? median) / (1 + waitedMs(t)) };
    if (t.ticket.reviewProof === true) return { t, group: 1, score: turnMs(t) };
    return waitedMs(t) >= REVIEWS_FIRST_UNTIL_WAITED_MS ? { t, group: 0, score: -waitedMs(t) }
      : { t, group: 2, score: (price(t) ?? median) / (1 + waitedMs(t)) };
  })
    .sort((a, b) => a.group - b.group || a.score - b.score || (a.t.name < b.t.name ? -1 : a.t.name > b.t.name ? 1 : 0)).map(scored => scored.t);
}

/** A suite ticket taken ahead of its admission (W1-T9951): its wait counts from here while other work runs. */
export interface TestSlotQueueHold {
  ticketed: boolean;
  /** 1-based place in line when the ticket was taken; undefined when no ticket was taken. */
  position?: number;
  note: string;
  /** Price a ticket already in the line; a missing ticket or a settled hold is left alone. */
  setPrice(costMs: number | undefined): void;
  /** Wait for a slot in this ticket's place; the ticket is gone once this returns. */
  admit(): TestSlotLease;
  /** Leave the line without ever touching a slot. */
  cancel(reason: string): void;
}

/**
 * Take a ticket now and admit later, so work that needs no slot runs while the ticket waits. No ticket
 * (queue off, a live inherited parent, or the queue unusable) leaves {@link TestSlotQueueHold.admit} as a plain
 * {@link acquireTestSlot}, and the note says which.
 */
export function enqueueTestSlot(label: string, opts: TestSlotOptions = {}): TestSlotQueueHold {
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const host = opts.hostname ?? hostname, bootId = opts.bootId ?? (() => readBootId());
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive, pidNamespace = opts.pidNamespace ?? (() => readPidNamespace());
  const parentPolicy = opts.privateParentPolicy === "require-entry-protection";
  const pid = opts.pid ?? process.pid;
  const maximum = opts.maxConcurrency ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new RangeError("test worker ceiling must be a positive safe integer");
  const { dir, scope } = opts.dir !== undefined || parentPolicy ? { dir: opts.dir ?? "", scope: "configured" as const } : resolveTestSlotDir();
  // A wider live parent is refused HERE, before the work the ticket waits beside, exactly as admission would.
  const inherited = parentPolicy ? undefined : inheritedTestSlot(dir).lease;
  if (inherited && inherited.concurrency > maximum) throw new Error("inherited test slot exceeds explicit worker ceiling");
  let ticket: OwnTicket | undefined, position: number | undefined, note: string;
  try {
    if (parentPolicy || !(opts.queue ?? (opts.dir === undefined && scope !== "test-process"))) note = "queue off for this slot directory; admission polls unqueued";
    else if (inherited) note = "a live parent slot is inherited; no ticket taken";
    else {
      const arrivedAt = clock.iso();
      const own = takeTestSlotTicket(dir, { pid, host: host(), bootId: bootId(), pidNs: pidNamespace(), processStart: testSlotProcessFacts(pid)?.start,
        label, arrivedAt, heartbeatAt: arrivedAt, heartbeatIntervalMs: opts.pollMs ?? TEST_SLOT_POLL_MS, ...ticketPrice(opts.costMs) });
      ticket = own;
      const judge: TicketJudge = { now: () => clock.now(), hostname: host, bootId, pidNamespace, isPidAlive, silentBeats: TEST_SLOT_SILENT_BEATS };
      // W1-T11915: the place reported is the place admission will use, not the arrival place.
      const order = testSlotAdmissionOrder(readTestSlotQueue(dir, judge, row => log(JSON.stringify({ ...row, by: label })), own.name), clock.now());
      const ahead = order.slice(0, Math.max(0, order.findIndex(t => t.name === own.name)));
      position = ahead.length + 1;
      note = `ticket ${own.name} at position ${position}`;
      log(JSON.stringify({ step: "test_slot.enqueued", label, ticket: own.name, position, ...ticketPrice(opts.costMs), ahead: ahead.map(t => ({ label: t.ticket.label, pid: t.ticket.pid })) }));
    }
  } catch (error) {
    // Cannot queue collapses to today's unqueued polling at admit(); the note names why, never a refusal.
    note = `queue unavailable (${String((error as Error)?.message ?? error)}); admission polls unqueued`;
    try { ticket?.drop(); } catch (dropError) { log(JSON.stringify({ step: "test_slot.ticket_cleanup_failed", label, error: String(dropError) })); }
    ticket = undefined;
    position = undefined;
  }
  let settled = false;
  const drop = (): void => {
    try { ticket?.drop(); } catch (error) { log(JSON.stringify({ step: "test_slot.ticket_cleanup_failed", label, ticket: ticket?.name, error: String(error) })); }
  };
  return {
    ticketed: ticket !== undefined, position, note,
    setPrice(costMs: number | undefined): void {
      if (!settled) ticket?.setPrice(costMs);
    },
    admit(): TestSlotLease {
      if (settled) throw new Error("test slot ticket already admitted or cancelled");
      settled = true;
      try { return acquireTestSlot(label, ticket ? { ...opts, ticket } : opts); }
      finally { drop(); }
    },
    cancel(reason: string): void {
      if (settled) return;
      settled = true;
      drop();
      if (ticket) log(JSON.stringify({ step: "test_slot.ticket_cancelled", label, ticket: ticket.name, reason }));
    },
  };
}

/** The acquisition as a generator of sleeps, so a test can interleave two waiters on one shared clock. */
export function* testSlotAcquisition(label: string, opts: TestSlotOptions): Generator<number, TestSlotLease> {
  const maximum = opts.maxConcurrency ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new RangeError("test worker ceiling must be a positive safe integer");
  const guardHolder = createGuardHolderProbe();
  try {
    const lease = yield* testSlotPolls(label, opts, maximum, opts.guardProbe ?? guardHolder.probe);
    lease.cpuObservation ??= readCpuObservation({ platform: opts.platform, clock: opts.clock, ...opts.cpuObservationReaders });
    return lease;
  }
  finally { guardHolder.dispose(); }
}

function* testSlotPolls(label: string, opts: TestSlotOptions, maximum: number,
  guardProbe: OrphanGuardRecovery["probe"]): Generator<number, TestSlotLease> {
  const clock = opts.clock ?? systemClock;
  const host = opts.hostname ?? hostname;
  const bootId = opts.bootId ?? (() => readBootId());
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const pidNamespace = opts.pidNamespace ?? (() => readPidNamespace());
  const cgroupNamespace = opts.cgroupNamespace ?? (() => readCgroupNamespace());
  const privateWriter = opts.ownershipProtocol === "private-capacity-v1";
  const parentPolicy = opts.privateParentPolicy === "require-entry-protection";
  const basePrivate = privateWriter || opts.privateCoordinationRequired === true || parentPolicy;
  // Re-derived at every poll from what that poll observes (W1-T9928); only incomplete cleanup is sticky.
  let cleanupIncomplete = false;
  let privateRequired = basePrivate;
  let reservedWorkUnproven = false;
  const privateStale = (held: TestSlotHolder): boolean => {
    if (held.ownershipProtocol !== "private-capacity-v1") return false;
    if (held.releaseRequestedAt !== undefined && Number.isFinite(Date.parse(held.releaseRequestedAt)) && Date.parse(held.releaseRequestedAt) <= clock.now()) return true;
    const mine = bootId();
    if (held.bootId !== undefined && mine !== undefined && held.bootId !== mine) return true;
    const mineNs = pidNamespace();
    if ((held.pidNs === undefined) !== (mineNs === undefined)) return false;
    if ((opts.platform ?? process.platform) === "linux" && (held.pidNs === undefined || mineNs === undefined)) return false;
    // A private owner's age never proves death across an identity boundary. The legacy
    // heartbeat fallback can reclaim a healthy long-running peer; leave it to its owner lane.
    if (held.pidNs !== mineNs || !sameHost(held.host, host())) return false;
    return isHolderStale(held, { hostname: host, isPidAlive });
  };
  const log = opts.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const cleanupLog = (row: Record<string, unknown>): void => {
    try { log(JSON.stringify(row)); }
    catch (error) {
      try { process.stderr.write(`${JSON.stringify({ step: "test_slot.cleanup_diagnostic_failed", event: row.step, error: String(error) })}\n`); }
      catch { /* Failed telemetry must never bypass descriptor cleanup or grant execution. */ }
    }
  };
  const finishMutation = (mutation: Extract<ReturnType<typeof acquireSlotMutation>, { state: "acquired" }>): boolean => {
    try { mutation.release(); return true; }
    catch (error) {
      cleanupIncomplete = true; privateRequired = true;
      cleanupLog({ step: "test_slot.mutation_cleanup_incomplete", label, ownerRecoveryRequired: true, error: String(error) });
      return false;
    }
  };
  const darwinWaiter = () => ({ platform: opts.platform ?? process.platform, hostname: host(), bootId: bootId(), pidNs: pidNamespace() });
  const treeProbe = opts.treeProbe ?? ((held: TestSlotHolder) => probeReservedTree(held, { platform: opts.platform, hostname: host, bootId: bootId(), pidNs: pidNamespace() }));
  const cgroupIdentityProbe = opts.cgroupIdentityProbe ?? ((held: TestSlotHolder) => probeCgroupIdentity(held, {
    platform: opts.platform, hostname: host, bootId: bootId(), pidNs: pidNamespace(), cgroupNamespace: cgroupNamespace(), ownerUid: process.getuid?.(),
  }));
  const observed = new Set<string>();
  /** One row per distinct observation: a bounded diagnostic, not one per poll. */
  const ledger = opts.ledger ?? writeTestSlotLedgerRow;
  let ledgerUnwritten = false;
  /** A row that cannot be written changes no slot decision; one line names the first failure of this acquisition. */
  const ledgerRow = (row: Record<string, unknown>): void => {
    try { ledger({ waiter_pid: opts.pid ?? process.pid, ...row }); }
    catch (error) {
      if (!ledgerUnwritten) cleanupLog({ step: "test_slot.ledger_unwritten", label, event: row.step, error: String(error) });
      ledgerUnwritten = true;
    }
  };
  /** W1-T16241: a wait's row is printed and ledgered, so a reader of the waiting run's rows sees what it waits for. As with
   *  the queue, a wait in an injected or per-test-process directory is no wait of this host: only its caller's `ledger` gets it. */
  const recordWait = (row: Record<string, unknown>): void => {
    log(JSON.stringify(row));
    if (opts.ledger !== undefined || (opts.dir === undefined && scope !== "test-process")) ledgerRow(row);
  };
  const observeOnce = (key: string, row: Record<string, unknown>, slot?: { path: string; ownerPid: number }): void => {
    if (observed.has(key)) return;
    observed.add(key);
    log(JSON.stringify(row));
    // W1-T15113: a retained or withheld slot is a decision the ledger must keep, beside its stdout line.
    if (slot !== undefined) {
      ledgerRow({ ...row, slot_path: slot.path, owner_pid: slot.ownerPid, reason: row.reason ?? row.decision });
    }
  };
  const guardHolds: number[] = [];
  const guardSeen = new Map<string, number>();
  let poll = 0;
  const guardRecovery: OrphanGuardRecovery = {
    boundMs: (guard) => {
      const key = `${guard.dev}:${guard.ino}:${guard.mtimeMs}`, first = guardSeen.get(key);
      if (first === undefined) guardSeen.set(key, poll);
      // Judge only a guard this waiter already met on an EARLIER poll, against holds it measured itself.
      if (first === undefined || first === poll || guardHolds.length === 0) return undefined;
      return MUTATION_GUARD_HOLD_FACTOR * Math.max(...guardHolds);
    },
    now: () => systemClock.now(),
    probe: guardProbe,
    log: row => observeOnce(`${String(row.step)}:${String(row.path)}:${String(row.mtime)}:${String(row.reason)}`, { ...row, label }),
  };
  /** The waiter's own guard acquisitions, each acquire→release duration kept for this acquisition only. */
  const takeMutation = (path: string): ReturnType<typeof acquireSlotMutation> => {
    const began = performance.now();
    const mutation = acquireSlotMutation(path, guardRecovery);
    if (mutation.state !== "acquired") return mutation;
    return { state: "acquired", release: () => {
      try { mutation.release(); } finally { guardHolds.push(performance.now() - began); }
    } };
  };
  const load = opts.load ?? readHostLoad;
  // An opted-in policy must not reach the test resolver's mkdir side effect before inspection.
  const { dir, scope } = opts.dir !== undefined || parentPolicy ? { dir: opts.dir ?? "", scope: "configured" as const } : resolveTestSlotDir();
  // W1-T9952: an explicit `slots` or RMD_TEST_SLOTS fixes the pool; otherwise indexes run to the CPU-derived ceiling
  // and the measured CPU and memory decide how many of them are open.
  const fixedSlots = opts.slots ?? configuredTestSlots();
  const measured = fixedSlots === undefined;
  const slots = fixedSlots ?? testSlotCeiling(load().cores);
  const pool = measured ? "measured pool" : opts.slots !== undefined ? `fixed pool of ${fixedSlots}` : `${TEST_SLOTS_ENV}=${fixedSlots} pool`;
  /** Live tickets behind this waiter: the runs a measured grant is shared with. */
  let behind = 0;
  /** The last memory reading this acquisition took, so the note names it without another read. */
  let lastHeadroom: number | undefined, headroomRead = false;
  const waitBoundMs = opts.waitBoundMs ?? TEST_SLOT_WAIT_BOUND_MS;
  const pollMs = opts.pollMs ?? TEST_SLOT_POLL_MS;
  const startedAt = clock.now();
  const startedIso = clock.iso();
  const readHeadroom = opts.memoryHeadroom ?? readMemoryHeadroom;
  const headroomOf = (): number | undefined => { headroomRead = true; return lastHeadroom = readHeadroom(); };
  const files = opts.filePeaks?.length ? opts.filePeaks : undefined;
  const peaks = files && files[0]?.path !== "<selection>" ? files.map((f) => f.bytes).sort((a, b) => b - a) : undefined;
  const perFile = peaks ?? files?.[0]?.bytes ?? opts.perFileBytes;
  const basisNote = files ? `; file peaks ${[...new Set(files.map((f) => f.basis))].join(", ")}` : "";
  /** The CPU-derived concurrency, lowered to what the headroom less `reservedBytes` holds when the run names a per-file peak. */
  // An UNSLOTTED run (no coordination) keeps today's share; only a slotted grant reads the holders' CPU.
  const unslottedShare = measured ? defaultTestSlots(load().cores) : slots;
  const sized = (reservedBytes = 0, cpu = Math.min(maximum, testRunConcurrency(load(), unslottedShare))): number => {
    if (perFile === undefined) return cpu;
    const headroom = headroomOf();
    return Math.min(cpu, peaks?.length ?? cpu, memoryTestConcurrency(headroom === undefined ? undefined : headroom - reservedBytes, perFile) ?? cpu);
  };
  const unslotted = (outcome: TestSlotLease["outcome"], concurrency: number, note: string): TestSlotLease => ({
    outcome, concurrency, executionAllowed: !privateRequired && !reservedWorkUnproven, waitedMs: clock.now() - startedAt,
    note: (privateRequired || reservedWorkUnproven ? `NOT_RUN: ${reservedWorkUnproven ? "covered work has not been proven ended" : "private coordination requires an admitted lease"} (${outcome}); ${note.replace(/; ran unslotted.*$/i, "")}` : note) + basisNote,
    refresh: () => {}, release: () => {},
  });
  if (parentPolicy) {
    if (opts.dir === undefined) return unslotted("slot_unavailable", 1, "parent policy requires an explicit existing directory");
    if (!privateWriter) return unslotted("slot_unavailable", 1, "parent policy requires the gated private writer");
    const parent = observeTestSlotParent(dir);
    if (parent.state !== "SAFE") return unslotted("slot_unavailable", 1, `parent entry protection ${parent.state}: ${parent.reason}`);
  }
  const inherited = inheritedTestSlot(dir, parentPolicy);
  if (inherited.lease) {
    if (inherited.lease.concurrency > maximum) throw new Error("inherited test slot exceeds explicit worker ceiling");
    return inherited.lease;
  }
  if (inherited.rejected) log(JSON.stringify({ step: "test_slot.parent_rejected", label, reason: inherited.rejected }));
  try {
    if (!parentPolicy) {
      mkdirSync(dir, { recursive: true, mode: 0o777 });
      // Legacy preparation only: explicit parent policy must never widen a protected directory.
      if ((statSync(dir).mode & 0o777) !== 0o777 && statSync(dir).uid === process.getuid?.()) chmodSync(dir, 0o777);
    }
  } catch (error) {
    // Uncoordinated is still a run: the named slot_unavailable outcome, never a refusal.
    const concurrency = sized();
    return unslotted("slot_unavailable", concurrency,
      `test slot UNAVAILABLE (${dir}: ${String((error as Error)?.message ?? error)}); ran unslotted at --test-concurrency=${concurrency}`);
  }
  const ownerNonce = randomUUID();
  const processStart = testSlotProcessFacts(opts.pid ?? process.pid)?.start;
  let concurrency = 1;
  /** The peak this run's record names: its own estimate, or its per-file peak at the concurrency it was granted. */
  const ownPeak = (): number | undefined => opts.memoryBytes ?? (peaks ? peaks.slice(0, concurrency).reduce((sum, peak) => sum + peak, 0)
    : typeof perFile === "number" ? concurrency * perFile : undefined);
  const record = (): TestSlotHolder => ({
    pid: opts.pid ?? process.pid, host: host(), bootId: bootId(), startedAt: startedIso,
    heartbeatAt: clock.iso(), label, ownerNonce, processStart, concurrency, pidNs: pidNamespace(), ownerUid: process.getuid?.(),
    cgroupScope: readTestSlotCgroup({ platform: opts.platform }),
    ...(ownPeak() === undefined ? {} : { memoryBytes: ownPeak() }),
    ...(files ? { filePeaks: files } : {}), ...(privateWriter ? { ownershipProtocol: "private-capacity-v1" as const } : {}),
  });
  const mib = (bytes: number): number => Math.round(bytes / 1024 ** 2);
  const recoverPrivateSlot = (path: string, slot: number, st: Stats): boolean => {
    if (!privateWriter || !st.isFile() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) return false;
    const held = readTestSlotHolder(path, st);
    if (!held || !privateStale(held)) return false;
    // Keep the canonical occupied anchor if projection cleanup cannot complete.
    retireOwnedSlotCapacity(path, slot, held, st);
    const reclaimed = reclaimPrivateTestSlot(path, st,
      current => JSON.stringify(current) === JSON.stringify(held) && privateStale(current),
      () => log(JSON.stringify({ step: "test_slot.owner_recovery_intent", slot })));
    if (reclaimed.outcome !== "reclaimed") return false;
    log(JSON.stringify({ step: "test_slot.owner_recovery", slot }));
    return true;
  };
  /** The other slots' records (slot `slot`'s own never counted). */
  const othersThan = (slot: number): { memoryBytes?: number; concurrency?: number; unknown?: boolean }[] => {
    const others: { memoryBytes?: number; concurrency?: number; unknown?: boolean }[] = [];
    for (let j = 1; j <= slots; j += 1) {
      if (j === slot) continue;
      try {
        const path = join(dir, `slot-${j}.json`);
        if (slotMutationPending(path)) { privateRequired = true; others.push({ unknown: true }); continue; }
        const st = lstatSync(path);
        if (st.isFile() && (st.mode & 0o077) === 0) {
          privateRequired = true;
          const observation = observeSlotCapacity(path, j);
          if (observation.state !== "missing") others.push(observation.state === "observed" ? observation.capacity : { unknown: true });
        } else others.push(st.isFile() ? readTestSlotHolder(path) ?? { unknown: true } : { unknown: true });
      } catch (error) {
        // Only an absent peer is omitted; failed inspection still reserves UNKNOWN capacity.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") others.push({ unknown: true });
      }
    }
    return others;
  };
  const namedPeaks = (others: { memoryBytes?: number }[]): number => others.reduce((sum, held) => sum + (held.memoryBytes ?? 0), 0);
  /** Workers the other holders were granted; a record naming none (or unreadable) counts the one worker every run takes. */
  const grantedTo = (others: { concurrency?: number }[]): number =>
    others.reduce((sum, held) => sum + (Number.isSafeInteger(held.concurrency) && held.concurrency! >= 1 ? held.concurrency! : 1), 0);
  /** W1-T9952: slot `slot`'s CPU inputs (its own record not counted, so reclaiming a dead holder there can open it). */
  const cpuFor = (slot: number): { holders: number; cpu: CpuAdmission } => {
    const others = othersThan(slot);
    return { holders: others.length, cpu: cpuAdmission(load(), grantedTo(others), 1 + behind) };
  };
  /**
   * W1-T18487: whether the line for CPU alone decides when this proof starts. The pool's own count reads CPU stall, which
   * also counts low-priority work that gives way, so on a busy host it left one slot for every product. The line knows that
   * difference (W1-T18014). Where CPU pressure cannot be read the line admits everyone, so the pool's count stays.
   */
  const cpuLineDecides = (): boolean => measured && opts.proofCpu !== undefined && load().cpuStallPercent !== undefined;
  // W1-T12303: a suite in a measured pool. A run that names one whole peak is a cold type check or a static stage, and a
  // review proof is admitted by the line for CPU (W1-T18487): neither is judged here.
  const judgesEmptyPool = measured && opts.memoryBytes === undefined && opts.proofCpu === undefined;
  /** This poll's judgement of a pool nobody holds, and whether an earlier or this one held the run back. */
  const pollState: { emptyPool?: { cpu: EmptyPoolCpu; observation: CpuObservation }; heldWhileEmpty: boolean } = { heldWhileEmpty: false };
  const judgedEmptyPool = () => pollState.emptyPool;
  const emptyPoolShort = (): string | undefined => {
    if (!judgesEmptyPool) return undefined;
    if (pollState.emptyPool === undefined) {
      const observation = readCpuObservation({ platform: opts.platform, clock: opts.clock, ...opts.cpuObservationReaders });
      const cpu = emptyPoolCpuShort(observation, readSuiteAdmissionLines(dir));
      pollState.emptyPool = { observation, cpu };
      if (cpu.short !== undefined) pollState.heldWhileEmpty = true;
    }
    return pollState.emptyPool.cpu.short;
  };
  /** Why a measured pool stays closed to this run on CPU, or undefined: one worker still left, or an empty pool that opens.
   *  A record in the slot itself is no empty pool: it is judged as a holder first. */
  const cpuShort = (slot: number): string | undefined => {
    if (!measured || cpuLineDecides()) return undefined;
    const { holders, cpu } = cpuFor(slot);
    if (holders === 0) return existsSync(join(dir, `slot-${slot}.json`)) ? undefined : emptyPoolShort();
    delete pollState.emptyPool; // A peer took a slot within this poll: the pool judged above is no longer empty.
    if (cpu.left >= 1) return undefined;
    return `CPU full: ${cpu.granted} worker(s) granted to ${holders} live holder(s) and non-test load ${cpu.nonTestLoad} leave ` +
      `${Math.max(0, cpu.left)} of ${cpu.cores - cpu.headroomCores} usable core(s)`;
  };
  /** The inputs that admitted slot `slot`, for its note and its `test_slot.acquired` row. */
  const admissionOf = (slot: number): Record<string, unknown> => {
    const others = othersThan(slot), cpu = cpuAdmission(load(), grantedTo(others), 1 + behind);
    return { pool, ceiling: slots, cores: cpu.cores, headroomCores: cpu.headroomCores, holders: others.length, grantedToHolders: cpu.granted,
      nonTestLoad: cpu.nonTestLoad, memoryHeadroomBytes: headroomRead ? lastHeadroom ?? null : null, namedPeaksBytes: namedPeaks(others),
      ...(pollState.emptyPool ? { emptyPool: pollState.emptyPool.cpu } : {}) };
  };
  const describeAdmission = (a: Record<string, unknown>): string => {
    const memory = !headroomRead ? "memory not consulted (no peak named)"
      : typeof a.memoryHeadroomBytes === "number" ? `memory headroom ${mib(a.memoryHeadroomBytes)} MiB` : "memory headroom unread";
    return `admitted by ${String(a.pool)}: ${String(a.cores)} cores less ${String(a.headroomCores)} headroom, ` +
      `${String(a.grantedToHolders)} worker(s) granted to ${String(a.holders)} holder(s), non-test load ${String(a.nonTestLoad)}, ` +
      `${memory}, named peaks ${mib(Number(a.namedPeaksBytes))} MiB${pollState.emptyPool ? `; empty pool: ${describeEmptyPoolCpu(pollState.emptyPool.cpu)}` : ""}`;
  };
  /** Why slot `slot` stays closed to this run on memory (its own record not counted), or undefined when it may take it. */
  const memoryShort = (slot: number): string | undefined => {
    const others = othersThan(slot);
    if (privateRequired && !privateWriter) return "private coordination encountered; private writer remains gated";
    if (others.some(held => held.unknown)) return "peer capacity UNKNOWN; reservation is occupied, not free";
    // A sized test run needs room for one file: it shrinks its concurrency to whatever more the headroom holds.
    const own = opts.memoryBytes ?? peaks?.[0] ?? files?.[0]?.bytes ?? opts.perFileBytes;
    if (own === undefined) return undefined;
    if (others.length === 0) return undefined;
    const headroom = headroomOf();
    const need = namedPeaks(others) + own;
    if (headroom === undefined || headroom >= need) return undefined;
    return `memory headroom ${mib(headroom)} MiB < ${mib(need)} MiB for this run and the live holders' peaks`;
  };
  let announced = false;
  // W1-T9950: a ticket per waiter, so admission follows one shared order rather than whose poll lands first; W1-T11915
  // makes that order cheapest first, aged by wait. An explicit protected parent gets no new entry.
  const queueEnabled = !parentPolicy && (opts.queue ?? (opts.ticket !== undefined || (opts.dir === undefined && scope !== "test-process")));
  /** The CPU place taken for the slot this poll is about to take, until a lease carries it. */
  let cpuPlace: ProofCpuAdmission | undefined;
  const giveCpuPlaceBack = (): void => { cpuPlace?.release(); cpuPlace = undefined; };
  let queueing = queueEnabled, ticket: OwnTicket | undefined = queueEnabled ? opts.ticket : undefined, lastQueued = "";
  const say = opts.say ?? (opts.log ? undefined : (line: string) => void process.stderr.write(`${line}\n`));
  const judge: TicketJudge = { now: () => clock.now(), hostname: host, bootId, pidNamespace, isPidAlive, silentBeats: TEST_SLOT_SILENT_BEATS };
  const dropTicket = (): void => {
    const own = ticket;
    ticket = undefined;
    try { own?.drop(); }
    catch (error) { cleanupLog({ step: "test_slot.ticket_cleanup_failed", label, ticket: own?.name, error: String(error) }); }
  };
  const queueFailed = (error: unknown): void => {
    queueing = false;
    dropTicket();
    log(JSON.stringify({ step: "test_slot.queue_unavailable", label, dir: testSlotQueueDir(dir), error: String(error),
      decision: "this waiter polls unqueued, in arrival-blind order, as before W1-T9950" }));
  };
  const joinQueue = (): void => {
    if (!queueing || ticket) return;
    try {
      ticket = takeTestSlotTicket(dir, { pid: opts.pid ?? process.pid, host: host(), bootId: bootId(), pidNs: pidNamespace(), processStart,
        label, arrivedAt: startedIso, heartbeatAt: clock.iso(), heartbeatIntervalMs: pollMs, ...ticketPrice(opts.costMs),
        ...(label === REVIEW_PROOF_SLOT_LABEL || opts.holdsMerge ? { reviewProof: true as const } : {}),
        ...(opts.proofCpu?.turnAtMs === undefined ? {} : { turnAt: fixedClock(Math.min(opts.proofCpu.turnAtMs, startedAt)).iso() }) });
    } catch (error) {
      // Collapses "cannot queue" into today's unqueued polling — never a refusal; queueFailed logs the reason.
      queueFailed(error);
    }
  };
  /** The live tickets admitted before this waiter, in {@link testSlotAdmissionOrder} (dead ones reaped on the way);
   *  joins the line when anyone is in it. A waiter whose own ticket is not in the listing yields to every ticket in it. */
  const queueAhead = (): QueuedTicket[] => {
    if (!queueing) return [];
    try {
      ticket?.beat(clock.iso());
      const live = readTestSlotQueue(dir, judge, row => log(JSON.stringify({ ...row, by: label })), ticket?.name);
      if (!ticket && live.length > 0) joinQueue();
      const order = testSlotAdmissionOrder(live, clock.now()), own = ticket?.name;
      const at = own === undefined ? -1 : order.findIndex(t => t.name === own);
      behind = at === -1 ? 0 : order.length - at - 1;
      return at === -1 ? order : order.slice(0, at);
    } catch (error) {
      // Nobody ahead is NOT claimed: queueFailed logs queue_unavailable and stops queueing for this waiter.
      queueFailed(error);
      return [];
    }
  };
  /** Read-only view of each slot's holder: never creates, reclaims or guards a slot file. */
  const slotView = (judgeOpen: boolean): { open: number; free: number; unheld: boolean; holders: QueueHolderView[]; privateSeen: boolean; unproven: boolean } => {
    const view = { open: 0, free: 0, unheld: false, holders: [] as QueueHolderView[], privateSeen: false, unproven: false };
    let granted = 0;
    for (let i = 1; i <= slots; i += 1) {
      const path = join(dir, `slot-${i}.json`);
      try {
        const st = lstatSync(path);
        if (st.isFile() && (st.mode & 0o077) === 0) { view.privateSeen = true; view.holders.push({ slot: i }); granted += 1; continue; }
        const held = st.isFile() ? readTestSlotHolder(path, st) : null;
        const marked = held?.heartbeatIntervalMs !== undefined || held?.workIdentity !== undefined;
        const darwinEnded = judgeOpen && marked && darwinMarkerOwnerEvidence(held!, st.uid, testSlotHolderStale(held!, clock.now(),
          { hostname: host, bootId, isPidAlive, pidNamespace }), clock.now(), darwinWaiter())?.state === "ended";
        if (marked && !darwinEnded) view.unproven = true;
        view.holders.push({ slot: i, label: held?.label, pid: held?.pid, elapsedMs: held ? clock.now() - Date.parse(held.startedAt) : undefined });
        // Only a cadence-less dead holder counts as open here; anything needing exact-tree evidence waits for the head.
        if (judgeOpen && held && (darwinEnded || (!view.unproven && testSlotHolderStale(held, clock.now(), { hostname: host, bootId, isPidAlive, pidNamespace })))) view.open += 1;
        else granted += grantedTo([held ?? {}]);
      } catch (error) {
        // Absent is open; any other failure is a holder we cannot read, reported by name and never counted open.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") view.open += 1;
        else { view.holders.push({ slot: i, label: `unreadable: ${(error as NodeJS.ErrnoException).code ?? String(error)}` }); granted += 1; }
      }
    }
    view.free = view.open;
    view.unheld = granted === 0;
    // W1-T9952: a measured pool is open only as far as CPU still holds one-worker runs (one when nobody holds a slot).
    if (measured && judgeOpen) view.open = Math.min(view.open, granted === 0 ? Math.max(1, cpuAdmission(load(), 0).left) : Math.max(0, cpuAdmission(load(), granted).left));
    return view;
  };
  /** Where this waiter stands, only when its position or the holder set changed since its last report. */
  const queueReport = (ahead: readonly QueuedTicket[]): { fields: Record<string, unknown>; message: string } | undefined => {
    if (!ticket) return undefined;
    const holding = slotView(false).holders;
    const cpuShut = pollState.emptyPool?.cpu.short;
    const key = JSON.stringify([ahead.map(t => t.name), holding.map(h => [h.slot, h.pid, h.label]), cpuShut !== undefined]);
    if (key === lastQueued) return undefined;
    lastQueued = key;
    let eta: QueueEta, history: HoldRecord[] = [];
    try {
      history = readHoldHistory(dir);
      eta = estimateQueueEta({ slots: measured ? Math.max(1, holding.length) : slots, holders: holding, ahead: ahead.map(t => ({ label: t.ticket.label })), history });
    } catch (error) {
      // An unreadable history is an unknown ETA that names why, never a guessed number.
      eta = { basis: `ETA unknown: hold history unreadable (${String(error)})` };
    }
    const position = ahead.length + 1, aheadOf = ahead.map(t => ({ label: t.ticket.label, pid: t.ticket.pid }));
    if (cpuShut !== undefined) eta = { basis: "ETA unknown: no run holds a slot, and the wait is for the host's CPU" };
    const message = cpuShut === undefined ? describeQueuePosition(position, aheadOf, holding, eta) : `test slot: place ${position} in the queue; ${cpuShut}`;
    return { fields: { position, ahead: aheadOf, holding, etaMs: eta.etaMs, etaBasis: eta.basis, message }, message };
  };
  const recordHold = (acquiredAt: number, endedAt: number, held: number): void => {
    if (!queueEnabled) return;
    try { recordTestSlotHold(dir, { label, heldMs: endedAt - acquiredAt, concurrency: held, endedAt: clock.iso() }, slots); }
    catch (error) { cleanupLog({ step: "test_slot.hold_history_failed", label, error: String(error) }); }
  };
  try {
    return yield* waitForSlot();
  } catch (error) {
    // Uncoordinated is still a run: the named slot_unavailable outcome, never a refusal.
    const concurrency = sized();
    return unslotted("slot_unavailable", concurrency,
      `test slot UNAVAILABLE (${dir}: ${String((error as Error)?.message ?? error)}); ran unslotted at --test-concurrency=${concurrency}`);
  } finally {
    // Acquired, past the bound, unavailable or abandoned: the ticket never outlives this acquisition.
    dropTicket();
    giveCpuPlaceBack();
    opts.proofCpu?.leave();
  }
  /**
   * W1-T19776: the loop below judges the holder of a slot only when the other holders leave room for this run. Two dead
   * holders on a full host each close the other's slot, so neither was ever judged. A silent holder with a marker is
   * judged here in that case, by the owner release and its unchanged evidence rules.
   */
  function releaseEndedPeer(path: string, slot: number, held: TestSlotHolder): void {
    if (parentPolicy || held.workIdentity !== "reservation-marker-v1" || !holderPidProbeable(held, { hostname: host, pidNamespace }) ||
        endedSessionScanSpacing(held, clock.now()) === undefined || !held.ownerNonce || !held.processStart ||
        (cpuShort(slot) ?? memoryShort(slot)) === undefined) return;
    const result = releaseTestSlotForOwner(path, { ownerNonce: held.ownerNonce, pid: held.pid, processStart: held.processStart },
      { treeProbe, isPidAlive, hostname: host, bootId, pidNamespace, log, clock });
    if (result.outcome === "refused") observeOnce(`peer:${slot}:${held.ownerNonce}:${result.reason}`, { step: "test_slot.reclaim_withheld", label, slot,
      pid: held.pid, holder: held.label, ownerNonce: held.ownerNonce, processStart: held.processStart, reason: result.reason }, { path, ownerPid: held.pid });
  }
  function* waitForSlot(): Generator<number, TestSlotLease> {
    /** Time spent waiting for CPU while a slot stood open: the slot's wait bound does not run meanwhile. */
    let cpuWaitedMs = 0;
    for (;;) {
      poll += 1;
      delete pollState.emptyPool;
      let cpuAsked = false, cpuShut = false;
      // W1-T9950: only the queue's head — or a waiter with fewer live tickets ahead than open slots — touches a slot.
      // W1-T11915: "ahead" is the admission order (cheapest first, aged by wait); the open-slot rule is unchanged.
      const ahead = queueAhead();
      const view = ahead.length > 0 ? slotView(true) : undefined;
      const holders: string[] = [];
      // W1-T18487: a proof the CPU line decides for waits here only while other work past its bound is ahead, or while the
      // proofs ahead could fill every slot nobody holds.
      const others = ahead.filter(t => t.ticket.reviewProof !== true).length;
      const cpuFull = view?.unheld ? emptyPoolShort() : undefined;
      // W1-T12303: CPU that comes back opens several slots at once, and the first poll to see it need not be the head's. So a
      // run this pool held yields to a waiter that still polls ahead of it. A ticket nobody polls with yet holds no one.
      const headFirst = view?.unheld && pollState.heldWhileEmpty && clock.now() - startedAt < waitBoundMs &&
        ahead.some(t => clock.now() - Date.parse(t.ticket.heartbeatAt) <= TEST_SLOT_SILENT_BEATS * t.ticket.heartbeatIntervalMs);
      if (view && (headFirst || (cpuLineDecides() ? (others > 0 && others >= view.open) || ahead.length >= view.free : ahead.length >= view.open))) {
        // Fail closed while yielding: what this poll saw only adds to what the last admitted poll derived.
        if (view.privateSeen) privateRequired = true;
        if (view.unproven) reservedWorkUnproven = true;
        holders.push(`queued behind ${ahead.length} waiter(s) admitted first with ${view.open} slot(s) open`, ...(cpuFull === undefined ? [] : [cpuFull]));
      } else {
      privateRequired = basePrivate || cleanupIncomplete;
      reservedWorkUnproven = false;
      headroomRead = false;
      // Recover only our own, privately inspected dead holders BEFORE calculating memory.
      // Otherwise a dead peer closes the free slot beside it, or its old projection collides
      // with the replacement. Public metadata alone never authorizes foreign recovery.
      for (let i = 1; i <= slots; i += 1) {
        const path = join(dir, `slot-${i}.json`);
        try {
          const st = lstatSync(path);
          if (st.isFile() && (st.mode & 0o077) === 0) privateRequired = true;
          else if (st.isFile()) {
            const held = readTestSlotHolder(path, st);
            if (held?.heartbeatIntervalMs !== undefined || held?.workIdentity !== undefined) reservedWorkUnproven = true;
            if (held) releaseEndedPeer(path, i, held);
          }
          if (!privateWriter) continue;
          const mutation = takeMutation(path);
          if (mutation.state !== "acquired") continue;
          try { recoverPrivateSlot(path, i, st); } finally { finishMutation(mutation); }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(JSON.stringify({ step: "test_slot.owner_recovery_refused", slot: i, error: String(error) }));
        }
      }
      /** Only an open slot asks for CPU: a proof that waits for a held slot would keep a CPU place from everyone else. */
      const cpuClosed = (i: number, path: string): boolean => {
        if (!opts.proofCpu || cpuPlace !== undefined || existsSync(path)) return false;
        cpuAsked = true;
        cpuPlace = opts.proofCpu.tryTake();
        if (cpuPlace !== undefined) return false;
        cpuShut = true;
        holders.push(`slot ${i} is open; waiting in line for CPU`);
        return true;
      };
      for (let i = 1; i <= slots && !cpuShut; i += 1) {
        const path = join(dir, `slot-${i}.json`);
        // W1-T18487: every waiting proof looks once a second now, so it asks before it takes the slot's guard.
        if (cpuLineDecides() && memoryShort(i) === undefined && cpuClosed(i, path)) break;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const mutation = takeMutation(path);
          if (mutation.state !== "acquired") {
            // The usable shared parent was inspected already; failed guard acquisition
            // cannot prove no private coordination exists, including after guard creation.
            privateRequired = true; holders.push(`slot ${i}: mutation pending; coordination UNKNOWN`); break;
          }
          let admittedLease: TestSlotLease | undefined;
          try {
          // Memory first, with no existence check: a slot's own record never counts against it, so whenever reclaiming
          // a dead holder there could open a slot, this passes and the reclaim below runs.
          const short = cpuShort(i) ?? memoryShort(i);
          if (short !== undefined) {
            if (!holders.includes(short)) holders.push(short);
            break;
          }
          if (cpuClosed(i, path)) break;
          let openedFd: number | undefined;
          let removeCapacity: (() => void) | undefined;
          let createdRecord: TestSlotHolder | undefined;
          let writeOwnedRecord: ((body: string) => void) | undefined;
          try {
            const cpuGrant = Math.min(maximum, measured ? cpuFor(i).cpu.concurrency : testRunConcurrency(load(), slots));
            concurrency = perFile === undefined ? cpuGrant : sized(namedPeaks(othersThan(i)), cpuGrant);
            const admission = admissionOf(i);
            const ownedRecord = structuredClone(record()), body = JSON.stringify(ownedRecord);
            if (privateWriter && (Buffer.byteLength(body) > 1024 * 1024 ||
              [concurrency, ownPeak() ?? 0].some(n => !Number.isSafeInteger(n) || n < 0))) throw new Error("private slot record or capacity exceeds its bound");
            createdRecord = ownedRecord;
            // Ownership bytes (including nonce, labels and paths) are private through EVERY hard link.
            // Peers observe only the capacity projection's bounded name and inode metadata.
            const fd = openSync(path, "wx+", 0o600); openedFd = fd;
            if (!privateWriter) fchmodSync(fd, 0o644); // Legacy writer only; private v1 is never widened.
            const writeRecord = (body: string): void => {
              const bytes = Buffer.from(body); let offset = 0;
              while (offset < bytes.length) {
                const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
                if (written < 1) throw new Error("test slot record write made no progress");
                offset += written;
              }
              ftruncateSync(fd, bytes.length);
              futimesSync(fd, clock.date(), clock.date());
            };
            writeOwnedRecord = writeRecord;
            writeRecord(body);
            removeCapacity = privateWriter ? publishSlotCapacity(path, fd, i, ownedRecord) : undefined;
            const waitedMs = clock.now() - startedAt;
            if (announced || ticket) log(JSON.stringify({ step: "test_slot.acquired", label, slot: i, waitedMs, dir, ticketed: ticket !== undefined, aheadAtAcquire: ahead.length, ...ticketPrice(opts.costMs), concurrency, admission }));
            const acquiredAt = clock.now();
            let held = true;
            let closed = false;
            let leaveExit = (): void => {};
            let exiting = false;
            /** W1-T18338: set while an ended hold waits for the slot's guard; the record stays ours until it is gone. */
            let releaseRetry: NodeJS.Timeout | undefined;
            let endedAt: number | undefined;
            let retryMs = TEST_SLOT_RELEASE_RETRY_MS, releaseReported = false, refreshReported = false;
            const close = (): void => {
              if (closed) return;
              closed = true;
              clearTimeout(releaseRetry);
              leaveExit();
              closeSync(fd);
            };
            const stillOwnsRecord = (): boolean => {
              const open = fstatSync(fd), current = lstatSync(path);
              if (!current.isFile() || current.isSymbolicLink() || current.dev !== open.dev || current.ino !== open.ino || open.size < 1 || open.size > 1024 * 1024) return false;
              const bytes = Buffer.alloc(open.size);
              if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return false;
              const holder = parseTestSlotHolder(bytes.toString("utf8"));
              return holder?.ownerNonce === ownerNonce && holder.pid === (opts.pid ?? process.pid) && sameHost(holder.host, host());
            };
            const parentClaim = JSON.stringify({ path, pid: process.pid, nonce: ownerNonce, start: processStart, concurrency });
            const proofCpu = cpuPlace;
            cpuPlace = undefined;
            // W1-T18340: a command can return while its proof still runs, and then no `finally` releases the slot.
            // INVARIANT marked-work-keeps-its-slot: a work identity covers a tree that can outlive this process.
            if (!privateWriter && (opts.pid ?? process.pid) === process.pid) leaveExit = releaseSlotAtExit(() => {
              exiting = true;
              try { if (endedAt !== undefined || readTestSlotHolder(path, fstatSync(fd))?.workIdentity === undefined) admittedLease?.release(); }
              catch (error) { cleanupLog({ step: "test_slot.release_failed", label, path, error: String(error) }); }
            });
            return admittedLease = {
              outcome: "acquired", executionAllowed: true, concurrency, waitedMs, ...(proofCpu ? { proofCpu } : {}),
              ...(pollState.emptyPool ? { cpuObservation: pollState.emptyPool.observation } : {}),
              ...((opts.pid ?? process.pid) === process.pid && sameHost(host(), hostname()) && processStart ? {
                childEnvironment: { [TEST_SLOT_PARENT_ENV]: parentClaim,
                  [TEST_SLOT_DIR_ENV]: dir, NODE_COMPILE_CACHE: join(dir, "node-compile-cache") },
                ...(privateWriter ? {} : { heartbeat: { path, ownerNonce, pid: process.pid, processStart, host: host(),
                  bootId: ownedRecord.bootId, pidNs: ownedRecord.pidNs, ownerUid: ownedRecord.ownerUid,
                  intervalMs: TEST_SLOT_HEARTBEAT_MS, coverageEnvironment: { [TEST_SLOT_RUN_ENV]: parentClaim } } }),
              } : {}),
              note: `host-wide test slot ${i}/${slots} (${scope}: ${dir})` +
                `${announced ? `, after waiting ${Math.round(waitedMs / 1000)}s` : ""}; --test-concurrency=${concurrency}, niced${basisNote}; ${describeAdmission(admission)}`,
              reviewWaits: () => {
                if (!queueEnabled) return false;
                try { return readTestSlotQueue(dir, judge, row => log(JSON.stringify({ ...row, by: label }))).some(t => t.ticket.reviewProof === true); }
                catch (error) {
                  // An unreadable line names no review; the holder keeps its slot, as it did before anyone could ask.
                  cleanupLog({ step: "test_slot.queue_unavailable", label, dir: testSlotQueueDir(dir), error: String(error) });
                  return false;
                }
              },
              refresh: () => {
                if (!held || endedAt !== undefined) return;
                const refreshMutation = acquireSlotMutation(path);
                if (refreshMutation.state !== "acquired") {
                  log(JSON.stringify({ step: "test_slot.refresh_deferred", label, path })); return;
                }
                try {
                  if (!stillOwnsRecord()) { held = false; close(); cleanupLog({ step: "test_slot.refresh_lost", label, path }); return; }
                  const current = readTestSlotHolder(path, fstatSync(fd));
                  if (!current) throw new Error("owned reservation became unreadable during refresh");
                  writeRecord(JSON.stringify({ ...current, heartbeatAt: clock.iso() }));
                  refreshReported = false;
                } catch (error) {
                  // The record is still there: a hold forgotten here could never be given back while this process lives.
                  if (!privateWriter && (error as NodeJS.ErrnoException).code !== "ENOENT") {
                    if (!refreshReported) cleanupLog({ step: "test_slot.refresh_failed", label, path, error: String(error) });
                    refreshReported = true;
                    return;
                  }
                  held = false; close(); cleanupLog({ step: "test_slot.refresh_failed", label, path, error: String(error) });
                } finally { finishMutation(refreshMutation); }
              },
              release: () => {
                if (!held) return;
                endedAt ??= clock.now();
                let lastError: unknown, guardBusy = false, recordGone = false;
                // BACKSTOP: three immediate attempts cover a transient read/unlink failure, never an unbounded wait.
                for (let n = 0; n < (exiting ? TEST_SLOT_EXIT_RELEASE_TRIES : 3); n += 1) {
                  const releaseMutation = acquireSlotMutation(path);
                  guardBusy = releaseMutation.state !== "acquired";
                  if (releaseMutation.state !== "acquired") {
                    lastError = new Error("slot mutation pending during release");
                    if (exiting) sleepSync(10);
                    continue;
                  }
                  try {
                    if (!stillOwnsRecord()) {
                      held = false; close();
                      cleanupLog({ step: privateWriter ? "test_slot.release_lost" : "test_slot.release_failed", label, path,
                        reason: "owner identity no longer matches; replacement preserved" });
                      return;
                    }
                    // Metadata first: on failure the canonical anchor remains occupied/recoverable.
                    removeCapacity?.();
                    const ours = (h: TestSlotHolder) => h.pid === (opts.pid ?? process.pid) && sameHost(h.host, host()) && h.ownerNonce === ownerNonce;
                    const result = privateWriter ? reclaimPrivateTestSlot(path, fstatSync(fd), ours, () => {})
                      : reclaimStaleLock(path, { parseHolder: parseTestSlotHolder, isStale: ours, onReclaim: () => {}, onLostReclaim: () => {} });
                    held = false; close();
                    if (result.outcome !== "reclaimed" && result.outcome !== "missing") cleanupLog({ step: "test_slot.release_lost", label, path });
                    else if (!exiting) recordHold(acquiredAt, endedAt, concurrency); // A hold cut short by an exit is no measure of the work.
                    return;
                  } catch (error) {
                    // Preserve the latest failure for the bounded terminal cleanup receipt.
                    lastError = error;
                    recordGone = (error as NodeJS.ErrnoException).code === "ENOENT";
                  }
                  finally { finishMutation(releaseMutation); }
                }
                // W1-T18338: giving up here would leave this living process's record in place, and no sweep may free that. So the
                // hold ends when a later try succeeds. A waiter that polls holds the guard for milliseconds; any other failure
                // waits twice as long each time.
                if (!recordGone && !privateWriter && !exiting) {
                  clearTimeout(releaseRetry);
                  retryMs = guardBusy ? TEST_SLOT_RELEASE_RETRY_MS : Math.min(retryMs * 2, TEST_SLOT_RELEASE_RETRY_MAX_MS);
                  if (!releaseReported) cleanupLog({ step: "test_slot.cleanup_incomplete", label, path, retryMs, error: String(lastError) });
                  releaseReported = true;
                  releaseRetry = setTimeout(() => admittedLease?.release(), retryMs).unref();
                  return;
                }
                const terminalMutation = acquireSlotMutation(path);
                try {
                  if (terminalMutation.state === "acquired" && privateWriter && stillOwnsRecord()) {
                    writeRecord(JSON.stringify({ ...ownedRecord, heartbeatAt: clock.iso(), releaseRequestedAt: clock.iso() }));
                  }
                } catch (error) {
                  // A failed terminal write stays occupied and is named in cleanup_incomplete below.
                  lastError = error;
                }
                finally {
                  if (terminalMutation.state === "acquired") finishMutation(terminalMutation);
                  held = false; close();
                }
                cleanupLog({ step: "test_slot.cleanup_incomplete", label, path, ownerRecoveryRequired: true, error: String(lastError) });
              },
            };
          } catch (error) {
            if (openedFd !== undefined) {
              try {
                let metadataRemoved = !(error instanceof SlotCapacityCleanupError);
                try { removeCapacity?.(); }
                catch (cleanupError) {
                  metadataRemoved = false;
                  cleanupLog({ step: "test_slot.capacity_rollback_incomplete", label, path, error: String(cleanupError) });
                }
                if (metadataRemoved && privateWriter) {
                  // Exclusive creation + pinned original fd authorizes OUR empty/partial unpublished rollback.
                  reclaimPrivateTestSlot(path, fstatSync(openedFd), h => h.ownerNonce === ownerNonce, () => {}, true);
                } else if (privateWriter && createdRecord && writeOwnedRecord) {
                  writeOwnedRecord(JSON.stringify({ ...createdRecord, heartbeatAt: clock.iso(), releaseRequestedAt: clock.iso() }));
                }
              }
              finally { closeSync(openedFd); }
            }
            // Only "someone holds it" is a slot answer; anything else is the outer slot_unavailable.
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
          const capacity = observeSlotCapacity(path, i);
          const currentStat = (() => {
            try { return lstatSync(path); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return undefined; }
          })();
          if (currentStat?.isDirectory()) throw new Error("test slot path is a directory, not a reservation file");
          if (currentStat && !currentStat.isFile()) { holders.push(`slot ${i}: non-file reservation UNKNOWN`); break; }
          const privateRecord = currentStat !== undefined && (currentStat.mode & 0o077) === 0;
          if (privateRecord) privateRequired = true;
          // Cross-account observers cannot inspect private authority. Never infer permission to delete it
          // from public metadata, even if its heartbeat is old. Owner-lane release/recovery is required.
          if (privateRecord && (capacity.state !== "observed" || currentStat!.uid !== process.getuid?.())) {
            holders.push(`slot ${i}: private owner; ${capacity.state === "observed" ? "peer capacity observed" : "capacity UNKNOWN"}; owner-lane release required`);
            break;
          }
          if (privateRecord) {
            if (recoverPrivateSlot(path, i, currentStat!)) continue;
            holders.push(`slot ${i}: private owner still occupied; owner-lane release required`);
            break;
          }
          let quiescent: { held: TestSlotHolder; evidence: ReservedTreeEvidence } | undefined;
          let agedHold: TestSlotHoldAge | undefined;
          /** W1-T11809: a retained foreign hold aged past its bound is UNKNOWN — one row and one line, never a release. */
          const retainUnknown = (held: TestSlotHolder, probeReason?: string, namespaceProbeReason?: string): false => {
            agedHold = judgeTestSlotHoldAge(held, { hostname: host(), bootId: bootId(), pidNs: pidNamespace(), cgroupNs: cgroupNamespace(),
              slotDir: dir, slot: i, probeReason, namespaceProbeReason }, clock.now());
            if (agedHold === undefined || !agedHold.aged) return false; // Local, proven ended, or still within its bound.
            const key = `aged:${i}:${held.ownerNonce}`;
            if (observed.has(key)) return false;
            observeOnce(key, { step: "test_slot.owner_aged", label, ...agedHold,
              decision: "retained: an aged foreign hold is UNKNOWN, never released by heartbeat age" }, { path, ownerPid: held.pid });
            (say ?? ((line: string) => void process.stderr.write(`${line}\n`)))(`test slot ${i}: ${agedHold.holder} (pid ${held.pid} on ${agedHold.host}) is UNKNOWN, ` +
              `aged ${ageText(agedHold.ageMs)} with no beat for ${ageText(agedHold.silentMs)}; missing: ${agedHold.missingEvidence.join("; ")}; ` +
              `the hold is kept. Recover it from the owner lane: ${agedHold.recovery}`);
            return false;
          };
          const probeAgedNamespace = (held: TestSlotHolder, probeReason?: string): boolean => {
            const age = judgeTestSlotHoldAge(held, { hostname: host(), bootId: bootId(), pidNs: pidNamespace(),
              slotDir: dir, slot: i }, clock.now());
            if (age === undefined || age.aged === false || age.bootIdMatch !== true || !/^pid:\[[0-9]+\]$/.test(held.pidNs ?? "")) return retainUnknown(held, probeReason);
            let evidence: ReservedTreeEvidence;
            try { evidence = (opts.pidNamespaceProbe ?? probeRecordedPidNamespace)(structuredClone(held)); }
            catch (error) { evidence = { state: "unknown", coverage: "pid-namespace-ended", reason: `pid namespace probe failed: ${String(error)}` }; }
            if (evidence.state === "ended") { quiescent = { held, evidence }; return true; }
            if (!/^proc:[0-9]+$/.test(held.processStart ?? "")) return retainUnknown(held, probeReason, evidence.reason);
            // W1-T12825: one kernel clock spans every pid namespace on a boot, so a missing start rules out the owner.
            let scan: ProcessStartScan;
            try {
              // The default scan reads THIS kernel: it speaks only for a record of this kernel's own boot id.
              scan = opts.processStartScan?.() ?? (held.bootId === readBootId() ? scanProcessStarts()
                : { complete: false, reason: "record boot id is not this kernel's" });
            } catch (error) { scan = { complete: false, reason: `process start scan failed: ${String(error)}` }; }
            if (!scan.complete) return retainUnknown(held, probeReason, `${evidence.reason}; process start scan: ${scan.reason}`);
            if (scan.starts.has(held.processStart!)) {
              let owner: RecordedOwnerScan;
              try { owner = opts.recordedOwnerScan?.(structuredClone(held)) ?? (held.bootId === readBootId() ? scanRecordedOwner(held)
                : { complete: false, reason: "record boot id is not this kernel's" }); }
              catch (error) { owner = { complete: false, reason: `recorded owner scan failed: ${String(error)}` }; }
              if (!owner.complete) return retainUnknown(held, probeReason, `${evidence.reason}; recorded owner scan: ${owner.reason}`);
              if (owner.live) return retainUnknown(held, probeReason,
                `${evidence.reason}; process start scan: a process started at ${held.processStart} is live in the recorded namespace and pid`);
            }
            // A reparented descendant can outlive the owner even when the namespace probe is inconclusive.
            let markers: ReservationMarkerScan;
            try {
              markers = opts.reservationMarkerScan?.(structuredClone(held)) ?? (held.bootId === readBootId() ? scanReservationMarkers(held)
                : { complete: false, reason: "record boot id is not this kernel's" });
            } catch (error) { markers = { complete: false, reason: `reservation marker scan failed: ${String(error)}` }; }
            if (!markers.complete || markers.carriers.length > 0) {
              return retainUnknown(held, probeReason, `${evidence.reason}; process start scan: no live owner with recorded start ${held.processStart}; ` +
                `reservation marker scan: ${markers.complete ? `pid ${markers.carriers.join(",")} carries the marker` : markers.reason}`);
            }
            quiescent = { held, evidence: { state: "ended", complete: true,
              coverage: evidence.state === "live" ? "boot-start-and-marker-scan" : "boot-start-scan",
              reason: `no live owner on boot ${held.bootId} with recorded start ${held.processStart} and none of ${markers.scanned} checked process(es) carries its marker`,
              reservation: testSlotReservationIdentity(held) } };
            return true;
          };
          const reclaim = reclaimStaleLock(path, {
            parseHolder: parseTestSlotHolder,
            isStale: (held) => {
              quiescent = undefined;
              agedHold = undefined;
              const myNs = pidNamespace();
              const foreignPidNamespace = sameHost(held.host, host()) && held.pidNs !== undefined && myNs !== undefined && held.pidNs !== myNs;
              const scope = held.cgroupScope;
              const completeCgroupIdentity = scope?.dedicated === true && dedicatedScopePath(scope.path) && !loginSessionScopePath(scope.path) &&
                Number.isSafeInteger(scope.dev) && scope.dev! >= 0 && Number.isSafeInteger(scope.ino) && scope.ino! >= 0 &&
                typeof scope.cgroupNs === "string" && scope.cgroupNs.length > 0;
              if (foreignPidNamespace && completeCgroupIdentity) {
                const evidence = observeReservedTree(held, cgroupIdentityProbe);
                if (evidence.state === "ended") { quiescent = { held, evidence }; return true; }
                observeOnce("cgroup-identity:" + i + ":" + held.ownerNonce + ":" + evidence.state + ":" + evidence.reason, { step: "test_slot.reclaim_withheld", label,
                  slot: i, pid: held.pid, holder: held.label, ownerNonce: held.ownerNonce, processStart: held.processStart,
                  evidence: evidence.state, coverage: evidence.coverage, reason: evidence.reason }, { path, ownerPid: held.pid });
                // A complete identity never falls through to heartbeat age; only an unobservable tree is UNKNOWN.
                return evidence.state === "unknown" && probeAgedNamespace(held, evidence.reason);
              }
              const pidStale = testSlotHolderStale(held, clock.now(), { hostname: host, bootId, isPidAlive, pidNamespace });
              const cadence = held.heartbeatIntervalMs;
              const local = sameHost(held.host, host()) && !(held.pidNs !== undefined && myNs !== undefined && held.pidNs !== myNs);
              // A cadence-less record keeps the pid probe; a foreign one its boot id (the lease only without one).
              const recordedCadence = cadence !== undefined && Number.isSafeInteger(cadence) && cadence > 0;
              if (!local) return pidStale || probeAgedNamespace(held);
              // A pid recorded under an earlier boot names nothing in this kernel, whether or not some process holds that
              // number now, so the boot change decides first, before any pid or heartbeat reading.
              const earlierBoot = earlierBootEvidence(held, bootId(), myNs);
              if (earlierBoot) { quiescent = { held, evidence: earlierBoot }; return true; }
              if (!recordedCadence && held.workIdentity === undefined) return pidStale;
              reservedWorkUnproven = true;
              const silentMs = clock.now() - Date.parse(held.heartbeatAt);
              if (recordedCadence && silentMs > TEST_SLOT_SILENT_BEATS * cadence!) {
                observeOnce(`silent:${i}:${held.ownerNonce}`, { step: "test_slot.heartbeat_silent", label, slot: i, pid: held.pid, holder: held.label,
                  heartbeatAt: held.heartbeatAt, heartbeatIntervalMs: cadence, silentMs, decision: "retained: a missed beat is diagnostic, never quiescence" });
              }
              if (!pidStale) return false;
              // The owner pid is gone or reused: only exact-tree terminal evidence (darwin: pid and lease) frees its capacity.
              const evidence = quiescentScanEvidence(path, held, darwinMarkerOwnerEvidence(held, currentStat?.uid, true, clock.now(), darwinWaiter()) ??
                (held.ownerUid === currentStat?.uid && held.ownerUid === process.getuid?.() &&
                held.bootId === bootId() && held.pidNs === myNs && testSlotReservationIdentity(held) !== undefined
                ? observeReservedTree(held, treeProbe)
                : { state: "unknown" as const, coverage: "none", reason: "owner identity unknown or host/boot/namespace/uid differs" }), clock, isPidAlive);
              if (evidence.state === "ended") { quiescent = { held, evidence }; return true; }
              observeOnce(`withheld:${i}:${held.ownerNonce}:${evidence.state}:${evidence.reason}`, { step: "test_slot.reclaim_withheld", label, slot: i,
                pid: held.pid, holder: held.label, ownerNonce: held.ownerNonce, processStart: held.processStart,
                evidence: evidence.state, coverage: evidence.coverage, reason: evidence.reason }, { path, ownerPid: held.pid });
              return false;
            },
            onReclaim: (detail) => {
              if (quiescent === undefined) {
                console.error(`[reclaimStaleLock] ${detail.lockPath}: reclaiming stale holder before unlink: ${detail.raw}`);
                return;
              }
              const { held, evidence } = quiescent;
              log(JSON.stringify({ step: "test_slot.reclaimed_quiescent", label, slot: i, pid: held.pid, holder: held.label,
                ownerNonce: held.ownerNonce, processStart: held.processStart, bootId: held.bootId, pidNs: held.pidNs,
                cgroupIdentity: held.cgroupScope?.dev !== undefined ? { path: held.cgroupScope.path, dev: held.cgroupScope.dev,
                  ino: held.cgroupScope.ino, cgroupNs: held.cgroupScope.cgroupNs } : undefined,
                reservation: testSlotReservationIdentity(held),
                coverage: evidence.coverage, reason: evidence.reason, scans: evidence.scans, spacing_ms: evidence.spacingMs,
                silentMs: clock.now() - Date.parse(held.heartbeatAt) }));
              clearQuiescentScan(quiescentScanPath(path));
            },
            onLostReclaim: () => {},
          }, {
            openSync, readFileSync, closeSync, fstatSync, statSync: lstatSync,
            unlinkSync: name => {
              if (quiescent && currentStat) unlinkObservedTestSlot(path, currentStat, quiescent.held);
              else unlinkSync(name);
            },
          });
          if (reclaim.outcome === "live") {
            const unknown = agedHold?.aged ? ` UNKNOWN (aged ${ageText(agedHold.ageMs)})` : "";
            holders.push(`slot ${i}: pid ${reclaim.holder.pid} on ${reclaim.holder.host} (${reclaim.holder.label})${unknown}`);
            break;
          }
          } finally {
            if (!finishMutation(mutation) && admittedLease) {
              admittedLease.executionAllowed = false;
              admittedLease.note = "NOT_RUN: slot mutation guard cleanup is incomplete; owner-lane recovery required";
              admittedLease.release();
            }
          }
        }
      }
      }
      joinQueue();
      // A peer took the slot between the look and the take, or this poll reached no open slot: hold no CPU turn meanwhile.
      giveCpuPlaceBack();
      if (!cpuAsked) opts.proofCpu?.leave();
      const waitedMs = clock.now() - startedAt, boundMs = waitBoundMs + cpuWaitedMs;
      const saturated = judgedEmptyPool();
      if (waitedMs >= boundMs && saturated?.cpu.short !== undefined) {
        recordWait({ step: "test_slot.over_capacity", label, waitedMs, holders, emptyPool: saturated.cpu });
        const lease: OverCapacityLease = { outcome: "over_capacity", executionAllowed: false, concurrency: 1, waitedMs, cpuObservation: saturated.observation,
          note: `NOT_RUN: OVER_CAPACITY after ${Math.round(waitedMs / 1000)}s; ${saturated.cpu.short}`, refresh: () => {}, release: () => {} };
        return lease as unknown as TestSlotLease;
      }
      if (waitedMs >= boundMs && !cpuShut) {
        recordWait({ step: "test_slot.wait_bound_exceeded", label, waitedMs, holders });
        return unslotted("wait_bound_exceeded", 1,
          `test slot WAIT BOUND EXCEEDED after ${Math.round(waitedMs / 1000)}s (${holders.join("; ")}); ran UNSLOTTED at --test-concurrency=1`);
      }
      // The first report rides on the one `waiting` row; each later change is its own `test_slot.queued` row.
      const report = queueReport(ahead);
      if (!announced) {
        announced = true;
        recordWait({ step: "test_slot.waiting", label, dir, holders, ...report?.fields });
      } else if (report) log(JSON.stringify({ step: "test_slot.queued", label, ...report.fields }));
      if (report) say?.(report.message);
      if (cpuShut) {
        const from = clock.now();
        yield Math.min(pollMs, PROOF_CPU_ADMISSION_POLL_MS);
        cpuWaitedMs += clock.now() - from;
      } else yield Math.min(pollMs, Math.max(0, boundMs - waitedMs));
    }
  }
}

/** A static stage's admission (W1-T9951): memory headroom against named peaks, never a suite ticket or slot count. */
export interface StaticAdmission {
  /** `slot`: private coordination or an unreadable peer handed the judgment to {@link acquireTestSlot}. */
  /** `exceeds_host_memory` (W1-T15479): the stage's own peak exceeds the host's total memory, so it runs at once. */
  outcome: "admitted" | "inherited" | "open" | "wait_bound_exceeded" | "exceeds_host_memory" | "slot";
  executionAllowed: boolean;
  waitedMs: number;
  note: string;
  /** Names this admission's slot directory to a child, so a nested static stage finds the record that covers it. */
  childEnvironment?: Record<string, string>;
  release(): void;
}

/** One peak a static admission's scan counted: a slot's, or a static record's with when (if ever) it was admitted. */
interface CountedPeak { bytes: number; slot: boolean; admittedAtMs?: number }

const SLOT_RECORD = /^slot-[1-9][0-9]*\.json$/;

/**
 * Admit one static stage (a cold `tsc`, a lint) whose cost is memory, not suite fan-out. Its record
 * (`static-<nonce>.json` beside the slot records) names `memoryBytes`, so a later static stage counts it. It
 * opens when the headroom holds this peak beside every live suite holder's and every earlier or running
 * static stage's named peak — the rule `memoryShort` applies to a slot. With no memory reading it opens and says
 * so. A static record held by an ANCESTOR (the author whose step this is) already covers this process.
 */
export function admitStaticWork(label: string, opts: TestSlotOptions & { memoryBytes: number }): StaticAdmission {
  const startedAt = (opts.clock ?? systemClock).now();
  const run = staticAdmission(label, opts, opts.memoryHeadroom ?? (() => readMemoryHeadroom(undefined, {
    platform: opts.platform, vmStat: opts.vmStat ?? readVmStat,
  })));
  let next = run.next();
  while (!next.done) {
    (opts.sleep ?? sleepSync)(next.value);
    next = run.next();
  }
  return "slotReason" in next.value ? staticSlotAdmission(next.value.slotReason, acquireTestSlot(label, opts), opts, startedAt) : next.value;
}

/** {@link admitStaticWork} on a daemon path (W1-T14145): the wait yields the event loop and darwin's vm_stat is awaited. */
export async function admitStaticWorkAsync(label: string, opts: Omit<TestSlotOptions, "sleep"> & { memoryBytes: number }): Promise<StaticAdmission> {
  const startedAt = (opts.clock ?? systemClock).now();
  const darwin = darwinHeadroom(opts);
  const refresh = async (): Promise<void> => {
    if (!darwin.active) return;
    const report = opts.vmStat ? opts.vmStat() : await readVmStatAsync();
    darwin.feed(() => report);
  };
  const run = staticAdmission(label, opts, darwin.opts.memoryHeadroom ?? (() => readMemoryHeadroom()));
  await refresh();
  let next = run.next();
  while (!next.done) {
    await sleepAsync(next.value);
    await refresh();
    next = run.next();
  }
  return "slotReason" in next.value ? staticSlotAdmission(next.value.slotReason, await acquireTestSlotAsync(label, opts), opts, startedAt) : next.value;
}

function staticSlotAdmission(why: string, lease: TestSlotLease, opts: Pick<TestSlotOptions, "clock">, startedAt: number): StaticAdmission {
  return { outcome: "slot", executionAllowed: testSlotExecutionAllowed(lease), waitedMs: (opts.clock ?? systemClock).now() - startedAt,
    note: `${why}; ${lease.note}`, ...(lease.childEnvironment ? { childEnvironment: lease.childEnvironment } : {}), release: () => lease.release() };
}

/**
 * W1-T18591: one admitted static stage's memory place, handed on by merge checks that run one after another, so a line of
 * them waits for memory once. A place is handed on only as it was admitted: a stage that ran without its room, or that
 * needs more than the place holds, is admitted on its own.
 */
export class StaticPlace {
  private held?: { admission: StaticAdmission; memoryBytes: number };

  /** The place, when one is held that is large enough; a smaller one is given back. */
  take(memoryBytes: number): StaticAdmission | undefined {
    const held = this.held;
    if (held === undefined || held.memoryBytes < memoryBytes) { this.release(); return undefined; }
    this.held = undefined;
    return { ...held.admission, waitedMs: 0 };
  }

  /** Keep what an ended stage held, for the next in line. */
  keep(admission: StaticAdmission, memoryBytes: number): void {
    this.release();
    if (admission.outcome === "admitted") this.held = { admission, memoryBytes };
    else admission.release();
  }

  release(): void {
    this.held?.admission.release();
    this.held = undefined;
  }
}

/** W1-T15179 — a live static admission record (`static-<nonce>.json`): who holds it and the peak it named. */
export interface LiveStaticWork { name: string; label: string; pid: number; processStart?: string; memoryBytes: number; admitted: boolean; holdsMerge?: true }

/**
 * W1-T15179 — the live static records beside the slot records, judged live as {@link admitStaticWork}'s own scan
 * judges them (same host and namespace: the pid and its start; another: the boot id, or the lease). The host memory
 * projection charges each admitted one its unrealized peak, and one a merge waits for its whole peak while it waits. Absent directory: none. Unreadable: `unread`, said.
 */
export function readLiveStaticWork(opts: Pick<TestSlotOptions, "dir" | "hostname" | "bootId" | "isPidAlive" | "pidNamespace" | "clock" | "platform" | "processStartScan" | "pidNamespaceListing"> = {}):
  { records: LiveStaticWork[] } | { unread: string } {
  const host = opts.hostname ?? hostname, bootId = opts.bootId ?? (() => readBootId());
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive, pidNamespace = opts.pidNamespace ?? (() => readPidNamespace());
  let dir: string, names: string[];
  try {
    dir = opts.dir ?? resolveTestSlotDir().dir;
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: [] };
    return { unread: `static records unreadable: ${String((error as Error)?.message ?? error)}` };
  }
  const now = (opts.clock ?? systemClock).now(), records: LiveStaticWork[] = [];
  const foreign: { name: string; st: Stats; text: string; held: TestSlotHolder & { admittedAt?: string }; memoryBytes: number }[] = [];
  for (const name of names.sort()) {
    if (!STATIC_RECORD.test(name)) continue;
    let held: (TestSlotHolder & { admittedAt?: string }) | null, st: Stats, text: string | null;
    try {
      const path = join(dir, name);
      st = lstatSync(path);
      text = st.isFile() ? readTestSlotRecordText(path, st) : null;
      held = text === null ? null : parseTestSlotHolder(text);
    } catch (error) {
      void error; // Gone or unreadable between the listing and the read: it names no peak, as the admission's scan treats it.
      continue;
    }
    if (!held || !(typeof held.memoryBytes === "number" && held.memoryBytes > 0)) continue;
    if (testSlotHolderStale(held, now, { hostname: host, bootId, isPidAlive, pidNamespace })) continue;
    if ((opts.platform ?? process.platform) === "linux" && !holderPidProbeable(held, { hostname: host, pidNamespace }) && held.bootId !== undefined &&
      held.bootId === bootId() && /^proc:[0-9]+$/.test(held.processStart ?? "")) {
      foreign.push({ name, st, text: text!, held, memoryBytes: held.memoryBytes });
      continue;
    }
    records.push({ name, label: held.label, pid: held.pid, memoryBytes: held.memoryBytes, admitted: held.admittedAt !== undefined,
      ...(held.processStart ? { processStart: held.processStart } : {}), ...(held.holdsMerge === true ? { holdsMerge: true as const } : {}) });
  }
  if (foreign.length > 0) {
    let scan: ProcessStartScan;
    try { scan = (opts.processStartScan ?? scanProcessStarts)(); }
    catch (error) { scan = { complete: false, reason: `process start scan threw: ${String(error)}` }; }
    let removalUnread: string | undefined;
    const self: Required<ProjectionPublisher> = { pidNs: pidNamespace() ?? "", bootId: bootId() ?? "", host: host() };
    // W1-T15480: outside the initial namespace, the container root still sees every sandbox it holds.
    const rootView = scan.complete ? undefined : containerRootView(now, dir, self, opts.pidNamespaceListing ?? (() => listPidNamespaces()));
    for (const { name, st: judgedStat, text: judgedText, held, memoryBytes } of foreign) {
      if ((scan.complete && !scan.starts.has(held.processStart!)) || endedUnderContainerRoot(held, self, rootView) || waitedPastBound(held, now)) {
        // Match the admission scan: remove a foreign record only when its writer is proven ended. The exact inode and bytes are rechecked so a replacement record is never removed.
        const path = join(dir, name);
        let removed = false;
        try {
          if (staticRecordUnchanged(path, judgedStat, judgedText)) {
            unlinkSync(path);
            removed = true;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") removed = true;
          // A failed unlink keeps the record charged below and names the storage failure as unread.
          else { const reason = String(error); removalUnread = reason; }
        }
        if (removed) continue;
      }
      records.push({ name, label: held.label, pid: held.pid, memoryBytes, admitted: held.admittedAt !== undefined,
        ...(held.processStart ? { processStart: held.processStart } : {}), ...(held.holdsMerge === true ? { holdsMerge: true as const } : {}) });
    }
    if (removalUnread) return { unread: `foreign static record removal unread: ${removalUnread}` };
  }
  return { records };
}

/** W1-T15179 — a published projection older than this is not read (the shared host memory snapshot's own bound). */
export const STATIC_WORK_PROJECTION_STALE_MS = 10 * 60_000;
const STATIC_WORK_PROJECTION_FILE = "host-memory-projection.json";

/**
 * W1-T15179 — the daemon publishes the host projection its lanes cut from (MemAvailable after every in-flight
 * worker's remaining claim and every admitted static stage's unrealized peak); a static stage in this process is
 * admitted only while that projection holds its own peak. Null clears it: the raw headroom alone decides.
 * `startRoomMib` (W1-T18591) is the room a new start has once the margin for unmeasured things no longer holds it: the
 * projection with that margin back and the host reserve kept free. Absent under memory pressure, and may be negative.
 */
export function publishStaticWorkProjection(availableMib: number | null, atMs: number, dir?: string,
  self: ProjectionPublisher = { pidNs: readPidNamespace(), bootId: readBootId(), host: hostname() }, startRoomMib?: number): void {
  try {
    const path = join(dir ?? resolveTestSlotDir().dir, STATIC_WORK_PROJECTION_FILE);
    if (availableMib === null || !Number.isFinite(availableMib)) unlinkSync(path);
    // W1-T15480: the publisher (the daemon, never a sandbox) names its own namespace, so a scanner can tell it is that root.
    else writeAtomic(path, JSON.stringify({ availableBytes: Math.max(0, availableMib) * 1024 ** 2, atMs, publisher: self,
      ...(startRoomMib === undefined ? {} : { startRoomBytes: startRoomMib * 1024 ** 2 }) }), { mode: 0o644 });
  } catch { /* A missing shared directory leaves warm admission on its raw headroom, as before. */ }
}

function freshStaticWorkProjection(nowMs: number, dir: string): { availableBytes: number; atMs: number; startRoomBytes?: number } | undefined {
  try {
    const p = JSON.parse(readFileSync(join(dir, STATIC_WORK_PROJECTION_FILE), "utf8")) as { availableBytes?: unknown; atMs?: unknown; startRoomBytes?: unknown };
    if (typeof p.availableBytes !== "number" || !Number.isFinite(p.availableBytes) || typeof p.atMs !== "number" ||
      !Number.isFinite(p.atMs) || nowMs - p.atMs < 0 || nowMs - p.atMs > STATIC_WORK_PROJECTION_STALE_MS) return undefined;
    return { availableBytes: p.availableBytes, atMs: p.atMs,
      ...(typeof p.startRoomBytes === "number" && Number.isFinite(p.startRoomBytes) ? { startRoomBytes: p.startRoomBytes } : {}) };
  } catch (error) {
    // An absent, malformed, stale, or unreadable shared snapshot leaves the pre-existing raw-headroom fallback in force.
    void error;
    return undefined;
  }
}

/** W1-T15480 — who published the host projection: the daemon's own pid namespace, boot and host. */
export interface ProjectionPublisher { pidNs?: string; bootId?: string; host?: string }

/**
 * W1-T15480 — the namespaces a container-root scanner can see, or undefined when this scanner may not judge by absence:
 * no fresh projection, a publisher that is not this scanner's namespace, boot and host, or an incomplete listing.
 */
function containerRootView(nowMs: number, dir: string, self: Required<ProjectionPublisher>, listing: () => PidNamespaceListing):
  ReadonlySet<string> | undefined {
  let publisher: ProjectionPublisher | undefined;
  try {
    const p = JSON.parse(readFileSync(join(dir, STATIC_WORK_PROJECTION_FILE), "utf8")) as { atMs?: unknown; publisher?: ProjectionPublisher };
    if (typeof p.atMs !== "number" || !Number.isFinite(p.atMs) || nowMs - p.atMs < 0 || nowMs - p.atMs > STATIC_WORK_PROJECTION_STALE_MS) return undefined;
    publisher = p.publisher;
  } catch (error) {
    void error; // No readable projection: nothing names the root, so no record is judged by absence.
    return undefined;
  }
  if (!publisher || publisher.pidNs !== self.pidNs || publisher.bootId !== self.bootId || !sameHost(publisher.host, self.host)) return undefined;
  const seen = listing();
  return seen.complete ? seen.namespaces : undefined;
}

/** A sandbox record judged by the container root: same host and boot, another namespace, and no process in it. */
function endedUnderContainerRoot(held: TestSlotHolder, self: Required<ProjectionPublisher>, namespaces: ReadonlySet<string> | undefined): string | undefined {
  if (!namespaces || held.pidNs === undefined || held.pidNs === self.pidNs || held.bootId !== self.bootId || !sameHost(held.host, self.host)) return undefined;
  return namespaces.has(held.pidNs) ? undefined : `no process of this container is in ${held.pidNs}`;
}

/** W1-T20178: past the wait bound a waiter is always admitted and marks its record, so a record that still waits after it has no
 *  writer. This needs no view of the writer's container. The margin covers a busy host's late poll. */
const STATIC_WAIT_OVERRUN_MS = 5 * 60_000;
function waitedPastBound(held: TestSlotHolder & { admittedAt?: string }, nowMs: number): string | undefined {
  const waitedMs = nowMs - Date.parse(held.startedAt);
  return held.admittedAt === undefined && waitedMs > TEST_SLOT_WAIT_BOUND_MS + STATIC_WAIT_OVERRUN_MS
    ? `still waiting ${Math.round(waitedMs / 60_000)} minutes after it started, past the wait bound` : undefined;
}

/** The admission both drivers step: each yield is a poll's sleep; `slotReason` hands the judgment to a slot. */
function* staticAdmission(label: string, opts: Omit<TestSlotOptions, "sleep"> & { memoryBytes: number },
  headroomOf: () => number | undefined): Generator<number, StaticAdmission | { slotReason: string }> {
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const launchName = staticRecordNameFromEnv(log);
  const startedAt = clock.now(), startedIso = clock.iso();
  const waited = (): number => clock.now() - startedAt;
  const host = opts.hostname ?? hostname, bootId = opts.bootId ?? (() => readBootId());
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive, pidNamespace = opts.pidNamespace ?? (() => readPidNamespace());
  const waitBoundMs = opts.waitBoundMs ?? TEST_SLOT_WAIT_BOUND_MS, pollMs = opts.pollMs ?? TEST_SLOT_POLL_MS;
  const mib = (bytes: number): number => Math.round(bytes / 1024 ** 2);
  const round = (value: number): number => Math.round(value * 100) / 100;
  const cpuOf = opts.cpuPressure ?? (() => readStaticCpuPressure());
  const viaSlot = (why: string): { slotReason: string } => ({ slotReason: why });
  if (opts.ownershipProtocol || opts.privateCoordinationRequired || opts.privateParentPolicy) return viaSlot("private coordination configured");
  let dir: string;
  try { dir = opts.dir ?? resolveTestSlotDir().dir; }
  catch (error) {
    // No directory means no peer peak is readable: the stage runs OPEN, and the note names the failure.
    return { outcome: "open", executionAllowed: true, waitedMs: 0, release: () => {},
      note: `static admission OPEN: slot directory unresolved (${String((error as Error)?.message ?? error)}); no peak could be counted` };
  }
  const ownName = launchName ?? `static-${randomUUID()}.json`, ownPath = join(dir, ownName);
  const pid = opts.pid ?? process.pid;
  let unrecorded: string | undefined;
  let ownRecord: { st: Stats; text: string } | undefined;
  const write = (admittedAt?: string): void => {
    const body: TestSlotHolder & { admittedAt?: string } = { pid, host: host(), bootId: bootId(), pidNs: pidNamespace(), startedAt: startedIso,
      heartbeatAt: clock.iso(), label, processStart: testSlotProcessFacts(pid)?.start, memoryBytes: opts.memoryBytes, ...(opts.holdsMerge ? { holdsMerge: true as const } : {}), ...(admittedAt ? { admittedAt } : {}) };
    const temp = join(dir, `.${ownName}.tmp`);
    const text = JSON.stringify(body);
    // Publish a complete record exclusively. A later admission mark can replace only this writer's record.
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let renamed = false;
    try {
      let st: Stats;
      try { writeSync(fd, text); fchmodSync(fd, 0o644); st = fstatSync(fd); } finally { closeSync(fd); }
      if (ownRecord) {
        if (!staticRecordUnchanged(ownPath, ownRecord.st, ownRecord.text)) throw new Error("static record changed before admission");
        renameSync(temp, ownPath);
        renamed = true;
      } else {
        linkSync(temp, ownPath);
      }
      ownRecord = { st, text };
    } finally {
      if (!renamed) unlinkSync(temp);
    }
  };
  const unlinkOwn = (): void => {
    try { if (ownRecord && staticRecordUnchanged(ownPath, ownRecord.st, ownRecord.text)) unlinkSync(ownPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(JSON.stringify({ step: "test_slot.static_release_failed", label, error: String(error) })); }
  };
  process.on("exit", unlinkOwn);
  const release = (): void => { process.removeListener("exit", unlinkOwn); unlinkOwn(); };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o777 });
    write();
  } catch (error) {
    // Unrecorded is still judged on memory below; only peers lose sight of this peak, and the note says so.
    unrecorded = `; own peak UNRECORDED (${String((error as Error)?.message ?? error)})`;
  }
  const linux = (opts.platform ?? process.platform) === "linux";
  const unremovable = new Set<string>();
  type StaticRead = { name: string; st: Stats; text: string; held: TestSlotHolder };
  /** W1-T12822: unlink a record proven dead only while it is exactly what was judged; true means it is not counted. */
  const removeDead = ({ name, st, text, held }: StaticRead, rung: string, reason: string): boolean => {
    const path = join(dir, name), gone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
    try {
      if (!staticRecordUnchanged(path, st, text)) return false;
    } catch (error) {
      return gone(error); // Unverifiable keeps today's handling; already gone is not counted.
    }
    try { unlinkSync(path); }
    catch (error) {
      if (!gone(error)) {
        // Still proven dead and unchanged, so it is not counted; the failure is said once per admission.
        if (!unremovable.has(name)) log(JSON.stringify({ step: "test_slot.static_record_remove_failed", name, label: held.label, rung, error: String(error) }));
        unremovable.add(name);
        return true;
      }
    }
    log(JSON.stringify({ step: "test_slot.static_record_removed", name, label: held.label, pid: held.pid, pidNs: held.pidNs, host: held.host, rung, reason }));
    return true;
  };
  /** Same host and namespace: the writer's pid is gone, or now names a process with another kernel start. */
  const ownNamespaceEnded = (held: TestSlotHolder, stale: boolean): string | undefined => {
    if (stale) return `pid ${held.pid} gone or reused`;
    const live = /^proc:[0-9]+$/.test(held.processStart ?? "") ? testSlotProcessFacts(held.pid)?.start : undefined;
    return live?.startsWith("proc:") && live !== held.processStart ? `pid ${held.pid} started at ${live}, not ${held.processStart}` : undefined;
  };
  /** The live peers' named peaks, or why memory cannot judge them (a private or unreadable slot record). */
  const scan = (): { peaks: number; holders: string[]; counted: CountedPeak[]; inheritedFrom?: string; unjudgeable?: string } => {
    const seen = { peaks: 0, holders: [] as string[], counted: [] as CountedPeak[] };
    const count = (held: TestSlotHolder & { admittedAt?: string }, slot: boolean): void => {
      seen.peaks += held.memoryBytes ?? 0;
      seen.counted.push({ bytes: held.memoryBytes ?? 0, slot, admittedAtMs: held.admittedAt === undefined ? undefined : Date.parse(held.admittedAt) });
      seen.holders.push(`${held.label} (pid ${held.pid}${held.memoryBytes ? `, ${mib(held.memoryBytes)} MiB` : ""})`);
    };
    const foreign: StaticRead[] = [];
    let names: string[] = [];
    try { names = readdirSync(dir); }
    catch (error) {
      // Absent: nobody holds anything. Unreadable: memory cannot judge, so today's slot admission does.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ...seen, unjudgeable: `slot directory unreadable: ${String(error)}` };
    }
    for (const name of names.sort()) {
      const slot = SLOT_RECORD.test(name);
      if (name === ownName || (!slot && !STATIC_RECORD.test(name))) continue;
      const path = join(dir, name);
      let held: (TestSlotHolder & { admittedAt?: string }) | null, st: Stats, text: string | null;
      try {
        st = lstatSync(path);
        if (slot && (!st.isFile() || (st.mode & 0o077) === 0)) return { ...seen, unjudgeable: `${name} needs private coordination` };
        text = st.isFile() ? readTestSlotRecordText(path, st) : null;
        held = text === null ? null : parseTestSlotHolder(text);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (slot) return { ...seen, unjudgeable: `${name} unreadable: ${String(error)}` };
        continue; // An unreadable static record names no peak; static records are advisory, slots are not.
      }
      if (!held) continue;
      const stale = testSlotHolderStale(held, clock.now(), { hostname: host, bootId, isPidAlive, pidNamespace });
      const record = { name, st, text: text!, held }, ownNs = holderPidProbeable(held, { hostname: host, pidNamespace });
      const ownAncestor = !slot && ownNs && testSlotHasAncestor(held.pid, pid);
      const ended = !slot && linux && ownNs ? ownNamespaceEnded(held, stale) : undefined;
      if (ended && !ownAncestor && removeDead(record, "own-namespace", ended)) continue;
      if (stale) continue;
      const overdue = slot || ownAncestor ? undefined : waitedPastBound(held, clock.now());
      if (overdue && removeDead(record, "wait-bound", overdue)) continue;
      if (ownAncestor) return { ...seen, inheritedFrom: `${name} (${held.label}, pid ${held.pid})` };
      // Static stages go in arrival order: a later one still waiting is not counted against an earlier one. W1-T19350: merge
      // checks go first, in that order among themselves. OBSERVED 2026-12-27: one waited 37 minutes for the peaks of stages
      // that were only waiting too, 27,648 MiB in all on a 32 GiB host, and every passed pull request waited behind it.
      const first = held.holdsMerge === true, later = held.startedAt > startedIso || (held.startedAt === startedIso && name > ownName);
      if (!slot && !held.admittedAt && (first === (opts.holdsMerge === true) ? later : !first)) continue;
      // Another namespace on this boot: judged after every read, so the scan postdates each record it clears.
      if (!slot && linux && !ownNs && held.bootId !== undefined && held.bootId === bootId() &&
        /^proc:[0-9]+$/.test(held.processStart ?? "")) foreign.push(record);
      else count(held, slot);
    }
    const starts = foreign.length > 0 ? (opts.processStartScan ?? scanProcessStarts)() : undefined;
    let rootView: ReadonlySet<string> | undefined | null = null;
    const self = (): Required<ProjectionPublisher> => ({ pidNs: pidNamespace() ?? "", bootId: bootId() ?? "", host: host() });
    for (const record of foreign) {
      const reason = `no process on boot ${record.held.bootId} started at ${record.held.processStart}`;
      const proven = starts?.complete === true && !starts.starts.has(record.held.processStart!);
      if (proven && removeDead(record, "boot-start-scan", reason)) continue;
      if (!proven) {
        // W1-T15480: outside the initial namespace the start scan proves nothing, but the container root sees its sandboxes.
        if (rootView === null) rootView = containerRootView(clock.now(), dir, self(), opts.pidNamespaceListing ?? (() => listPidNamespaces()));
        const ended = endedUnderContainerRoot(record.held, self(), rootView);
        if (ended && removeDead(record, "container-root", ended)) continue;
      }
      count(record.held, false);
    }
    return seen;
  };
  let announced = false;
  const memoryTotal = (opts.memoryTotal ?? (() => readMemoryTotal(undefined, opts.platform ?? process.platform)))();
  for (;;) {
    const seen = scan();
    if (seen.unjudgeable) { release(); return viaSlot(seen.unjudgeable); }
    if (seen.inheritedFrom) {
      release();
      return { outcome: "inherited", executionAllowed: true, waitedMs: waited(), release: () => {}, note: `static admission inherited from ancestor ${seen.inheritedFrom}` };
    }
    const headroom = headroomOf();
    const need = seen.peaks + opts.memoryBytes;
    const admit = (outcome: StaticAdmission["outcome"], why: string): StaticAdmission => {
      try { if (!unrecorded) write(clock.iso()); }
      catch (error) {
        // The stage still runs; only the admittedAt mark is lost, and the note says its peak is unrecorded.
        unrecorded = `; own peak UNRECORDED (${String((error as Error)?.message ?? error)})`;
      }
      if (announced) log(JSON.stringify({ step: "test_slot.static_admitted", label, outcome, waitedMs: waited() }));
      return { outcome, executionAllowed: true, waitedMs: waited(), release, note: `${why}${unrecorded ?? ""}`,
        ...(unrecorded ? {} : { childEnvironment: { [TEST_SLOT_DIR_ENV]: dir,
          NODE_COMPILE_CACHE: join(dir, "node-compile-cache") } }) };
    };
    // W1-T15479: a stage whose own peak exceeds the host's total memory never fits, however long it waits or whoever
    // ends; holders' peaks never enter this test. It runs now rather than holding its caller for the whole wait bound.
    if (memoryTotal !== undefined && Number.isFinite(memoryTotal) && opts.memoryBytes > memoryTotal) {
      log(JSON.stringify({ step: "test_slot.static_exceeds_host", label, memoryMiB: mib(opts.memoryBytes), memTotalMiB: mib(memoryTotal) }));
      return admit("exceeds_host_memory", `static admission EXCEEDS HOST MEMORY: this stage's peak ${mib(opts.memoryBytes)} MiB is over MemTotal ${mib(memoryTotal)} MiB, so no wait can fit it; ran at once`);
    }
    // W1-T15179: the workers' remaining claims, published by this daemon, must hold this stage's own peak too.
    const projection = freshStaticWorkProjection(clock.now(), dir), projected = projection?.availableBytes;
    // W1-T15478: the projection already charged each static stage admitted by its cut, at peak less what its tree holds,
    // and nothing for a holder it cannot see. Charging those again at full peak against raw headroom waits on room the
    // projection shows free; only what it has not charged (a slot, an earlier waiter, a later admission) is added.
    const uncharged = projection === undefined ? 0 : seen.counted.reduce((sum, held) => sum + (held.slot ||
      held.admittedAtMs === undefined || !Number.isFinite(held.admittedAtMs) || held.admittedAtMs > projection.atMs ? held.bytes : 0), 0);
    const projectedNeed = opts.memoryBytes + uncharged;
    // W1-T18591: a merge check goes by the rule every start has. The margin for unmeasured things holds it only until a
    // reading newer than its wait, and then it leaves the host reserve free. OBSERVED 2026-12-24 on the fleet host: that margin
    // was 5.5 GiB in the median, so a check waited up to 20 minutes for 3.25 GiB while 9.1 GiB was free and starts went in.
    const startRoom = opts.holdsMerge && projection !== undefined && projection.atMs > startedAt ? projection.startRoomBytes : undefined;
    const roomAsStart = startRoom !== undefined && startRoom >= projectedNeed;
    const projectedShort = projected !== undefined && projected < projectedNeed && !roomAsStart;
    const beside = projected === undefined ? "" : `; projection ${mib(projected)} MiB after the workers' claims, ${mib(projectedNeed)} MiB needed of it${roomAsStart ? `, which the ${mib(startRoom)} MiB a start has holds` : ""}`;
    let fits: [StaticAdmission["outcome"], string] | undefined;
    if (!projectedShort && (headroom === undefined || Number.isNaN(headroom))) fits = ["open", "static admission OPEN: no memory reading on this host"];
    else if (projected !== undefined && !projectedShort && headroom! >= opts.memoryBytes) {
      fits = ["admitted", `static admission by projection: ${mib(projected)} MiB holds ${mib(projectedNeed)} MiB for this stage and ${mib(uncharged)} MiB the projection has not charged; headroom ${mib(headroom!)} MiB${beside}`];
    } else if (projected === undefined && (seen.holders.length === 0 || headroom! >= need)) {
      fits = ["admitted", `static admission by memory: headroom ${mib(headroom!)} MiB holds ${mib(need)} MiB for this stage and ${seen.holders.length} live holder(s)${beside}`];
    }
    // W1-T12004: beside another live static holder, the host's CPU in review capacity's shed tier holds this stage too, under
    // the same bound. As filed: five were admitted together by memory alone at a 1-minute load of 100 on 8 cores. The only
    // static holder is never held, so one always runs; no reading leaves memory to judge alone.
    const cpu = seen.counted.some((held) => !held.slot) ? cpuOf() : undefined, cpuShed = cpu?.tier === "shed";
    if (fits && !cpuShed) return admit(fits[0], fits[1]);
    const cpuNote = cpu && cpuShed ? `; CPU in the shed tier: PSI full ${cpu.fullPct}% over the ${round(cpu.shedLinePct!)}% shed line (some ${cpu.somePct ?? "unread"}%, cpu.weight share ${round(cpu.weightShare!)}, low line ${cpu.lowPct}%)` : "";
    const cpuFields = cpu ? { cpuTier: cpu.tier, cpuPsiFullPct: cpu.fullPct, ...(cpu.shedLinePct === undefined ? {} : { cpuShedLinePct: round(cpu.shedLinePct) }) } : {};
    const heldBy = [...(fits ? [] : ["memory"]), ...(cpuShed ? ["cpu"] : [])];
    if (waited() >= waitBoundMs) {
      log(JSON.stringify({ step: "test_slot.static_wait_bound_exceeded", label, waitedMs: waited(), holders: seen.holders, heldBy, ...cpuFields }));
      const memory = fits ? `headroom ${mib(headroom ?? 0)} MiB holds ${mib(need)} MiB` : `headroom ${mib(headroom ?? 0)} MiB < ${mib(need)} MiB`;
      return admit("wait_bound_exceeded", `static admission WAIT BOUND EXCEEDED after ${Math.round(waited() / 1000)}s ${memory} beside ${seen.holders.join("; ")}${cpuNote}${beside}; ran anyway`);
    }
    if (!announced) {
      announced = true;
      log(JSON.stringify({ step: "test_slot.static_waiting", label, heldBy, headroomMiB: mib(headroom ?? 0), needMiB: mib(need), holders: seen.holders,
        ...(projected === undefined ? {} : { projectedMiB: mib(projected), projectedNeedMiB: mib(projectedNeed) }), ...cpuFields }));
    }
    yield Math.min(pollMs, Math.max(0, waitBoundMs - waited()));
  }
}
