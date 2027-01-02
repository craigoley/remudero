/**
 * lib/serve-memory.ts — W1-T5175: serve names what holds its memory, and relieves it itself.
 *
 * OBSERVED 2026-10-01: the kernel killed serve's node at 16:09:17Z (memcg, anon-rss 5.0 GB of the
 * 5 GiB container limit); serve then sat at 3.8-4.2 GiB minutes after each start, and no ledger row
 * said which cache, projector or view body held it. During shadow serve pays twice — the legacy
 * route caches AND the read model's view bodies — until Phase 4 retires the legacy caches.
 *
 * NO NEW BOUND, NO NEW REFUSAL. Two things only:
 *   1. {@link sampleServeMemory}: a `serve.memory` row every {@link SERVE_MEMORY_SAMPLE_MS} — rss,
 *      heapUsed, external, arrayBuffers, the container's own limit and free bytes, and every named
 *      {@link MemoryHolder}'s entry count and approximate bytes.
 *   2. {@link relieveServeMemory}: a tiered, self-healing answer to the container's OWN headroom
 *      (read from the cgroup as a fraction of its limit, never a fixed byte count). Below
 *      {@link LEGACY_RELIEF_HEADROOM} it drops the legacy route caches of views the read model already
 *      serves or shadows (they rebuild on the next read); below {@link REFRESHABLE_RELIEF_HEADROOM} it
 *      also sheds the single largest refreshable holder (it rebuilds on its own cadence). Each drop
 *      ledgers `serve.memory_relieved` with the holder and its bytes. Nothing refuses a request.
 * W1-T18982: one sample that leaves under {@link SERVE_MEMORY_DIP_HEADROOM} of the limit files one incident per start.
 * A relief repeated on consecutive samples escalates ONCE through the incident path's own
 * `incident.event` shape ({@link invariantFindingLedgerLine}), re-armed only when headroom recovers.
 *
 * W1-T5355: the first 50 rows named 2.6 MB of a 3-4 GB rss. Each worker thread this thread spawned
 * is a heap of its own ({@link readWorkerHeaps}), and the row's `unattributed_bytes` is what is
 * left; sustained low headroom with nothing to relieve fires incident-invariants.ts's own rule.
 * W1-T5480: a thread that spawns threads of its own answers for their heaps over its port
 * ({@link askNestedThreadHeaps}, {@link answerThreadHeaps}): the read-model worker's four.
 *
 * FALSIFIERS: test/serve-names-and-relieves-its-memory-pressure.test.ts,
 * test/serve-memory-names-where-rss-lives.test.ts,
 * test/serve-memory-sizes-the-threads-the-read-model-worker-spawns.test.ts.
 */

import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { systemClock, type Clock } from "./clock.js";
import { normalizedReadUrl } from "./console-snapshot-cache.js";
import type { ConsoleSnapshotStore } from "./console-snapshot-store.js";
import { FEEDBACK_VIEW_NAME } from "./feedback-view.js";
import { INBOX_VIEW_NAME } from "./inbox-view.js";
import {
  invariantFindingLedgerLine, LEGACY_RELIEF_HEADROOM, SERVE_MEMORY_DIP_HEADROOM, SERVE_MEMORY_RELIEVED_STEP, SERVE_MEMORY_SAMPLE_MS, SERVE_MEMORY_STEP,
} from "./incident-invariants.js";
import type { LedgerLine } from "./ledger.js";
import { NOW_VIEW_NAME } from "./now-view.js";
import { cgroupFreeMemory } from "./serve-supervisor.js";
import type { RouteHandler } from "./service.js";
import type { EffectiveViewMode } from "./views.js";
import type { ChildProcessMemory, WorkerHeapReading } from "./worker-heaps.js";

export { LEGACY_RELIEF_HEADROOM, SERVE_MEMORY_DIP_HEADROOM, SERVE_MEMORY_RELIEVED_STEP, SERVE_MEMORY_SAMPLE_MS, SERVE_MEMORY_STEP };
export const SERVE_MEMORY_SAMPLE_FAILED_STEP = "serve.memory_sample_failed";
export const SERVE_MEMORY_ESCALATION_FAILED_STEP = "serve.memory_escalation_failed";
/** The `incident.event` name a repeated relief files under. */
export const SERVE_MEMORY_RELIEF_RULE_ID = "serve-memory-relief";
/** A fraction of the container's own limit, like {@link LEGACY_RELIEF_HEADROOM}. */
export const REFRESHABLE_RELIEF_HEADROOM = 0.1;
/** Relieved on this many consecutive samples is "repeated", and escalates once. */
export const SERVE_MEMORY_ESCALATE_AFTER = 2;
/** W1-T18982: the `incident.event` name of one reading that leaves the container almost no memory. */
export const SERVE_MEMORY_DIP_RULE_ID = "serve-memory-dip";
/** Nodes one {@link approxBytes} walk visits before it stops: the estimate is a lower bound past it. */
export const APPROX_BYTES_NODE_BUDGET = 200_000;
/** Distinct reads one route cache's size book keeps, above `console-snapshot-cache.ts`'s 16 entries per route. */
const SIZE_BOOK_LIMIT = 64;

