/**
 * lib/daemon-heap-profiler.ts — THE DAEMON NAMES THE CODE THAT ALLOCATED WHAT ITS HEAP STILL HOLDS.
 * Why: on 2026-12-03 every core boot's post-collection heap floor rose about 0.9 GiB/h, and the census (W1-T9647)
 * attributed about 0.6 GiB of it to holders it counts. A holder census names only what it was taught to count; the
 * rest has no name. The operator allowed a sampling heap profiler in the live daemon on 2026-12-04, an exception to
 * the census module's no-inspector rule that this module, not the census, carries.
 *
 * LIVE: {@link startDaemonHeapProfiler} opens one inspector session on the daemon's own thread and starts V8's
 * sampling heap profiler. V8 samples an allocation about once per sampling interval of allocated bytes and keeps
 * each sample only while its object lives, so a profile is the LIVE heap, attributed to the stacks that allocated it.
 * Every {@link DAEMON_HEAP_PROFILE_MS} it writes one `daemon.heap_profile` row: the self frames holding the live
 * sampled bytes (each with the script callers that reached it), ranked, and the frames whose bytes grew since the
 * previous row, ranked by growth. Each list runs until it covers {@link HEAP_PROFILE_COVERED_SHARE} of its total,
 * so its length follows the profile, not a picked count. No snapshot, no forced collection, nothing on disk.
 * IT CANNOT TAKE DOWN THE DAEMON: any inspector failure writes `daemon.heap_profile_failed` with its reason and stops
 * the profiler for the boot.
 */

import { performance } from "node:perf_hooks";

export const DAEMON_HEAP_PROFILE_STEP = "daemon.heap_profile";
export const DAEMON_HEAP_PROFILE_FAILED_STEP = "daemon.heap_profile_failed";
/** How often a row is written: five census samples (`DAEMON_MEMORY_SAMPLE_MS`), so growth shows between rows. */
export const DAEMON_HEAP_PROFILE_MS = 900_000;
/** Each ranked list names frames until they hold this share of its total: the frames that explain it, however many. */
export const HEAP_PROFILE_COVERED_SHARE = 0.9;

/** The parts of the inspector's `HeapProfiler.SamplingHeapProfileNode` this module reads. */
export interface SamplingHeapNode {
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
  selfSize: number;
  children: SamplingHeapNode[];
}

/** One self frame's live sampled bytes, and the script frames that called into it on its heaviest path. */
export interface HeapProfileFrame {
  frame: string;
  live_bytes: number;
  callers: string[];
}

export interface HeapProfileGrowth {
  frame: string;
  grew_bytes: number;
  live_bytes: number;
}

/** A frame named as `function url:line:column`; an anonymous one as `(anonymous)`. Lines and columns count from 1. */
export function heapFrameName(callFrame: SamplingHeapNode["callFrame"]): string {
  const fn = callFrame.functionName || "(anonymous)";
  if (!callFrame.url) return fn;
  return `${fn} ${callFrame.url}:${callFrame.lineNumber + 1}:${callFrame.columnNumber + 1}`;
}

/** A script frame (one with a url) is code someone can change; a native or root frame is not. */
function isScriptFrame(node: SamplingHeapNode): boolean {
  return node.callFrame.url !== "";
}

/**
 * Folds a sampling profile into live sampled bytes per self frame. Each frame keeps the script callers above it on the
 * path that held the most of its bytes, nearest first: the self frame is often a shared leaf (`JSON.parse`, a
 * map insert), and its callers say whose data it is.
 */
export function foldHeapProfile(head: SamplingHeapNode): Map<string, HeapProfileFrame> {
  const frames = new Map<string, HeapProfileFrame>();
  const heaviest = new Map<string, number>();
  const visit = (node: SamplingHeapNode, path: readonly string[]): void => {
    const name = heapFrameName(node.callFrame);
    if (node.selfSize > 0) {
      const frame = frames.get(name) ?? { frame: name, live_bytes: 0, callers: [] };
      frame.live_bytes += node.selfSize;
      if (node.selfSize > (heaviest.get(name) ?? 0)) {
        heaviest.set(name, node.selfSize);
        frame.callers = [...path].reverse();
      }
      frames.set(name, frame);
    }
    const below = isScriptFrame(node) ? [...path, name] : path;
    for (const child of node.children) visit(child, below);
  };
  visit(head, []);
  return frames;
}

/** The leading items, by `size`, until they hold `share` of the positive total. */
function covering<T>(items: readonly T[], size: (item: T) => number, share: number): T[] {
  const ranked = items.filter((item) => size(item) > 0).sort((a, b) => size(b) - size(a));
  const total = ranked.reduce((sum, item) => sum + size(item), 0);
  const out: T[] = [];
  let held = 0;
  for (const item of ranked) {
    if (held >= total * share) break;
    out.push(item);
    held += size(item);
  }
  return out;
}

