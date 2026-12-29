/**
 * lib/worker-heaps.ts — W1-T5355, W1-T5480: the heap of every worker thread a thread spawns, named
 * by its spawn site, for serve's `serve.memory` row (serve-memory.ts re-exports all of it).
 *
 * A LEAF apart from the Clock port, so the read-model worker, which answers for the threads IT
 * spawns ({@link answerThreadHeaps}), can import it without a cycle through serve's own modules.
 *
 * W1-T9403: each part carries its USED heap (`used_bytes`) beside its committed heap (`bytes`), and a
 * thread whose parent knows what it holds (a views lane's board projections) carries `holds`.
 *
 * FALSIFIERS: test/serve-memory-names-where-rss-lives.test.ts,
 * test/serve-memory-sizes-the-threads-the-read-model-worker-spawns.test.ts,
 * test/serve-memory-names-what-the-heavy-view-lane-holds.test.ts; a bundle-started worker's threads (#11859):
 * test/serve-starts-its-workers-from-current-worker-bundles.test.ts.
 */

import diagnosticsChannel from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import { Worker } from "node:worker_threads";
import { systemClock, type Clock } from "./clock.js";
import { rawCallSites } from "./raw-call-sites.js";

/** What a thread's parent says the thread holds, by holder (`board:<instance>`): entries and bytes kept. */
export type ThreadHolds = Record<string, { entries: number; bytes?: number; unsized?: string; unit?: string; bytes_basis?: string }>;

/** An attribution is a different observation from the later heap sample. */
export interface ThreadHoldsSnapshot { holds: ThreadHolds; observedAt?: number }
type ThreadHoldsReader = (threadId: number) => ThreadHolds | ThreadHoldsSnapshot | undefined;

/** Keeps counters only, never the measured value. Payload estimates are not exclusive V8 retained sizes. */
export function createViewHoldBook() {
  const holds: ThreadHolds = {};
  return {
    account(name: string, value: unknown, entries: number, unit = "entries"): void {
      try {
        const text = JSON.stringify(value, (_key, item: unknown) => item instanceof Map ? [...item] : item instanceof Set ? [...item] : item);
        if (text === undefined) throw new Error("payload has no JSON representation");
        holds[name] = { entries, bytes: Buffer.byteLength(text), unit, bytes_basis: "serialized-payload-estimate-not-exclusive-v8" };
      } catch {
        const reason = "retained payload cannot be serialized safely";
        holds[name] = { entries, unsized: reason, unit };
      }
    },
    known(name: string, entries: number, bytes: number, unit = "rows"): void {
      holds[name] = !Number.isFinite(bytes) || bytes < 0 || entries > 0 && bytes === 0
        ? { entries, unsized: "non-empty retained state has no valid accounted payload size", unit }
        : { entries, bytes, unit, bytes_basis: "insertion-accounted-payload-not-exclusive-v8" };
    },
    unsized(name: string, entries: number, reason: string, unit = "entries"): void {
      holds[name] = { entries, unsized: reason, unit };
    },
    forget(name: string): void { delete holds[name]; },
    read: (): ThreadHolds => ({ ...holds }),
  };
}

/**
 * One thread of a reading. `bytes` is its committed heap plus external memory; `used_bytes` its used heap
 * plus external memory, absent (never zero) when the thread could not be read; `holds` what its parent
 * says it holds, absent when nothing was reported.
 */
export interface WorkerHeapPart {
  entries: number;
  bytes: number;
  used_bytes?: number;
  holds?: ThreadHolds;
  holds_age_ms?: number;
  holds_age_reason?: string;
  /** Arithmetic residual of used heap and named payload estimates, NOT an exclusive heap census. */
  unattributed_used_bytes?: number;
  unattributed_used_reason?: string;
  unattributed_used_basis?: string;
  /** Cumulative native CPU time for this thread in microseconds. */
  cpu_user_us?: number;
  cpu_system_us?: number;
  cpu_unmeasured_reason?: string;
}

/** One `worker-heap:<kind>` line in the `serve.memory` row, with a part per thread; `error` names a thread left unsized. */
export interface WorkerHeapReading {
  name: string;
  kind: "worker-heap";
  entries: number;
  bytes: number;
  /** The parts' `used_bytes`, summed like `bytes`; absent when no part was read. */
  used_bytes?: number;
  parts?: Record<string, WorkerHeapPart>;
  error?: string;
}

