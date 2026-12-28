/**
 * lib/daemon-memory-census.ts — W1-T9647: THE DAEMON NAMES WHAT HOLDS ITS HEAP, AND ITS CENSUS FILES THE TOP HOLDERS.
 * After the slack reclaimer's full collection the daemon held 867 MiB p50 of live heap (2026-10-15, n=282) and
 * W1-T9105's memo_sizes named 7 MiB of it; serve's `serve.memory` holders (W1-T5175/W1-T5355) are the model.
 *
 * LIVE: {@link startDaemonMemoryCensus} writes `daemon.memory` on its own unref'd timer: every V8 heap space, heap and
 * code statistics, /proc/self/status lines, and each holder with its `basis` — "accounted" (kept as it grew), "census"
 * (entries × {@link DAEMON_MEMORY_CALIBRATION}'s measured figure) or "walked" (sliced so no turn spends more than
 * {@link DAEMON_MEMORY_TURN_BUDGET_MS}). `unattributed_live_bytes` is the newest live set less the holders: the reclaimer's
 * collection or a major collection V8 ran on its own ({@link createMajorGcLiveSet}), named in `live_after_gc_basis`.
 * INVARIANT: no heap snapshot or forced collection in the live process. This module opens no inspector session; the live
 * process's one heap inspector session is lib/daemon-heap-profiler.ts's sampling profiler, which the operator allowed on
 * 2026-12-04.
 *
 * OFFLINE: {@link measureHeapHolders} / {@link rankHeapCensus}, driven by scripts/daemon-heap-census.mts in a private
 * --expose-gc process, measure what each holder RETAINS (build, settle, drop, settle) and rank them.
 *
 * THE RULE (census feeds filing): every holder at or above {@link censusFilingThreshold} gets a `proposed_task` and is
 * filed as its own task naming its daemon.memory holder; its saving is that holder's bytes p50 one generation before
 * vs after the fix's `boot_head_sha`; a shrinking `unattributed_live_bytes` is the census's coverage; a calibration
 * that drifts past its own spread is re-run, not trusted.
 *
 * FALSIFIER: test/the-daemon-names-what-holds-its-heap.test.ts.
 */

import { readFileSync } from "node:fs";
import { constants as perfConstants, performance, PerformanceObserver, type PerformanceObserverEntryList } from "node:perf_hooks";
import { GCProfiler, getHeapCodeStatistics, getHeapSpaceStatistics, getHeapStatistics } from "node:v8";
import { systemClock, type Clock } from "./clock.js";
import { contentsOf, distinctItems, keptReadOf, taskItems, type keptLedgerReads, type KeptContents, type KeptRead } from "./kept-reads.js";
import type { LedgerMemoHolderReading } from "./ledger-union.js";
import type { HolderReading } from "./serve-memory.js";
import { installSourceMapCount, sourceMapsParsed, type SourceMapsParsedReading } from "./source-map-count.js";

export const DAEMON_MEMORY_STEP = "daemon.memory";
export const DAEMON_MEMORY_SAMPLE_FAILED_STEP = "daemon.memory_sample_failed";
/** OPERATOR DECISION (proposed 180 s, serve's SERVE_MEMORY_SAMPLE_MS): how often the row is written. */
export const DAEMON_MEMORY_SAMPLE_MS = 180_000;
/** BACKSTOP, OPERATOR DECISION (proposed 6 KiB; daemon.alive rows already run 2-27 KB): the row's serialized size.
 *  Past it the smallest holders are folded into `holders_omitted`, never dropped unseen. */
export const DAEMON_MEMORY_ROW_MAX_BYTES = 6 * 1024;
/** OPERATOR DECISION (proposed 10 ms): the synchronous sizing work one turn may do before the sampler yields. */
export const DAEMON_MEMORY_TURN_BUDGET_MS = 10;
/** BACKSTOP, OPERATOR DECISION (proposed 2 M nodes): nodes one walked holder visits per sample; past it the holder's
 *  bytes are a lower bound and the reading says `truncated`. */
export const DAEMON_MEMORY_WALK_NODE_MAX = 2_000_000;
/** OPERATOR DECISION (proposed 5%): a holder retaining this share of the measured live set is filed... */
export const CENSUS_FILING_SHARE = 0.05;
/** OPERATOR DECISION (proposed 50 MiB): ...or this many bytes, whichever is lower. */
export const CENSUS_FILING_BYTES = 50 * 1024 * 1024;

const MIB = 1024 * 1024;

// ── calibration ──────────────────────────────────────────────────────────────────────────────────────────────────

/** One per-entry figure the offline census measured. `spread` is the census's own relative spread across runs. */
export interface CensusCalibration {
  per_entry_bytes: number;
  entries: number;
  spread?: number;
  census_sha: string;
  census_date: string;
}

/** Written by `scripts/daemon-heap-census.mts --write-calibration`; edit only through it. */
// census-calibration:begin
export const DAEMON_MEMORY_CALIBRATION: Readonly<Record<string, CensusCalibration>> = {
  "source-maps.module": {
    per_entry_bytes: 240549,
    entries: 587,
    census_sha: "27d1f36d8d59",
    census_date: "2026-10-15"
  },
  "plan.task": {
    per_entry_bytes: 9915,
    entries: 4112,
    census_sha: "27d1f36d8d59",
    census_date: "2026-10-15"
  },
  "board.closed-pr": {
    per_entry_bytes: 3201,
    entries: 12000,
    census_sha: "27d1f36d8d59",
    census_date: "2026-10-15"
  },
  "source-maps.mapping-byte": {
    per_entry_bytes: 21.891249970690797,
    entries: 68621793,
    spread: 0.038651996351432016,
    census_sha: "7e6b494e4f8f",
    census_date: "2026-12-28"
  }
};
// census-calibration:end

/** How a holder's bytes were found. */
export type DaemonHolderBasis = "accounted" | "census" | "walked";

/** What a sized holder reports of itself. */
export interface DaemonHolderSize {
  entries: number;
  bytes: number;
  basis: "accounted" | "census";
  calibration?: string;
  parts?: Record<string, number>;
}

/** entries × the census's per-entry figure for `key`, or undefined when the census has not measured it. */
export function censusEstimate(
  key: string,
  entries: number,
  table: Readonly<Record<string, CensusCalibration>> = DAEMON_MEMORY_CALIBRATION,
): DaemonHolderSize | undefined {
  const row = table[key];
  if (!row) return undefined;
  return { entries, bytes: Math.round(entries * row.per_entry_bytes), basis: "census", calibration: `${key}@${row.census_sha.slice(0, 12)}/${row.census_date}` };
}

// ── holders ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * One named thing the daemon keeps in memory. `size` answers cheaply (accounted, or census); a holder that can only be
 * walked gives `walk` (its roots), and a `size` that returns undefined falls back to `walk`.
 */
export interface DaemonMemoryHolder {
  name: string;
  kind: string;
  size?: () => DaemonHolderSize | undefined;
  walk?: () => { entries: number; roots: readonly unknown[] };
}

/** One holder's line on the row. `error` names a holder that could not size itself; it is never dropped. */
export interface DaemonHolderReading extends Pick<HolderReading, "name" | "entries" | "bytes" | "error"> {
  kind: string;
  basis: DaemonHolderBasis;
  sample_us: number;
  calibration?: string;
  parts?: Record<string, number>;
  truncated?: true;
}

/** The daemon's holders, keyed by name (re-adding a name replaces it), plus sources that name several at once. */
export function createDaemonMemoryRegistry(): {
  add(holder: DaemonMemoryHolder): void;
  addSource(name: string, source: () => readonly DaemonMemoryHolder[]): void;
  holders(): DaemonMemoryHolder[];
} {
  const holders = new Map<string, DaemonMemoryHolder>();
  const sources = new Map<string, () => readonly DaemonMemoryHolder[]>();
  return {
    add: (holder) => void holders.set(holder.name, holder),
    addSource: (name, source) => void sources.set(name, source),
    holders: () => {
      const all = [...holders.values()];
      for (const [name, source] of sources) {
        try {
          all.push(...source());
        } catch (error) {
          all.push({ name, kind: "source", size: () => { throw error; } });
        }
      }
      return all;
    },
  };
}

