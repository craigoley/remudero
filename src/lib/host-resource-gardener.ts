import { execFileRouted } from "./spawn-helper.js";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import { escalationTaskId, NEEDS_HUMAN_LABEL, type AsyncIssueGateway, type Escalation, type OpenIssue } from "./escalate.js";
import { slug as kebabSlug } from "./feedback-docket.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { gitDirOf } from "./typecheck-buildinfo.js";
import { landedPrUrl, prepareGardenTaskIds, recordGardenMintTimeout, releaseGardenTaskIds, type GardenTaskIdMinter, runStepsEager, runStepsSyncOnly, type GardenCheckout, type GardenCheckoutAsync, type GardenWorkspacePort } from "./gardener.js";
import { runStepsAsync, step, type Steps } from "./git-push.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import type { LedgerUnionRawRead } from "./ledger-union.js";
import { createLiveLedgerTail } from "./live-ledger-tail.js";
import { machineShardLandingRefusal, renderMachineShard, type MachineShardSpec } from "./machine-filing.js";
import { parseLedger } from "./retro.js";
import { resolveRepoLayout } from "./repo-layout.js";

/**
 * lib/host-resource-gardener.ts (W1-T4804) — host disk, swap and inodes are seen BEFORE they run out.
 *
 * Every response so far came after a host filled (the Mac hit ENOSPC on 2026-09-24 and halted every
 * tool). The heartbeat (scripts/fleet-heartbeat.sh) now publishes swap, inodes, total size, the
 * janitor's latest result and the sizes of the known consumers. Each `heartbeat-<host>` branch is ONE
 * force-pushed commit, so it carries no history: this gardener keeps the history, one sample per new
 * beat, and reads a trend off it.
 *
 * PER HOST AND DEVICE it fits a Theil-Sen line (the median of pairwise slopes, so one outlier sample
 * cannot move it) over a window scaled to the series' own noise, and projects time-to-full. The
 * response is tiered against that host's OWN janitor cadence, never a fixed free-GB floor (a slowly
 * filling large disk would page early and a fast filling small one late): far beyond a few passes it
 * records only, inside a few passes it hands an incident to the SRE lane, and inside ONE pass — or
 * when the heartbeat went silent while the last samples were falling — it escalates, once per
 * episode. A fall is attributed to the consumer whose growth explains most of it; a consumer that
 * keeps growing across several janitor passes is filed once as a plan-only task.
 * Separately, free disk below 1.5 times a volume's published reserve escalates without a trend.
 *
 * Time is read through the {@link Clock} port. Off switch: `state/HOST_RESOURCE_OFF`.
 */

export const HOST_RESOURCE = "host_resource";
const JANITOR_PASS_STEP = `${HOST_RESOURCE}.janitor_pass`;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Samples older than this age out (by time, never by count). */
export const SAMPLE_RETENTION_MS = 14 * DAY_MS;
/** The projection windows tried shortest first (hours), and the fewest points a fit may rest on. */
const WINDOWS_HOURS = [6, 12, 24, 48, 96, 168] as const;
export const MIN_POINTS = 4;
const MAX_POINTS = 200;
/** A window is accepted once the fitted change across it stands this many noise-sigmas above the noise. */
export const SIGNAL_SIGMAS = 3;
/** "Inside the next few janitor passes". */
export const NEAR_PASSES = 3;
/** The cadence assumed until two janitor passes have been seen, and its bounds (hours). */
const DEFAULT_CADENCE_H = 6;
const CADENCE_BOUNDS_H = [1, 48] as const;
/** A janitor pass that reclaimed less than this did nothing that matters (kb). */
const JANITOR_NOTHING_KB = 100 * 1024;
/** Attribution: the share of the fall a consumer must explain, its growth floor and the span it must keep growing over. */
const FILE_MIN_SHARE = 0.25;
const FILE_MIN_SPAN_H = 24;
const FILE_MIN_GROWTH_KB = 100 * 1024;
const FILE_MIN_JANITOR_PASSES = 2;
const ATTRIBUTION_MIN_WINDOW_H = 48;
const FILE_RETRY_MS = 6 * HOUR_MS;
const JUDGE_AFTER_MS = 7 * DAY_MS;
/** POLICY (W1-T8877): expensive fits have six-hour inputs; never start them more than twice an hour. */
export const HOST_RESOURCE_MIN_INTERVAL_MS = 30 * 60_000;

/** The parent's cheap local input identity, without a fetch, subprocess, or sample-history parse.
 *  Worktree common refs and packed refs name the same beats as loose ones. Only missing optional files
 *  are absent; unreadable or malformed heartbeat refs throw so the parent runs the diagnostic pass.
 *  An hourly pass still fetches remote beats that no local ref could reveal. */
export function hostResourceInputStamp(repoRoot: string, stateDir: string): string {
  const gitDir = gitDirOf(repoRoot);
  if (!gitDir) throw new Error("host-resource inputs: no readable git directory");
  const common = readFileIfExists(join(gitDir, "commondir"))?.trim();
  const commonDir = common === undefined ? gitDir : resolve(gitDir, common);
  const prefix = "refs/remotes/origin/heartbeat-";
  const beats = new Map<string, string>();
  const add = (ref: string, sha: string): void => {
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) throw new Error("host-resource inputs: malformed heartbeat ref");
    beats.set(ref, sha);
  };
  for (const line of (readFileIfExists(join(commonDir, "packed-refs")) ?? "").split("\n")) {
    const [sha, ref] = line.split(" ");
    if (ref?.startsWith(prefix)) add(ref, sha ?? "");
  }
  const origin = join(commonDir, "refs", "remotes", "origin");
  let names: string[];
  try { names = readdirSync(origin); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    names = []; // Positive ENOENT: refs may all be packed, or no heartbeat has been fetched yet.
  }
  for (const name of names.filter(n => n.startsWith("heartbeat-"))) {
    const sha = readFileIfExists(join(origin, name));
    if (sha === undefined) throw new Error("host-resource inputs: heartbeat ref disappeared during the read");
    add(`refs/remotes/origin/${name}`, sha.trim());
  }
  const samples = statSync(samplesPath(stateDir), { throwIfNoEntry: false });
  if (samples && !samples.isFile()) throw new Error("host-resource inputs: samples are not a file");
  return createHash("sha256").update(JSON.stringify({
    beats: [...beats].sort(([a], [b]) => a.localeCompare(b)),
    samples: samples ? [samples.dev, samples.ino, samples.size, samples.mtimeMs] : null,
  })).digest("hex");
}

export type Device = "root" | "state" | "swap" | "inodes";
export const DEVICES: readonly Device[] = ["root", "state", "swap", "inodes"];
export type Tier = "record" | "projected" | "escalate";

// ── samples ──────────────────────────────────────────────────────────────────────────────────

export interface HostSample {
  host: string;
  beatTs: string;
  tsMs: number;
  /** Free space, published reserves, totals, swap usage and free inodes — only readable values. */
  values: Record<string, number>;
  /** Consumer name → kb, only on the beats that measured them. */
  consumers: Record<string, number>;
  /** When the consumers were measured. A beat that measured none repeats the last sizes under their own time. */
  consumersTs?: string;
  /** Published filesystem identities; absent in samples from older heartbeats. */
  devices?: Partial<Record<"root" | "state", string>>;
  consumerDevices?: Record<string, string>;
  janitorTs?: string;
  janitorFreedKb?: number;
  janitorFreedBytes?: number;
  janitorRemoved?: number;
  janitorPhases?: JanitorPhase[];
  janitorFleetMode?: string;
  janitorFleetDevices?: Partial<Record<"store" | "archive" | "state" | "scratch", string>>;
  /** Per whole disk: busy %, await and tps averaged over the beat interval; only devices read. */
  io?: Record<string, IoReading>;
  /** Per daemon container: its memory.high, ceiling and page-cache churn over the beat; only containers read. */
  memory?: Record<string, MemoryReading>;
  /** Per container: its CPU over the beat, in percent of one core; only containers read. */
  cpu?: Record<string, number>;
}

interface JanitorPhase {
  phase: string;
  root: string;
  entries_removed: number | "unreadable";
  freed_bytes: number | "unreadable";
}

/** One daemon container's memory over one beat (scripts/fleet-heartbeat.sh `mem_<container>_*`). */
export interface MemoryReading {
  highMib?: number;
  maxMib?: number;
  policyHighMib?: number;
  fileMib?: number;
  /** What it holds in swap, and its own limit there (absent when it has none). */
  swapMib?: number;
  swapMaxMib?: number;
  /** memory.events `high` over the beat: how often the kernel throttled it at memory.high. */
  highEvents?: number;
  /** memory.stat workingset_refault_file over the beat, in pages: evicted page cache read back. */
  refaultFilePages?: number;
  intervalS?: number;
  /** deploy/memory-high-tuner.sh's last adjustment (grow, shrink, restore, floor, none). */
  tunerAction?: string;
}

/** One block device over one beat interval, as the heartbeat published it. */
export interface IoReading {
  utilPct?: number;
  awaitMs?: number;
  tps?: number;
  /** What the disk backs: root, state, scratch, daemon (a daemon container's bind mount). */
  roles?: string[];
  /** The cgroups that read the most from this disk over the interval, most first. */
  readers?: IoReader[];
}

export interface IoReader {
  cgroup: string;
  readBytesPerS: number;
  readIops: number;
}

/** `key=value` lines of a published heartbeat. */
export function parseHeartbeatPayload(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  return out;
}

const digits = (v: string | undefined): number | undefined => (v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined);

function janitorCount(raw: string | undefined): number | undefined {
  const n = digits(raw);
  return n !== undefined && Number.isSafeInteger(n) ? n : undefined;
}

/** `4MB`, `0GB`, `25GB` → kb; `57%` and anything else → undefined (never 0). */
export function parseSizeKb(v: string | undefined): number | undefined {
  const m = /^([0-9]+(?:\.[0-9]+)?)([KMGT]?)B$/.exec(v ?? "");
  if (!m) return undefined;
  const scale = { "": 1 / 1024, K: 1, M: 1024, G: 1024 ** 2, T: 1024 ** 3 }[m[2] as "" | "K" | "M" | "G" | "T"];
  return Math.round(Number(m[1]) * scale);
}

/** One heartbeat as a sample, or undefined when it carries no readable `beat_ts`. */
export function sampleFromPayload(host: string, payload: Record<string, string>): HostSample | undefined {
  const beatTs = payload["beat_ts"];
  const tsMs = beatTs === undefined ? NaN : Date.parse(beatTs);
  if (!Number.isFinite(tsMs)) return undefined;
  const values: Record<string, number> = {};
  const put = (key: string, v: number | undefined): void => {
    if (v !== undefined) values[key] = v;
  };
  put("root_free_kb", digits(payload["root_fs_free_kb"]));
  put("root_total_kb", digits(payload["root_fs_total_kb"]));
  put("root_reserve_kb", digits(payload["root_fs_reserve_kb"]));
  put("state_reserve_kb", digits(payload["state_fs_reserve_kb"]));
  // The state root is its own device only when it names a different one; else it double-reports root.
  const stateDevice = payload["state_fs_device"];
  if (stateDevice !== undefined && stateDevice !== "unknown" && stateDevice !== payload["root_fs_device"]) put("state_free_kb", digits(payload["state_fs_free_kb"]));
  put("swap_used_kb", digits(payload["swap_used_kb"]));
  put("swap_total_kb", digits(payload["swap_total_kb"]));
  put("inodes_free", digits(payload["root_fs_inodes_free"]));
  put("load_5m", decimal(payload["host_load_5m"]));
  put("cpu_count", digits(payload["host_cpu_count"]));
  const consumers: Record<string, number> = {};
  const consumerDevices: Record<string, string> = {};
  for (const [key, raw] of Object.entries(payload)) {
    const m = /^consumer_(.+)_kb$/.exec(key);
    const kb = digits(raw);
    if (m && kb !== undefined) consumers[m[1]!] = kb;
    const deviceMatch = /^consumer_(.+)_device$/.exec(key);
    if (deviceMatch) consumerDevices[deviceMatch[1]!] = raw;
  }
  const measuredMs = Date.parse(payload["consumer_measured_ts"] ?? "");
  const janitorTs = payload["janitor_last_ts"];
  const freed = parseSizeKb(payload["janitor_last_freed"]);
  const janitorFreedBytes = "janitor_last_freed_bytes" in payload
    ? janitorCount(payload["janitor_last_freed_bytes"])
    : freed === undefined ? undefined : janitorCount(String(freed * 1024));
  const janitorRemoved = janitorCount(payload["janitor_last_removed"]);
  const janitorFleetDevices = Object.fromEntries(["store", "archive", "state", "scratch"].flatMap((device) => {
    const value = payload[`janitor_fleet_${device}_dev`];
    return value === undefined ? [] : [[device, value]];
  }));
  const janitorPhases: JanitorPhase[] = [];
  for (let i = 1; i <= 8; i++) {
    const [phase, ...fields] = (payload[`janitor_phase_${i}`] ?? "").split("|");
    if (!phase || fields.length < 3) continue;
    const bytes = fields.pop();
    const entries = fields.pop();
    janitorPhases.push({
      phase,
      root: fields.join("|") || "unknown",
      entries_removed: janitorCount(entries) ?? "unreadable",
      freed_bytes: janitorCount(bytes) ?? "unreadable",
    });
  }
  const io = ioFromPayload(payload);
  const memory = memoryFromPayload(payload);
  const cpu = cpuFromPayload(payload);
  return {
    host,
    beatTs: fixedClock(tsMs).iso(),
    tsMs,
    values,
    consumers,
    ...(Number.isFinite(measuredMs) ? { consumersTs: fixedClock(measuredMs).iso() } : {}),
    devices: { root: payload["root_fs_device"], state: stateDevice },
    consumerDevices,
    ...(janitorTs && Number.isFinite(Date.parse(janitorTs)) ? { janitorTs } : {}),
    ...(freed !== undefined ? { janitorFreedKb: freed } : {}),
    ...(janitorFreedBytes !== undefined ? { janitorFreedBytes } : {}),
    ...(janitorRemoved !== undefined ? { janitorRemoved } : {}),
    ...(janitorPhases.length ? { janitorPhases } : {}),
    ...(payload["janitor_fleet_mode"] !== undefined ? { janitorFleetMode: payload["janitor_fleet_mode"] } : {}),
    ...(Object.keys(janitorFleetDevices).length ? { janitorFleetDevices } : {}),
    ...(io ? { io } : {}),
    ...(memory ? { memory } : {}),
    ...(cpu ? { cpu } : {}),
  };
}