/** Node's own channel: published synchronously inside `new Worker(...)`, on the spawning thread. */
export const WORKER_THREADS_CHANNEL = "worker_threads";
export const WORKER_HEAP_PREFIX = "worker-heap:";
/** BACKSTOP: a thread that has not answered its heap read by now is named unsized, so a busy thread never stalls the sample. */
export const WORKER_HEAP_TIMEOUT_MS = 5_000;

/** What a parent posts to a thread it spawned, and that thread's answer: the heaps of ITS threads. */
export const THREAD_HEAPS_REQUEST = "thread-heaps?";
export const THREAD_HEAPS_ANSWER = "thread-heaps";
export interface ThreadHeapsAnswer {
  type: typeof THREAD_HEAPS_ANSWER;
  id: number;
  readings: WorkerHeapReading[];
}

/**
 * W1-T18664: a child process of serve, as the `serve.memory` row names it. Its memory is not in serve's own rss, so it
 * is never a holder. The resident sizes come from `/proc`, so a child too busy to answer still has them; `heaps` are
 * its main heap and each of its threads', as it answered. What could not be read is named in `error`, never a zero.
 */
export interface ChildProcessMemory {
  name: string;
  pid: number;
  rss_bytes?: number;
  peak_rss_bytes?: number;
  swap_bytes?: number;
  heaps?: WorkerHeapReading[];
  error?: string;
}
/** The name of a child's own main thread among its `heaps`. */
export const MAIN_THREAD_HEAP = "worker-heap:main";

/** The slice of a `node:worker_threads` Worker the sampler needs. */
export type WorkerThread = Pick<Worker, "threadId" | "getHeapStatistics" | "once"> & Partial<Pick<Worker, "cpuUsage">>;
/** A live thread, and where it was spawned: `<module>:<function>` of the frame that called `new Worker`. */
export interface TrackedWorker {
  kind: string;
  thread: WorkerThread;
}

const SELF_MODULE = "worker-heaps";
/** W1-T9370: startWorker constructs serve's workers, so a frame of its module is never the site that asked for one. */
const SPAWN_HELPER_MODULE = "child-entry-argv";
const moduleName = (path: string): string => basename(path).replace(/\.[cm]?[jt]s$/, "");
/**
 * The line esbuild heads each module's code with in a bundle (`// src/lib/read-model-worker.ts`). W1-T8777's worker
 * bundles carry no source map, and every frame inside one names the bundle's file, so the header is what says whose
 * code a bundle line is.
 */
const BUNDLE_MODULE_HEADER = /^\/\/ (\S+\.[cm]?[jt]sx?)$/;
/** Each file's module headers as `[line, module]`, ascending, read once per file; `null` for a file that holds none. */
const bundleHeaders = new Map<string, Array<[number, string]> | null>();
/** The source module a JS file's 1-based `line` lies in when the file is a bundle; undefined when it is not one. */
function bundledModule(file: string, line: number): string | undefined {
  if (!/\.[cm]?js$/.test(file)) return undefined;
  let headers = bundleHeaders.get(file);
  if (headers === undefined) {
    const found: Array<[number, string]> = [];
    try {
      readFileSync(file.startsWith("file:") ? fileURLToPath(file) : file, "utf8").split("\n").forEach((text, at) => {
        const source = BUNDLE_MODULE_HEADER.exec(text)?.[1];
        // A copy: a slice of the file's text would keep the whole bundle (40 MB on 2026-12-05) alive for the process.
        if (source) found.push([at + 1, Buffer.from(moduleName(source)).toString()]);
      });
    } catch {
      // A file that cannot be read is no bundle this thread can see into: its frame keeps the file's own name.
    }
    headers = found.length > 0 ? found : null;
    bundleHeaders.set(file, headers);
  }
  return headers?.findLast(([start]) => start <= line)?.[1];
}

/**
 * `<module>:<function>` of the first frame outside node, this module and the spawn helper: the call that spawned the
 * thread. Raw runtime frames use the unmapped module/function; a bundle's existing module header
 * still names the module its runtime line belongs to. The public string/undefined parser is unchanged.
 */