/** A holder that kept its own size as it grew: a {@link import("./ledger-union.js").createSizedMemo} or alike. */
export function accountedHolder(name: string, kind: string, size: () => { entries: number; approx_bytes: number }): DaemonMemoryHolder {
  return { name, kind, size: () => {
    const read = size();
    return { entries: read.entries, bytes: read.approx_bytes, basis: "accounted" };
  } };
}

/** Every ledger memo the isolate built (ledger-union.ts's book), one holder per kind and name. */
export function ledgerMemoBookHolders(read: () => readonly LedgerMemoHolderReading[]): DaemonMemoryHolder[] {
  return read().map((memo) => ({
    name: `${memo.kind}:${memo.name}`,
    kind: memo.kind,
    size: () => ({ entries: memo.entries, bytes: memo.approx_bytes, basis: "accounted", ...(memo.instances > 1 ? { parts: { instances: memo.instances } } : {}) }),
  }));
}

/** W1-T18932: every whole ledger read still in memory, one holder per kind and caller. The name says who asked for the
 *  read, which is a lead to who keeps it, not proof. */
export function keptReadHolders(read: typeof keptLedgerReads): DaemonMemoryHolder[] {
  return read().map(({ name, kind, instances, entries, bytes }) => ({
    name: `${kind}:${name}`,
    kind,
    size: () => ({ entries, bytes, basis: "accounted", ...(instances > 1 ? { parts: { instances } } : {}) }),
  }));
}

/** A holder sized by its entry count and the census's per-entry figure, walked until the census has measured it. */
export function censusHolder(name: string, kind: string, calibrationKey: string, entries: () => number, roots: () => readonly unknown[],
  table: Readonly<Record<string, CensusCalibration>> = DAEMON_MEMORY_CALIBRATION): DaemonMemoryHolder {
  return {
    name, kind,
    size: () => censusEstimate(calibrationKey, entries(), table),
    walk: () => ({ entries: entries(), roots: roots() }),
  };
}

/**
 * THE SOURCE-MAP CACHE. tsx turns source maps on, and every formatted stack (read-plane.ts callerFrame on each sync
 * spawn, worker-heaps.ts spawnSite) parses and KEEPS the map of each module on it, for the life of the isolate.
 * OBSERVED offline by the W1-T9091 builder at a5d569886: all 587 maps add +134.5 MiB of heap. No public API sizes
 * Node's cache, and asking it (module.findSourceMap) would parse the very maps being counted. W1-T9822: the stack
 * formatter counts them instead (source-map-count.ts). Each map contributes its encoded mappings times the measured
 * expansion ratio, or the measured per-module bytes if the map has no usable length. The count is a lower bound
 * (`parts.formatted_frames`), with the module-graph ceiling (`parts.upper_bound`) used when no count is available.
 */
export function sourceMapCacheHolder(enabled: () => boolean = () => process.sourceMapsEnabled,
  table: Readonly<Record<string, CensusCalibration>> = DAEMON_MEMORY_CALIBRATION,
  parsed: () => SourceMapsParsedReading = sourceMapsParsed): DaemonMemoryHolder {
  return {
    name: "source-map-cache",
    kind: "source-maps",
    size: (): DaemonHolderSize => {
      if (!enabled()) return { entries: 0, bytes: 0, basis: "census", parts: { source_maps_enabled: 0 } };
      const reading = parsed();
      const count = reading.parsed;
      const estimate = censusEstimate("source-maps.module", count ?? table["source-maps.module"]?.entries ?? 0, table);
      if (!estimate) return { entries: 0, bytes: 0, basis: "census", parts: { uncalibrated: 1 } };
      if (count === undefined) return { ...estimate, parts: { upper_bound: 1 } };

      const byMapBytes = censusEstimate("source-maps.mapping-byte", reading.sized?.mappingBytes ?? 0, table);
      if (!byMapBytes) return { ...estimate, parts: { formatted_frames: 1 } };
      const sized = reading.sized?.maps ?? 0;
      const fallback = count - sized;
      const fallbackBytes = Math.round(fallback * table["source-maps.module"]!.per_entry_bytes);
      return {
        ...estimate, bytes: byMapBytes.bytes + fallbackBytes,
        calibration: sized > 0 ? byMapBytes.calibration : estimate.calibration,
        parts: { formatted_frames: 1, sized_by_map_bytes: sized, per_module_fallback: fallback },
      };
    },
  };
}

type PlanLike = { tasks?: readonly unknown[] };

/**
 * PLAN COPIES. A parsed plan is 25-60 MB (INFERRED); the daemon holds one at boot, one per reload, one per lane's sync
 * and one in the published tick read, and a PlanBlobCache reload shares task objects with the plan before it. So the
 * holder counts DISTINCT plan objects (the refs it is given now, plus every plan it was shown that is still alive) and
 * sizes DISTINCT task objects among them: a shared task is counted once, a structured clone's tasks are not shared.
 * W1-T18932: with `reads`, a plan any reader in this process loaded and that is still alive counts too. Its tasks are
 * not at hand, but W1-T19033 its entry says which read each came in with, so a task several plans share counts once
 * there too, and so does a relabelled copy of it. A part `read_by:<caller>` is the tasks of the plans that function
 * asked for, shared or not: a lead to who keeps them, not proof.
 */
export function createPlanCopyBook(opts: { refs: () => readonly unknown[]; reads?: () => readonly KeptRead[]; table?: Readonly<Record<string, CensusCalibration>> }): {
  observe(plan: unknown): void;
  holder(): DaemonMemoryHolder;
} {
  let tracked: Array<WeakRef<object>> = [];
  const alive = (): { plans: object[]; pinned: number } => {
    const plans = new Set<object>();
    for (const ref of opts.refs()) if (typeof ref === "object" && ref !== null) plans.add(ref);
    const pinned = plans.size;
    tracked = tracked.filter((ref) => {
      const plan = ref.deref();
      if (plan !== undefined) plans.add(plan);
      return plan !== undefined;
    });
    return { plans: [...plans], pinned };
  };
  const distinctTasks = (plans: readonly object[], read: readonly KeptContents[]): number => {
    const contents = [...read];
    const unread = new Set<unknown>();
    for (const plan of plans) {
      const tasks = taskItems(((plan as PlanLike).tasks ?? []) as readonly object[]);
      const known = contentsOf(tasks);
      contents.push(known);
      if (distinctItems([known]) < tasks.length) for (const task of tasks) if (contentsOf([task]).size === 0) unread.add(task);
    }
    return distinctItems(contents) + unread.size;
  };
  return {
    observe: (plan) => {
      if (typeof plan !== "object" || plan === null) return;
      if (tracked.some((ref) => ref.deref() === plan)) return;
      tracked.push(new WeakRef(plan));
    },
    holder: () => ({
      name: "plan-copies",
      kind: "plan-copies",
      size: () => {
        const { plans, pinned } = alive();
        const known = new Set(plans.map(keptReadOf));
        const callers: Record<string, number> = {};
        const contents: KeptContents[] = [];
        let entries = plans.length;
        let uncounted = 0;
        for (const read of opts.reads?.() ?? []) {
          callers[`read_by:${read.caller}`] = (callers[`read_by:${read.caller}`] ?? 0) + read.entries;
          if (known.has(read)) continue;
          entries++;
          if (read.contents) contents.push(read.contents);
          else uncounted += read.entries;
        }
        const tasks = distinctTasks(plans, contents) + uncounted;
        const estimate = censusEstimate("plan.task", tasks, opts.table);
        return estimate && { ...estimate, entries, parts: { pinned, tracked: entries - pinned, distinct_tasks: tasks, ...callers } };
      },
      walk: () => {
        const { plans } = alive();
        return { entries: plans.length, roots: plans };
      },
    }),
  };
}