/** The read-model view each legacy cached read path is replaced by (docs/views.md). A path with no
 *  row is replaced by no view, so its cache is measured but never dropped by tier 1. */
export const LEGACY_CACHE_VIEWS: Readonly<Record<string, string>> = {
  "/v1/status": NOW_VIEW_NAME,
  "/v1/recent": NOW_VIEW_NAME,
  "/v1/inbox": INBOX_VIEW_NAME,
  "/v1/feedback": FEEDBACK_VIEW_NAME,
  "/v1/repos": "repositories",
  "/v1/repos/summary": "repositories",
};

/**
 * An approximate retained size: string characters, 8 bytes a primitive or slot, a typed array's
 * byteLength, 16 bytes of header per container. Shared references count once; accessors are never
 * invoked. A walk past `budget` nodes stops and returns what it counted — a lower bound, never a throw.
 */
export function approxBytes(value: unknown, budget: number = APPROX_BYTES_NODE_BUDGET): number {
  const walk = approxWalk(value, budget);
  walk.step(Number.POSITIVE_INFINITY);
  return walk.bytes();
}

/** W1-T13684: the nodes one turn of a sliced walk visits before it yields the loop. */
export const APPROX_BYTES_SLICE_NODES = 5_000;

/** W1-T13684: a wait for the loop's next turn; {@link nextTurn} lets every queued request and timer run first. */
export type YieldTurn = () => Promise<void>;
export const nextTurn: YieldTurn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * W1-T13684: {@link approxBytes} in slices of {@link APPROX_BYTES_SLICE_NODES} nodes with a turn between them, so a
 * large holder is sized without holding serve's loop for the whole walk. It counts exactly what approxBytes counts.
 */
export async function approxBytesSliced(value: unknown, turn: YieldTurn = nextTurn, budget: number = APPROX_BYTES_NODE_BUDGET,
  sliceNodes: number = APPROX_BYTES_SLICE_NODES): Promise<number> {
  const walk = approxWalk(value, budget);
  while (!walk.step(sliceNodes)) await turn();
  return walk.bytes();
}

/** The walk behind {@link approxBytes}: `step` visits at most `maxNodes` nodes and says whether the walk is done. */
function approxWalk(value: unknown, budget: number): { step(maxNodes: number): boolean; bytes(): number } {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [value];
  let bytes = 0;
  let visited = 0;
  const push = (next: unknown): void => {
    if (stack.length < budget) stack.push(next);
  };
  const step = (maxNodes: number): boolean => {
    for (let slice = 0; stack.length > 0 && visited < budget && slice < maxNodes; slice++) {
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
      if (next instanceof Map || next instanceof Set) {
        bytes += 16 + 16 * next.size;
        for (const entry of next instanceof Map ? next.entries() : next.values()) push(entry);
        continue;
      }
      const names = Object.getOwnPropertyNames(next);
      bytes += 16 + 8 * names.length;
      for (const name of names) {
        const descriptor = Object.getOwnPropertyDescriptor(next, name);
        if (descriptor && "value" in descriptor) push(descriptor.value);
        if (!Array.isArray(next)) bytes += name.length;
      }
    }
    return !(stack.length > 0 && visited < budget);
  };
  return { step, bytes: () => bytes };
}

/** What one holder reports of itself. `parts` breaks a grouped holder down (view bodies by view and generation). */
export interface MemoryHolderSize {
  entries: number;
  bytes: number;
  parts?: Record<string, { entries: number; bytes: number }>;
}

/**
 * One named thing serve keeps in memory. `legacy-cache` holders carry the `view` that replaces them
 * and a `drop`; `refreshable` holders carry a `drop` their own refresh undoes; `view-bodies` and
 * `measured` holders are sized only.
 */