/** One row's body: the live frames that cover the sampled heap, and the frames that grew since `previous`. */
export function rankHeapProfile(
  current: ReadonlyMap<string, HeapProfileFrame>, previous?: ReadonlyMap<string, HeapProfileFrame>,
  share = HEAP_PROFILE_COVERED_SHARE,
): Record<string, unknown> {
  const all = [...current.values()];
  const sampled = all.reduce((sum, frame) => sum + frame.live_bytes, 0);
  const row: Record<string, unknown> = {
    sampled_live_bytes: sampled,
    frames_total: all.length,
    covered_share: share,
    top: covering(all, (frame) => frame.live_bytes, share),
  };
  if (previous) {
    const growth: HeapProfileGrowth[] = all.map((frame) => ({
      frame: frame.frame, grew_bytes: frame.live_bytes - (previous.get(frame.frame)?.live_bytes ?? 0), live_bytes: frame.live_bytes,
    }));
    const before = [...previous.values()].reduce((sum, frame) => sum + frame.live_bytes, 0);
    row.grew_bytes = sampled - before;
    row.grew = covering(growth, (item) => item.grew_bytes, share);
  }
  return row;
}

/** The inspector calls the profiler makes, as a promise per command. */
export interface HeapProfilerSession {
  post(method: string, params?: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

/** The real session: the daemon's own thread, connected once. */
export function openInspectorSession(): HeapProfilerSession {
  const inspector = process.getBuiltinModule("node:inspector");
  const session = new inspector.Session();
  session.connect();
  return {
    post: (method, params) => new Promise((resolve, reject) => {
      session.post(method, params ?? {}, (error: Error | null, result?: unknown) => (error ? reject(error) : resolve(result)));
    }),
    close: () => session.disconnect(),
  };
}

export interface DaemonHeapProfilerOptions {
  log: (step: string, extra: Record<string, unknown>) => void;
  intervalMs?: number;
  /** The rows' steps; the daemon's unless another process names its own (serve-heap-profile.ts). */
  steps?: { profile: string; failed: string };
  /** Rows to write before the profiler stops itself; without it, it goes on until it is stopped. */
  readings?: number;
  /** Adds to a row, or names its frames, before it is written. */
  describe?: (row: Record<string, unknown>) => Record<string, unknown>;
  openSession?: () => HeapProfilerSession;
  monotonicMs?: () => number;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => unknown };
  clearTimer?: (timer: { unref?: () => unknown }) => void;
}

function reasonOf(error: unknown): string {
  return String((error as Error)?.message ?? error).slice(0, 200);
}

/**
 * Starts sampling and writes a `daemon.heap_profile` row every interval, the next scheduled only after this one is
 * written. The first failure writes `daemon.heap_profile_failed` and stops the profiler. Returns the stop.
 */
export function startDaemonHeapProfiler(opts: DaemonHeapProfilerOptions): () => void {
  const intervalMs = opts.intervalMs ?? DAEMON_HEAP_PROFILE_MS;
  const monotonicMs = opts.monotonicMs ?? (() => performance.now());
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((timer: { unref?: () => unknown }) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const steps = opts.steps ?? { profile: DAEMON_HEAP_PROFILE_STEP, failed: DAEMON_HEAP_PROFILE_FAILED_STEP };
  let left = opts.readings ?? Infinity;
  let stopped = false;
  let timer: { unref?: () => unknown } | undefined;
  let session: HeapProfilerSession | undefined;
  let previous: Map<string, HeapProfileFrame> | undefined;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimer(timer);
    const open = session;
    session = undefined;
    // A refused stop is written, then the session closes either way: closing it ends the sampling with it.
    if (open) void open.post("HeapProfiler.stopSampling").then(() => open.close(), (error: unknown) => {
      opts.log(steps.failed, { stage: "stop", reason: reasonOf(error) });
      open.close();
    });
  };
  const recordError = (stage: string, error: unknown): void => {
    if (stopped) return;
    opts.log(steps.failed, { stage, reason: reasonOf(error) });
    stop();
  };
  const schedule = (): void => {
    if (stopped) return;
    timer = setTimer(() => void tick(), intervalMs);
    timer.unref?.();
  };
  const tick = async (): Promise<void> => {
    if (stopped || !session) return;
    try {
      const began = monotonicMs();
      const { profile } = await session.post("HeapProfiler.getSamplingProfile") as { profile: { head: SamplingHeapNode } };
      const read_ms = Math.round(monotonicMs() - began);
      const current = foldHeapProfile(profile.head);
      if (stopped) return;
      const row = { ...rankHeapProfile(current, previous), read_ms };
      opts.log(steps.profile, opts.describe?.(row) ?? row);
      previous = current;
      if (--left <= 0) return stop();
    } catch (error) {
      recordError("read", error);
      return;
    }
    schedule();
  };
  try {
    session = (opts.openSession ?? openInspectorSession)();
  } catch (error) {
    recordError("open", error);
    return stop;
  }
  session.post("HeapProfiler.startSampling").then(schedule, (error) => recordError("start", error));
  return stop;
}