/** Where the daemon's holders live; each is optional, and a missing one is simply not on the row. */
export interface DaemonHolderSources {
  planCopies?: { holder(): DaemonMemoryHolder };
  /** Memos that keep their own size (W1-T9105's), by name. */
  sizedMemos?: Readonly<Record<string, () => { entries: number; approx_bytes: number }>>;
  /** Every board snapshot cache built, whose closed-PR and issue rows (with bodies) stay in memory. */
  boardSnapshots?: () => Iterable<{ rows?: () => { closed?: ReadonlyMap<number, unknown>; issues?: ReadonlyMap<number, unknown> } }>;
  /** The published tick read's facts; its plan is counted with the plan copies, never here. */
  tickRead?: () => Record<string, unknown> | undefined;
  /** ledger-union.ts's memo book. */
  ledgerMemos?: () => readonly LedgerMemoHolderReading[];
  /** kept-reads.ts's book of whole ledger reads (W1-T18932). */
  keptReads?: typeof keptLedgerReads;
  /** Whether this isolate source-maps its stacks (the source-map cache holder). Given, the source-map count is
   *  installed (W1-T9822) so the holder can size the maps parsed. */
  sourceMapsEnabled?: () => boolean;
  /** The source-map count's install and read; default the process's own (source-map-count.ts). */
  sourceMapCount?: { install: () => void; read: () => SourceMapsParsedReading };
  table?: Readonly<Record<string, CensusCalibration>>;
}

/** The daemon's holder list, read fresh at every sample. */
export function daemonHolderSource(sources: DaemonHolderSources): () => DaemonMemoryHolder[] {
  const registry = createDaemonMemoryRegistry();
  if (sources.planCopies) registry.add(sources.planCopies.holder());
  for (const [name, size] of Object.entries(sources.sizedMemos ?? {})) registry.add(accountedHolder(`memo:${name}`, "sized-memo", size));
  const boardSnapshots = sources.boardSnapshots;
  if (boardSnapshots) {
    const maps = (channel: "closed" | "issues"): ReadonlyMap<number, unknown>[] =>
      [...boardSnapshots()].map((cache) => cache.rows?.()[channel]).filter((rows): rows is ReadonlyMap<number, unknown> => rows !== undefined);
    const entries = (channel: "closed" | "issues"): number => maps(channel).reduce((sum, rows) => sum + rows.size, 0);
    registry.add(censusHolder("board-snapshot.closed", "board-rows", "board.closed-pr", () => entries("closed"), () => maps("closed"), sources.table));
    registry.add(censusHolder("board-snapshot.issues", "board-rows", "board.issue", () => entries("issues"), () => maps("issues"), sources.table));
  }
  const tickRead = sources.tickRead;
  if (tickRead) {
    registry.add({ name: "tick-read", kind: "tick-read", walk: () => {
      const facts = tickRead();
      if (facts === undefined) return { entries: 0, roots: [] };
      const roots = Object.entries(facts).filter(([field]) => field !== "plan").map(([, value]) => value);
      return { entries: 1, roots };
    } });
  }
  const ledgerMemos = sources.ledgerMemos;
  if (ledgerMemos) registry.addSource("ledger-memos", () => ledgerMemoBookHolders(ledgerMemos));
  const keptReads = sources.keptReads;
  if (keptReads) registry.addSource("kept-reads", () => keptReadHolders(keptReads));
  if (sources.sourceMapsEnabled) {
    const count = sources.sourceMapCount ?? { install: installSourceMapCount, read: sourceMapsParsed };
    count.install();
    registry.add(sourceMapCacheHolder(sources.sourceMapsEnabled, sources.table, count.read));
  }
  return () => registry.holders();
}

// ── the sliced walk ──────────────────────────────────────────────────────────────────────────────────────────────

/** The sampler's on-loop meter: every synchronous slice between two yields, and the longest of them. */
interface SliceMeter {
  monotonicMs: () => number;
  yieldTurn: () => Promise<void>;
  budgetMs: number;
  sliceStart: number;
  onLoopMs: number;
  maxSliceMs: number;
  slices: number;
}

function newMeter(monotonicMs: () => number, yieldTurn: () => Promise<void>, budgetMs: number): SliceMeter {
  return { monotonicMs, yieldTurn, budgetMs, sliceStart: monotonicMs(), onLoopMs: 0, maxSliceMs: 0, slices: 0 };
}

/** On-loop time so far, including the slice still running. */
function spentMs(meter: SliceMeter): number {
  return meter.onLoopMs + (meter.monotonicMs() - meter.sliceStart);
}

async function yieldSlice(meter: SliceMeter): Promise<void> {
  const slice = meter.monotonicMs() - meter.sliceStart;
  meter.onLoopMs += slice;
  meter.maxSliceMs = Math.max(meter.maxSliceMs, slice);
  meter.slices += 1;
  await meter.yieldTurn();
  meter.sliceStart = meter.monotonicMs();
}

/**
 * An approximate retained size, serve's `approxBytes` accounting (string characters, 8 bytes a primitive or slot, a
 * typed array's byteLength, 16 bytes of header per container; shared references once; accessors never invoked), but
 * SLICED: it yields whenever the running slice reaches the meter's budget, so a large holder costs many short turns,
 * never one long one. Past `nodeMax` nodes it stops: the figure is a lower bound and `truncated` says so.
 */
async function walkBytes(roots: readonly unknown[], meter: SliceMeter, nodeMax: number): Promise<{ bytes: number; truncated: boolean }> {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [...roots];
  let bytes = 0;
  let visited = 0;
  while (stack.length > 0) {
    if (visited >= nodeMax) return { bytes, truncated: true };
    if (meter.monotonicMs() - meter.sliceStart >= meter.budgetMs) await yieldSlice(meter);
    const next = stack.pop();
    visited += 1;
    if (typeof next === "string") {
      bytes += next.length;
      continue;
    }
    if (typeof next !== "object" || next === null) {
      bytes += 8;
      continue;
    }
    if (seen.has(next)) continue;
    seen.add(next);
    if (ArrayBuffer.isView(next)) {
      bytes += next.byteLength;
      continue;
    }
    if (next instanceof Map) {
      bytes += 16 + 16 * next.size;
      next.forEach((value, key) => stack.push(key, value));
      continue;
    }
    if (next instanceof Set) {
      bytes += 16 + 16 * next.size;
      next.forEach((value) => stack.push(value));
      continue;
    }
    if (Array.isArray(next)) {
      bytes += 16 + 8 * next.length;
      for (const item of next) stack.push(item);
      continue;
    }
    const names = Object.getOwnPropertyNames(next);
    bytes += 16 + 8 * names.length;
    for (const name of names) {
      const descriptor = Object.getOwnPropertyDescriptor(next, name);
      if (descriptor && "value" in descriptor) stack.push(descriptor.value);
      bytes += name.length;
    }
  }
  return { bytes, truncated: false };
}

// ── the row ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The reclaimer's last measured live set: heap used right after its full collection, and when. */
export interface LiveSetReading {
  bytes: number;
  atMs: number;
  /** Which collection measured it: the slack reclaimer's (the default) or a major one V8 ran on its own. */
  basis?: "slack-reclaim" | "major-gc";
}

/** The live set a `daemon.slack_reclaim` record measured, or undefined for a paced or unavailable one. */
export function liveSetFromReclaim(record: { outcome: string; heap_used_after_bytes?: number }, clock: Clock = systemClock): LiveSetReading | undefined {
  return record.outcome === "reclaimed" && record.heap_used_after_bytes !== undefined ? { bytes: record.heap_used_after_bytes, atMs: clock.now() } : undefined;
}

/** Keeps the newest live set a reclaim measured: `keep` passes each `daemon.slack_reclaim` record through unchanged. */
export function createLiveSetKeeper(clock: Clock = systemClock): { keep<R extends { outcome: string; heap_used_after_bytes?: number }>(record: R): R; read(): LiveSetReading | undefined } {
  let latest: LiveSetReading | undefined;
  return {
    keep: (record) => {
      latest = liveSetFromReclaim(record, clock) ?? latest;
      return record;
    },
    read: () => latest,
  };
}

/** The newest of several live-set readers: a reclaim's forced-by-policy collection or a major collection V8 ran on its
 *  own, whichever measured last. */