export interface MemoryHolder {
  name: string;
  kind: "legacy-cache" | "refreshable" | "view-bodies" | "measured" | "worker-heap";
  view?: string;
  size(): MemoryHolderSize;
  /** W1-T13684: the same reading, walked in slices with `turn` between them; a holder without it is sized by `size`. */
  sizeSliced?(turn: YieldTurn): Promise<MemoryHolderSize>;
  drop?(): void;
}

/** Every holder serve registered, keyed by name: re-registering a name replaces it, so the book never grows past what serve holds. */
export function createServeMemoryRegistry(): { add(holder: MemoryHolder): void; holders(): readonly MemoryHolder[] } {
  const holders = new Map<string, MemoryHolder>();
  return {
    add: (holder) => void holders.set(holder.name, holder),
    holders: () => [...holders.values()],
  };
}

export type ServeMemoryRegistry = ReturnType<typeof createServeMemoryRegistry>;

/** A process-owned value (a snapshot, a refresh result). With `drop` it is refreshable: dropping it is undone by its own refresh. */
export function snapshotHolder(name: string, current: () => unknown, drop?: () => void): MemoryHolder {
  return {
    name,
    kind: drop ? "refreshable" : "measured",
    size: () => {
      const value = current();
      return value === undefined || value === null ? { entries: 0, bytes: 0 } : { entries: 1, bytes: approxBytes(value) };
    },
    sizeSliced: async (turn) => {
      const value = current();
      return value === undefined || value === null ? { entries: 0, bytes: 0 } : { entries: 1, bytes: await approxBytesSliced(value, turn) };
    },
    ...(drop ? { drop } : {}),
  };
}

/**
 * W1-T13331: each held view body's {@link approxBytes}, by body object. A published body never changes (a new
 * generation is a new object), so a sample walks only the bodies it has not sized before. A WeakMap keeps no body alive.
 */
const VIEW_BODY_SIZES = new WeakMap<object, number>();

/** {@link approxBytes} of one held view body, walked once per body object. */
export function heldBodyBytes(body: unknown, walk: (value: unknown) => number = approxBytes): number {
  if (typeof body !== "object" || body === null) return walk(body);
  const known = VIEW_BODY_SIZES.get(body);
  if (known !== undefined) return known;
  const size = walk(body);
  VIEW_BODY_SIZES.set(body, size);
  return size;
}

/** W1-T13684: {@link heldBodyBytes} with a body not sized before walked in slices; the memo is the same one. */
export async function heldBodyBytesSliced(body: unknown, turn: YieldTurn = nextTurn): Promise<number> {
  if (typeof body !== "object" || body === null) return approxBytes(body);
  const known = VIEW_BODY_SIZES.get(body);
  if (known !== undefined) return known;
  const size = await approxBytesSliced(body, turn);
  VIEW_BODY_SIZES.set(body, size);
  return size;
}

/** The read model's view bodies, broken down by `<view>@g<generation>` so a generation left behind is visible. */
export function viewBodiesHolder(bodies: () => ReadonlyMap<string, { view: string; generation: number; body: unknown }>, walk: (value: unknown) => number = approxBytes): MemoryHolder {
  const size = async (sizeOf: (body: unknown) => number | Promise<number>): Promise<MemoryHolderSize> => {
    const parts: Record<string, { entries: number; bytes: number }> = {};
    let entries = 0;
    let bytes = 0;
    for (const entry of [...bodies().values()]) {
      const part = (parts[`${entry.view}@g${entry.generation}`] ??= { entries: 0, bytes: 0 });
      const held = await sizeOf(entry.body);
      part.entries += 1;
      part.bytes += held;
      entries += 1;
      bytes += held;
    }
    return { entries, bytes, parts };
  };
  return {
    name: "view-bodies",
    kind: "view-bodies",
    // W1-T13684: a body not sized before is walked in slices; a custom `walk` (a test seam) stays whole.
    sizeSliced: (turn) => size((body) => walk === approxBytes ? heldBodyBytesSliced(body, turn) : heldBodyBytes(body, walk)),
    size: () => {
      const parts: Record<string, { entries: number; bytes: number }> = {};
      let entries = 0;
      let bytes = 0;
      for (const entry of bodies().values()) {
        const part = (parts[`${entry.view}@g${entry.generation}`] ??= { entries: 0, bytes: 0 });
        const size = heldBodyBytes(entry.body, walk);
        part.entries += 1;
        part.bytes += size;
        entries += 1;
        bytes += size;
      }
      return { entries, bytes, parts };
    },
  };
}