export function spawnSite(stack: string | undefined): string {
  for (const line of (stack ?? "").split("\n").slice(1)) {
    const frame = /^\s*at (?:(.+?) \()?(.+?):(\d+):\d+\)?$/.exec(line);
    const module = frame ? bundledModule(frame[2], Number(frame[3])) ?? moduleName(frame[2]) : "";
    // A source-mapped frame and import.meta.url can disagree on path and extension; the module name cannot.
    if (!frame || frame[2].startsWith("node:") || module === SELF_MODULE || module === SPAWN_HELPER_MODULE) continue;
    return `${module}:${frame[1] ?? "<module>"}`;
  }
  return "unknown";
}

/**
 * Every worker thread THIS thread spawns from now on, from Node's `worker_threads` channel. A thread
 * spawned inside another thread publishes on that thread's channel: it is sized only when its parent
 * answers for it ({@link askNestedThreadHeaps}).
 */
export function trackWorkerThreads(channel = diagnosticsChannel.channel(WORKER_THREADS_CHANNEL)): { live(): TrackedWorker[]; stop(): void } {
  const live = new Map<number, TrackedWorker>();
  const onSpawn = (message: unknown): void => {
    const thread = (message as { worker?: WorkerThread }).worker;
    if (!thread) return;
    // Preserve the ambient worker-frame budget: only the shared helper adds a frame. Invalid
    // nonnumeric limits previously captured no stack, so they still produce the literal unknown.
    const limit = Error.stackTraceLimit;
    const sites = rawCallSites(typeof limit === "number" ? Math.trunc(limit) + 1 : 0);
    const id = thread.threadId; // an exited Worker reads threadId -1, so the key is taken now
    // String(CallSite) uses V8's raw clause, not Node's mapped Error formatter. Retain only the
    // primitive kind, never CallSite objects (which can reference functions and receivers).
    live.set(id, { kind: spawnSite(`Error\n${sites.map(site => `    at ${String(site)}`).join("\n")}`), thread });
    thread.once("exit", () => void live.delete(id));
  };
  channel.subscribe(onSpawn);
  return { live: () => [...live.values()], stop: () => void channel.unsubscribe(onSpawn) };
}

let processWorkerThreads: ReturnType<typeof trackWorkerThreads> | undefined;
/** The one book for this thread, subscribed on first call: serve calls it before it spawns anything. */
export function workerThreads(): ReturnType<typeof trackWorkerThreads> {
  return (processWorkerThreads ??= trackWorkerThreads());
}