export function newestLiveSet(...readers: ReadonlyArray<() => LiveSetReading | undefined>): () => LiveSetReading | undefined {
  function readNewestLiveSet(): LiveSetReading | undefined {
    let newest: LiveSetReading | undefined;
    for (const read of readers) {
      const reading = read();
      // A tie keeps the earlier reader's: a reclaim's reading is never displaced by its own collection's.
      if (reading && (!newest || reading.atMs > newest.atMs)) newest = reading;
    }
    return newest;
  }
  return readNewestLiveSet;
}

/** One major collection as the gc observer saw it: when it ended (epoch ms) and how long it took. */
export interface ObservedMajorGc { endAtMs: number; durationMs: number }
/** One major collection as V8's GC profiler measured it: the heap in use after it, and how long it took. */
export interface MeasuredMajorGc { bytes: number; durationMs: number }

/** The kinds of collection the gc observer reports, as daemon.memory's `gc` field names them. */
export type GcKind = "major" | "minor" | "incremental" | "weak_callbacks";
/** One collection of any kind as the gc observer saw it: its kind, when it ended (epoch ms) and how long it took. */
export interface ObservedGc extends ObservedMajorGc { kind: GcKind }
/** Collections counted per kind, with their summed durations in ms. */
export type GcTally = Record<GcKind, { count: number; ms: number }>;

const GC_KINDS: ReadonlyMap<number, GcKind> = new Map([
  [perfConstants.NODE_PERFORMANCE_GC_MAJOR, "major"], [perfConstants.NODE_PERFORMANCE_GC_MINOR, "minor"],
  [perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL, "incremental"], [perfConstants.NODE_PERFORMANCE_GC_WEAKCB, "weak_callbacks"],
]);

/** An empty tally. */
export function emptyGcTally(): GcTally {
  return { major: { count: 0, ms: 0 }, minor: { count: 0, ms: 0 }, incremental: { count: 0, ms: 0 }, weak_callbacks: { count: 0, ms: 0 } };
}

/** Two tallies summed, kind by kind. */
export function addGcTally(a: GcTally, b: GcTally): GcTally {
  const sum = emptyGcTally();
  for (const kind of Object.keys(sum) as GcKind[]) sum[kind] = { count: a[kind].count + b[kind].count, ms: a[kind].ms + b[kind].ms };
  return sum;
}

/** Calls `onMajors` once per batch of observed collections that held major (mark-compact) ones, each with its end time
 *  in epoch milliseconds and its duration, oldest first: V8 can deliver several in one batch. `onEach`, given, gets every
 *  collection of the same batch whose kind is one of {@link GcKind}, from the same observer. */
export function observeMajorGc(onMajors: (majors: ObservedMajorGc[]) => void, onEach?: (collections: ObservedGc[]) => void): () => void {
  const onGcEntries = (list: PerformanceObserverEntryList) => {
    // On the wall clock every other reading uses (Date.now), anchored now: performance.timeOrigin drifts from it. Floored
    // to that clock's whole milliseconds, so a collection that ended before a reading was stamped never reads as newer.
    const wallNow = systemClock.now();
    const perfNow = performance.now();
    const collections: ObservedGc[] = [];
    for (const entry of list.getEntries()) {
      const kind = GC_KINDS.get((entry as PerformanceEntry & { detail?: { kind?: number } }).detail?.kind ?? -1);
      if (kind) collections.push({ kind, endAtMs: Math.floor(wallNow - (perfNow - (entry.startTime + entry.duration))), durationMs: entry.duration });
    }
    if (onEach && collections.length > 0) onEach(collections);
    const majors = collections.filter((c) => c.kind === "major").map(({ endAtMs, durationMs }) => ({ endAtMs, durationMs }));
    if (majors.length > 0) onMajors(majors);
  };
  const observer = new PerformanceObserver(onGcEntries);
  observer.observe({ entryTypes: ["gc"] });
  const disconnectGcObserver = () => observer.disconnect();
  return disconnectGcObserver;
}

/** Each mark-compact collection since the last call, oldest first, from V8's own per-collection statistics
 *  (v8.GCProfiler, restarted at each call): the exact heap in use after it, and its cost as a duration. */
export function majorGcAfterSizes(): { take(): MeasuredMajorGc[]; stop(): void } {
  let profiler = new GCProfiler();
  profiler.start();
  return {
    take: () => {
      const statistics = profiler.stop()?.statistics ?? [];
      profiler = new GCProfiler();
      profiler.start();
      const isMarkSweepCompact = (s: (typeof statistics)[number]) => s.gcType === "MarkSweepCompact";
      const toMeasuredMajorGc = (s: (typeof statistics)[number]) => ({ bytes: s.afterGC.heapStatistics.usedHeapSize, durationMs: s.cost / 1000 });
      return statistics.filter(isMarkSweepCompact).map(toMeasuredMajorGc);
    },
    stop: () => void profiler.stop(),
  };
}

/** How far the two timings of one collection may differ and still be one collection. Under eight parallel processes
 *  on 2026-12-04 they differed by up to 14% (24 ms of 110 ms), and by under 0.3 ms unloaded; a pair further apart than
 *  this share, or than 1 ms for a short collection, is two different collections. */
const SAME_COLLECTION_SHARE = 0.5;

/** The live set after each major collection V8 runs: the heap in use right after it, stamped with the time it ended.
 *  It forces no collection, so the census sees the live set move within one process instead of keeping a reclaim's
 *  one reading as it ages (the 2026-12-03 core boots measured live once, then aged).
 *
 *  The observer and the profiler report the same collections, in the same order, on their own schedules. The profiler
 *  is read at each observer batch, after every collection in that batch ended, so it has measured at least as many as
 *  have been observed: the k-th observed collection is the k-th measured one. An observed collection with no measured
 *  one predates the profiler, and is dropped; a measured one not yet observed waits for its end time. A pair whose two
 *  timings disagree past {@link SAME_COLLECTION_SHARE} is not one collection: both queues restart, and the rule above
 *  realigns them at the next batch. A row's bytes and age therefore always describe one collection. A reclaim's own
 *  forced collection ended before the reclaim read its live set, so {@link newestLiveSet} keeps the reclaim's reading. */
export function createMajorGcLiveSet(opts: {
  observe?: (onMajors: (majors: ObservedMajorGc[]) => void, onEach: (collections: ObservedGc[]) => void) => () => void;
  afterSizes?: () => { take(): MeasuredMajorGc[]; stop(): void };
} = {}): {
  read(): LiveSetReading | undefined;
  /** Every collection the observer reported since the last take, per kind; the tally restarts at each take. */
  takeGc(): GcTally;
  stop(): void;
} {
  const sizes = (opts.afterSizes ?? majorGcAfterSizes)();
  let ended: ObservedMajorGc[] = [];
  let measured: MeasuredMajorGc[] = [];
  let latest: LiveSetReading | undefined;
  let tally = emptyGcTally();
  const onEach = (collections: ObservedGc[]): void => {
    for (const { kind, durationMs } of collections) {
      tally[kind].count += 1;
      tally[kind].ms += durationMs;
    }
  };
  function onMajorGcBatch(majors: ObservedMajorGc[]): void {
    ended.push(...majors);
    measured.push(...sizes.take());
    if (ended.length > measured.length) ended = ended.slice(ended.length - measured.length);
    const pairs = ended.length;
    for (let i = 0; i < pairs; i++) {
      const end = ended[i]!;
      const size = measured[i]!;
      if (Math.abs(size.durationMs - end.durationMs) > Math.max(1, SAME_COLLECTION_SHARE * Math.max(size.durationMs, end.durationMs))) {
        ended = [];
        measured = [];
        return;
      }
      latest = { bytes: size.bytes, atMs: end.endAtMs, basis: "major-gc" };
    }
    ended = [];
    measured = measured.slice(pairs);
  }
  const stopObserving = (opts.observe ?? observeMajorGc)(onMajorGcBatch, onEach);
  const takeGc = (): GcTally => {
    const taken = tally;
    tally = emptyGcTally();
    return taken;
  };
  return { read: () => latest, takeGc, stop: () => { stopObserving(); sizes.stop(); } };
}