/** The same store with its restore emptied: a cache rebuilt after a drop must not reload from disk what the drop just shed. */
export function withoutRestore(store: ConsoleSnapshotStore | undefined): ConsoleSnapshotStore | undefined {
  if (!store) return undefined;
  return { restore: async () => [], save: (path, key, cached) => store.save(path, key, cached) };
}

/**
 * A legacy route cache serve can size and drop. `make(afterDrop)` builds the cache's handler; the
 * wrapper books the body each read answers with (one entry per normalized query, bounded), and
 * `drop` swaps in a fresh cache so the old one's entries are collected and the next read rebuilds.
 */
export function droppableRouteCache(
  name: string,
  view: string | undefined,
  make: (afterDrop: boolean) => RouteHandler,
): { handler: RouteHandler; holder: MemoryHolder } {
  let inner = make(false);
  const sizes = new Map<string, number>();
  const book = (key: string, chunk: unknown): void => {
    const bytes = typeof chunk === "string" ? chunk.length : Buffer.isBuffer(chunk) ? chunk.byteLength : 0;
    if (bytes === 0) return;
    sizes.delete(key);
    sizes.set(key, bytes);
    if (sizes.size > SIZE_BOOK_LIMIT) sizes.delete(sizes.keys().next().value!);
  };
  const handler: RouteHandler = async (req, res, ctx) => {
    const key = normalizedReadUrl(req.url ?? "/");
    const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      book(key, chunk);
      return end(chunk, ...rest);
    }) as ServerResponse["end"];
    await inner(req, res, ctx);
  };
  const holder: MemoryHolder = {
    name,
    kind: "legacy-cache",
    ...(view ? { view } : {}),
    size: () => ({ entries: sizes.size, bytes: [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0) }),
    drop: () => {
      inner = make(true);
      sizes.clear();
    },
  };
  return { handler, holder };
}

/** The container's own memory limit and the bytes it can still give, from cgroup v2. */
export interface CgroupHeadroom {
  limitBytes: number;
  freeBytes: number;
  /** freeBytes / limitBytes: the share of the container still free. */
  fraction: number;
}

/** Undefined when there is no cgroup v2 limit to read (macOS, a host process, `memory.max` = `max`): then nothing is relieved. */
export function readCgroupHeadroom(
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  root = "/sys/fs/cgroup",
): CgroupHeadroom | undefined {
  let limitBytes: number;
  try {
    limitBytes = Number(read(join(root, "memory.max")).trim());
  } catch {
    return undefined; // no cgroup v2 here: headroom is unmeasurable, so the relief tiers stay idle and the sample says null
  }
  const freeBytes = cgroupFreeMemory(read, root);
  if (!Number.isFinite(limitBytes) || limitBytes <= 0 || freeBytes === undefined) return undefined;
  return { limitBytes, freeBytes, fraction: Math.max(0, freeBytes) / limitBytes };
}

/** One holder's line in the `serve.memory` row; `error` names a holder that could not size itself. */
export interface HolderReading extends MemoryHolderSize {
  name: string;
  kind: MemoryHolder["kind"];
  view?: string;
  error?: string;
}


/**
 * W1-T5480: the worker-thread heap reads live in worker-heaps.ts, a leaf the read-model worker can
 * import without pulling serve's modules into a cycle; re-exported here for serve and its tests.
 */
export {
  answerThreadHeaps, askNestedThreadHeaps, readWorkerHeaps, spawnSite, THREAD_HEAPS_ANSWER, THREAD_HEAPS_REQUEST, trackWorkerThreads,
  WORKER_HEAP_PREFIX, WORKER_HEAP_TIMEOUT_MS, WORKER_THREADS_CHANNEL, workerThreads,
  type ThreadHeapsAnswer, type TrackedWorker, type WorkerHeapReading, type WorkerThread,
} from "./worker-heaps.js";

/** The `serve.memory` row's fields. A null limit/free/headroom means the cgroup was unreadable. */
export interface ServeMemorySample {
  rss_bytes: number;
  swap_bytes?: number;
  swap_reason?: string;
  heap_used_bytes: number;
  heap_total_bytes: number;
  external_bytes: number;
  array_buffers_bytes: number;
  limit_bytes: number | null;
  free_bytes: number | null;
  headroom: number | null;
  holders: HolderReading[];
  /** RSS plus swap less committed heap and external bytes, when every term was read. */
  unattributed_bytes?: number;
  unattributed_basis?: "rss-plus-swap-less-committed-heaps-and-external";
  unattributed_omitted?: string;
  /** W1-T18664: serve's child processes. They share the container's limit but are outside `rss_bytes`, so no holder names them. */
  child_processes?: ChildProcessMemory[];
  /** W1-T19768: how old this process is and the commit it runs, so readings of one age compare and a change of size has a commit. */
  uptime_s?: number;
  boot_head_sha?: string;
}