const decimal = (v: string | undefined): number | undefined => (v !== undefined && /^\d+(?:\.\d+)?$/.test(v) ? Number(v) : undefined);

/** The `io_<device>_*` keys of one beat; undefined when the beat measured no device. */
export function ioFromPayload(payload: Record<string, string>): Record<string, IoReading> | undefined {
  const devices = (payload["io_devices"] ?? "").split(",").filter((d) => /^[A-Za-z0-9._-]+$/.test(d));
  const out: Record<string, IoReading> = {};
  for (const device of devices) {
    const reading: IoReading = {};
    const utilPct = digits(payload[`io_${device}_util_pct`]);
    const awaitMs = decimal(payload[`io_${device}_await_ms`]);
    const tps = decimal(payload[`io_${device}_tps`]);
    if (utilPct !== undefined) reading.utilPct = Math.min(100, utilPct);
    if (awaitMs !== undefined) reading.awaitMs = awaitMs;
    if (tps !== undefined) reading.tps = tps;
    const roles = (payload[`io_${device}_roles`] ?? "").split(",").filter(Boolean);
    if (roles.length) reading.roles = roles;
    const readers = (payload[`io_${device}_readers`] ?? "").split(",").flatMap((entry) => {
      const [cgroup, bps, iops] = entry.split(":");
      const readBytesPerS = digits(bps);
      const readIops = decimal(iops);
      return cgroup && readBytesPerS !== undefined && readIops !== undefined ? [{ cgroup, readBytesPerS, readIops }] : [];
    });
    if (readers.length) reading.readers = readers;
    if (Object.keys(reading).length) out[device] = reading;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The `mem_<container>_*` keys of one beat; `unknown` stays absent, never 0. Undefined when no container was read. */
export function memoryFromPayload(payload: Record<string, string>): Record<string, MemoryReading> | undefined {
  const containers = (payload["mem_containers"] ?? "").split(",").filter((c) => /^[A-Za-z0-9._-]+$/.test(c));
  const intervalS = digits(payload["mem_interval_s"]);
  const out: Record<string, MemoryReading> = {};
  for (const c of containers) {
    const reading: MemoryReading = {};
    const put = <K extends keyof MemoryReading>(key: K, v: MemoryReading[K] | undefined): void => {
      if (v !== undefined) reading[key] = v;
    };
    put("highMib", digits(payload[`mem_${c}_high_mib`]));
    put("maxMib", digits(payload[`mem_${c}_max_mib`]));
    put("policyHighMib", digits(payload[`mem_${c}_policy_high_mib`]));
    put("fileMib", digits(payload[`mem_${c}_file_mib`]));
    put("swapMib", digits(payload[`mem_${c}_swap_mib`]));
    put("swapMaxMib", digits(payload[`mem_${c}_swap_max_mib`]));
    put("highEvents", digits(payload[`mem_${c}_high_events_delta`]));
    put("refaultFilePages", digits(payload[`mem_${c}_refault_file_pages_delta`]));
    if (Object.keys(reading).length === 0) continue;
    put("intervalS", intervalS);
    const action = payload[`mem_${c}_tuner_action`];
    if (action && action !== "unknown") reading.tunerAction = action;
    out[c] = reading;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `cpu_<container>_pct` of every container in `cpu_containers`; undefined when the beat published none. */
function cpuFromPayload(payload: Record<string, string>): Record<string, number> | undefined {
  const read = (payload["cpu_containers"] ?? "").split(",").filter((c) => /^[A-Za-z0-9._-]+$/.test(c))
    .flatMap((c): [string, number][] => { const pct = digits(payload[`cpu_${c}_pct`]); return pct === undefined ? [] : [[c, pct]]; });
  return read.length ? Object.fromEntries(read) : undefined;
}

export function samplesPath(stateDir: string): string {
  return join(stateDir, "host-resource-samples.ndjson");
}

export function readSamples(stateDir: string): HostSample[] {
  const path = samplesPath(stateDir);
  if (!existsSync(path)) return [];
  const out: HostSample[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const s = JSON.parse(line) as HostSample;
      if (typeof s.host === "string" && Number.isFinite(s.tsMs)) out.push(s);
    } catch (error) {
      // deliberate: a torn line (a crash mid-append) is dropped; every other sample still counts.
      void error;
    }
  }
  return out;
}

/** When a sample's consumers were measured: before its beat when that beat repeats earlier sizes. */
const consumersMs = (s: HostSample): number => (s.consumersTs === undefined ? s.tsMs : Date.parse(s.consumersTs));

/** A stored sample keeps its consumers only when they are newer than the host's last stored ones: a repeat is no
 *  second measurement, and a trend over repeats would read a growing consumer as flat. */
function withoutRepeatedConsumers(s: HostSample, storedMs: number): HostSample {
  if (s.consumersTs === undefined || consumersMs(s) > storedMs) return s;
  const { consumersTs: _repeated, ...rest } = s;
  return { ...rest, consumers: {}, consumerDevices: {} };
}

/** Append a sample only when its beat is NEWER than the host's latest stored one; age out old ones by time. */
export function appendNewSamples(stateDir: string, incoming: readonly HostSample[], nowMs: number): { appended: HostSample[]; all: HostSample[] } {
  const existing = readSamples(stateDir);
  const latest = new Map<string, number>();
  const sized = new Map<string, number>();
  const noteSized = (s: HostSample): void => {
    if (Object.keys(s.consumers).length > 0) sized.set(s.host, Math.max(sized.get(s.host) ?? -Infinity, consumersMs(s)));
  };
  for (const s of existing) {
    latest.set(s.host, Math.max(latest.get(s.host) ?? -Infinity, s.tsMs));
    noteSized(s);
  }
  const appended: HostSample[] = [];
  for (const beat of [...incoming].sort((a, b) => a.tsMs - b.tsMs)) {
    if (beat.tsMs <= (latest.get(beat.host) ?? -Infinity)) continue;
    latest.set(beat.host, beat.tsMs);
    const s = withoutRepeatedConsumers(beat, sized.get(beat.host) ?? -Infinity);
    noteSized(s);
    appended.push(s);
  }
  const cutoff = nowMs - SAMPLE_RETENTION_MS;
  const stale = existing.some((s) => s.tsMs < cutoff);
  const all = [...existing, ...appended].filter((s) => s.tsMs >= cutoff);
  const path = samplesPath(stateDir);
  if (stale) {
    writeAtomic(path, all.map((s) => JSON.stringify(s)).join("\n") + (all.length ? "\n" : ""));
  } else if (appended.length) {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, appended.map((s) => JSON.stringify(s) + "\n").join(""));
  }
  return { appended, all };
}

// ── the projection ───────────────────────────────────────────────────────────────────────────

export interface Point {
  x: number;
  y: number;
}

export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Theil-Sen: the median of every pairwise slope, so a minority of outliers cannot move the line. */
export function theilSen(points: readonly Point[]): { slope: number; intercept: number } | undefined {
  const slopes: number[] = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const dx = points[j]!.x - points[i]!.x;
      if (dx > 0) slopes.push((points[j]!.y - points[i]!.y) / dx);
    }
  }
  if (!slopes.length) return undefined;
  const slope = median(slopes);
  return { slope, intercept: median(points.map((p) => p.y - slope * p.x)) };
}

function thin<T>(xs: readonly T[], max: number): T[] {
  if (xs.length <= max) return [...xs];
  return Array.from({ length: max }, (_, i) => xs[Math.round((i * (xs.length - 1)) / (max - 1))]!);
}

export interface Projection {
  /** Change of free space per hour; negative when falling. */
  slopePerHour: number;
  windowHours: number;
  spanHours: number;
  points: number;
  freeNow: number;
  /** Hours until free reaches 0; undefined unless the series is falling. */
  hoursToFull?: number;
}

/**
 * The robust slope of a free-space series over the SHORTEST trailing window whose fitted change stands
 * clear of that window's own noise (MAD of the residuals), else the longest window with enough points.
 * `points` are (epoch ms, free); the projection is anchored on the latest point.
 */
export function projectSeries(points: readonly Point[]): Projection | undefined {
  const sorted = [...points].sort((a, b) => a.x - b.x);
  const last = sorted[sorted.length - 1];
  if (!last) return undefined;
  let fallback: Projection | undefined;
  for (const windowHours of WINDOWS_HOURS) {
    const inWindow = thin(sorted.filter((p) => p.x >= last.x - windowHours * HOUR_MS), MAX_POINTS);
    if (inWindow.length < MIN_POINTS) continue;
    const x0 = inWindow[0]!.x;
    const local = inWindow.map((p) => ({ x: (p.x - x0) / HOUR_MS, y: p.y }));
    const fit = theilSen(local);
    if (!fit) continue;
    const spanHours = local[local.length - 1]!.x;
    const noise = 1.4826 * median(local.map((p) => Math.abs(p.y - (fit.intercept + fit.slope * p.x))));
    const projection: Projection = {
      slopePerHour: fit.slope,
      windowHours,
      spanHours,
      points: inWindow.length,
      freeNow: last.y,
      ...(fit.slope < 0 ? { hoursToFull: Math.max(0, last.y) / -fit.slope } : {}),
    };
    fallback = projection;
    if (spanHours > 0 && Math.abs(fit.slope) * spanHours >= SIGNAL_SIGMAS * noise) return projection;
  }
  return fallback;
}

/** The free-space reading of one device in one sample. */
export function freeOf(s: HostSample, device: Device): number | undefined {
  const v = s.values;
  switch (device) {
    case "root":
      return v["root_free_kb"];
    case "state":
      return v["state_free_kb"];
    case "inodes":
      return v["inodes_free"];
    case "swap": {
      const total = v["swap_total_kb"];
      const used = v["swap_used_kb"];
      return total !== undefined && used !== undefined && total > 0 && used <= total ? total - used : undefined;
    }
  }
}

/** The host's own janitor cadence in hours: the median gap between distinct janitor passes seen. */
export function janitorCadenceHours(samples: readonly HostSample[]): number {
  const passes = [...new Set(samples.map((s) => s.janitorTs).filter((t): t is string => t !== undefined).map((t) => Date.parse(t)))].sort((a, b) => a - b);
  if (passes.length < 3) return DEFAULT_CADENCE_H;
  const gaps = passes.slice(1).map((t, i) => (t - passes[i]!) / HOUR_MS);
  return Math.min(CADENCE_BOUNDS_H[1], Math.max(CADENCE_BOUNDS_H[0], median(gaps)));
}

/** The tier a projection earns against the host's janitor cadence; undefined when nothing is falling. */
export function tierFor(hoursToFull: number | undefined, cadenceHours: number): Tier | undefined {
  if (hoursToFull === undefined) return undefined;
  if (hoursToFull <= cadenceHours) return "escalate";
  if (hoursToFull <= NEAR_PASSES * cadenceHours) return "projected";
  return "record";
}

/** True when the heartbeat has been silent for well beyond its own observed cadence. */
export function heartbeatStale(samples: readonly HostSample[], nowMs: number): boolean {
  const ts = samples.map((s) => s.tsMs).sort((a, b) => a - b);
  const last = ts[ts.length - 1];
  if (last === undefined) return false;
  const recent = ts.slice(-20);
  const gaps = recent.slice(1).map((t, i) => (t - recent[i]!) / HOUR_MS);
  const cadence = gaps.length >= 2 ? median(gaps) : 0;
  return (nowMs - last) / HOUR_MS > Math.max(NEAR_PASSES * cadence, 0.5);
}

// ── attribution ──────────────────────────────────────────────────────────────────────────────

export interface Attribution {
  consumer: string;
  growthKbPerHour: number;
  /** growth ÷ the disk's fall — above 1 means the consumer grew faster than the disk fell (something else was freed). */
  share: number;
  spanHours: number;
  points: number;
  janitorPasses: number;
}

/** The consumer on this disk whose measured growth explains the most of its fall, or undefined. */
export function attributeGrowth(samples: readonly HostSample[], projection: Projection, device: "root" | "state"): Attribution | undefined {
  if (projection.slopePerHour >= 0 || !samples.length) return undefined;
  const latest = Math.max(...samples.map((s) => s.tsMs));
  const windowHours = Math.max(projection.windowHours, ATTRIBUTION_MIN_WINDOW_H);
  const inWindow = samples.filter((s) => s.tsMs >= latest - windowHours * HOUR_MS);
  const names = [...new Set(inWindow.flatMap((s) => Object.keys(s.consumers)))].sort();
  let best: Attribution | undefined;
  for (const consumer of names) {
    const pts = inWindow.filter((s) => {
      const disk = s.devices?.[device];
      return disk !== undefined && disk !== "unknown" && disk !== "" &&
        s.consumerDevices?.[consumer] === disk && s.consumers[consumer] !== undefined;
    }).map((s) => ({ x: consumersMs(s) / HOUR_MS, y: s.consumers[consumer]! }));
    if (pts.length < 3) continue;
    const fit = theilSen(thin(pts, MAX_POINTS));
    if (!fit || fit.slope <= 0) continue;
    if (!best || fit.slope > best.growthKbPerHour) {
      const passes = new Set(inWindow.map((s) => s.janitorTs).filter((t): t is string => t !== undefined)).size;
      best = { consumer, growthKbPerHour: fit.slope, share: fit.slope / -projection.slopePerHour, spanHours: pts[pts.length - 1]!.x - pts[0]!.x, points: pts.length, janitorPasses: passes };
    }
  }
  return best;
}

/** A consumer that keeps growing across janitor passes and explains a real share of the fall. */
export function isPersistentGrower(a: Attribution | undefined): a is Attribution {
  return (
    a !== undefined &&
    a.share >= FILE_MIN_SHARE &&
    a.spanHours >= FILE_MIN_SPAN_H &&
    a.points >= MIN_POINTS &&
    a.janitorPasses >= FILE_MIN_JANITOR_PASSES &&
    a.growthKbPerHour * a.spanHours >= FILE_MIN_GROWTH_KB
  );
}