/** A plan sync whose every resolved plan is shown to the plan-copy book (each lane's `synced.plan`). */
export function observedPlanSync<A extends unknown[], S extends { plan: unknown }>(sync: (...args: A) => Promise<S>, observe: (plan: unknown) => void): (...args: A) => Promise<S> {
  return (...args) => sync(...args).then((synced) => {
    observe(synced.plan);
    return synced;
  });
}

/** Every seam the sample reads; each defaults to the real process. */
export interface DaemonMemorySampleIo {
  heapStatistics?: () => ReturnType<typeof getHeapStatistics>;
  heapSpaces?: () => ReturnType<typeof getHeapSpaceStatistics>;
  heapCode?: () => ReturnType<typeof getHeapCodeStatistics>;
  memoryUsage?: () => NodeJS.MemoryUsage;
  /** /proc/self/status's text. */
  procStatus?: () => string;
  cgroupMemoryEvents?: () => string;
  sourceMapsEnabled?: () => boolean;
  /** W1-T9822: the distinct source maps the stack formatter has parsed (source-map-count.ts). */
  sourceMapsParsed?: () => SourceMapsParsedReading;
  uptimeSeconds?: () => number;
  /** Monotonic milliseconds, for slices and costs. */
  monotonicMs?: () => number;
  yieldTurn?: () => Promise<void>;
  clock?: Clock;
  turnBudgetMs?: number;
  walkNodeMax?: number;
  rowMaxBytes?: number;
}

/** What the row says about its own generation and timing. */
export interface DaemonMemorySampleContext {
  liveSet?: () => LiveSetReading | undefined;
  bootHeadSha?: string;
  /** How late the timer fired this sample, ms. */
  lateMs?: number;
  /** The collections this row covers; absent, the row has no `gc` field. */
  gcWindow?: DaemonMemoryGcWindow;
}

/** The collections one row covers ({@link startDaemonMemoryCensus}'s tally): `atStart`, every collection since the
 *  window began (the previous row, or the census's start) up to this sample's start; `atEnd`, called once as the row is
 *  written with its wall time, returns the ones that ended while the sample ran. */
export interface DaemonMemoryGcWindow {
  startedAtMs: number;
  atStart: GcTally;
  atEnd(endAtMs: number): GcTally;
}

const tenthMs = (ms: number): number => Math.round(ms * 10) / 10;

/** The row's `gc` field: each kind's count and summed ms over the window since the previous row, and the major
 *  collections that ended while this row's own sample ran. The ms are main-thread pause as each gc entry reports it;
 *  concurrent marking on V8's helper threads is not in them. */
function gcFields(windowMs: number, window: GcTally, sample: GcTally): Record<string, number> {
  const fields: Record<string, number> = { window_ms: Math.round(windowMs) };
  for (const kind of Object.keys(window) as GcKind[]) {
    fields[`${kind}_count`] = window[kind].count;
    fields[`${kind}_ms`] = tenthMs(window[kind].ms);
  }
  fields.sample_major_count = sample.major.count;
  fields.sample_major_ms = tenthMs(sample.major.ms);
  return fields;
}

const PROC_FIELDS: ReadonlyArray<[string, string]> = [
  ["VmRSS", "vm_rss_bytes"], ["VmSwap", "vm_swap_bytes"], ["VmHWM", "vm_hwm_bytes"], ["RssAnon", "rss_anon_bytes"], ["RssFile", "rss_file_bytes"],
];

/** The process lines of /proc/self/status in bytes. An unreadable file or a missing line is NAMED in `mem_proc`,
 *  never written as zero. */
export function readProcMemory(procStatus: () => string): Record<string, number | string> {
  let text: string;
  try {
    text = procStatus();
  } catch (error) {
    return { mem_proc: `unreadable:${(error as NodeJS.ErrnoException).code ?? (error as Error).name}` };
  }
  const fields: Record<string, number | string> = {};
  const missing: string[] = [];
  for (const [line, field] of PROC_FIELDS) {
    const kb = new RegExp(`^${line}:\\s+(\\d+)\\s+kB`, "m").exec(text)?.[1];
    if (kb === undefined) missing.push(line);
    else fields[field] = Number(kb) * 1024;
  }
  if (missing.length > 0) fields.mem_proc = `missing:${missing.join(",")}`;
  return fields;
}

/** Container counters, never inferred as zero when the file or either counter is unavailable. */
export function readCgroupMemoryEvents(read: () => string): Record<string, number | string> {
  let text: string;
  try {
    text = read();
  } catch (error) {
    return { error: `unreadable:${(error as NodeJS.ErrnoException).code ?? (error as Error).name}` };
  }
  const counters: Record<string, number> = {};
  for (const name of ["oom", "oom_kill"]) {
    const raw = new RegExp(`^${name}[ \\t]+([0-9]+)[ \\t]*$`, "m").exec(text)?.[1];
    if (raw !== undefined && Number.isSafeInteger(Number(raw))) counters[name] = Number(raw);
  }
  return counters;
}

const defaultYieldTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const defaultProcStatus = (): string => readFileSync("/proc/self/status", "utf8");
const defaultCgroupMemoryEvents = (): string => readFileSync("/sys/fs/cgroup/memory.events", "utf8");

/** Size one holder, never throwing: a holder that throws is named with its error. */
async function readHolder(holder: DaemonMemoryHolder, meter: SliceMeter, nodeMax: number): Promise<DaemonHolderReading> {
  const started = spentMs(meter);
  const named = { name: holder.name, kind: holder.kind };
  const cost = (): number => Math.round((spentMs(meter) - started) * 1000);
  try {
    const sized = holder.size?.();
    if (sized !== undefined) {
      return { ...named, entries: sized.entries, bytes: sized.bytes, basis: sized.basis,
        ...(sized.calibration ? { calibration: sized.calibration } : {}), ...(sized.parts ? { parts: sized.parts } : {}), sample_us: cost() };
    }
    if (!holder.walk) return { ...named, entries: 0, bytes: 0, basis: "accounted", error: "no size and no walk", sample_us: cost() };
    const { entries, roots } = holder.walk();
    const walked = await walkBytes(roots, meter, nodeMax);
    return { ...named, entries, bytes: walked.bytes, basis: "walked", ...(walked.truncated ? { truncated: true as const } : {}), sample_us: cost() };
  } catch (error) {
    return { ...named, entries: 0, bytes: 0, basis: holder.size ? "accounted" : "walked", error: String((error as Error)?.message ?? error).slice(0, 200), sample_us: cost() };
  }
}

/** Keep the largest holders that fit the row's byte cap; the rest are summed in `holders_omitted`. */
export function capHolders(row: Record<string, unknown>, readings: readonly DaemonHolderReading[], maxBytes: number): Record<string, unknown> {
  const sorted = [...readings].sort((a, b) => b.bytes - a.bytes);
  const omittedFrame = JSON.stringify({ holders_omitted: { count: sorted.length, bytes: sorted.reduce((sum, r) => sum + r.bytes, 0) } }).length;
  let used = JSON.stringify({ ...row, holders: [] }).length + omittedFrame;
  const kept: DaemonHolderReading[] = [];
  let omittedCount = 0;
  let omittedBytes = 0;
  for (const reading of sorted) {
    const cost = JSON.stringify(reading).length + 1;
    if (used + cost <= maxBytes) {
      kept.push(reading);
      used += cost;
    } else {
      omittedCount += 1;
      omittedBytes += reading.bytes;
    }
  }
  return { ...row, holders: kept, ...(omittedCount > 0 ? { holders_omitted: { count: omittedCount, bytes: omittedBytes } } : {}) };
}

/** W1-T9822: the row's source maps. `source_maps_enabled` stays for its readers (the W1-T9647 census test and
 *  scripts/daemon-heap-census.mts); `source_maps.parsed` is the formatter's count, absent when `parsed_basis` names
 *  why there is none (not-installed, detached, failed). */
function sourceMapFields(enabled: boolean, reading: SourceMapsParsedReading): Record<string, unknown> {
  const parsed = reading.parsed === undefined ? {} : { parsed: reading.parsed };
  return { source_maps_enabled: enabled, source_maps: { enabled, ...parsed, parsed_basis: reading.basis } };
}