interface ServeMemorySamplingOptions {
  usage?: () => NodeJS.MemoryUsage;
  headroom?: () => CgroupHeadroom | undefined;
  readStatus?: () => string;
  workerHeaps?: readonly HolderReading[];
}

function readServeSwap(readStatus = () => readFileSync("/proc/self/status", "utf8")) {
  let status: string;
  try {
    status = readStatus();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const reason = code ?? String((error as Error)?.message ?? error).slice(0, 80);
    return { swap_reason: `unreadable:${reason}` };
  }
  const kib = /^VmSwap:[ \t]+(\d+)[ \t]+kB[ \t]*$/m.exec(status)?.[1];
  const bytes = Number(kib) * 1024;
  return Number.isSafeInteger(bytes) ? { swap_bytes: bytes } : { swap_reason: "missing-or-invalid:VmSwap" };
}

/**
 * Sample this process's memory and every holder's size. A holder that throws is named with its error,
 * never dropped from the row. `workerHeaps` ({@link readWorkerHeaps}) join the holders.
 */
export function sampleServeMemory(
  holders: readonly MemoryHolder[],
  opts: ServeMemorySamplingOptions = {},
): ServeMemorySample {
  const usage = (opts.usage ?? process.memoryUsage)();
  const swap = readServeSwap(opts.readStatus);
  const headroom = (opts.headroom ?? readCgroupHeadroom)();
  return memorySample(usage, swap, headroom, holders.map((holder) => holderReading(holder, () => holder.size())), opts.workerHeaps ?? []);
}

/**
 * W1-T13684: {@link sampleServeMemory} with each holder sized in its own turn, and a large holder walked in slices
 * ({@link approxBytesSliced}). On serve's ~1 GB process the whole sample in one turn held the loop for hundreds of ms.
 */
export async function sampleServeMemorySliced(
  holders: readonly MemoryHolder[],
  opts: ServeMemorySamplingOptions & { turn?: YieldTurn } = {},
): Promise<ServeMemorySample> {
  const turn = opts.turn ?? nextTurn;
  const usage = (opts.usage ?? process.memoryUsage)();
  const swap = readServeSwap(opts.readStatus);
  const headroom = (opts.headroom ?? readCgroupHeadroom)();
  const readings: HolderReading[] = [];
  for (const holder of holders) {
    await turn();
    const sliced = holder.sizeSliced;
    readings.push(sliced ? await holderReadingAsync(holder, () => sliced.call(holder, turn)) : holderReading(holder, () => holder.size()));
  }
  return memorySample(usage, swap, headroom, readings, opts.workerHeaps ?? []);
}

function holderName(holder: MemoryHolder): Pick<HolderReading, "name" | "kind" | "view"> {
  return { name: holder.name, kind: holder.kind, ...(holder.view ? { view: holder.view } : {}) };
}

function holderReading(holder: MemoryHolder, size: () => MemoryHolderSize): HolderReading {
  try {
    return { ...holderName(holder), ...size() };
  } catch (e) {
    return { ...holderName(holder), entries: 0, bytes: 0, error: String((e as Error)?.message ?? e) };
  }
}

async function holderReadingAsync(holder: MemoryHolder, size: () => Promise<MemoryHolderSize>): Promise<HolderReading> {
  try {
    return { ...holderName(holder), ...(await size()) };
  } catch (e) {
    return { ...holderName(holder), entries: 0, bytes: 0, error: String((e as Error)?.message ?? e) };
  }
}

function memorySample(usage: NodeJS.MemoryUsage, swap: ReturnType<typeof readServeSwap>, headroom: CgroupHeadroom | undefined, readings: HolderReading[],
  workerHeaps: readonly HolderReading[]): ServeMemorySample {
  const sample: ServeMemorySample = {
    rss_bytes: usage.rss,
    ...swap,
    heap_used_bytes: usage.heapUsed,
    heap_total_bytes: usage.heapTotal,
    external_bytes: usage.external,
    array_buffers_bytes: usage.arrayBuffers,
    limit_bytes: headroom?.limitBytes ?? null,
    free_bytes: headroom?.freeBytes ?? null,
    headroom: headroom?.fraction ?? null,
    holders: readings.concat(workerHeaps),
    unattributed_basis: "rss-plus-swap-less-committed-heaps-and-external",
  };
  if (swap.swap_bytes === undefined) {
    sample.unattributed_omitted = `swap-unread:${swap.swap_reason}`;
    return sample;
  }
  const unread = workerHeaps.find((reading) => reading.error !== undefined || !Number.isFinite(reading.bytes));
  if (unread) {
    sample.unattributed_omitted = `worker-heap-unread:${unread.name}:${unread.error ?? "non-finite byte count"}`;
    return sample;
  }
  const workerBytes = workerHeaps.reduce((sum, reading) => sum + reading.bytes, 0);
  sample.unattributed_bytes = usage.rss + swap.swap_bytes - usage.heapTotal - usage.external - workerBytes;
  return sample;
}