// ── one host ─────────────────────────────────────────────────────────────────────────────────

export interface ReserveFinding {
  host: string;
  device: "root" | "state";
  freeKb: number;
  reserveKb: number;
  consumers: Array<{ consumer: string; sizeKb: number }>;
  /** When the consumers were measured. Most beats skip that walk, so it is often older than the free figure. */
  consumersTs?: string;
}

/** Sizes that repeat a whole volume's used space, so they name nothing on it. */
const WHOLE_VOLUME_CONSUMERS: ReadonlySet<string> = new Set(["rmd"]);

/** The device's consumers from the newest beat that measured any at all, largest first. */
function newestConsumersOn(disk: string | undefined, host: string, samples: readonly HostSample[]): Pick<ReserveFinding, "consumers" | "consumersTs"> {
  const newest = newestHostSample(host, samples.filter((s) => Object.keys(s.consumers).length > 0));
  if (!newest || disk === undefined || disk === "unknown" || disk === "") return { consumers: [] };
  const consumers = Object.entries(newest.consumers)
    .filter(([name]) => !WHOLE_VOLUME_CONSUMERS.has(name) && newest.consumerDevices?.[name] === disk)
    .map(([consumer, sizeKb]) => ({ consumer, sizeKb }))
    .sort((a, b) => b.sizeKb - a.sizeKb);
  return consumers.length ? { consumers, consumersTs: newest.consumersTs ?? newest.beatTs } : { consumers };
}

/** Free space, as a share of the reserve, at which an open low-disk episode pages again. */
const RESERVE_PAGE_STEPS = [1, 0.5, 0.25] as const;

/** How many of {@link RESERVE_PAGE_STEPS} the free space has fallen to; 0 while it is above the reserve. */
export function reservePageStep(freeKb: number, reserveKb: number): number {
  return RESERVE_PAGE_STEPS.filter((share) => freeKb <= share * reserveKb).length;
}

function newestHostSample(host: string, samples: readonly HostSample[]): HostSample | undefined {
  return samples.filter((s) => s.host === host).sort((a, b) => b.tsMs - a.tsMs)[0];
}

/** A volume's published reserve is independent of the falling-space projection. */
export function evaluateReserve(host: string, samples: readonly HostSample[]): ReserveFinding[] {
  const sample = newestHostSample(host, samples);
  if (!sample) return [];
  return (["root", "state"] as const).flatMap((device) => {
    const freeKb = sample.values[`${device}_free_kb`];
    const reserveKb = sample.values[`${device}_reserve_kb`];
    if (!Number.isFinite(freeKb) || !Number.isFinite(reserveKb) || freeKb! >= 1.5 * reserveKb!) return [];
    return [{ host, device, freeKb: freeKb!, reserveKb: reserveKb!, ...newestConsumersOn(sample.devices?.[device], host, samples) }];
  });
}

export interface Finding {
  host: string;
  device: Device;
  projection: Projection;
  tier: Tier;
  cadenceHours: number;
  stale: boolean;
  /** The latest janitor pass reclaimed nothing while this device kept falling. */
  janitorIneffective: boolean;
  janitorFreedKb?: number;
  attribution?: Attribution;
}

/** Every device of one host whose free space is FALLING, with its tier; steady or rising series are silent. */
export function evaluateHost(host: string, allSamples: readonly HostSample[], nowMs: number): Finding[] {
  const samples = allSamples.filter((s) => s.host === host).sort((a, b) => a.tsMs - b.tsMs);
  const cadenceHours = janitorCadenceHours(samples);
  const stale = heartbeatStale(samples, nowMs);
  const lastJanitor = [...samples].reverse().find((s) => s.janitorFreedKb !== undefined);
  const out: Finding[] = [];
  for (const device of DEVICES) {
    const points = samples.flatMap((s) => {
      const y = freeOf(s, device);
      return y === undefined ? [] : [{ x: s.tsMs, y }];
    });
    const projection = projectSeries(points);
    if (!projection || projection.slopePerHour >= 0) continue;
    const base = tierFor(projection.hoursToFull, cadenceHours)!;
    const attribution = device === "root" || device === "state" ? attributeGrowth(samples, projection, device) : undefined;
    out.push({
      host,
      device,
      projection,
      tier: stale ? "escalate" : base,
      cadenceHours,
      stale,
      janitorIneffective: lastJanitor?.janitorFreedKb !== undefined && lastJanitor.janitorFreedKb < JANITOR_NOTHING_KB,
      ...(lastJanitor?.janitorFreedKb !== undefined ? { janitorFreedKb: lastJanitor.janitorFreedKb } : {}),
      ...(attribution ? { attribution } : {}),
    });
  }
  return out;
}

// ── block-device pressure ───────────────────────────────────────────────────────────────────

/**
 * The tiers a SUSTAINED busy fraction earns. Busy fraction ρ is the device's util over a beat. In
 * queueing terms a request waits about ρ/(1-ρ) times its own service time: at ρ 0.5 it waits as long
 * as it is served, at 0.75 three times as long, at 0.9 nine times. The tier rises with both how busy
 * the disk is and how long it stays that busy. A brief burst earns nothing, and a disk that is merely
 * busy for an hour is only recorded. The response backs off on its own: once the median falls, the
 * tier drops, and the episode ends when no window earns a tier.
 */
export const IO_TIERS: ReadonlyArray<{ tier: Tier; windowHours: number; busy: number }> = [
  { tier: "escalate", windowHours: 1, busy: 0.9 },
  { tier: "escalate", windowHours: 3, busy: 0.75 },
  { tier: "projected", windowHours: 1, busy: 0.75 },
  { tier: "projected", windowHours: 3, busy: 0.5 },
  { tier: "record", windowHours: 1, busy: 0.5 },
];
/** A window counts only when its samples cover most of it, so a sustained reading is never a burst. */
const IO_MIN_COVERAGE = 0.75;
const TIER_RANK: Record<Tier, number> = { record: 0, projected: 1, escalate: 2 };

export interface IoFinding {
  host: string;
  device: string;
  tier: Tier;
  /** The window that earned the tier, and the median busy fraction across it. */
  windowHours: number;
  busy: number;
  points: number;
  awaitMs?: number;
  tps?: number;
  roles: string[];
  /** Mean read rate per cgroup across the window, most first. */
  readers: IoReader[];
}

/** Every device of one host whose busy fraction stays high across a tier's window; idle or brief bursts are silent. */
export function evaluateIo(host: string, allSamples: readonly HostSample[], nowMs: number): IoFinding[] {
  const samples = allSamples.filter((s) => s.host === host).sort((a, b) => a.tsMs - b.tsMs);
  const last = samples[samples.length - 1];
  // A silent heartbeat is the disk-fill tiers' signal; stale pressure readings describe the past.
  if (!last || heartbeatStale(samples, nowMs)) return [];
  const devices = [...new Set(samples.flatMap((s) => Object.keys(s.io ?? {})))].sort();
  const out: IoFinding[] = [];
  for (const device of devices) {
    let best: IoFinding | undefined;
    for (const rule of IO_TIERS) {
      const from = last.tsMs - rule.windowHours * HOUR_MS;
      const inWindow = samples.filter((s) => s.tsMs > from && s.io?.[device]?.utilPct !== undefined);
      if (inWindow.length < MIN_POINTS) continue;
      const span = inWindow[inWindow.length - 1]!.tsMs - inWindow[0]!.tsMs;
      if (span < IO_MIN_COVERAGE * rule.windowHours * HOUR_MS) continue;
      const busy = median(inWindow.map((s) => s.io![device]!.utilPct! / 100));
      if (busy < rule.busy) continue;
      if (best && TIER_RANK[best.tier] >= TIER_RANK[rule.tier]) continue;
      const awaits = inWindow.flatMap((s) => (s.io![device]!.awaitMs === undefined ? [] : [s.io![device]!.awaitMs!]));
      const tps = inWindow.flatMap((s) => (s.io![device]!.tps === undefined ? [] : [s.io![device]!.tps!]));
      const sums = new Map<string, { bytes: number; iops: number }>();
      for (const s of inWindow) {
        for (const r of s.io![device]!.readers ?? []) {
          const acc = sums.get(r.cgroup) ?? { bytes: 0, iops: 0 };
          acc.bytes += r.readBytesPerS;
          acc.iops += r.readIops;
          sums.set(r.cgroup, acc);
        }
      }
      const readers = [...sums.entries()]
        .map(([cgroup, acc]) => ({ cgroup, readBytesPerS: acc.bytes / inWindow.length, readIops: acc.iops / inWindow.length }))
        .sort((a, b) => b.readBytesPerS - a.readBytesPerS || a.cgroup.localeCompare(b.cgroup))
        .slice(0, 5);
      best = {
        host,
        device,
        tier: rule.tier,
        windowHours: rule.windowHours,
        busy,
        points: inWindow.length,
        ...(awaits.length ? { awaitMs: median(awaits) } : {}),
        ...(tps.length ? { tps: median(tps) } : {}),
        roles: last.io?.[device]?.roles ?? [],
        readers,
      };
    }
    if (best) out.push(best);
  }
  return out;
}

/** `incident#<sha256 of host-io:<host>:<device>>`, distinct from the disk-fill incidents. */
export function ioIncidentOrigin(host: string, device: string): string {
  return `incident#${createHash("sha256").update(`host-io:${host}:${device}`).digest("hex")}`;
}

const fmtRate = (bytesPerS: number): string => (bytesPerS >= 1024 ** 2 ? `${(bytesPerS / 1024 ** 2).toFixed(1)} MB/s` : `${Math.round(bytesPerS / 1024)} KB/s`);

function ioEvidenceText(f: IoFinding): string {
  const roles = f.roles.length ? ` (backs ${f.roles.join(", ")})` : "";
  return [
    `Host ${f.host}, disk ${f.device}${roles}: busy ${Math.round(f.busy * 100)}% (median of ${f.points} beats across the last ${f.windowHours} h)` +
      `${f.awaitMs === undefined ? "" : `, await ${f.awaitMs.toFixed(0)} ms`}${f.tps === undefined ? "" : `, ${f.tps.toFixed(0)} tps`}.`,
    f.readers.length
      ? `Top readers: ${f.readers.map((r) => `${r.cgroup} ${fmtRate(r.readBytesPerS)} (${r.readIops.toFixed(0)} r/s)`).join("; ")}.`
      : "Top readers: none measured (cgroup io.stat unreadable on that host).",
  ].join("\n");
}

export function hostIoEscalation(f: IoFinding): Escalation {
  return {
    class: "BLOCKED",
    taskId: `host-io-${f.host}-${f.device}`,
    summary: `host ${f.host} disk ${f.device} has stayed saturated for ${f.windowHours} h`,
    detail: ioEvidenceText(f),
    options: [
      { label: "remove-io", detail: "move or stop the top reader's I/O on that disk (the disk itself is not upgraded)" },
      { label: "switch-off", detail: "touch state/HOST_RESOURCE_OFF to stop the gardener" },
    ],
    recommendation: "remove-io",
    headDedup: "independent",
  };
}

// ── a memory.high pinned at its ceiling ───────────────────────────────────────────────────────

/**
 * PRIMARY CONTROL: what "pinned" means. deploy/memory-high-tuner.sh grows a squeezed container's memory.high, but never past this share of
 * its memory.max (deploy/resource-policy.sh RMD_MEMORY_HIGH_MAX_PCT). A container held there that
 * still refaults its page cache is a squeeze the tuner can no longer relieve: only a larger memory.max
 * or a smaller resident set can, and both are decisions for someone else.
 */
export const MEMORY_CEILING_PCT = 95;

/**
 * The tiers a SUSTAINED page-cache churn earns while pinned. Churn is the file pages a container read
 * back in five minutes as a fraction of its whole page cache: at 0.1 a tenth of the cache is evicted
 * and re-read every five minutes, at 0.5 half of it, at 1 all of it. A beat where the container is not
 * pinned (the tuner still had room) counts as 0, so the median only rises while the squeeze is one the
 * tuner cannot answer. Throttling is required of the WINDOW, never of each beat: a refault lands a
 * beat or more after the throttle that evicted the page, so on 2026-10-10 core's heaviest refault
 * beats (up to 1.5 GB in 5 min) carried 0 high events, and a per-beat gate zeroed them. Recorded
 * first, then handed to the SRE lane; it blocks nothing, and the episode ends once the median falls.
 */
export const MEMORY_TIERS: ReadonlyArray<{ tier: Tier; windowHours: number; churn: number }> = [
  { tier: "projected", windowHours: 1, churn: 0.5 },
  { tier: "projected", windowHours: 3, churn: 0.25 },
  { tier: "record", windowHours: 1, churn: 0.1 },
];
const PAGE_KIB = 4;

export interface MemoryFinding {
  host: string;
  container: string;
  tier: Tier;
  windowHours: number;
  /** Median churn across the window (see {@link MEMORY_TIERS}). */
  churn: number;
  points: number;
  /** Median file refaults per five minutes across the window. */
  refaultMibPer5Min: number;
  highMib: number;
  maxMib: number;
  policyHighMib?: number;
  fileMib?: number;
  tunerAction?: string;
}

/** True when the reading's memory.high sits at the tuner's ceiling under its memory.max. */
export function memoryPinned(r: MemoryReading): boolean {
  return r.highMib !== undefined && r.maxMib !== undefined && r.highMib >= Math.floor((r.maxMib * MEMORY_CEILING_PCT) / 100);
}

/** The churn of one beat, or undefined when the beat could not measure it (never a guessed 0). */
function memoryChurn(r: MemoryReading | undefined): { churn: number; refaultMibPer5Min: number; highEvents: number } | undefined {
  if (!r || r.refaultFilePages === undefined || r.highEvents === undefined || !r.intervalS || r.highMib === undefined || r.maxMib === undefined || !r.fileMib) return undefined;
  const refaultMibPer5Min = (r.refaultFilePages * PAGE_KIB * 300) / 1024 / r.intervalS;
  return { churn: memoryPinned(r) ? refaultMibPer5Min / r.fileMib : 0, refaultMibPer5Min, highEvents: r.highEvents };
}