/**
 * One `daemon.memory` row: process, heap spaces, heap and code statistics, source maps, and every holder, sized with
 * a yield between holders and inside any walk. Never a heap snapshot, a forced collection or an inspector session.
 */
export async function sampleDaemonMemoryCensus(
  holders: readonly DaemonMemoryHolder[],
  context: DaemonMemorySampleContext = {},
  io: DaemonMemorySampleIo = {},
): Promise<Record<string, unknown>> {
  const monotonicMs = io.monotonicMs ?? (() => performance.now());
  const meter = newMeter(monotonicMs, io.yieldTurn ?? defaultYieldTurn, io.turnBudgetMs ?? DAEMON_MEMORY_TURN_BUDGET_MS);
  const wallStart = monotonicMs();
  const clock = io.clock ?? systemClock;
  const usage = (io.memoryUsage ?? process.memoryUsage)();
  const heap = (io.heapStatistics ?? getHeapStatistics)();
  const code = (io.heapCode ?? getHeapCodeStatistics)();
  const heapSpaces: Record<string, { used: number; size: number; physical: number }> = {};
  for (const space of (io.heapSpaces ?? getHeapSpaceStatistics)()) {
    heapSpaces[space.space_name] = { used: space.space_used_size, size: space.space_size, physical: space.physical_space_size };
  }
  const head: Record<string, unknown> = {
    rss_bytes: usage.rss,
    external_bytes: usage.external,
    array_buffers_bytes: usage.arrayBuffers,
    ...readProcMemory(io.procStatus ?? defaultProcStatus),
    cgroup_memory_events: readCgroupMemoryEvents(io.cgroupMemoryEvents ?? defaultCgroupMemoryEvents),
    heap: {
      used_bytes: heap.used_heap_size,
      total_bytes: heap.total_heap_size,
      physical_bytes: heap.total_physical_size,
      limit_bytes: heap.heap_size_limit,
      external_memory_bytes: heap.external_memory,
      malloced_bytes: heap.malloced_memory,
      native_contexts: heap.number_of_native_contexts,
      detached_contexts: heap.number_of_detached_contexts,
      global_handles_used_bytes: heap.used_global_handles_size,
    },
    code: {
      bytecode_and_metadata_bytes: code.bytecode_and_metadata_size,
      code_and_metadata_bytes: code.code_and_metadata_size,
      external_script_source_bytes: code.external_script_source_size,
    },
    heap_spaces: heapSpaces,
    ...sourceMapFields((io.sourceMapsEnabled ?? (() => process.sourceMapsEnabled))(), io.sourceMapsParsed ? io.sourceMapsParsed() : sourceMapsParsed()),
    ...(context.bootHeadSha ? { boot_head_sha: context.bootHeadSha.slice(0, 12) } : {}),
    uptime_s: Math.round((io.uptimeSeconds ?? process.uptime)()),
  };
  const readings: DaemonHolderReading[] = [];
  for (const holder of holders) {
    await yieldSlice(meter);
    readings.push(await readHolder(holder, meter, io.walkNodeMax ?? DAEMON_MEMORY_WALK_NODE_MAX));
  }
  const attributed = readings.reduce((sum, reading) => sum + reading.bytes, 0);
  const gcWindow = context.gcWindow;
  let gc: Record<string, number> | undefined;
  if (gcWindow) {
    const endAtMs = clock.now();
    const sample = gcWindow.atEnd(endAtMs);
    gc = gcFields(endAtMs - gcWindow.startedAtMs, addGcTally(gcWindow.atStart, sample), sample);
  }
  const live = context.liveSet?.();
  const liveFields = live === undefined
    ? { unattributed_reason: "no slack_reclaim live set measured in this process yet" }
    : { live_after_gc_bytes: live.bytes, live_after_gc_age_ms: Math.max(0, clock.now() - live.atMs), live_after_gc_basis: live.basis ?? "slack-reclaim",
        unattributed_live_bytes: live.bytes - attributed };
  meter.onLoopMs += monotonicMs() - meter.sliceStart;
  meter.maxSliceMs = Math.max(meter.maxSliceMs, monotonicMs() - meter.sliceStart);
  meter.sliceStart = monotonicMs();
  const tail = {
    attributed_bytes: attributed,
    ...liveFields,
    sample_us: Math.round(meter.onLoopMs * 1000),
    max_slice_us: Math.round(meter.maxSliceMs * 1000),
    turns: meter.slices + 1,
    wall_ms: Math.round(monotonicMs() - wallStart),
    ...(context.lateMs !== undefined ? { late_ms: Math.round(context.lateMs) } : {}),
  };
  return capHolders({ ...head, ...(gc ? { gc } : {}), ...tail }, readings, io.rowMaxBytes ?? DAEMON_MEMORY_ROW_MAX_BYTES);
}

/** What {@link startDaemonMemoryCensus} needs. */
export interface DaemonMemoryCensusOptions extends DaemonMemorySampleContext {
  holders: () => readonly DaemonMemoryHolder[];
  log: (step: string, extra: Record<string, unknown>) => void;
  intervalMs?: number;
  io?: DaemonMemorySampleIo;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => unknown };
  clearTimer?: (timer: { unref?: () => unknown }) => void;
  /** The major-collection live set beside `liveSet` ({@link createMajorGcLiveSet}); the census starts and stops it. */
  majorGcLiveSet?: () => { read(): LiveSetReading | undefined; takeGc?(): GcTally; stop(): void };
}

/**
 * The daemon's own sampler: one `daemon.memory` row every {@link DAEMON_MEMORY_SAMPLE_MS} on its own unref'd timer,
 * the next scheduled only after this one is written, so two samples never overlap. A failed sample writes
 * `daemon.memory_sample_failed` and the next tick runs again. Each row's `gc` field counts the collections the live set's
 * observer reported since the previous row was written (the first row's, since the census started); a failed sample
 * keeps them for the next row. Returns the stop.
 */
export function startDaemonMemoryCensus(opts: DaemonMemoryCensusOptions): () => void {
  const intervalMs = opts.intervalMs ?? DAEMON_MEMORY_SAMPLE_MS;
  const monotonicMs = opts.io?.monotonicMs ?? (() => performance.now());
  const defaultSetTimer = (fn: () => void, ms: number) => setTimeout(fn, ms);
  const defaultClearTimer = (timer: { unref?: () => unknown }) => clearTimeout(timer as ReturnType<typeof setTimeout>);
  const setTimer = opts.setTimer ?? defaultSetTimer;
  const clearTimer = opts.clearTimer ?? defaultClearTimer;
  let stopped = false;
  let timer: { unref?: () => unknown } | undefined;
  const majorGc = (opts.majorGcLiveSet ?? createMajorGcLiveSet)();
  const liveSet = newestLiveSet(...(opts.liveSet ? [opts.liveSet] : []), majorGc.read);
  const clock = opts.io?.clock ?? systemClock;
  let gcSince = clock.now();
  let gcPending = emptyGcTally();
  const schedule = (): void => {
    if (stopped) return;
    const due = monotonicMs() + intervalMs;
    const censusTick = () => void tick(due);
    timer = setTimer(censusTick, intervalMs);
    timer.unref?.();
  };
  const tick = async (due: number): Promise<void> => {
    let gcWindow: DaemonMemoryGcWindow | undefined;
    let rowEndAtMs: number | undefined;
    const takeGc = majorGc.takeGc;
    if (takeGc) {
      gcPending = addGcTally(gcPending, takeGc());
      gcWindow = { startedAtMs: gcSince, atStart: gcPending, atEnd: (endAtMs) => {
        const sample = takeGc();
        gcPending = addGcTally(gcPending, sample);
        rowEndAtMs = endAtMs;
        return sample;
      } };
    }
    try {
      const row = await sampleDaemonMemoryCensus(opts.holders(), { ...opts, liveSet, lateMs: Math.max(0, monotonicMs() - due), gcWindow }, opts.io);
      if (!stopped) {
        opts.log(DAEMON_MEMORY_STEP, row);
        // Only a written row starts the next window: a failed sample's collections stay pending for the next row.
        if (rowEndAtMs !== undefined) {
          gcSince = rowEndAtMs;
          gcPending = emptyGcTally();
        }
      }
    } catch (error) {
      opts.log(DAEMON_MEMORY_SAMPLE_FAILED_STEP, { reason: String((error as Error)?.message ?? error).slice(0, 200) });
    }
    schedule();
  };
  schedule();
  const stopCensus = (): void => {
    stopped = true;
    majorGc.stop();
    if (timer) clearTimer(timer);
  };
  return stopCensus;
}