/** One `serve.memory_relieved` row: which holder, why (tier and headroom), and what it held. */
export interface MemoryRelief {
  holder: string;
  kind: MemoryHolder["kind"];
  view?: string;
  mode?: EffectiveViewMode;
  tier: 1 | 2;
  entries: number;
  bytes: number;
  headroom: number;
  error?: string;
}

function dropped(holder: MemoryHolder, reading: HolderReading, tier: 1 | 2, headroom: number, mode?: EffectiveViewMode): MemoryRelief {
  const relief: MemoryRelief = {
    holder: holder.name, kind: holder.kind, ...(holder.view ? { view: holder.view } : {}), ...(mode ? { mode } : {}),
    tier, entries: reading.entries, bytes: reading.bytes, headroom,
  };
  try {
    holder.drop?.();
  } catch (e) {
    // Recorded on the relief row itself: a drop that failed is ledgered as failed, never counted as freed.
    relief.error = String((e as Error)?.message ?? e);
  }
  return relief;
}

/**
 * The tiered relief over one sample. Tier 1 (headroom under {@link LEGACY_RELIEF_HEADROOM}): every
 * non-empty legacy cache whose view the read model serves or shadows. Tier 2 (under
 * {@link REFRESHABLE_RELIEF_HEADROOM}): the single largest non-empty refreshable holder. A switched-off
 * view's cache is the one it still answers from, so it is never dropped.
 */
export function relieveServeMemory(
  sample: ServeMemorySample,
  holders: readonly MemoryHolder[],
  modeOf: (view: string) => EffectiveViewMode | undefined,
): MemoryRelief[] {
  const headroom = sample.headroom;
  if (headroom === null || headroom >= LEGACY_RELIEF_HEADROOM) return [];
  const readings = new Map(sample.holders.map((reading) => [reading.name, reading]));
  const reliefs: MemoryRelief[] = [];
  for (const holder of holders) {
    const reading = readings.get(holder.name);
    if (holder.kind !== "legacy-cache" || holder.view === undefined || !reading || reading.bytes <= 0) continue;
    const mode = modeOf(holder.view);
    if (mode === "serve" || mode === "shadow") reliefs.push(dropped(holder, reading, 1, headroom, mode));
  }
  if (headroom < REFRESHABLE_RELIEF_HEADROOM) {
    const largest = holders
      .filter((holder) => holder.kind === "refreshable" && (readings.get(holder.name)?.bytes ?? 0) > 0)
      .sort((a, b) => readings.get(b.name)!.bytes - readings.get(a.name)!.bytes)[0];
    if (largest) reliefs.push(dropped(largest, readings.get(largest.name)!, 2, headroom));
  }
  return reliefs;
}

/** W1-T18982: the least memory a sample shows the container had left, and the parts it is worked out from. */
export interface LowestMemory {
  bytes: number;
  swapBytes: number;
  peakGapBytes: number;
}

/**
 * W1-T18982: free memory, less what serve's child processes have in swap (they need it back), less how far a child was
 * above its size in this sample at a peak it reached since the last one. `peaks` holds each child's peak by pid; a peak
 * already seen is not counted again. Undefined when the container's limit or free memory was not read.
 * CAN MISS: serve's own peak between two samples, and a child that starts and ends between them.
 */
export function lowestMemory(sample: ServeMemorySample, peaks: Map<number, number>): LowestMemory | undefined {
  return memoryDipReading(sample, peaks).lowest;
}

type ChildMemoryDeduction = Pick<ChildProcessMemory, "name" | "pid" | "swap_bytes"> & { peak_gap_bytes?: number };