/** `read`'s value, or `late` once `timeoutMs` passes first. The timer is unref'd: a pending read never holds serve open. */
async function within<T>(read: () => Promise<T>, timeoutMs: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([read(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

type ThreadHeap = { bytes: number; used_bytes?: number } | { error: string };

/** A caller's deadline never cancels a native heap request. Keep one until it actually settles. */
interface ThreadHeapRequest { exited: boolean; pending?: Promise<ThreadHeap> }
const threadHeapRequests = new WeakMap<WorkerThread, ThreadHeapRequest>();

async function threadHeap(thread: WorkerThread, timeoutMs: number): Promise<ThreadHeap> {
  const id = thread.threadId;
  const unsized = (why: string): string => `thread ${id} unsized: ${why}`;
  if (typeof thread.getHeapStatistics !== "function") return { error: unsized("this runtime has no worker.getHeapStatistics()") };
  try {
    if (id < 0) return { error: unsized("worker exited") };
    let request = threadHeapRequests.get(thread);
    if (!request) {
      const created: ThreadHeapRequest = { exited: false };
      thread.once("exit", () => { created.exited = true; });
      threadHeapRequests.set(thread, created);
      request = created;
    }
    if (request.exited) return { error: unsized("worker exited") };
    // Later samples report unknown at once: even attaching another timeout race would retain another waiter.
    if (request.pending) return { error: unsized("heap statistics request still pending") };
    const read = async (): Promise<ThreadHeap> => {
      const heap = await thread.getHeapStatistics();
      if (request.exited) return { error: unsized("worker exited") };
      const bytes = heap.total_heap_size + heap.external_memory;
      // A runtime that does not report the used heap leaves it unknown: absent, never NaN or zero.
      return Number.isFinite(heap.used_heap_size) ? { bytes, used_bytes: heap.used_heap_size + heap.external_memory } : { bytes };
    };
    request.pending = read().finally(() => { request.pending = undefined; });
    return await within(() => request.pending!, timeoutMs, { error: unsized(`no heap statistics within ${timeoutMs}ms`) });
  } catch (e) {
    return { error: unsized(String((e as Error)?.message ?? e)) };
  }
}

type ThreadCpu = { cpu_user_us: number; cpu_system_us: number } | { cpu_unmeasured_reason: string };
const threadCpuRequests = new WeakMap<WorkerThread, { exited: boolean; pending: boolean }>();

async function threadCpu(thread: WorkerThread, timeoutMs: number): Promise<ThreadCpu | undefined> {
  // Heap-only adapters need no CPU observation. A real Worker can lack the API on older runtimes.
  if (!(thread instanceof Worker) && !("cpuUsage" in thread)) return undefined;
  const exited = { cpu_unmeasured_reason: "worker exited" };
  if (thread.threadId < 0) return exited;
  const measure = thread.cpuUsage;
  if (typeof measure !== "function") return { cpu_unmeasured_reason: "this runtime has no worker.cpuUsage()" };
  let request = threadCpuRequests.get(thread);
  if (!request) {
    const created = { exited: false, pending: false };
    thread.once("exit", () => { created.exited = true; });
    threadCpuRequests.set(thread, created);
    request = created;
  }
  if (request.exited) return exited;
  // A deadline releases the sample. Later samples neither restart the native read nor wait on it.
  if (request.pending) return { cpu_unmeasured_reason: "CPU request still pending" };
  request.pending = true;
  const cpu = await within(async (): Promise<ThreadCpu> => {
    try {
      const { user, system } = await measure.call(thread);
      if (!Number.isSafeInteger(user) || user < 0 || !Number.isSafeInteger(system) || system < 0) {
        return { cpu_unmeasured_reason: "invalid CPU counters" };
      }
      return { cpu_user_us: user, cpu_system_us: system };
    } catch (error) {
      return { cpu_unmeasured_reason: `worker.cpuUsage() failed: ${String((error as Error)?.message ?? error)}` };
    } finally {
      request.pending = false;
    }
  }, timeoutMs, { cpu_unmeasured_reason: `no CPU counters within ${timeoutMs}ms` });
  return request.exited || thread.threadId < 0 ? exited : cpu;
}

/** Each thread that answers for the threads it spawned, keyed by its Worker: dropped with it. */
const nestedHeapReaders = new WeakMap<WorkerThread, (timeoutMs: number, unanswered: WorkerHeapReading[]) => Promise<WorkerHeapReading[]>>();

/**
 * Serve's side of a thread that spawns threads of its own: {@link readWorkerHeaps} posts it a
 * {@link THREAD_HEAPS_REQUEST} beside its own heap read. Returns the thread's message filter: true
 * for an answer, which it settles. Every request releases its resolver on answer, timeout or post failure.
 */
export function askNestedThreadHeaps(thread: WorkerThread & Pick<Worker, "postMessage">): (msg: unknown) => boolean {
  const asker = threadHeapsAsker((request) => thread.postMessage(request));
  nestedHeapReaders.set(thread, async (timeoutMs, unanswered) => (await asker.ask(timeoutMs)) ?? unanswered);
  return asker.settle;
}

/** The asking half alone, for whatever `post` reaches: a thread, or (W1-T18664) a child process. `ask` is undefined when nobody answered in time. */
export function threadHeapsAsker(post: (request: { type: typeof THREAD_HEAPS_REQUEST; id: number; timeoutMs: number }) => void): {
  ask(timeoutMs: number): Promise<WorkerHeapReading[] | undefined>;
  settle(msg: unknown): boolean;
} {
  const waiting = new Map<number, (readings: WorkerHeapReading[]) => void>();
  let asked = 0;
  return {
    ask: async (timeoutMs) => {
      const id = ++asked;
      try {
        return await within<WorkerHeapReading[] | undefined>(() => new Promise<WorkerHeapReading[]>((resolve) => {
          waiting.set(id, resolve);
          post({ type: THREAD_HEAPS_REQUEST, id, timeoutMs });
        }), timeoutMs, undefined);
      } finally {
        waiting.delete(id);
      }
    },
    settle: (msg) => {
      const answer = msg as Partial<ThreadHeapsAnswer> | undefined;
      if (answer?.type !== THREAD_HEAPS_ANSWER || answer.id === undefined) return false;
      waiting.get(answer.id)?.(answer.readings ?? []);
      waiting.delete(answer.id);
      return true;
    },
  };
}

/**
 * The spawned side: answers a {@link THREAD_HEAPS_REQUEST} with `book`'s heaps, read in half the
 * asker's budget so a stuck grandchild is named by this answer, not lost to the asker's timeout.
 * `holds` names what a thread it spawned holds (W1-T9403); `own` adds this thread's own heap. True when `msg` was one.
 */
export function answerThreadHeaps(
  port: { postMessage(value: unknown): void },
  msg: unknown,
  book: Pick<ReturnType<typeof trackWorkerThreads>, "live"> = workerThreads(),
  holds?: ThreadHoldsReader,
  clock: Clock = systemClock,
  own?: () => WorkerHeapReading,
): boolean {
  const request = msg as { type?: unknown; id?: number; timeoutMs?: number } | undefined;
  if (request?.type !== THREAD_HEAPS_REQUEST) return false;
  const timeoutMs = Math.floor((request.timeoutMs ?? WORKER_HEAP_TIMEOUT_MS) / 2);
  void readWorkerHeaps(book.live(), timeoutMs, holds, clock).then((readings) => port.postMessage({ type: THREAD_HEAPS_ANSWER, id: request.id, readings: own ? [own(), ...readings] : readings }));
  return true;
}

/** This thread's own heap, as one more reading: a child process answers with it, since no parent can read it. */
export function ownHeapReading(): WorkerHeapReading {
  const heap = getHeapStatistics();
  return { name: MAIN_THREAD_HEAP, kind: "worker-heap", entries: 1, bytes: heap.total_heap_size + heap.external_memory, used_bytes: heap.used_heap_size + heap.external_memory };
}

const PROC_FIELDS = { rss_bytes: "VmRSS", peak_rss_bytes: "VmHWM", swap_bytes: "VmSwap" } as const;

/**
 * W1-T18664: one child process's memory. `ask` posts it a {@link THREAD_HEAPS_REQUEST}; {@link threadHeapsAsker}
 * settles the answer. The ask waits at most `timeoutMs`, and either one failing leaves the other's figures.
 */
export async function readChildProcessMemory(
  child: { name: string; pid: number; ask: (timeoutMs: number) => Promise<WorkerHeapReading[] | undefined> },
  opts: { timeoutMs?: number; readStatus?: (pid: number) => string } = {},
): Promise<ChildProcessMemory> {
  const timeoutMs = opts.timeoutMs ?? WORKER_HEAP_TIMEOUT_MS;
  const memory: ChildProcessMemory = { name: child.name, pid: child.pid };
  const errors: string[] = [];
  try {
    const heaps = await child.ask(timeoutMs);
    if (heaps) memory.heaps = heaps;
    else errors.push(`no thread heaps within ${timeoutMs}ms`);
  } catch (e) {
    // deliberate: the row names this failure in `error` and keeps the resident sizes read below.
    errors.push(`thread heaps unread: ${String((e as Error)?.message ?? e)}`);
  }
  try {
    const status = (opts.readStatus ?? ((pid) => readFileSync(`/proc/${pid}/status`, "utf8")))(child.pid);
    for (const [field, label] of Object.entries(PROC_FIELDS)) {
      const kb = new RegExp(`^${label}:\\s+(\\d+) kB$`, "m").exec(status)?.[1];
      if (kb === undefined) errors.push(`${label} absent`);
      else memory[field as keyof typeof PROC_FIELDS] = Number(kb) * 1024;
    }
  } catch (e) {
    // deliberate: the row names this failure in `error` and keeps the heaps the child answered.
    errors.push(`status unread: ${String((e as Error)?.message ?? e)}`);
  }
  if (errors.length > 0) memory.error = errors.join("; ");
  return memory;
}

/** What `thread` says of the threads it spawned; one that does not answer in time is named unsized, never read as none. */
async function nestedHeaps({ kind, thread }: TrackedWorker, timeoutMs: number): Promise<WorkerHeapReading[]> {
  const ask = nestedHeapReaders.get(thread);
  if (!ask) return [];
  const unanswered: WorkerHeapReading = {
    name: `${WORKER_HEAP_PREFIX}inside:${kind}`, kind: "worker-heap", entries: 0, bytes: 0,
    error: `thread ${thread.threadId}'s own threads unsized: no answer within ${timeoutMs}ms`,
  };
  return ask(timeoutMs, [unanswered]);
}

/**
 * Each live thread's committed heap plus its external memory (`bytes`), and its used heap plus its
 * external memory (`used_bytes`), grouped as one `worker-heap:<kind>` reading per spawn site with a
 * part per thread. A thread that cannot be read is named in `error`, counts 0 bytes and has no
 * `used_bytes`, so its heap stays in `unattributed_bytes` rather than vanishing. `holds` names what a
 * thread holds, on its part. The threads a tracked thread spawned join under their own spawn site, as
 * that thread answered for them.
 */
export async function readWorkerHeaps(
  workers: readonly TrackedWorker[],
  timeoutMs = WORKER_HEAP_TIMEOUT_MS,
  holds?: ThreadHoldsReader,
  clock: Clock = systemClock,
): Promise<WorkerHeapReading[]> {
  const [heaps, nested] = await Promise.all([
    Promise.all(workers.map(async ({ kind, thread }) => {
      const threadId = thread.threadId;
      const [heap, cpu] = await Promise.all([threadHeap(thread, timeoutMs), threadCpu(thread, timeoutMs)]);
      return { kind, threadId, cpu, ...heap };
    })),
    Promise.all(workers.map((worker) => nestedHeaps(worker, timeoutMs))),
  ]);
  const own = heaps.map((heap): WorkerHeapReading => {
    const bytes = "bytes" in heap ? heap.bytes : 0;
    const used = "used_bytes" in heap && heap.used_bytes !== undefined ? { used_bytes: heap.used_bytes } : {};
    const observation = holds?.(heap.threadId);
    const snapshot = observation && Object.hasOwn(observation, "holds") && Object.hasOwn(observation, "observedAt")
      && ((observation as ThreadHoldsSnapshot).observedAt === undefined || typeof (observation as ThreadHoldsSnapshot).observedAt === "number")
      ? observation as ThreadHoldsSnapshot : undefined;
    const held = snapshot?.holds ?? observation as ThreadHolds | undefined;
    const attribution: Partial<WorkerHeapPart> = {};
    if (held) {
      attribution.holds = held;
      const age = snapshot?.observedAt === undefined ? undefined : clock.now() - snapshot.observedAt;
      if (age !== undefined && Number.isFinite(age) && age >= 0) attribution.holds_age_ms = age;
      else attribution.holds_age_reason = "holder report time unavailable or ahead of sample clock";
      if ("used_bytes" in heap && heap.used_bytes !== undefined) {
        const named = Object.values(held).reduce((sum, hold) => sum + (typeof hold.bytes === "number" && Number.isFinite(hold.bytes) && hold.bytes >= 0 ? hold.bytes : 0), 0);
        attribution.unattributed_used_bytes = heap.used_bytes - named;
        attribution.unattributed_used_basis = "used-heap-less-named-payload-estimates-not-exclusive-v8";
        if (Object.values(held).some(hold => hold.bytes === undefined)) attribution.unattributed_used_reason = "partial attribution: named unsized holders remain; payload estimates may overlap";
      } else attribution.unattributed_used_reason = "used heap unavailable; residual not measured";
    }
    return {
      name: `${WORKER_HEAP_PREFIX}${heap.kind}`, kind: "worker-heap", entries: 1, bytes, ...used,
      parts: { [`thread-${heap.threadId}`]: { entries: 1, bytes, ...used, ...attribution, ...heap.cpu } }, ...("error" in heap ? { error: heap.error } : {}),
    };
  });
  const readings = new Map<string, WorkerHeapReading & { parts: Record<string, WorkerHeapPart> }>();
  for (const part of [...own, ...nested.flat()]) {
    const reading = readings.get(part.name) ?? { name: part.name, kind: "worker-heap" as const, entries: 0, bytes: 0, parts: {} };
    reading.entries += part.entries;
    reading.bytes += part.bytes;
    if (part.used_bytes !== undefined) reading.used_bytes = (reading.used_bytes ?? 0) + part.used_bytes;
    Object.assign(reading.parts, part.parts);
    if (part.error) reading.error = reading.error ? `${reading.error}; ${part.error}` : part.error;
    readings.set(part.name, reading);
  }
  return [...readings.values()];
}