/** Every daemon container of one host held at its memory.high ceiling while refaulting, sustained across a tier's window. */
export function evaluateMemory(host: string, allSamples: readonly HostSample[], nowMs: number): MemoryFinding[] {
  const samples = allSamples.filter((s) => s.host === host).sort((a, b) => a.tsMs - b.tsMs);
  const last = samples[samples.length - 1];
  if (!last || heartbeatStale(samples, nowMs)) return [];
  const containers = [...new Set(samples.flatMap((s) => Object.keys(s.memory ?? {})))].sort();
  const out: MemoryFinding[] = [];
  for (const container of containers) {
    const latest = last.memory?.[container];
    // A container that is not pinned NOW is the tuner's to handle, whatever the window says.
    if (!latest || !memoryPinned(latest)) continue;
    let best: MemoryFinding | undefined;
    for (const rule of MEMORY_TIERS) {
      const from = last.tsMs - rule.windowHours * HOUR_MS;
      const inWindow = samples.flatMap((s) => {
        const c = s.tsMs > from ? memoryChurn(s.memory?.[container]) : undefined;
        return c ? [{ tsMs: s.tsMs, ...c }] : [];
      });
      if (inWindow.length < MIN_POINTS) continue;
      if (inWindow[inWindow.length - 1]!.tsMs - inWindow[0]!.tsMs < IO_MIN_COVERAGE * rule.windowHours * HOUR_MS) continue;
      // Never throttled at memory.high across the whole window: its refaults are not this squeeze.
      if (!inWindow.some((p) => p.highEvents > 0)) continue;
      const churn = median(inWindow.map((p) => p.churn));
      if (churn < rule.churn) continue;
      if (best && TIER_RANK[best.tier] >= TIER_RANK[rule.tier]) continue;
      best = {
        host,
        container,
        tier: rule.tier,
        windowHours: rule.windowHours,
        churn,
        points: inWindow.length,
        refaultMibPer5Min: median(inWindow.map((p) => p.refaultMibPer5Min)),
        highMib: latest.highMib!,
        maxMib: latest.maxMib!,
        ...(latest.policyHighMib !== undefined ? { policyHighMib: latest.policyHighMib } : {}),
        ...(latest.fileMib !== undefined ? { fileMib: latest.fileMib } : {}),
        ...(latest.tunerAction ? { tunerAction: latest.tunerAction } : {}),
      };
    }
    if (best) out.push(best);
  }
  return out;
}

/** `incident#<sha256 of host-mem:<host>:<container>>`, distinct from the disk incidents. */
export function memoryIncidentOrigin(host: string, container: string): string {
  return `incident#${createHash("sha256").update(`host-mem:${host}:${container}`).digest("hex")}`;
}

export function memoryEvidenceText(f: MemoryFinding): string {
  const policy = f.policyHighMib === undefined ? "" : ` (policy ${f.policyHighMib} MiB)`;
  const cache = f.fileMib === undefined ? "" : ` of its ${f.fileMib} MiB page cache`;
  return [
    `Host ${f.host}, container ${f.container}: memory.high ${f.highMib} MiB${policy} is pinned at ${MEMORY_CEILING_PCT}% of its ${f.maxMib} MiB memory.max, ` +
      `and it still refaulted a median ${Math.round(f.refaultMibPer5Min)} MiB per 5 min — churn ${Math.round(f.churn * 100)}%${cache} — across ${f.points} beats of the last ${f.windowHours} h.`,
    `deploy/memory-high-tuner.sh cannot grow it further${f.tunerAction ? ` (its last adjustment: ${f.tunerAction})` : ""}: relief needs a larger memory.max or a smaller resident set in the container.`,
  ].join("\n");
}

// ── a container's own swap limit that stays full ──────────────────────────────────────────────

/**
 * W1-T18927: OBSERVED 2026-12-25, core's container sat at its own 4 GiB swap limit at the median of a day's 7,183 readings while
 * the host had 16 GB of swap free, and no pass named it. At that limit the kernel can take only file cache back from the
 * container, so idle memory stays in RAM. The finding is recorded and handed over once per episode; it changes no limit.
 * BACKSTOP: a burst shorter than this window is no finding.
 */
export const SWAP_LIMIT_WINDOW_H = 3;
/** BACKSTOP: the share of its limit from which a container counts as full. */
export const SWAP_LIMIT_FULL_SHARE = 0.95;

export interface SwapLimitFinding {
  host: string;
  container: string;
  /** Median fill of the container's own limit across the window, and the readings behind it. */
  fill: number;
  points: number;
  swapMaxMib: number;
  hostFreeMib: number;
}

/** Every container of one host whose own swap limit stayed full while the host had at least that much swap free. */
export function evaluateSwapLimit(host: string, allSamples: readonly HostSample[], nowMs: number): SwapLimitFinding[] {
  const samples = allSamples.filter((s) => s.host === host).sort((a, b) => a.tsMs - b.tsMs);
  const last = samples.at(-1);
  if (!last || heartbeatStale(samples, nowMs)) return [];
  const window = samples.filter((s) => s.tsMs > last.tsMs - SWAP_LIMIT_WINDOW_H * HOUR_MS);
  const out: SwapLimitFinding[] = [];
  for (const [container, { swapMaxMib }] of Object.entries(last.memory ?? {})) {
    if (!swapMaxMib) continue; // no limit, no swap allowed, or unread
    const read = window.flatMap((s) => {
      const m = s.memory?.[container], freeKb = freeOf(s, "swap");
      // A limit that changed inside the window starts it again: the old one says nothing about the new.
      return m?.swapMib === undefined || m.swapMaxMib !== swapMaxMib || freeKb === undefined ? [] : [{ tsMs: s.tsMs, fill: m.swapMib / swapMaxMib, freeMib: freeKb / 1024 }];
    });
    if (read.length < MIN_POINTS || read.at(-1)!.tsMs - read[0]!.tsMs < IO_MIN_COVERAGE * SWAP_LIMIT_WINDOW_H * HOUR_MS) continue;
    const fill = median(read.map((p) => p.fill)), hostFreeMib = median(read.map((p) => p.freeMib));
    if (fill >= SWAP_LIMIT_FULL_SHARE && hostFreeMib >= swapMaxMib) out.push({ host, container, fill, points: read.length, swapMaxMib, hostFreeMib });
  }
  return out;
}

export function swapLimitIncidentOrigin(host: string, container: string): string {
  return `incident#${createHash("sha256").update(`host-swap-limit:${host}:${container}`).digest("hex")}`;
}

export function swapLimitEvidenceText(f: SwapLimitFinding): string {
  return [
    `Host ${f.host}, container ${f.container}: its own swap limit of ${f.swapMaxMib} MiB was ${Math.round(f.fill * 100)}% full at the median of ${f.points} beats over ${SWAP_LIMIT_WINDOW_H} h, while the host had ${Math.round(f.hostFreeMib)} MiB of swap free.`,
    "At that limit the kernel can take only file cache back from the container, so its idle memory stays in RAM. First look for the idle memory to free at its source. A larger limit (deploy/resource-policy.sh) is the operator's decision.",
  ].join("\n");
}

// ── a host load that rises from day to day ───────────────────────────────────────────────────

/**
 * W1-T20372: OBSERVED 2026-12-31, the median 5-minute load of the 8-CPU host went from 18 (12-12) to 61, and no pass named it.
 * Every CPU was in use from about 12-23 on, so the CPU loop (cpu-waste.ts), which compares CPU that was used, had nothing left
 * to see rise: from there on a rise is a longer queue. Each day is compared with the calmest three days in a row that the
 * samples still hold, and after a report with the reported load or the calmest days since, so one rise is one report.
 * It changes no limit. Replayed over the hourly beats of 2026-12-12 to 12-31 it reports on 12-19, 12-23 and 12-31.
 *
 * BACKSTOP: a rise under this share of the calm level is an ordinary swing between days.
 */
export const LOAD_RISE_FACTOR = 1.25;
/** BACKSTOP: the share of a day's beats that must lie above it. One busy day fills at most half of each of two days. */
export const LOAD_RISE_SHARE = 0.6;
/** BACKSTOP: fewer beats than this say nothing about a day. A pass runs at least hourly, so half a day is enough. */
export const LOAD_DAY_MIN_POINTS = 12;
const LOAD_CALM_DAYS = 3;
const LOAD_SHOWN = 5;

/** What a report leaves behind: when it was made, and the load it named. */
export interface LoadReport { tsMs: number; load: number }

export interface LoadRiseFinding {
  host: string;
  cores: number;
  /** The calm level, and the median load of the newest day. */
  level: number;
  load: number;
  tsMs: number;
  /** Median load of each day that was read, oldest first; the newest day ends at the newest beat. */
  days: number[];
  /** The containers whose CPU moved most since the calm days, in percent of one core. */
  moved: { container: string; before: number; now: number }[];
}

/** The rise of one host's load over its calm days, when it held for two days and more threads wait than the host has CPUs. */
export function evaluateLoadRise(host: string, allSamples: readonly HostSample[], nowMs: number, last?: LoadReport): LoadRiseFinding | undefined {
  const samples = allSamples.filter((s) => s.host === host).sort((a, b) => a.tsMs - b.tsMs);
  const newest = samples.at(-1);
  const cores = newest?.values["cpu_count"];
  if (!newest || !cores || heartbeatStale(samples, nowMs)) return undefined;
  const loadOf = (day: readonly HostSample[]): number => median(day.map((s) => s.values["load_5m"]!));
  // Day 0 ends at the newest beat, so a day is always a whole one, whatever the hour.
  const days: HostSample[][] = [];
  for (const s of samples) if (s.values["load_5m"] !== undefined) (days[Math.floor((newest.tsMs - s.tsMs) / DAY_MS)] ??= []).push(s);
  const read = (i: number): HostSample[] | undefined => (days[i]?.length ?? 0) >= LOAD_DAY_MIN_POINTS ? days[i] : undefined;
  const today = read(0), before = read(1);
  if (!today || !before) return undefined;
  const reported = last !== undefined && last.tsMs >= newest.tsMs - SAMPLE_RETENTION_MS ? last : undefined;
  let calm: { level: number; samples: HostSample[] } | undefined;
  for (let i = 2; i + LOAD_CALM_DAYS <= days.length; i++) {
    const three = Array.from({ length: LOAD_CALM_DAYS }, (_, k) => read(i + k));
    if (three.some((day) => day === undefined)) continue;
    const held = three.flatMap((day) => day!);
    if (reported && held.some((s) => s.tsMs <= reported.tsMs)) continue;
    const level = loadOf(held);
    if (!calm || level < calm.level) calm = { level, samples: held };
  }
  const level = Math.min(calm?.level ?? Infinity, reported?.load ?? Infinity);
  const bar = Math.max(level * LOAD_RISE_FACTOR, cores);
  if (![today, before].every((day) => day.filter((s) => s.values["load_5m"]! > bar).length >= LOAD_RISE_SHARE * day.length)) return undefined;
  const cpuOf = (day: readonly HostSample[], container: string): number => median(day.map((s) => s.cpu?.[container] ?? 0));
  // Without calm days since the last report, the oldest day kept is what is left to compare with.
  const compared = calm?.samples ?? days.findLast((_, i) => read(i) !== undefined)!;
  const moved = [...new Set([...today, ...compared].flatMap((s) => Object.keys(s.cpu ?? {})))]
    .map((container) => ({ container, before: cpuOf(compared, container), now: cpuOf(today, container) }))
    .filter((m) => m.now !== m.before).sort((a, b) => Math.abs(b.now - b.before) - Math.abs(a.now - a.before)).slice(0, LOAD_SHOWN);
  return { host, cores, level, load: loadOf(today), tsMs: newest.tsMs, moved,
    days: days.flatMap((_, i) => read(i) ? [loadOf(read(i)!)] : []).reverse() };
}

export function loadRiseIncidentOrigin(host: string): string {
  return `incident#${createHash("sha256").update(`host-load-rise:${host}`).digest("hex")}`;
}

export function loadRiseEvidenceText(f: LoadRiseFinding): string {
  return [
    `Host ${f.host}: its median 5-minute load is ${f.load.toFixed(0)} on ${f.cores} CPUs, ${(f.load / f.level).toFixed(1)} times the calm level of ${f.level.toFixed(0)}, and most of the last two days lay above ${LOAD_RISE_FACTOR} times that level. Median per day, oldest first: ${f.days.map((d) => d.toFixed(0)).join(", ")}.`,
    ...(f.moved.length ? [`CPU that moved most since the calm days, in percent of one core: ${f.moved.map((m) => `${m.container} ${Math.round(m.before)} to ${Math.round(m.now)}`).join(", ")}.`] : []),
    "A load above the number of CPUs is a queue. On a host whose CPUs are all in use, the CPU figures only show who got a larger share, not who queues.",
    "First compare which work and which programs used the CPU of the largest container on a calm day and today (the daemon.container_cpu rows), and cut the work that grew at its source. A limit on how much runs at once is the operator's decision.",
  ].join("\n");
}

// ── the pass ─────────────────────────────────────────────────────────────────────────────────

export interface HeartbeatRead {
  host: string;
  payload: string;
}

export interface ConsumerFiling {
  host: string;
  device: Device;
  consumer: string;
  origin: string;
  attribution: Attribution;
}

export interface IncidentHandoff {
  /** A `FeedbackOrigin` of the `incident#<sha256>` shape (feedback.ts accepts no other). */
  origin: string;
  id: string;
  raw: string;
}

type EscalationRowsRead = (since: string | undefined) => Promise<Pick<LedgerUnionRawRead, "ok" | "unread" | "coldExcluded" | "rawLines">>;