/** Keep each deduction beside the peak comparison that decides whether it counts in this sample. */
function memoryDipReading(sample: ServeMemorySample, peaks: Map<number, number>): {
  lowest: LowestMemory | undefined; children: ChildMemoryDeduction[];
} {
  let swapBytes = 0;
  let peakGapBytes = 0;
  const children: ChildMemoryDeduction[] = [];
  for (const child of sample.child_processes ?? []) {
    swapBytes += child.swap_bytes ?? 0;
    const deduction: ChildMemoryDeduction = { name: child.name, pid: child.pid,
      ...(child.swap_bytes === undefined ? {} : { swap_bytes: child.swap_bytes }) };
    children.push(deduction);
    const peak = child.peak_rss_bytes;
    if (peak === undefined) continue;
    if (peak <= (peaks.get(child.pid) ?? 0)) {
      deduction.peak_gap_bytes = 0;
      continue;
    }
    peaks.set(child.pid, peak);
    if (child.rss_bytes !== undefined) {
      deduction.peak_gap_bytes = Math.max(0, peak - child.rss_bytes);
      peakGapBytes += deduction.peak_gap_bytes;
    }
  }
  const lowest = sample.free_bytes === null || sample.limit_bytes === null ? undefined
    : { bytes: sample.free_bytes - swapBytes - peakGapBytes, swapBytes, peakGapBytes };
  return { lowest, children };
}

/** A reading the sample did not get; a measured zero stays 0. */
const UNAVAILABLE = "unavailable";

function heapEvidence(reading: HolderReading | WorkerHeapReading) {
  const { name, bytes, error } = reading;
  const used = (reading as WorkerHeapReading).used_bytes;
  // An errored reading of 0 bytes measured nothing; a non-zero one is the threads that did answer.
  return { name, bytes: error !== undefined && bytes === 0 ? UNAVAILABLE : bytes, used_bytes: used ?? UNAVAILABLE,
    ...(error === undefined ? {} : { error }) };
}

/** W1-T20756: one sample that advanced the relief streak, compacted. Holder sizes are estimates taken before the drop. */
function reliefEvidence(sampledAt: string, sample: ServeMemorySample, reliefs: readonly MemoryRelief[]) {
  return {
    sampled_at: sampledAt,
    free_bytes: sample.free_bytes ?? UNAVAILABLE,
    limit_bytes: sample.limit_bytes ?? UNAVAILABLE,
    rss_bytes: sample.rss_bytes,
    boot_head_sha: sample.boot_head_sha ?? UNAVAILABLE,
    uptime_s: sample.uptime_s ?? UNAVAILABLE,
    worker_heaps: sample.holders.filter((reading) => reading.kind === "worker-heap").map(heapEvidence),
    child_processes: sample.child_processes?.map((child) => ({
      name: child.name, pid: child.pid,
      rss_bytes: child.rss_bytes ?? UNAVAILABLE, peak_rss_bytes: child.peak_rss_bytes ?? UNAVAILABLE,
      swap_bytes: child.swap_bytes ?? UNAVAILABLE, heaps: child.heaps?.map(heapEvidence) ?? UNAVAILABLE,
      ...(child.error === undefined ? {} : { error: child.error }),
    })) ?? UNAVAILABLE,
    attempted_drops: reliefs.map((relief) => ({
      holder: relief.holder, tier: relief.tier, estimated_bytes_before_drop: relief.bytes,
      ...(relief.error === undefined ? {} : { drop_error: relief.error }),
    })),
  };
}

/** What {@link startServeMemoryMonitor} needs: the holders, how to sample them, and where rows go. */
export interface ServeMemoryMonitorOptions {
  holders: () => readonly MemoryHolder[];
  /** May be async: serve's awaits its worker heap reads before it sizes the rest. */
  sample: (holders: readonly MemoryHolder[]) => ServeMemorySample | Promise<ServeMemorySample>;
  modeOf?: (view: string) => EffectiveViewMode | undefined;
  log?: (step: string, extra: Record<string, unknown>) => void;
  /** Appends the escalation's `incident.event` row to the ledger the incident path reads. */
  incident?: (line: LedgerLine) => void;
  escalateAfter?: number;
  clock?: Clock;
  intervalMs?: number;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}

/**
 * Serve's own loop: sample, ledger, relieve, and escalate a repeated relief once. Each failure is
 * ledgered and swallowed so one bad sample never silences the next. Returns the stop.
 */