// ── the offline census ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * One holder the offline census builds at production scale. `build` returns the holder's value and entry count;
 * `drop` releases anything the build left reachable outside the returned value (a module cache), so dropping the
 * value really frees it. `holder` is the `daemon.memory` holder name a fix's acceptance reads.
 */
export interface CensusHolderSpec {
  name: string;
  holder: string;
  calibrationKey?: string;
  files: readonly string[];
  build?: () => Promise<{ value: unknown; entries: number }> | { value: unknown; entries: number };
  drop?: () => void;
  /** A holder that cannot be dropped in-process (a module graph, Node's source-map cache) is measured in a process of
   *  its own: it reports its entries, what it retains and what it grew, and `build`/`drop` are not used. */
  measure?: () => Promise<{ entries: number; retained_bytes: number; grown_bytes: number }>;
}

/** The census process's collector (`globalThis.gc` under --expose-gc) and heap reader, injected. */
export interface CensusMeasureIo {
  collect: () => void | Promise<void>;
  heapUsed: () => number;
  log?: (line: string) => void;
}

export interface CensusMeasurement {
  name: string;
  holder: string;
  calibrationKey?: string;
  files: readonly string[];
  entries: number;
  /** Heap with the holder built, less heap once it is dropped: what the holder alone keeps alive. */
  retained_bytes: number;
  /** Heap with the holder built, less heap before it was built. */
  grown_bytes: number;
  error?: string;
}

/** A macrotask first: V8 keeps every object a WeakRef was made for alive until the current job ends (a ledger memo
 *  enters ledger-union.ts's weak book as it is built), so a collection inside the same job could not free it. */
async function settle(io: CensusMeasureIo): Promise<number> {
  for (let round = 0; round < 2; round++) {
    await new Promise((resolve) => setImmediate(resolve));
    await io.collect();
  }
  return io.heapUsed();
}

/** Build one holder and read the heap while it is held. Its own call frame: once it returns, nothing of the built
 *  value outlives it (a long-lived async frame can keep a stale reference in a register across awaits). */
async function holdOne(build: NonNullable<CensusHolderSpec["build"]>, io: CensusMeasureIo): Promise<{ entries: number; withHolder: number; before: number }> {
  const before = await settle(io);
  const built = await build();
  const withHolder = await settle(io);
  // `built` is read AFTER the settled reading, so it is live (and held) across that await.
  return { entries: built.entries, withHolder, before };
}

/**
 * Build each holder, read the settled heap, DROP it, read the settled heap again: the difference is what the holder
 * retains. Holders are measured one at a time, each dropped before the next is built.
 */
export async function measureHeapHolders(specs: readonly CensusHolderSpec[], io: CensusMeasureIo): Promise<CensusMeasurement[]> {
  const measured: CensusMeasurement[] = [];
  for (const spec of specs) {
    const base = { name: spec.name, holder: spec.holder, files: spec.files, ...(spec.calibrationKey ? { calibrationKey: spec.calibrationKey } : {}) };
    try {
      if (spec.measure) {
        measured.push({ ...base, ...await spec.measure() });
        continue;
      }
      if (!spec.build) throw new Error("a census holder needs build or measure");
      const held = await holdOne(spec.build, io);
      spec.drop?.();
      const after = await settle(io);
      const { entries, withHolder, before } = held;
      measured.push({ ...base, entries, retained_bytes: Math.max(0, withHolder - after), grown_bytes: withHolder - before });
      io.log?.(`${spec.name}: entries=${entries} retained=${Math.round((withHolder - after) / MIB)} MiB`);
    } catch (error) {
      spec.drop?.();
      const reason = String((error as Error)?.message ?? error).slice(0, 300);
      io.log?.(`${spec.name}: error ${reason}`);
      measured.push({ ...base, entries: 0, retained_bytes: 0, grown_bytes: 0, error: reason });
    }
  }
  return measured;
}

/** The lower of {@link CENSUS_FILING_SHARE} of the live set and {@link CENSUS_FILING_BYTES}. */
export function censusFilingThreshold(liveSetBytes: number, share: number = CENSUS_FILING_SHARE, bytes: number = CENSUS_FILING_BYTES): number {
  return Math.min(share * liveSetBytes, bytes);
}

/** A task stub for a holder at or above the filing threshold; the coordinator files it. */
export interface ProposedHolderTask {
  subject: string;
  evidence: string[];
  files: readonly string[];
  holder: string;
  acceptance: string;
}

export interface DaemonMemoryGrowthRow {
  step: string;
  ts?: string;
  boot_head_sha?: string;
  live_after_gc_bytes?: number;
  holders?: readonly { name: string; bytes: number; error?: string; truncated?: boolean }[];
}

type GenerationStatus = "baseline" | "measured" | "unmeasured";
export interface GenerationMetric {
  holder: string;
  samples: number;
  status: GenerationStatus;
  median_bytes?: number;
  upper_quartile_bytes?: number;
  spread_bytes?: number;
}

export interface DaemonMemoryGrowth {
  generations: { boot_head_sha: string; samples: number; status: GenerationStatus; metrics: GenerationMetric[] }[];
  rise?: {
    holder: string; before_sha: string; after_sha: string; before_bytes: number; after_bytes: number;
    upper_quartile_bytes: number; spread_bytes: number;
  };
  proposed_task?: ProposedHolderTask;
}

export function quantile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * fraction;
  const low = Math.floor(at);
  return sorted[low]! + (sorted[Math.ceil(at)]! - sorted[low]!) * (at - low);
}

/** Compare equally weighted generation medians, using timestamps for boot order (input order without them).
 * Sparse generations and incomplete holder readings remain unmeasured and never widen the measured baseline. */
export function compareDaemonMemoryGenerations(rows: readonly DaemonMemoryGrowthRow[]): DaemonMemoryGrowth {
  const ordered = rows.filter((row) => row.step === DAEMON_MEMORY_STEP && row.boot_head_sha);
  if (ordered.every((row) => row.ts && Number.isFinite(Date.parse(row.ts)))) {
    ordered.sort((a, b) => Date.parse(a.ts!) - Date.parse(b.ts!));
  }
  const grouped = new Map<string, DaemonMemoryGrowthRow[]>();
  for (const row of ordered) {
    const group = grouped.get(row.boot_head_sha!) ?? [];
    group.push(row);
    grouped.set(row.boot_head_sha!, group);
  }
  const names = [...new Set(ordered.flatMap((row) => row.holders?.map((h) => h.name) ?? []))].sort();
  const result: DaemonMemoryGrowth = { generations: [] };
  const finite = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n >= 0;
  for (const [sha, group] of grouped) {
    const previous = result.generations;
    const sparse = previous.length > 0 && group.length < quantile(previous.map((g) => g.samples), 0.5);
    const metrics = [...names, "unattributed_live_bytes"].map((holder): GenerationMetric => {
      const values: number[] = [];
      for (const row of group) {
        const reading = row.holders?.find((h) => h.name === holder);
        const value = holder === "unattributed_live_bytes" ? row.live_after_gc_bytes
          : reading && reading.error === undefined && !reading.truncated ? reading.bytes : undefined;
        if (finite(value)) values.push(value);
      }
      const earlier = previous.map((g) => ({ sha: g.boot_head_sha, metric: g.metrics.find((m) => m.holder === holder)! }));
      const counts = earlier.map((g) => g.metric.samples).filter((n) => n > 0);
      const metric: GenerationMetric = { holder, samples: values.length, status: "unmeasured" };
      if (sparse || values.length === 0 || (counts.length > 0 && values.length < quantile(counts, 0.5))) return metric;
      metric.median_bytes = quantile(values, 0.5);
      const measured = earlier.filter((g) => g.metric.status !== "unmeasured");
      metric.status = measured.length === 0 ? "baseline" : "measured";
      if (measured.length === 0) return metric;
      const medians = measured.map((g) => g.metric.median_bytes!);
      const upper = quantile(medians, 0.75);
      const spread = upper - quantile(medians, 0.25);
      metric.upper_quartile_bytes = upper;
      metric.spread_bytes = spread;
      if (!result.rise && metric.median_bytes > upper + spread) {
        const before = measured.at(-1)!;
        result.rise = { holder, before_sha: before.sha, after_sha: sha, before_bytes: before.metric.median_bytes!,
          after_bytes: metric.median_bytes, upper_quartile_bytes: upper, spread_bytes: spread };
      }
      return metric;
    });
    const status = metrics.every((m) => m.status === "unmeasured") ? "unmeasured"
      : previous.length === 0 ? "baseline" : "measured";
    result.generations.push({ boot_head_sha: sha, samples: group.length, status, metrics });
  }
  return result;
}