export interface HostResourcePorts {
  stateDir: string;
  clock?: Clock;
  log: (step: string, extra?: Record<string, unknown>) => void;
  /** The latest payload of every `heartbeat-*` branch. */
  readHeartbeats: () => HeartbeatRead[] | Promise<HeartbeatRead[]>;
  /** Hand an incident to the SRE lane's existing feedback path; absent, the tier only records. */
  handoff?: (h: IncidentHandoff) => void;
  /** The `incident#…` origins with open feedback, so an incident is never handed over twice. */
  openIncidentOrigins?: () => ReadonlySet<string>;
  escalate?: (e: Escalation) => string;
  closeIssue?: (url: string, comment: string) => void | Promise<void>;
  /** The open escalation issues, so a recovered disk page is found even when no episode remembers it. Throws on a failed read. */
  listOpenPages?: () => readonly OpenIssue[] | Promise<readonly OpenIssue[]>;
  /** The backup failure and close rows a corpus cut since `since` holds; it skips rotations, never a row,
   *  because a failure row is stamped with its receipt's time and that can be days older. */
  readBackupRows?: EscalationRowsRead;
  /** The registry-login failure and close rows, read the same way as {@link readBackupRows}. */
  readAcrLoginRows?: EscalationRowsRead;
  /** Every `origin:` the plan already holds. */
  planOrigins: () => readonly string[];
  /** File a plan-only task for one persistent grower; returns the PR url. */
  fileConsumer?: (f: ConsumerFiling) => string | undefined | Promise<string | undefined>;
}

interface Episode {
  tier: Tier;
  handedOff?: string;
  escalatedAt?: string;
  /** The deepest {@link reservePageStep} a low-disk episode has paged for. */
  pagedStep?: number;
}

interface FiledRecord {
  at: string;
  url?: string;
  failedAt?: string;
  /** The {@link consumerFilingShape} of a filing whose PR did not open (the plan-PR preflight refused it): that
   *  proposal is not filed again until its shape changes. 2026-10-11..14: the `rmd` consumer's unchanged filing
   *  was refused 495 times, about one per pass, each reserving a task id and running the preflight. */
  notLandedShape?: string;
  growthKbPerHourAtFiling?: number;
  judgedAt?: string;
}

interface EscalatedEpisode {
  ts: string;
  escalatedAt?: string;
  issueUrl?: string;
}

interface GardenState {
  episodes: Record<string, Episode>;
  filed: Record<string, FiledRecord>;
  acrLogin: Record<string, EscalatedEpisode & { result: "ok" | "failed" }>;
  stateBackup: Record<string, EscalatedEpisode & { verdict: string }>;
  cloneHealth: Record<string, CloneEpisode>;
  janitorPasses: Record<string, string>;
  /** When each healthy disk page key was last read as having no open issue; see {@link closeRecoveredPages}. */
  pagesClear: Record<string, string>;
  /** The newest load rise reported per host; see {@link evaluateLoadRise}. */
  loadReports: Record<string, LoadReport>;
}

interface CloneGcEpisode {
  reason: string;
  /** The beat time at which this gc reason was first seen. */
  since: string;
  escalatedAt?: string;
  recordedAt?: string;
}

/** The install clone and mounted trees of one host, as its newest beats read. */
interface CloneEpisode {
  beatTs: string;
  refs?: { count: number; first: string; escalatedAt?: string };
  gc?: CloneGcEpisode;
  trees?: Record<string, CloneGcEpisode>;
}

/** BACKSTOP: six beats, so a gc.log that the next automatic gc clears raises nothing. */
export const CLONE_GC_RAISE_AFTER_MS = 30 * 60_000;
const YOUNG_LOOSE_OBJECTS_WARNING = "too many unreachable loose objects";

export function hostResourceStatePath(stateDir: string): string {
  return join(stateDir, "host-resource-state.json");
}

export function hostResourceOffPath(stateDir: string): string {
  return join(stateDir, "HOST_RESOURCE_OFF");
}

function readState(stateDir: string): GardenState {
  const path = hostResourceStatePath(stateDir);
  const empty = { episodes: {}, filed: {}, acrLogin: {}, stateBackup: {}, cloneHealth: {}, janitorPasses: {}, pagesClear: {}, loadReports: {} };
  if (!existsSync(path)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<GardenState>;
    return { episodes: parsed.episodes ?? {}, filed: parsed.filed ?? {}, acrLogin: parsed.acrLogin ?? {}, stateBackup: parsed.stateBackup ?? {}, cloneHealth: parsed.cloneHealth ?? {}, janitorPasses: parsed.janitorPasses ?? {}, pagesClear: parsed.pagesClear ?? {}, loadReports: parsed.loadReports ?? {} };
  } catch (error) {
    // A damaged state file resets episodes and pass cursors. Feedback and plan origins dedup handoffs.
    void error;
    return empty;
  }
}

function saveState(stateDir: string, state: GardenState): void {
  writeAtomic(hostResourceStatePath(stateDir), JSON.stringify(state, null, 2) + "\n");
}

/** The origin a filed consumer task carries, and the one the gardener looks for in the plan. */
export function consumerOrigin(host: string, consumer: string): string {
  return `host-resource:${host}:${consumer}`;
}

/** `incident#<sha256 of host-resource:<host>:<device>>` — feedback.ts accepts only a hex fingerprint. */
export function incidentOrigin(host: string, device: Device): string {
  return `incident#${createHash("sha256").update(`host-resource:${host}:${device}`).digest("hex")}`;
}