export function startServeMemoryMonitor(opts: ServeMemoryMonitorOptions): () => void {
  const log = opts.log ?? (() => {});
  const clock = opts.clock ?? systemClock;
  const intervalMs = opts.intervalMs ?? SERVE_MEMORY_SAMPLE_MS;
  const escalateAfter = opts.escalateAfter ?? SERVE_MEMORY_ESCALATE_AFTER;
  const setTimer = opts.setInterval ?? setInterval;
  const clearTimer = opts.clearInterval ?? clearInterval;
  let streak = 0;
  let escalated = false;
  let streakEvidence: ReturnType<typeof reliefEvidence>[] = [];
  const peaks = new Map<number, number>();
  let dipFiled = false;

  // W1-T18982: the invariant over these rows waits for 54 low minutes, so a short dip at a start raised nothing. One per start.
  const fileDip = (sample: ServeMemorySample): void => {
    const { lowest, children } = memoryDipReading(sample, peaks);
    if (dipFiled || lowest === undefined || lowest.bytes >= (sample.limit_bytes ?? 0) * SERVE_MEMORY_DIP_HEADROOM) return;
    dipFiled = true;
    const message = `serve's container was down to ${lowest.bytes} of ${sample.limit_bytes} bytes; sampled free=${sample.free_bytes}, child swap=${lowest.swapBytes}, child peak above sample=${lowest.peakGapBytes}, rss=${sample.rss_bytes}`;
    try {
      opts.incident?.({
        ...invariantFindingLedgerLine({ ruleId: SERVE_MEMORY_DIP_RULE_ID, message, longMs: intervalMs, shortMs: intervalMs }, clock.now()),
        dip_evidence: {
          free_bytes: sample.free_bytes, limit_bytes: sample.limit_bytes, lowest_bytes: lowest.bytes,
          swap_bytes: lowest.swapBytes, peak_gap_bytes: lowest.peakGapBytes,
          ...(sample.boot_head_sha === undefined ? {} : { boot_head_sha: sample.boot_head_sha }),
          ...(sample.uptime_s === undefined ? {} : { uptime_s: sample.uptime_s }),
          child_processes: children,
        },
      });
    } catch (e) {
      log(SERVE_MEMORY_ESCALATION_FAILED_STEP, { reason: String((e as Error)?.message ?? e) });
    }
  };

  const escalate = (sample: ServeMemorySample, reliefs: readonly MemoryRelief[]): void => {
    escalated = true;
    const message = `serve relieved memory on ${streak} consecutive samples; headroom=${Math.round((sample.headroom ?? 0) * 100)}% of ` +
      `${sample.limit_bytes} bytes, rss=${sample.rss_bytes}; last relief: ${reliefs.map((relief) => `${relief.holder} (${relief.bytes} bytes)`).join(", ")}`;
    try {
      opts.incident?.({
        ...invariantFindingLedgerLine({ ruleId: SERVE_MEMORY_RELIEF_RULE_ID, message, longMs: intervalMs * streak, shortMs: intervalMs }, clock.now()),
        relief_evidence: streakEvidence,
      });
    } catch (e) {
      log(SERVE_MEMORY_ESCALATION_FAILED_STEP, { reason: String((e as Error)?.message ?? e) });
    }
  };

  const tick = (): void => {
    const holders = opts.holders();
    let sampled: ServeMemorySample | Promise<ServeMemorySample>;
    try {
      sampled = opts.sample(holders);
    } catch (e) {
      log(SERVE_MEMORY_SAMPLE_FAILED_STEP, { reason: String((e as Error)?.message ?? e) });
      return;
    }
    if (sampled instanceof Promise) {
      void sampled.then((sample) => afterSample(sample, holders)).catch((e) => log(SERVE_MEMORY_SAMPLE_FAILED_STEP, { reason: String((e as Error)?.message ?? e) }));
    } else afterSample(sampled, holders);
  };

  const afterSample = (sample: ServeMemorySample, holders: readonly MemoryHolder[]): void => {
    log(SERVE_MEMORY_STEP, { ...sample });
    fileDip(sample);
    const reliefs = relieveServeMemory(sample, holders, opts.modeOf ?? (() => undefined));
    for (const relief of reliefs) log(SERVE_MEMORY_RELIEVED_STEP, { ...relief });
    if (sample.headroom === null || sample.headroom >= LEGACY_RELIEF_HEADROOM) {
      streak = 0;
      escalated = false;
      streakEvidence = [];
      return;
    }
    if (reliefs.length === 0) return;
    streak += 1;
    if (escalated) return;
    streakEvidence.push(reliefEvidence(clock.iso(), sample, reliefs));
    if (streak < escalateAfter) return;
    escalate(sample, reliefs);
    streakEvidence = [];
  };

  const timer = setTimer(tick, intervalMs);
  timer.unref?.();
  return () => clearTimer(timer);
}