export interface RankedHolder extends CensusMeasurement {
  rank: number;
  share: number;
  per_entry_bytes: number;
  proposed_task?: ProposedHolderTask;
}

/** A live-series proposal can be filed even when the offline census has no measurement for its holder. */
export interface GrowthProposalHolder extends Partial<RankedHolder> {
  name: string;
  holder: string;
  files: readonly string[];
  share: number;
  source: "daemon.memory";
  proposed_task: ProposedHolderTask;
}

export interface HeapCensusRanking {
  census_sha: string;
  census_date: string;
  live_set_bytes: number;
  threshold_bytes: number;
  measured_bytes: number;
  holders: (RankedHolder | GrowthProposalHolder)[];
  growth?: DaemonMemoryGrowth;
}

/** Rank the measurements by retained bytes and propose a task for each holder at or above the filing threshold. */
export function rankHeapCensus(measurements: readonly CensusMeasurement[], opts: {
  liveSetBytes: number; censusSha: string; censusDate: string; share?: number; filingBytes?: number; corpus?: string;
  memoryRows?: readonly DaemonMemoryGrowthRow[];
}): HeapCensusRanking {
  const threshold = censusFilingThreshold(opts.liveSetBytes, opts.share, opts.filingBytes);
  const sorted = [...measurements].sort((a, b) => b.retained_bytes - a.retained_bytes);
  const holders: HeapCensusRanking["holders"] = sorted.map((measurement, index): RankedHolder => {
    const share = opts.liveSetBytes > 0 ? measurement.retained_bytes / opts.liveSetBytes : 0;
    const perEntry = measurement.entries > 0 ? Math.round(measurement.retained_bytes / measurement.entries) : 0;
    const ranked: RankedHolder = { ...measurement, rank: index + 1, share, per_entry_bytes: perEntry };
    if (measurement.error === undefined && measurement.retained_bytes >= threshold && measurement.retained_bytes > 0) {
      ranked.proposed_task = {
        subject: `the daemon's ${measurement.holder} holder retains ${Math.round(measurement.retained_bytes / MIB)} MiB ` +
          `(${(share * 100).toFixed(1)}% of its measured live set); shrink it and show the saving on daemon.memory`,
        evidence: [
          `OBSERVED offline census ${opts.censusSha.slice(0, 12)} ${opts.censusDate}${opts.corpus ? ` (${opts.corpus})` : ""}: ${measurement.name} ` +
            `retains ${measurement.retained_bytes} bytes over ${measurement.entries} entries (${perEntry} bytes/entry), rank ${index + 1}`,
          `filing threshold ${Math.round(threshold)} bytes = min(${opts.share ?? CENSUS_FILING_SHARE} x live set ${opts.liveSetBytes}, ${opts.filingBytes ?? CENSUS_FILING_BYTES})`,
        ],
        files: measurement.files,
        holder: measurement.holder,
        acceptance: `daemon.memory holder "${measurement.holder}" bytes p50 over one generation after the fix's boot_head_sha ` +
          `falls below the generation before it`,
      };
    }
    return ranked;
  });
  const growth = opts.memoryRows && compareDaemonMemoryGenerations(opts.memoryRows);
  if (growth?.rise) {
    const rise = growth.rise;
    const metric = rise.holder === "unattributed_live_bytes" ? "live_after_gc_bytes" : rise.holder;
    growth.proposed_task = {
      subject: `shrink the daemon's ${rise.holder} growth between ${rise.before_sha} and ${rise.after_sha}`,
      holder: rise.holder,
      files: measurements.find((m) => m.holder === rise.holder)?.files ?? [],
      evidence: [
        `OBSERVED daemon.memory ${rise.before_sha}..${rise.after_sha}: ${metric} median rose from ` +
          `${rise.before_bytes} to ${rise.after_bytes} bytes, above earlier upper quartile ${rise.upper_quartile_bytes} + IQR ${rise.spread_bytes}`,
      ],
      acceptance: `daemon.memory ${rise.holder === "unattributed_live_bytes" ? "live_after_gc_bytes" : `holder "${rise.holder}" bytes`} ` +
        `p50 over one generation after the fix's boot_head_sha falls below ${rise.after_sha}'s generation`,
    };
    const holder = holders.find((h) => h.holder === rise.holder);
    if (holder) holder.proposed_task = growth.proposed_task;
    else holders.push({
      name: "generation median (offline unmeasured)", holder: rise.holder, source: "daemon.memory",
      files: growth.proposed_task.files,
      share: opts.liveSetBytes > 0 ? rise.after_bytes / opts.liveSetBytes : 0,
      proposed_task: growth.proposed_task,
    });
  }
  return {
    census_sha: opts.censusSha, census_date: opts.censusDate, live_set_bytes: opts.liveSetBytes, threshold_bytes: Math.round(threshold),
    measured_bytes: sorted.reduce((sum, m) => sum + m.retained_bytes, 0), holders,
    ...(growth ? { growth } : {}),
  };
}

/** The ranking as a markdown table: holder, entries, retained bytes, share of the live set, bytes per entry. */
export function renderHeapCensus(ranking: HeapCensusRanking): string {
  const mib = (bytes: number): string => (bytes / MIB).toFixed(1);
  const lines = [
    `census ${ranking.census_sha.slice(0, 12)} ${ranking.census_date}; live set ${mib(ranking.live_set_bytes)} MiB; filing threshold ${mib(ranking.threshold_bytes)} MiB`,
    "",
    "| rank | holder (daemon.memory name) | measured as | entries | retained MiB | share of live set | bytes/entry | files |",
    "|---:|---|---|---:|---:|---:|---:|:---:|",
  ];
  for (const row of ranking.holders) {
    if ("source" in row) {
      lines.push(`| — | ${row.holder} | ${row.name} | — | — | — | — | **file** |`);
      continue;
    }
    lines.push(`| ${row.rank} | ${row.holder} | ${row.name}${row.error ? ` (error: ${row.error})` : ""} | ${row.entries} | ${mib(row.retained_bytes)} | ` +
      `${(row.share * 100).toFixed(1)}% | ${row.per_entry_bytes} | ${row.proposed_task ? "**file**" : ""} |`);
  }
  if (ranking.growth) {
    lines.push("", ...ranking.growth.generations.map((g) => `generation ${g.boot_head_sha}: ${g.status} (${g.samples} samples)`));
    if (ranking.growth.proposed_task) lines.push(`proposed_task: ${ranking.growth.proposed_task.subject}`);
  }
  return `${lines.join("\n")}\n`;
}

/** The per-entry figures a ranking measured, keyed for {@link DAEMON_MEMORY_CALIBRATION}. */
export function calibrationFrom(ranking: HeapCensusRanking): Record<string, CensusCalibration> {
  const table: Record<string, CensusCalibration> = {};
  for (const row of ranking.holders) {
    if ("source" in row) continue;
    if (!row.calibrationKey || row.error !== undefined || row.entries === 0) continue;
    table[row.calibrationKey] = { per_entry_bytes: row.per_entry_bytes, entries: row.entries, census_sha: ranking.census_sha.slice(0, 12), census_date: ranking.census_date };
  }
  return table;
}