const fmtHours = (h: number): string => (h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`);
const fmtKb = (kb: number): string => (Math.abs(kb) >= 1024 ** 2 ? `${(kb / 1024 ** 2).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);
const unitOf = (device: Device): string => (device === "inodes" ? "inodes" : "kb");

function evidenceText(f: Finding): string {
  const p = f.projection;
  const free = f.device === "inodes" ? `${Math.round(p.freeNow)} inodes` : fmtKb(p.freeNow);
  const rate = f.device === "inodes" ? `${Math.round(-p.slopePerHour)} inodes/h` : `${fmtKb(-p.slopePerHour)}/h`;
  return [
    `Host ${f.host}, device ${f.device}: ${free} free, falling ${rate} (Theil-Sen over ${p.points} samples across ${fmtHours(p.spanHours)}); projected full in ${p.hoursToFull === undefined ? "never" : fmtHours(p.hoursToFull)}.`,
    `That host's janitor runs about every ${fmtHours(f.cadenceHours)}; the latest pass reclaimed ${f.janitorFreedKb === undefined ? "an unknown amount" : fmtKb(f.janitorFreedKb)}${f.janitorIneffective ? " — effectively nothing while the series kept falling" : ""}.`,
    ...(f.stale ? ["The host's heartbeat has gone silent while its samples were falling."] : []),
    ...(f.attribution ? [`Growth is attributed to ${f.attribution.consumer}: +${fmtKb(f.attribution.growthKbPerHour)}/h, ${(f.attribution.share * 100).toFixed(0)}% of the fall.`] : f.device === "root" || f.device === "state" ? [`unattributed: no measured consumer on ${f.device}`] : []),
  ].join("\n");
}

export function hostResourceEscalation(f: Finding): Escalation {
  return {
    class: "BLOCKED",
    taskId: `host-resource-${f.host}-${f.device}`,
    summary: `host ${f.host} ${f.device} is projected to fill ${f.stale ? "and its heartbeat has gone silent" : "inside one janitor pass"}`,
    detail: evidenceText(f),
    options: [
      { label: "free-space", detail: "free space on that host now (the attributed consumer first), then let the janitor cadence catch up" },
      { label: "switch-off", detail: "touch state/HOST_RESOURCE_OFF to stop the gardener" },
    ],
    recommendation: "free-space",
    headDedup: "independent",
  };
}

/** The episode of a host whose own cleanup of a short disk fails. Only an `ok` verdict on a beat ends it. */
const CLEANUP_EPISODE = ":cleanup";
const cleanupPageTaskId = (host: string): string => `host-disk-cleanup-${host}`;
const reservePageTaskId = (host: string, device: string): string => `host-reserve-${host}-${device}`;

function cleanupEscalation(host: string, verdict: string): Escalation {
  return {
    class: "MANUAL",
    taskId: cleanupPageTaskId(host),
    summary: `the disk cleanup on ${host} doesn't work`,
    detail: `Host ${host}: ${verdict}.\nThe newest host_cleanup.disk_relief row in the ledger says what each step freed and why one failed. Without the cleanup the disk fills until writes fail.`,
    options: [{ label: "repair-cleanup", detail: `read that row, then repair the step it names in scripts/disk-relief.mjs or on ${host}`, kind: { type: "operator-only" } }],
    recommendation: "repair-cleanup",
    headDedup: "independent",
  };
}

const gibText = (kb: number): string => `${(kb / 1024 ** 2).toFixed(1)} GiB`;

function reserveEscalation(f: ReserveFinding): Escalation {
  const gib = gibText;
  const summary = `Free disk on ${f.host} ${f.device} is ${gib(f.freeKb)}. The reserve is ${gib(f.reserveKb)}.`;
  return {
    class: "BLOCKED",
    taskId: reservePageTaskId(f.host, f.device),
    summary,
    detail: [summary,
      ...(f.consumersTs ? [`Largest measured consumers at ${f.consumersTs}:`] : []),
      ...(f.consumers.length ? f.consumers.slice(0, 3).map((c) => `- ${c.consumer}: ${gib(c.sizeKb)}`) : [`No measured consumers on ${f.device}.`]),
      "Free space on this volume now. If nobody acts and free disk reaches the reserve, the janitor pass fails.",
    ].join("\n"),
    options: [{ label: "free-space", detail: `free space on ${f.host} ${f.device}, starting with its largest measured consumers` }],
    recommendation: "free-space",
    headDedup: "independent",
  };
}

/** What a filing asks of its build: the janitor file and the acceptance criterion. The proof greps the filing's
 *  ORIGIN, never the bare consumer name: a name the janitor already mentions (`rmd`) passes at origin/main, so
 *  proof-discrimination refused that filing every time it was offered. */
function consumerFilingContract(f: ConsumerFiling): Pick<MachineShardSpec, "files" | "acceptance" | "invariants"> {
  const file = "deploy/rmd-host-cleanup.sh";
  return {
    files: [file],
    acceptance: [{
      claim: `the janitor reaps ${f.consumer} on ${f.host} with a rule that cites its origin ${f.origin}, so its growth rate stops being positive`,
      proof: `grep: ${f.origin} in ${file}`,
    }],
    invariants: { none: `the remedy adds one new janitor rule that reaps ${f.consumer}; every existing rule in ${file} is left as it is` },
  };
}

/** The part of a filing the plan-PR preflight judges and that does not drift with each pass's growth figures. */
export function consumerFilingShape(f: ConsumerFiling): string {
  return createHash("sha256").update(JSON.stringify({ origin: f.origin, ...consumerFilingContract(f) })).digest("hex").slice(0, 16);
}

/** Render one persistent grower as a plan-only task record. */
export function consumerShardYaml(f: ConsumerFiling, taskId: string): string {
  const a = f.attribution;
  const rendered = renderMachineShard({
    taskId,
    title: `HOST ${f.host}: ${f.consumer} keeps growing (+${fmtKb(a.growthKbPerHour)}/h, ${(a.share * 100).toFixed(0)}% of the ${f.device} fall) across ${a.janitorPasses} janitor passes and no janitor rule reaps it`,
    origin: f.origin,
    ...consumerFilingContract(f),
    cost: (a.growthKbPerHour * 24) / 1024 ** 2,
    note: `Filed by the host-resource gardener (W1-T4804). BEFORE: ${f.consumer} grew ${fmtKb(a.growthKbPerHour)}/h over ${fmtHours(a.spanHours)} (${a.points} samples) while the janitor ran ${a.janitorPasses} times. The gardener measures this consumer's growth rate again a week after filing and credits or debits the remedy by whether it stopped growing. MACHINE-AUTHORED — the machine-filing judge releases it or escalates it to a person.`,
  });
  if (rendered.refused) throw new Error(`host-resource gardener: drafted record refused by lint (${rendered.refused})`);
  return rendered.text;
}

/** File one persistent grower through a checkout: the shard alone, so the filing PR is plan-only. */
export function landConsumerShard(ws: GardenCheckout | GardenCheckoutAsync, mintTaskId: GardenTaskIdMinter, f: ConsumerFiling, heldId?: string): string | undefined | Promise<string | undefined> {
  if (!ws.branch) throw new Error("host-resource gardener: filing workspace has no branch for task-id reservation");
  const taskId = heldId ?? (prepareGardenTaskIds(ws, 1, mintTaskId) as string[])[0]!;
  const contents = consumerShardYaml(f, taskId);
  const shardDir = join(resolveRepoLayout(ws.root).planDir, "tasks.d");
  const shardPath = join(shardDir, `${taskId}-${kebabSlug(`host-resource-${f.host}-${f.consumer}`, 72).replace(/-+$/, "")}.yaml`);
  mkdirSync(shardDir, { recursive: true });
  writeFileSync(shardPath, contents);
  const relPath = relative(ws.root, shardPath);
  const refused = machineShardLandingRefusal(ws.root, [relPath]);
  if (refused !== undefined) throw new Error(`host-resource gardener: drafted record failed lint-plan's machine-filing admission (${refused})`);
  const body = [
    "The host-resource gardener (W1-T4804) attributes a falling host disk to the consumer whose growth explains it.",
    "",
    `- **${f.consumer}** on \`${f.host}\` grows ${fmtKb(f.attribution.growthKbPerHour)}/h and no janitor rule reaps it.`,
    "",
    "## Acceptance",
    "- claim: the persistent grower is filed once as a parked task",
    `  proof: grep: ${f.origin} in ${relPath}`,
  ].join("\n");
  const landed = ws.land({ paths: [relPath], title: `chore(plan): host ${f.host} ${f.consumer} keeps growing and no janitor rule reaps it`, body });
  return landed instanceof Promise ? landed.then((r) => landedPrUrl(r, "host-resource gardener")) : landedPrUrl(landed, "host-resource gardener");
}

/** The production filer: a fresh checkout per filing, always disposed, the shard landed through it —
 *  synchronously over the CLI's port, awaited over the daemon's (W1-T5740). */
export function fileConsumerVia(openWorkspace: GardenWorkspacePort, mintTaskId: GardenTaskIdMinter, log: (step: string, fields?: Record<string, unknown>) => void = () => {}): (f: ConsumerFiling) => string | undefined | Promise<string | undefined> {
  return (f) => runStepsEager(consumerFilingSteps(openWorkspace, mintTaskId, f, log));
}

function* consumerFilingSteps(openWorkspace: GardenWorkspacePort, mintTaskId: GardenTaskIdMinter, f: ConsumerFiling, log: (step: string, fields?: Record<string, unknown>) => void): Steps<string | undefined> {
  const ws = yield* step<GardenCheckout | GardenCheckoutAsync>(openWorkspace);
  let unfiled = "the filing PR did not open (plan_pr.preflight_refused names why)";
  try {
    const ids = yield* step(() => prepareGardenTaskIds(ws, 1, mintTaskId, Boolean(mintTaskId.async)));
    return yield* step(() => landConsumerShard(ws, mintTaskId, f, ids[0]!));
  } catch (error) {
    unfiled = String((error as Error)?.message ?? error);
    recordGardenMintTimeout(error, "host-resource", log);
    throw error;
  } finally {
    yield* step(() => releaseGardenTaskIds(ws, `host-resource gardener: ${unfiled}`, Boolean(mintTaskId.async)));
    yield* step(() => ws.dispose());
  }
}

/** The escalation text for refs of the install clone that name an object the clone lacks. */
function cloneRefsDetail(host: string, installDir: string, beatTs: string, count: number, first: string): string {
  const branch = /^refs\/remotes\/origin\/(.+)$/.exec(first)?.[1];
  const repair = branch
    ? `Run on that host: git -C ${installDir} -c gc.auto=0 -c maintenance.auto=false fetch --refetch --no-tags origin '+refs/heads/${branch}:refs/remotes/origin/${branch}'`
    : `Look at ${first} first (git -C ${installDir} reflog show ${first}), and do not delete it.`;
  return [
    `Host ${host}, install clone ${installDir}, beat ${beatTs}: ${count} refs name an object the clone lacks, so a fetch there fails. The first is ${first}.`,
    repair,
    "Do not delete a local branch, a tag or a refs/rmd-dispatch ref without a look.",
  ].join("\n");
}

/** Observe install-clone refs and gc.log episodes on the trees named in the beat. */
function* observeCloneHealth(state: GardenState, host: string, payload: Record<string, string>, ports: HostResourcePorts, clock: Clock, closeRecovered: boolean): Steps<void> {
  const beatTs = payload["beat_ts"];
  const beatMs = Date.parse(beatTs ?? "");
  const episode = state.cloneHealth[host];
  if (!beatTs || !Number.isFinite(beatMs) || (episode && beatMs < Date.parse(episode.beatTs))) return;
  const repeated = episode !== undefined && beatMs === Date.parse(episode.beatTs);
  const next: CloneEpisode = { ...episode, beatTs };
  const installDir = payload["install_dir"] || "<install dir>";
  const rawCount = payload["unresolvable_refs"];
  if (!repeated && rawCount !== undefined && /^\d+$/.test(rawCount)) {
    const count = Number(rawCount);
    if (count === 0) {
      if (next.refs?.escalatedAt) ports.log(`${HOST_RESOURCE}.clone_refs_recovered`, { host, ts: beatTs, install_dir: installDir });
      delete next.refs;
    } else {
      const first = payload["unresolvable_ref_first"] || "none";
      const refs = (next.refs = { ...next.refs, count, first });
      if (!refs.escalatedAt && ports.escalate) {
        const issueUrl = ports.escalate({
          class: "MANUAL",
          taskId: `host-clone-refs-${host}`,
          summary: `host ${host}: ${count} refs of the install clone name a missing object, and a fetch there fails`,
          detail: cloneRefsDetail(host, installDir, beatTs, count, first),
          options: [{ label: "repair-ref", detail: `repair the ref ${first} of ${installDir} on ${host}`, kind: { type: "operator-only" } }],
          recommendation: "repair-ref",
          headDedup: "independent",
        });
        refs.escalatedAt = clock.iso();
        ports.log(`${HOST_RESOURCE}.clone_refs_unresolvable`, { host, ts: beatTs, install_dir: installDir, count, first, issue_url: issueUrl });
      }
    }
  }
  const treeRows = Object.entries(payload).filter(([key]) => key.startsWith("gc_tree_"));
  if (repeated && treeRows.length === 0) return;
  const gcVerdict = payload["gc_verdict"];
  if (treeRows.length > 0) {
    for (const [, row] of treeRows) {
      const reading = /^(\/.*?) mounters=\S* verdict=(?:ok|first-seen|UNHEALTHY) source=\S* (.*)$/.exec(row);
      if (!reading) continue;
      const [, tree, fields] = reading;
      const persistent = /(?:^| )persistent=(\S+)/.exec(fields)?.[1];
      if (persistent === undefined) continue;
      const reason = / gc_log_reason=(.*)$/.exec(fields)?.[1] ?? "none";
      const youngLooseObjects = reason.startsWith(`warning: There are ${YOUNG_LOOSE_OBJECTS_WARNING};`);
      const hasPersistentLog = persistent.split(",").includes("gc.log");
      const treeId = createHash("sha256").update(tree).digest("hex").slice(0, 12);
      const taskId = `host-clone-gc-${host}-${treeId}`;
      if (!hasPersistentLog || youngLooseObjects) {
        yield* closeRecoveredPages(ports, state, clock, { key: taskId, taskId,
          comment: `Host ${host}, mounted tree ${tree}: the newest beat has no persistent gc.log failure${youngLooseObjects ? "; git reports only young unreachable loose objects" : ""}. Reopen this issue if gc fails again.` }, closeRecovered);
      } else {
        delete state.pagesClear[taskId];
      }
      if (repeated) continue;
      if (!hasPersistentLog) {
        if (next.trees?.[tree]) {
          delete next.trees[tree];
          ports.log(`${HOST_RESOURCE}.clone_gc_recovered`, { host, ts: beatTs, source: "gc_tree", tree });
        }
        continue;
      }

      const trees = (next.trees ??= {});
      const prior = trees[tree];
      const gc = (trees[tree] = prior?.reason === reason ? prior : { ...prior, reason, since: beatTs, recordedAt: undefined });
      if (youngLooseObjects) {
        delete gc.escalatedAt;
        if (!gc.recordedAt && beatMs - Date.parse(gc.since) >= CLONE_GC_RAISE_AFTER_MS) {
          gc.recordedAt = clock.iso();
          ports.log(`${HOST_RESOURCE}.clone_gc_disabled`, { host, ts: beatTs, source: "gc_tree", tree, since: gc.since, reason });
        }
        continue;
      }
      if (!gc.escalatedAt && ports.escalate && beatMs - Date.parse(gc.since) >= CLONE_GC_RAISE_AFTER_MS) {
        const logPath = `${tree}/.git/gc.log`;
        const command = `rm ${/^\/[\w./-]+$/.test(logPath) ? logPath : `'${logPath.replaceAll("'", "'\\''")}'`}`;
        const issueUrl = ports.escalate({
          class: "MANUAL",
          taskId,
          summary: `host ${host}: automatic gc of ${tree} stays disabled by .git/gc.log: ${reason}`,
          detail: `Host ${host}, mounted tree ${tree}: .git/gc.log has stayed from beat ${gc.since} to beat ${beatTs}, so automatic gc does not run.\ngit's first line: ${reason}\nRepair the cause named there, then run on that host: ${command}`,
          options: [{ label: "repair-gc", detail: `repair the cause, then ${command} on ${host}`, kind: { type: "operator-only" } }],
          recommendation: "repair-gc",
          headDedup: "independent",
        });
        gc.escalatedAt = clock.iso();
        ports.log(`${HOST_RESOURCE}.clone_gc_disabled`, { host, ts: beatTs, source: "gc_tree", tree, since: gc.since, reason, issue_url: issueUrl });
      }
    }
  } else if (gcVerdict?.startsWith("DISABLED")) {
    const reason = payload["gc_disabled_reason"] || "none";
    const gc = (next.gc = next.gc?.reason === reason ? next.gc : { reason, since: beatTs, escalatedAt: next.gc?.escalatedAt });
    if (!gc.escalatedAt && ports.escalate && beatMs - Date.parse(gc.since) >= CLONE_GC_RAISE_AFTER_MS) {
      const command = `rm ${installDir}/.git/gc.log`;
      const issueUrl = ports.escalate({
        class: "MANUAL",
        taskId: `host-clone-gc-${host}`,
        summary: `host ${host}: automatic gc of the install clone stays disabled by .git/gc.log`,
        detail: `Host ${host}, install clone ${installDir}: .git/gc.log has stayed from beat ${gc.since} to beat ${beatTs}, so automatic gc does not run.\ngit's first line: ${reason}\nRepair the cause named there, then run on that host: ${command}`,
        options: [{ label: "repair-gc", detail: `repair the cause, then ${command} on ${host}`, kind: { type: "operator-only" } }],
        recommendation: "repair-gc",
        headDedup: "independent",
      });
      gc.escalatedAt = clock.iso();
      ports.log(`${HOST_RESOURCE}.clone_gc_disabled`, { host, ts: beatTs, source: "gc_verdict", since: gc.since, install_dir: installDir, reason, issue_url: issueUrl });
    }
  } else if (gcVerdict === "ok") {
    if (next.gc?.escalatedAt) ports.log(`${HOST_RESOURCE}.clone_gc_recovered`, { host, ts: beatTs, source: "gc_verdict", install_dir: installDir });
    delete next.gc;
  }
  state.cloneHealth[host] = next;
}

export interface PassResult {
  ran: boolean;
  appended: number;
  findings: Finding[];
}

/** Synchronous pass retaining the receipt observation and escalation behavior of existing callers. */
export function runHostResourcePass(ports: HostResourcePorts): PassResult {
  return runStepsSyncOnly(hostResourcePassSteps(ports, false));
}

/** Daemon pass with heartbeat reads, issue closes and filing awaited. */
export function runHostResourcePassAsync(ports: HostResourcePorts): Promise<PassResult> {
  return runStepsAsync(hostResourcePassSteps(ports));
}

function janitorPassRow(sample: HostSample): Record<string, unknown> {
  return {
    host: sample.host,
    janitor_ts: sample.janitorTs,
    freed_bytes: sample.janitorFreedBytes ?? "unreadable",
    entries_removed: sample.janitorRemoved ?? "unreadable",
    phases: sample.janitorPhases ?? [],
    ...(sample.janitorFleetMode !== undefined ? { fleet_mode: sample.janitorFleetMode } : {}),
    ...(sample.janitorFleetDevices ? { fleet_devices: sample.janitorFleetDevices } : {}),
  };
}

function newerJanitorPass(ts: string, previous: string | undefined): boolean {
  return Date.parse(ts) > (previous === undefined ? -Infinity : Date.parse(previous));
}

function recoverJanitorPasses(stateDir: string, passes: Map<string, string>, nowMs: number): void {
  const read = createLiveLedgerTail(join(stateDir, LEDGER_FILENAME), Infinity, { keepLine: /"step"\s*:\s*"host_resource\.janitor_pass"/ });
  for (const row of read(nowMs)) {
    if (row.step !== JANITOR_PASS_STEP || typeof row.host !== "string" || typeof row.janitor_ts !== "string") continue;
    if (newerJanitorPass(row.janitor_ts, passes.get(row.host))) passes.set(row.host, row.janitor_ts);
  }
}

/** The registry a heartbeat that names none logs in to, as deploy/acr-login.sh has it. */
const DEFAULT_ACR_REGISTRY = "synthwatcholey0620";

export const BACKUP_FAILED_STEP = `${HOST_RESOURCE}.state_backup_failed`;
export const BACKUP_CLEARED_STEP = `${HOST_RESOURCE}.state_backup_cleared`;
export const BACKUP_CLEAR_FAILED_STEP = `${HOST_RESOURCE}.state_backup_clear_failed`;

export const ACR_LOGIN_FAILED_STEP = `${HOST_RESOURCE}.acr_login_failed`;
export const ACR_LOGIN_CLEARED_STEP = `${HOST_RESOURCE}.acr_login_cleared`;
export const ACR_LOGIN_CLEAR_FAILED_STEP = `${HOST_RESOURCE}.acr_login_clear_failed`;

/** One alarm whose recovery closes the issue it raised: its ledger steps, the read of their rows, and the log of each
 *  outcome under its own constant, because the step censuses read a step name only where it is logged. */
interface RecoverableAlarm {
  steps: { failed: string; cleared: string; clearFailed: string };
  readAlarmRows?: EscalationRowsRead;
  logCleared: (extra: Record<string, unknown>) => void;
  logClearFailed: (extra: Record<string, unknown>) => void;
}

function acrLoginAlarm(ports: HostResourcePorts): RecoverableAlarm {
  return {
    steps: { failed: ACR_LOGIN_FAILED_STEP, cleared: ACR_LOGIN_CLEARED_STEP, clearFailed: ACR_LOGIN_CLEAR_FAILED_STEP },
    readAlarmRows: ports.readAcrLoginRows,
    logCleared: (extra) => ports.log(ACR_LOGIN_CLEARED_STEP, extra),
    logClearFailed: (extra) => ports.log(ACR_LOGIN_CLEAR_FAILED_STEP, extra),
  };
}

function backupAlarm(ports: HostResourcePorts): RecoverableAlarm {
  return {
    steps: { failed: BACKUP_FAILED_STEP, cleared: BACKUP_CLEARED_STEP, clearFailed: BACKUP_CLEAR_FAILED_STEP },
    readAlarmRows: ports.readBackupRows,
    logCleared: (extra) => ports.log(BACKUP_CLEARED_STEP, extra),
    logClearFailed: (extra) => ports.log(BACKUP_CLEAR_FAILED_STEP, extra),
  };
}

/** Closes the issue `episode` escalated to. True only when the close is ledgered, now or by an earlier pass. */
function* closeRecoveredAlarm(
  ports: HostResourcePorts, alarm: RecoverableAlarm, host: string, observed: Record<string, unknown>, episode: EscalatedEpisode, comment: string,
): Steps<boolean> {
  const evidence = { host, ...observed, escalated_at: episode.escalatedAt };
  const { closeIssue: close } = ports;
  const { readAlarmRows } = alarm;
  if (!close || !readAlarmRows) {
    alarm.logClearFailed({ ...evidence, reason: "close_unavailable" });
    return false;
  }

  const history = yield* step(() => readAlarmRows(episode.escalatedAt));
  if (!history.ok || history.coldExcluded) {
    alarm.logClearFailed({ ...evidence, reason: "ledger_unreadable", unread: history.unread, cold_excluded: history.coldExcluded });
    return false;
  }
  const rows = parseLedger(history.rawLines.join("\n")).filter((row) => row.host === host);
  // An episode saved before its URL was kept names its issue only on the failure row.
  const issueUrl: unknown = episode.issueUrl ?? rows.findLast((row) => row.step === alarm.steps.failed)?.issue_url;
  if (typeof issueUrl !== "string" || !issueUrl.trim()) {
    alarm.logClearFailed({ ...evidence, reason: "issue_url_unavailable" });
    return false;
  }
  // A close row can survive a stop before the state file records the reset.
  const lastAttempt = rows.findLast((row) => row.escalated_at === episode.escalatedAt &&
    row.issue_url === issueUrl && (row.step === alarm.steps.cleared || row.step === alarm.steps.clearFailed));
  if (lastAttempt?.step === alarm.steps.cleared) return true;

  try {
    yield* step(() => close(issueUrl, comment));
  } catch (error) {
    alarm.logClearFailed({ ...evidence, issue_url: issueUrl, reason: "close_failed", error: String((error as Error)?.message ?? error) });
    return false;
  }
  alarm.logCleared({ ...evidence, issue_url: issueUrl });
  return true;
}

/** The issue ports of a production pass, over the gateway its escalations are filed through. */
export function hostPageIssues(issues: Pick<AsyncIssueGateway, "listOpen" | "closeWithComment">): Required<Pick<HostResourcePorts, "listOpenPages" | "closeIssue">> {
  return {
    listOpenPages: async () => {
      if (!issues.listOpen) throw new Error("issue gateway cannot list open issues");
      return await issues.listOpen(NEEDS_HUMAN_LABEL);
    },
    closeIssue: async (url, comment) => {
      if (!issues.closeWithComment) throw new Error("issue gateway cannot close issues");
      await issues.closeWithComment(url, comment);
    },
  };
}

/** A healthy disk's pages are looked for again this often, which costs one issue read a day for each page key. */
const PAGES_CLEAR_MS = DAY_MS;

/** Ends the page episode `key` of a disk measured as healthy and closes every open issue about it. The open issues name
 *  the pages, never the episode, so a page whose episode was lost is closed too, and so is each deeper page of one fall.
 *  A failed read or close keeps the episode, and the next pass tries again. */
function* closeRecoveredPages(
  ports: HostResourcePorts, state: GardenState, clock: Clock, page: { key: string; taskId: string; comment: string }, closeRecovered: boolean,
): Steps<void> {
  const { key, taskId, comment } = page;
  const { listOpenPages, closeIssue } = ports;
  const known = state.episodes[key] !== undefined;
  const closed: string[] = [];
  if (closeRecovered && listOpenPages && closeIssue) {
    const clearMs = Date.parse(state.pagesClear[key] ?? "");
    if (!known && clock.now() - clearMs < PAGES_CLEAR_MS) return;
    try {
      const open = yield* step(() => listOpenPages());
      for (const issue of open.filter((i) => escalationTaskId(i.body) === taskId)) {
        yield* step(() => closeIssue(issue.url, comment));
        closed.push(issue.url);
      }
    } catch (error) {
      ports.log(`${HOST_RESOURCE}.failed`, { key, stage: "close_page", issue_urls: closed, error: String((error as Error)?.message ?? error), reason: "the page stays open and the next pass tries again" });
      return;
    }
    state.pagesClear[key] = clock.iso();
  }
  if (known || closed.length) ports.log(`${HOST_RESOURCE}.recovered`, { key, ...(closed.length ? { issue_urls: closed } : {}) });
  delete state.episodes[key];
}

function* hostResourcePassSteps(ports: HostResourcePorts, closeRecovered = true): Steps<PassResult> {
  const clock = ports.clock ?? systemClock;
  if (existsSync(hostResourceOffPath(ports.stateDir))) return { ran: false, appended: 0, findings: [] };
  const nowMs = clock.now();
  const incoming: HostSample[] = [];
  const state = readState(ports.stateDir);
  const beats = yield* step(() => ports.readHeartbeats());
  for (const beat of beats) {
    const payload = parseHeartbeatPayload(beat.payload);
    const result = payload["acr_login_result"];
    const ts = payload["acr_login_ts"];
    const episode = state.acrLogin[beat.host];
    const refreshMs = Date.parse(ts ?? "");
    const previousMs = Date.parse(episode?.ts ?? "");
    const currentRefresh = !episode || refreshMs > previousMs || (refreshMs === previousMs && (result === "ok" || episode.result === result));
    if ((result === "failed" || result === "ok") && ts && Number.isFinite(refreshMs) && currentRefresh) {
      if (result === "ok") {
        const registry = payload["acr_login_registry"] || DEFAULT_ACR_REGISTRY;
        const canReset = episode?.escalatedAt === undefined || !closeRecovered || (refreshMs > previousMs &&
          (yield* closeRecoveredAlarm(ports, acrLoginAlarm(ports), beat.host, { acr_login_ts: ts, registry }, episode,
            `Host ${beat.host} refreshed its registry login at ${ts} for ${registry}. Reopen this issue if the login fails again.`)));
        if (canReset) {
          state.acrLogin[beat.host] = { ts, result };
          if (episode?.escalatedAt) {
            if (closeRecovered) saveState(ports.stateDir, state);
            ports.log(`${HOST_RESOURCE}.acr_login_recovered`, { host: beat.host, ts });
          }
        }
      } else {
        const current = (state.acrLogin[beat.host] ??= { ts, result });
        current.ts = ts;
        current.result = result;
        if (!current.escalatedAt && ports.escalate) {
          const reason = payload["acr_login_reason"] || "registry refresh failed without a reason";
          const command = `az login && az acr login -n ${payload["acr_login_registry"] || DEFAULT_ACR_REGISTRY}`;
          const issueUrl = ports.escalate({
            class: "MANUAL",
            taskId: `host-acr-login-${beat.host}`,
            summary: `host ${beat.host} cannot refresh its registry login; baked deploys are blocked`,
            detail: `Host ${beat.host}, registry refresh ${ts}: ${reason}.\nRun on that host: ${command}`,
            options: [{ label: "az-login", detail: `authenticate on ${beat.host}: ${command}`, kind: { type: "operator-only" } }],
            recommendation: "az-login",
            headDedup: "independent",
          });
          current.escalatedAt = clock.iso();
          current.issueUrl = issueUrl;
          ports.log(ACR_LOGIN_FAILED_STEP, { host: beat.host, ts, reason, issue_url: issueUrl });
        }
      }
    }
    const backupVerdict = payload["backup_verdict"];
    const backupTs = payload["backup_ts"];
    const backupEpisode = state.stateBackup[beat.host];
    const backupMs = Date.parse(backupTs ?? "");
    if (backupTs && Number.isFinite(backupMs) && (!backupEpisode || backupMs >= Date.parse(backupEpisode.ts))) {
      if (backupVerdict === "ok") {
        const receipt = { ts: backupTs, verdict: backupVerdict };
        if (backupEpisode?.escalatedAt) {
          const offhost = payload["backup_offhost"] || "unknown";
          const canReset = !closeRecovered || (backupMs > Date.parse(backupEpisode.ts) &&
            (yield* closeRecoveredAlarm(ports, backupAlarm(ports), beat.host, { backup_ts: backupTs, offhost }, backupEpisode,
              `Host ${beat.host} has a verified nightly backup receipt from ${backupTs}. Off-host result: ${offhost}. Reopen this issue if the nightly backup fails again.`)));
          if (canReset) {
            state.stateBackup[beat.host] = receipt;
            if (closeRecovered) saveState(ports.stateDir, state);
            ports.log(`${HOST_RESOURCE}.state_backup_recovered`, { host: beat.host, ts: backupTs });
          }
        } else {
          state.stateBackup[beat.host] = receipt;
        }
      } else if (backupVerdict?.startsWith("FAILED") || backupVerdict?.startsWith("STALE")) {
        const current = (state.stateBackup[beat.host] ??= { ts: backupTs, verdict: backupVerdict });
        current.ts = backupTs;
        current.verdict = backupVerdict;
        if (!current.escalatedAt && ports.escalate) {
          const issueUrl = ports.escalate({
            class: "MANUAL",
            taskId: `host-state-backup-${beat.host}`,
            summary: `host ${beat.host} has a failed or missing nightly state backup`,
            detail: `Host ${beat.host}, nightly snapshot ${backupTs}: ${backupVerdict}.\nOff-host: ${payload["backup_offhost"] || "unknown"}.\nInspect ~/reclaim.log and the snapshot receipt, repair the snapshot or Azure login failure, then rerun host-update.sh --reclaim-only.`,
            options: [{ label: "repair-backup", detail: `restore and verify the nightly state backup on ${beat.host}`, kind: { type: "operator-only" } }],
            recommendation: "repair-backup",
            headDedup: "independent",
          });
          current.escalatedAt = clock.iso();
          current.issueUrl = issueUrl;
          ports.log(BACKUP_FAILED_STEP, { host: beat.host, ts: backupTs, verdict: backupVerdict, offhost: payload["backup_offhost"], issue_url: issueUrl });
        }
      }
    }
    const cleanupVerdict = payload["disk_relief_verdict"];
    const cleanupKey = `${beat.host}${CLEANUP_EPISODE}`;
    if (cleanupVerdict === "ok") {
      yield* closeRecoveredPages(ports, state, clock, { key: cleanupKey, taskId: cleanupPageTaskId(beat.host),
        comment: `The disk cleanup on ${beat.host} works again: its newest report is ok. A new issue opens if it fails again.` }, closeRecovered);
    } else if (/^(FAILED|STALE)/.test(cleanupVerdict ?? "") && !state.episodes[cleanupKey] && ports.escalate) {
      const issueUrl = ports.escalate(cleanupEscalation(beat.host, cleanupVerdict!));
      state.episodes[cleanupKey] = { tier: "escalate", escalatedAt: clock.iso() };
      delete state.pagesClear[cleanupKey];
      ports.log(`${HOST_RESOURCE}.escalated`, { key: cleanupKey, host: beat.host, verdict: cleanupVerdict, issue_url: issueUrl });
    }
    yield* observeCloneHealth(state, beat.host, payload, ports, clock, closeRecovered);
    const sample = sampleFromPayload(beat.host, payload);
    if (sample) incoming.push(sample);
  }
  const { appended, all } = appendNewSamples(ports.stateDir, incoming, nowMs);
  if (appended.length) ports.log(`${HOST_RESOURCE}.sampled`, { appended: appended.length, hosts: [...new Set(appended.map((s) => s.host))].sort() });

  const hosts = [...new Set(all.map((s) => s.host))].sort();
  const findings = hosts.flatMap((host) => evaluateHost(host, all, nowMs));
  const live = new Set<string>();
  for (const f of findings) {
    const key = `${f.host}:${f.device}`;
    live.add(key);
    const episode = (state.episodes[key] ??= { tier: f.tier });
    episode.tier = f.tier;
    const p = f.projection;
    const row = { host: f.host, device: f.device, tier: f.tier, hours_to_full: p.hoursToFull === undefined ? null : Math.round(p.hoursToFull * 10) / 10, slope_per_hour: Math.round(p.slopePerHour), unit: unitOf(f.device), cadence_hours: Math.round(f.cadenceHours * 10) / 10, stale: f.stale, attributed: f.attribution?.consumer ?? (f.device === "root" || f.device === "state" ? `unattributed: no measured consumer on ${f.device}` : null) };
    if (f.tier !== "record" && !episode.handedOff && ports.handoff) {
      const origin = incidentOrigin(f.host, f.device);
      if (!(ports.openIncidentOrigins?.() ?? new Set<string>()).has(origin)) {
        ports.handoff({ origin, id: `host-resource-${origin.slice("incident#".length, "incident#".length + 16)}`, raw: `host-resource:${f.host}:${f.device}\n\n${evidenceText(f)}` });
      }
      episode.handedOff = clock.iso();
      ports.log(`${HOST_RESOURCE}.projected`, row);
    }
    if (f.tier === "escalate" && !episode.escalatedAt && ports.escalate) {
      const issueUrl = ports.escalate(hostResourceEscalation(f));
      episode.escalatedAt = clock.iso();
      ports.log(`${HOST_RESOURCE}.escalated`, { ...row, issue_url: issueUrl });
    }
    const janitorKey = `${key}:janitor`;
    if (f.janitorIneffective) {
      live.add(janitorKey);
      if (!state.episodes[janitorKey]) {
        state.episodes[janitorKey] = { tier: "record" };
        ports.log(`${HOST_RESOURCE}.janitor_ineffective`, { ...row, janitor_freed_kb: f.janitorFreedKb ?? null });
      }
    }
    const a = f.attribution;
    if (isPersistentGrower(a) && ports.fileConsumer) {
      const origin = consumerOrigin(f.host, a.consumer);
      const filing: ConsumerFiling = { host: f.host, device: f.device, consumer: a.consumer, origin, attribution: a };
      const shape = consumerFilingShape(filing);
      const rec = state.filed[origin];
      const failedAtMs = rec?.failedAt === undefined ? undefined : Date.parse(rec.failedAt);
      const retryOk = failedAtMs === undefined || nowMs - failedAtMs >= FILE_RETRY_MS;
      const alreadyFiled = rec !== undefined && rec.url !== undefined;
      // A refused filing is not offered again until what the preflight judged changes.
      const refusedUnchanged = rec?.notLandedShape === shape;
      if (!ports.planOrigins().includes(origin) && !alreadyFiled && retryOk && !refusedUnchanged) {
        try {
          const fileConsumer = ports.fileConsumer;
          const url = yield* step(() => fileConsumer(filing));
          if (url !== undefined) {
            state.filed[origin] = { at: clock.iso(), url, growthKbPerHourAtFiling: a.growthKbPerHour };
            ports.log(`${HOST_RESOURCE}.filed`, { ...row, consumer: a.consumer, growth_kb_per_hour: Math.round(a.growthKbPerHour), share: Math.round(a.share * 100) / 100, pr_url: url });
          } else {
            state.filed[origin] = { at: rec?.at ?? clock.iso(), notLandedShape: shape };
            ports.log(`${HOST_RESOURCE}.file_not_landed`, { host: f.host, consumer: a.consumer, shape, reason: "the filing PR did not open (plan_pr.preflight_refused names why); not offered again until its shape changes" });
          }
        } catch (error) {
          state.filed[origin] = { at: rec?.at ?? clock.iso(), failedAt: clock.iso() };
          ports.log(`${HOST_RESOURCE}.file_failed`, { host: f.host, consumer: a.consumer, error: String((error as Error)?.message ?? error) });
        }
      }
    }
  }
  for (const host of hosts) {
    for (const f of evaluateReserve(host, all)) {
      const key = `${host}:${f.device}:reserve`;
      live.add(key);
      const episode = (state.episodes[key] ??= { tier: "escalate" });
      const step = reservePageStep(f.freeKb, f.reserveKb);
      if ((!episode.escalatedAt || step > (episode.pagedStep ?? 0)) && ports.escalate) {
        const issueUrl = ports.escalate(reserveEscalation(f));
        episode.escalatedAt = clock.iso();
        episode.pagedStep = step;
        delete state.pagesClear[key];
        ports.log(`${HOST_RESOURCE}.escalated`, { key, host, device: f.device, step, free_kb: f.freeKb, reserve_kb: f.reserveKb, issue_url: issueUrl });
      }
    }
    const sample = newestHostSample(host, all)!;
    for (const device of ["root", "state"] as const) {
      const key = `${host}:${device}:reserve`;
      if (live.has(key)) continue;
      const free = sample.values[`${device}_free_kb`];
      const reserve = sample.values[`${device}_reserve_kb`];
      // Missing measurements cannot establish recovery or reset the persisted deduplication.
      if (Number.isFinite(free) && Number.isFinite(reserve) && free! >= 1.5 * reserve!) {
        yield* closeRecoveredPages(ports, state, clock, { key, taskId: reservePageTaskId(host, device),
          comment: `Free disk on ${host} ${device} is ${gibText(free!)} again, above the ${gibText(1.5 * reserve!)} at which this issue opens. A new issue opens if it falls below that.` }, closeRecovered);
      }
    }
  }
  for (const f of [...new Set(all.map((s) => s.host))].sort().flatMap((host) => evaluateIo(host, all, nowMs))) {
    const key = `${f.host}:io:${f.device}`;
    live.add(key);
    const prior = state.episodes[key];
    const episode = (state.episodes[key] ??= { tier: f.tier });
    const row = { host: f.host, device: f.device, tier: f.tier, busy_pct: Math.round(f.busy * 100), window_hours: f.windowHours, await_ms: f.awaitMs === undefined ? null : Math.round(f.awaitMs), roles: f.roles, top_readers: f.readers.map((r) => r.cgroup) };
    if (!prior || prior.tier !== f.tier) ports.log(`${HOST_RESOURCE}.io_pressure`, row);
    episode.tier = f.tier;
    if (f.tier !== "record" && !episode.handedOff && ports.handoff) {
      const origin = ioIncidentOrigin(f.host, f.device);
      if (!(ports.openIncidentOrigins?.() ?? new Set<string>()).has(origin)) {
        ports.handoff({ origin, id: `host-io-${origin.slice("incident#".length, "incident#".length + 16)}`, raw: `host-io:${f.host}:${f.device}\n\n${ioEvidenceText(f)}` });
      }
      episode.handedOff = clock.iso();
    }
    if (f.tier === "escalate" && !episode.escalatedAt && ports.escalate) {
      const issueUrl = ports.escalate(hostIoEscalation(f));
      episode.escalatedAt = clock.iso();
      ports.log(`${HOST_RESOURCE}.io_escalated`, { ...row, issue_url: issueUrl });
    }
  }
  for (const f of [...new Set(all.map((s) => s.host))].sort().flatMap((host) => evaluateMemory(host, all, nowMs))) {
    const key = `${f.host}:mem:${f.container}`;
    live.add(key);
    const prior = state.episodes[key];
    const episode = (state.episodes[key] ??= { tier: f.tier });
    const row = {
      host: f.host,
      container: f.container,
      tier: f.tier,
      churn_pct: Math.round(f.churn * 100),
      refault_mib_per_5min: Math.round(f.refaultMibPer5Min),
      window_hours: f.windowHours,
      high_mib: f.highMib,
      max_mib: f.maxMib,
      policy_high_mib: f.policyHighMib ?? null,
      tuner_action: f.tunerAction ?? null,
    };
    if (!prior || prior.tier !== f.tier) ports.log(`${HOST_RESOURCE}.memory_pinned`, row);
    episode.tier = f.tier;
    if (f.tier !== "record" && !episode.handedOff && ports.handoff) {
      const origin = memoryIncidentOrigin(f.host, f.container);
      if (!(ports.openIncidentOrigins?.() ?? new Set<string>()).has(origin)) {
        ports.handoff({ origin, id: `host-mem-${origin.slice("incident#".length, "incident#".length + 16)}`, raw: `host-mem:${f.host}:${f.container}\n\n${memoryEvidenceText(f)}` });
      }
      episode.handedOff = clock.iso();
    }
  }
  for (const f of [...new Set(all.map((s) => s.host))].sort().flatMap((host) => evaluateSwapLimit(host, all, nowMs))) {
    const key = `${f.host}:swaplimit:${f.container}`;
    live.add(key);
    if (state.episodes[key]) continue;
    const episode: Episode = (state.episodes[key] = { tier: "projected" });
    ports.log(`${HOST_RESOURCE}.swap_limit_full`, { host: f.host, container: f.container, fill_pct: Math.round(f.fill * 100),
      swap_max_mib: f.swapMaxMib, host_free_mib: Math.round(f.hostFreeMib), window_hours: SWAP_LIMIT_WINDOW_H });
    if (!ports.handoff) continue;
    const origin = swapLimitIncidentOrigin(f.host, f.container);
    if (!(ports.openIncidentOrigins?.() ?? new Set<string>()).has(origin)) {
      ports.handoff({ origin, id: `host-swap-${origin.slice("incident#".length, "incident#".length + 16)}`, raw: `host-swap-limit:${f.host}:${f.container}\n\n${swapLimitEvidenceText(f)}` });
    }
    episode.handedOff = clock.iso();
  }
  for (const host of [...new Set(all.map((s) => s.host))].sort()) {
    const f = evaluateLoadRise(host, all, nowMs, state.loadReports[host]);
    if (!f) continue;
    state.loadReports[host] = { tsMs: f.tsMs, load: f.load };
    ports.log(`${HOST_RESOURCE}.load_rise`, { host, cores: f.cores, load: Math.round(f.load * 10) / 10, level: Math.round(f.level * 10) / 10,
      days: f.days.map((d) => Math.round(d * 10) / 10), moved: f.moved });
    const origin = loadRiseIncidentOrigin(host);
    if (ports.handoff && !(ports.openIncidentOrigins?.() ?? new Set<string>()).has(origin)) {
      ports.handoff({ origin, id: `host-load-${origin.slice("incident#".length, "incident#".length + 16)}`, raw: `host-load-rise:${host}\n\n${loadRiseEvidenceText(f)}` });
    }
  }
  for (const key of Object.keys(state.episodes)) {
    if (key.endsWith(":reserve") || key.endsWith(CLEANUP_EPISODE)) continue; // Only a measured recovery closes these episodes.
    const episode = state.episodes[key]!;
    const isJanitor = key.endsWith(":janitor");
    const isIo = key.includes(":io:");
    const isMem = key.includes(":mem:");
    const isSwapLimit = key.includes(":swaplimit:");
    if (live.has(key) && (isJanitor || isIo || isMem || episode.tier !== "record")) continue;
    if (isIo || isMem || isSwapLimit) {
      ports.log(`${HOST_RESOURCE}.${isIo ? "io_recovered" : isMem ? "memory_pinned_recovered" : "swap_limit_recovered"}`, { key });
      delete state.episodes[key];
      continue;
    }
    if (!isJanitor && (episode.handedOff || episode.escalatedAt)) ports.log(`${HOST_RESOURCE}.recovered`, { key });
    delete state.episodes[key];
  }
  judgeFiled(state, all, nowMs, ports);
  // Refresh the cursors after the last async step so overlapping passes emit and save in order.
  const janitorPasses = new Map(Object.entries(readState(ports.stateDir).janitorPasses));
  try {
    if (incoming.some((sample) => sample.janitorTs && newerJanitorPass(sample.janitorTs, janitorPasses.get(sample.host)))) {
      // An append may have survived a stop before the state file was saved.
      recoverJanitorPasses(ports.stateDir, janitorPasses, nowMs);
    }
    for (const sample of incoming) {
      if (!sample.janitorTs || !newerJanitorPass(sample.janitorTs, janitorPasses.get(sample.host))) continue;
      ports.log(JANITOR_PASS_STEP, janitorPassRow(sample));
      janitorPasses.set(sample.host, sample.janitorTs);
    }
  } finally {
    state.janitorPasses = Object.fromEntries(janitorPasses);
    saveState(ports.stateDir, state);
  }
  if (appended.length) ports.log(`${HOST_RESOURCE}.pass`, { hosts: new Set(all.map((s) => s.host)).size, falling: findings.length, escalated: findings.filter((f) => f.tier === "escalate").length });
  return { ran: true, appended: appended.length, findings };
}

/** A week after filing, measure the consumer's growth again: the filed task is judged by that rate. */
function judgeFiled(state: GardenState, all: readonly HostSample[], nowMs: number, ports: HostResourcePorts): void {
  for (const [origin, rec] of Object.entries(state.filed)) {
    if (!rec.url || rec.judgedAt || rec.growthKbPerHourAtFiling === undefined || nowMs - Date.parse(rec.at) < JUDGE_AFTER_MS) continue;
    const [, host, consumer] = origin.split(":");
    const since = Date.parse(rec.at);
    const pts = all.filter((s) => s.host === host && consumersMs(s) >= since && s.consumers[consumer!] !== undefined).map((s) => ({ x: consumersMs(s) / HOUR_MS, y: s.consumers[consumer!]! }));
    const fit = pts.length >= 3 ? theilSen(thin(pts, MAX_POINTS)) : undefined;
    if (!fit) continue;
    const before = rec.growthKbPerHourAtFiling;
    const verdict = fit.slope <= 0 ? "stopped" : fit.slope < before / 2 ? "slowed" : "unchanged";
    rec.judgedAt = fixedClock(nowMs).iso();
    ports.log(`${HOST_RESOURCE}.consumer_judged`, { origin, growth_before_kb_per_hour: Math.round(before), growth_after_kb_per_hour: Math.round(fit.slope), verdict });
  }
}

/** The host-resource gardener on its own timer: never faster than {@link HOST_RESOURCE_MIN_INTERVAL_MS}. */
export function startHostResourceGardener(ports: HostResourcePorts, intervalMs: number): { stop: () => void } {
  const clock = ports.clock ?? systemClock;
  let running = false;
  let lastRunMs = -Infinity;
  function* guardedPass(): Steps<void> {
    try {
      yield* hostResourcePassSteps(ports);
    } catch (error) {
      ports.log(`${HOST_RESOURCE}.failed`, { error: String((error as Error)?.message ?? error), reason: "a pass that throws is logged and the next tick tries again" });
    } finally {
      running = false;
    }
  }
  const tick = (): void => {
    if (running || clock.now() - lastRunMs < HOST_RESOURCE_MIN_INTERVAL_MS) return;
    running = true;
    lastRunMs = clock.now();
    // Sync fixture ports still finish eagerly; async reads/filings hold the same guard to closure.
    void runStepsEager(guardedPass());
  };
  tick();
  const timer = setInterval(tick, Math.max(1_000, Math.min(intervalMs, HOST_RESOURCE_MIN_INTERVAL_MS)));
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

/** Production heartbeat source: one `git fetch` of every `heartbeat-*` head, then each payload off its ref. */
export function gitHeartbeatSource(repoRoot: string): () => Promise<HeartbeatRead[]> {
  const git = (args: string[]) => execFileRouted("git", ["-C", repoRoot, ...args], { encoding: "utf8", timeout: 60_000 });
  return async () => {
    const fetchHeartbeats = () => git(["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/heartbeat-*:refs/remotes/origin/heartbeat-*"]);
    try {
      try { await fetchHeartbeats(); }
      catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? "";
        // Another fetch advanced this exact heartbeat ref during Git's compare-and-swap.
        // Confirm freshness with one new fetch; a repeated race or any other error still refuses.
        if (!/cannot lock ref 'refs\/remotes\/origin\/heartbeat-[^']+': is at [0-9a-f]{40,64} but expected [0-9a-f]{40,64}/i.test(stderr)) throw error;
        await fetchHeartbeats();
      }
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr;
      throw new Error(`fetching heartbeat branches failed: ${(stderr || String(error)).trim().slice(0, 200)}`, { cause: error });
    }
    const refs = (await git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin/heartbeat-*"])).stdout.split("\n").filter(Boolean);
    const out: HeartbeatRead[] = [];
    for (const ref of refs) {
      try {
        const shown = await git(["show", `${ref}:heartbeat.txt`]);
        out.push({ host: ref.slice("refs/remotes/origin/heartbeat-".length), payload: shown.stdout });
      } catch (error) {
        const native = error as { code?: number | string; stderr?: string };
        // A branch without a published payload is absent. Corrupt refs, transport/spawn failures
        // and unreadable objects are NOT an empty heartbeat population: retain their native error.
        if (native.code === 128 && /^fatal: path 'heartbeat\.txt' does not exist in '/m.test(native.stderr ?? "")) {
          // Git can emit the SAME missing-path text for a dangling ref. Prove its tree is valid
          // before accepting an absent payload; cat-file's native refusal reaches the caller.
          await git(["cat-file", "-e", `${ref}^{tree}`]);
          continue;
        }
        throw error;
      }
    }
    return out;
  };
}
