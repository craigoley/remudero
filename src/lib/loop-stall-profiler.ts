/**
 * lib/loop-stall-profiler.ts — W1-T7746: profile an unattributed loop stall WHILE it is happening.
 * Why: W1-T7746 records the 2026-10-10 stalls with no sync spawn to blame.
 *
 * A sampler on the blocked loop records nothing until the block clears ({@link reportLoopLag}). So the
 * watchdog runs in a worker thread. The main loop bumps a shared heartbeat counter each turn. When it has
 * been still past the onset (W1-T12753), the worker opens `inspector.Session.connectToMainThread()` and starts V8's
 * sampling profiler. The inspector reaches a busy main thread through an interrupt, so the profile samples
 * the stall itself. It stops when the heartbeat moves again; at most one stall is profiled at a time.
 *
 * THE RECORDER MUST NOT LENGTHEN THE STALL (W1-T17770): V8 walks the main thread's whole heap to start a profile when
 * no other one is open, about 1.2 s per GB, inside the stall being recorded. So the first stall of a boot also opens
 * a HELD profile, and the sampler then STAYS ON between stalls: every later start finds it open and skips the walk.
 * The held profile is replaced every {@link LOOP_STALL_HELD_PROFILE_MS}, the new one opened before the old one closes,
 * so its samples stay bounded and no walk returns. That goes on inside a stall, which can outlast the period: only a
 * single native call that holds the main thread delays it, as it delays every inspector command.
 *
 * WHERE THE MAIN THREAD'S CPU GOES (W1-T19097): V8 hands each closed held profile to this session, stalls and all. A loop
 * whose steps name a `cpu` row adds them up ({@link foldThreadUse}) and writes one row every {@link THREAD_USE_ROW_MS}.
 * A stall comes first: while one is open a closed profile waits, and only the newest waits (`unread_ms` counts the rest).
 *
 * A STUCK SAMPLER IS LET GO (W1-T17892): V8's sampler thread can find a sample ordered after a code event it never got.
 * It then spins on that sample, a whole core, and every later profile is empty. It ends only when no profile is open,
 * so a stall whose last chunk came back without one sample closes the held profile too. The next stall opens both anew.
 *
 * THE BOUND IS DERIVED, NOT PICKED ({@link loopStallBoundMs}): the daemon's interval plus a quantile of the
 * lags it has observed in this process. Before the daemon's first tick there is no bound and no watchdog.
 * MEMORY STAYS BOUNDED: a stall that never ends is profiled in chunks one bound long. W1-T9361: each chunk is
 * FOLDED into a per-frame aggregate before it is released ({@link foldStallChunk}), so the row attributes the whole
 * profiled stall and the aggregate grows with the distinct frames the stall ran, never with its length. No
 * profile is written to disk. The row says how much of the lag it profiled (`profiled_ms`, `unprofiled_ms`), names
 * each top self frame's nearest script CALLER from the profile's node tree, and ranks the callers themselves.
 * IT CANNOT TAKE DOWN THE LOOP IT WATCHES: any inspector or watchdog failure writes
 * `daemon.loop_stall_profile_failed` with its reason and disables the watchdog for the boot.
 * W1-T10074: serve runs the same profiler under its own step names ({@link LoopStallProfilerOptions.steps}).
 *
 * RAN OR WAITED: a sample says where the thread was, not that it ran. A thread that waits for a CPU, or for a page to
 * come back from disk, is sampled in whatever it was doing, so a starved loop reads as many slightly slow functions. The
 * row therefore holds the thread's own CPU and its wait for a CPU over the stall ({@link readThreadTime}).
 *
 * A V8 LIMIT: a frame on-stack-replaced BEFORE the profile began has its samples credited to its caller.
 * A spin that keeps calling functions is named correctly, which is the shape of a scanner spin.
 */

import { threadName } from "./thread-names.js";
import { readFileSync } from "node:fs";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { performance } from "node:perf_hooks";

/** A synchronous child-process call long enough to name when it froze the loop (W1-T5718). */
export interface SyncSpawnEntry {
  via: string;
  command: string;
  first_arg?: string;
  duration_ms: number;
  /** The first frame outside the shared spawn leaves: the code that reached the leaf (W1-T7745). */
  caller?: string;
  /** The shared leaf the spawn went through (`hostWorktreeGit`, `ghExecFile`…), when one was on the stack. */
  leaf?: string;
  /** True when no frame outside the leaves was on the stack, so `caller` is the leaf itself. */
  caller_is_leaf?: true;
  /** W1-T9577: for an anonymous `caller`, the named functions that reached it (`callerChain`), so it is named. */
  caller_chain?: string[];
}

/** W1-T9577: one caller's share of a window — EVERY sync spawn it made, whatever each one's length. */
export interface SyncSpawnCallerTotal {
  caller?: string;
  caller_chain?: string[];
  leaf?: string;
  caller_is_leaf?: true;
  total_ms: number;
  calls: number;
}

/** What one `daemon.loop_lag` row reads about its own interval: the longest spawn and the total sync-spawn time. */
export interface LagIntervalReading {
  top: SyncSpawnEntry | undefined;
  sync_spawn_ms: number;
  /** W1-T9577: present once the interval spawned — its callers by total, and the time none of them holds. */
  by_caller?: SyncSpawnCallerTotal[];
  unnamed_ms?: number;
  /** W1-T9754: present once the interval made an ASYNC spawn — the time those held the loop inside the spawn
   *  call itself (the fork), and their callers by that total. An idle interval reads as before. */
  async_spawn_sync_ms?: number;
  async_by_caller?: SyncSpawnCallerTotal[];
}

export type StallLog = (step: string, extra?: Record<string, unknown>, recoveredAtMs?: number) => void;

/** One tick's lateness as the daemon measured it: the input the bound is a quantile of. */
export interface LoopLagReading {
  lagMs: number;
  intervalMs: number;
}

/** What the calling thread has used and waited for since it started. A stall's share is the difference of two readings. */
export interface ThreadTime {
  cpuMs: number;
  /** Ready to run, with no CPU free. Undefined where the kernel does not say. */
  queuedMs?: number;
  /** Pages read back from disk or swap, by EVERY thread of the process: Linux gives Node no count for one thread. */
  majorFaults: number;
}

/** The calling thread's {@link ThreadTime}. A reading takes about 3 microseconds. `schedstat` holds the thread's time on a CPU
 *  and its time in the run queue, in nanoseconds; macOS has no such file, and some Linux kernels leave it at zero. */
export function readThreadTime(schedstat = "/proc/thread-self/schedstat"): ThreadTime {
  const { user, system } = process.threadCpuUsage();
  const time: ThreadTime = { cpuMs: (user + system) / 1000, majorFaults: process.resourceUsage().majorPageFault };
  try {
    const [ranNs, queuedNs] = readFileSync(schedstat, "utf8").trim().split(" ").map(Number);
    if (ranNs! > 0 && queuedNs! >= 0) time.queuedMs = queuedNs! / 1e6;
  } catch (error) {
    // Reason: no such file means the wait is unknown. The field stays out, so it is never read as a wait of zero.
    void error;
  }
  return time;
}

/** The fields a stall row takes from the readings on either side of it. They span one heartbeat gap, so up to one ordinary
 *  heartbeat period of running is inside them. */
function threadTimeFields(before: ThreadTime, after: ThreadTime): Record<string, number> {
  return {
    cpu_ms: Math.round(after.cpuMs - before.cpuMs),
    ...(before.queuedMs === undefined || after.queuedMs === undefined ? {} : { run_queue_ms: Math.round(after.queuedMs - before.queuedMs) }),
    process_major_faults: after.majorFaults - before.majorFaults,
  };
}

/** The share of observed lags that counts as ordinary. A stall must outlast this quantile of them. */
export const LOOP_STALL_LAG_QUANTILE = 0.9;
/** How many recent lags the quantile is taken over. The oldest drops out first. */
export const LOOP_STALL_LAG_HISTORY = 128;
/** How many self-time frames a `daemon.loop_stall_profile` row names. */
export const LOOP_STALL_TOP_FRAMES = 5;
/** Heartbeats per daemon interval. The watchdog sees a still loop within a quarter interval of the bound. */
export const LOOP_STALL_HEARTBEATS_PER_INTERVAL = 4;
/** W1-T12753: the silence after which the first chunk starts, whatever the learned bound (never later than it).
 *  A 101 s bound left the first 101 s of a 118 s stall unprofiled. */
export const LOOP_STALL_PROFILE_ONSET_MS = 1_000;
/** W1-T12753: heartbeats per onset, so an ordinary gap between two beats is never read as a stall. */
const HEARTBEATS_PER_ONSET = 4;
/** W1-T17770: one interval for the boot, since V8 refuses a new one while a profile is open. The sampler runs between
 *  stalls too: an idle loop pays 0.006 cores at 10 ms and 0.042 at V8's own 1 ms, and a 1 s chunk still has 100 samples. */
const SAMPLING_INTERVAL_US = 10_000;
/** W1-T17770: how long one held profile collects before the next replaces it: about 6,000 samples. */
export const LOOP_STALL_HELD_PROFILE_MS = 60_000;
/** How many heartbeats the main thread remembers, to find the one that closed a profiled stall. */
const BEATS_KEPT = 64;

/** Slots of the shared heartbeat buffer. */
const BEAT = 0;
const BOUND = 1;
const PERIOD = 2;
const ONSET = 3;

/** THE BOUND: the daemon's interval plus the {@link LOOP_STALL_LAG_QUANTILE} quantile of the observed lags. */
export function loopStallBoundMs(intervalMs: number, lagsMs: readonly number[]): number {
  const sorted = lagsMs.map((lag) => Math.max(0, lag)).sort((a, b) => a - b);
  const rank = Math.ceil(LOOP_STALL_LAG_QUANTILE * sorted.length) - 1;
  const ordinaryLagMs = sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
  return Math.round(intervalMs + ordinaryLagMs);
}

/** Where a frame is: `line` is 1-based; 0 means no source line. */
export interface StallFrameRef {
  function: string;
  url: string;
  line: number;
  /** The source module a BUNDLED frame came from (`src/lib/ledger-union.ts`), read from the bundle's own module
   *  markers ({@link bundleSourceModules}). Absent for a frame whose url already names its source (tsx). */
  module?: string;
}

/** BACKSTOP: 256 is an explicit per-chain storage ceiling, a policy bound rather than a workload-derived threshold.
 * It bounds lifetime state to the first 256 distinct chains; retained sites keep exact totals.
 * Later sites share aggregate totals in overflow but lose per-site ranking, even when heavier than retained sites. */
export const LOOP_STALL_ATTRIBUTION_MAX_CHAINS = 256;

interface StallAttributionTime {
  stalls: number;
  total_ms: number;
  longest_ms: number;
}

type StallAttributionChain = Pick<StallFrameRef, "function" | "url" | "line"> & StallAttributionTime;

export interface LoopStallAttribution {
  stalls: number;
  blocked_ms: number;
  chains: readonly StallAttributionChain[];
  unexplained_ms: number;
  overflow: StallAttributionTime;
}

const EMPTY_STALL_ATTRIBUTION: LoopStallAttribution = {
  stalls: 0, blocked_ms: 0, chains: [], unexplained_ms: 0, overflow: { stalls: 0, total_ms: 0, longest_ms: 0 },
};

function addStallTime(prior: StallAttributionTime | undefined, lagMs: number): StallAttributionTime {
  return {
    stalls: (prior?.stalls ?? 0) + 1,
    total_ms: (prior?.total_ms ?? 0) + lagMs,
    longest_ms: Math.max(prior?.longest_ms ?? 0, lagMs),
  };
}

/** Credit the whole lag to its leading chain. Unexplained profile time is a separate measurement. */
export function foldLoopStallProfile(
  prior: LoopStallAttribution | undefined, row: Record<string, unknown>,
): LoopStallAttribution | undefined {
  const lagMs = row.lag_ms;
  if (typeof lagMs !== "number" || !Number.isFinite(lagMs) || lagMs < 0) return prior;
  const fold = prior ?? EMPTY_STALL_ATTRIBUTION;
  const frame: StallFrameRef | undefined = Array.isArray(row.top_chains) ? row.top_chains[0]?.innermost : undefined;
  const unexplained = row.unexplained_ms;
  const next = {
    ...fold,
    stalls: fold.stalls + 1,
    blocked_ms: fold.blocked_ms + lagMs,
    unexplained_ms: fold.unexplained_ms + (typeof unexplained === "number" && Number.isFinite(unexplained)
      ? unexplained : frame === undefined ? lagMs : 0),
  };
  if (frame === undefined) return next;

  const { function: name, url, line } = frame;
  const index = fold.chains.findIndex((chain) => chain.function === name && chain.url === url && chain.line === line);
  // Keep exact lifetime totals for the first sites seen. All later sites share a single overflow entry.
  if (index < 0 && fold.chains.length >= LOOP_STALL_ATTRIBUTION_MAX_CHAINS) {
    return { ...next, overflow: addStallTime(fold.overflow, lagMs) };
  }
  const chains = [...fold.chains];
  chains[index < 0 ? chains.length : index] = { function: name, url, line, ...addStallTime(chains[index], lagMs) };
  return { ...next, chains: chains.sort((a, b) => b.total_ms - a.total_ms) };
}

/** One frame of a stall profile row, ordered by self time. */
export interface StallFrame extends StallFrameRef {
  self_ms: number;
  /** W1-T9361: the nearest script frame below it on the stack (see {@link LOOP_STALL_FORWARDING_FRAMES}), so a
   *  native leaf such as `readFileUtf8` or `spawn` names the code that called it. Absent when none was. */
  caller?: StallFrameRef;
  /** W1-T9361: the outermost `node:` builtin between the frame and its caller — the API the caller entered
   *  (`spawnSync`, `execFileSync`, `readFileSync`, `execFile`), so a sync child is told from an async one. */
  via?: string;
}

/** W1-T9361: a script frame's total time — its own and everything it called — in the profiled stall. */
export interface StallInclusiveFrame extends StallFrameRef {
  total_ms: number;
}

/** W1-T9361: a caller's share of the profiled stall. */
export interface StallCaller extends StallFrameRef {
  self_ms: number;
}

/** The parts of a V8 `Profiler.Profile` this reads. */
export interface CpuProfile {
  nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber?: number }; children?: number[] }[];
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
}

/** Where each module of a bundle begins: the bundle's 1-based line of each `// <path>` marker esbuild writes above a
 *  module's code (src/, scripts/, packages/, a bundled .json too), ascending, beside that module's path. A marker is a
 *  line holding one slash-separated path with an extension and nothing else, so a template-literal line of prose that
 *  starts with `// ` (the bundle holds a few) is never one. */
export interface BundleSourceModules {
  lines: number[];
  paths: string[];
}

/**
 * Index a bundle's module markers, so a frame in `dist/child-entries/run-task.mjs` can be named by the module it came
 * from. The built daemon runs one bundle (ADR 0006), so every frame's url is the bundle's: without this, no
 * {@link LOOP_STALL_FORWARDING_FRAMES} entry could match and the row would name read-plane's spawn meter or
 * ledger-union's gunzip wrapper instead of their callers (observed in the 2026-12-12 rows). Scans for line starts,
 * never splits, so a 21 MB bundle is one pass and no line array.
 * TRAP: the watchdog worker runs THIS function from its source text, like {@link foldStallChunk}: it may reference
 * nothing outside itself and declares no named inner function.
 */
export function bundleSourceModules(text: string): BundleSourceModules {
  const index: BundleSourceModules = { lines: [], paths: [] };
  let line = 1;
  for (let start = 0; start < text.length;) {
    const end = text.indexOf("\n", start);
    const stop = end < 0 ? text.length : end;
    if (text.startsWith("// ", start)) {
      const path = text.slice(start + 3, stop).trim();
      if (/^[\w@.+-]+(?:\/[\w@.+-]+)+\.[A-Za-z0-9]+$/.test(path)) {
        index.lines.push(line);
        index.paths.push(path);
      }
    }
    if (end < 0) break;
    start = end + 1;
    line++;
  }
  // A piece cut from the text keeps all of it alive: 49 MB for the daemon's bundle, measured. The copy keeps only the pieces.
  return structuredClone(index);
}

/**
 * The names of a bundle's functions that V8 calls anonymous, by `<1-based line>:<0-based column>` of the function's start. esbuild's
 * keepNames wraps each `const finish = (…) => …` as `finish = __name((…) => …, "finish")`, and V8 names a function only when it is
 * assigned directly. OBSERVED 2026-12-26: 11,063 lines of the daemon's bundle hold one, so its costliest rows read "(anonymous)".
 * TRAP: the watchdog worker runs THIS function from its source text, like {@link foldStallChunk}: it may reference
 * nothing outside itself and declares no named inner function.
 */
export function bundleFunctionNames(text: string): Map<string, string> {
  const names = new Map<string, string>();
  const keepNameCall = "__name(";
  let line = 1;
  let lineStart = 0;
  for (let hit = text.indexOf(keepNameCall); hit >= 0; hit = text.indexOf(keepNameCall, hit + keepNameCall.length)) {
    for (let end = text.indexOf("\n", lineStart); end >= 0 && end < hit; end = text.indexOf("\n", lineStart)) {
      line++;
      lineStart = end + 1;
    }
    const before = /(?:([\w$]+)|"([^"\\]+)")\s*[:=]\s*(?:\/\* @__PURE__ \*\/ )?$/.exec(text.slice(Math.max(lineStart, hit - 200), hit));
    if (before === null) continue;
    // V8 places a function expression at its parameters, and an arrow at its first character.
    const keyword = /^(?:async )?function\*?/.exec(text.slice(hit + keepNameCall.length, hit + keepNameCall.length + 20));
    names.set(`${line}:${hit + keepNameCall.length + (keyword?.[0].length ?? 0) - lineStart}`, (before[1] ?? before[2])!);
  }
  return structuredClone(names);
}

/** The module a bundle's 1-based `line` falls in: the last marker at or above it; undefined above the first. */
export function bundleModuleAt(index: BundleSourceModules, line: number): string | undefined {
  let low = 0;
  let high = index.lines.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (index.lines[mid]! <= line) { found = mid; low = mid + 1; } else high = mid - 1;
  }
  return found < 0 ? undefined : index.paths[found];
}

/** W1-T9361: script frames that only FORWARD a call for someone else, so none is a stall's caller: the frame that
 *  called them is. read-plane.ts's sync-spawn meter wraps every `execFileSync`/`execSync`/`spawnSync`, so without
 *  its entry every sync child would name read-plane's `wrapper`; the rest are read-plane's SYNC_SPAWN_LEAF_FRAMES
 *  (the shared spawn and transport leaves), copied because read-plane imports this module (scripts/cycle-ratchet).
 *  A test holds the copy to the original. Matched against `at <function> (<url>:<line>)`, a stack line's shape. */
export const LOOP_STALL_FORWARDING_FRAMES: readonly RegExp[] = [
  /[/\\]read-plane\.[cm]?[jt]s/,
  /[/\\]worktree-git\.[cm]?[jt]s/,
  /[/\\]github-transport\.[cm]?[jt]s/,
  /\bat (?:runGit|loadPlanAtRef) \(.*[/\\]plan\.[cm]?[jt]s/,
];

/** W1-T9361: one entry of a {@link StallFold}, `us` long. */
export interface StallFoldEntry {
  frame: StallFrameRef;
  caller?: StallFrameRef;
  via?: string;
  us: number;
}

/** W1-T9361: what a stall's folded chunks attribute. Every map is keyed by frame (and caller), so its size follows
 *  the distinct frames the stall ran, never how long it ran. Microseconds, as V8 reports them. */
export interface StallFold {
  chunks: number;
  profiledUs: number;
  /** Self time by leaf frame, the builtin it ran under and its caller. */
  self: Map<string, StallFoldEntry>;
  /** Total time by script frame: every non-forwarding script frame on a sample's stack, once per sample. */
  inclusive: Map<string, StallFoldEntry>;
  /** Each sample credited to the INNERMOST non-forwarding script frame on its stack (the leaf itself when it is
   *  one), so a function's builtin and native work counts as its own: who held the loop. */
  callers: Map<string, StallFoldEntry>;
  /** The samples under a `node:child_process` sync API, by that innermost script frame. */
  syncSpawn: Map<string, StallFoldEntry>;
  syncSpawnUs: number;
  programUs?: number;
  idleUs?: number;
  chains?: Map<string, { stack: { key: string; frame: StallFrameRef }[]; us: number }>;
}

/**
 * W1-T9361: FOLD one profile chunk into a stall's aggregate (a new one when `fold` is undefined) and return it, so
 * the chunk itself can be released. A sample lasts until the next one, or the chunk's end. V8's bookkeeping nodes
 * ((root), (idle), (program)) are not code the loop was running. The caller of a frame is found by walking the
 * chunk's node tree (each node's `children`) towards the root: `node:` builtins and url-less natives are passed
 * (the outermost builtin is the `via`), and so are frames matching `forwarding`. `sourceOf` names a bundled frame's
 * source module ({@link bundleModuleAt}); a frame it names is matched against `forwarding` by that module. `bundledNameAt` names a
 * function V8 calls anonymous ({@link bundleFunctionNames}). One it cannot name, such as an inline callback, is placed under the
 * nearest named function below it on the stack.
 *
 * TRAP: the watchdog worker runs THIS function from its source text (`${foldStallChunk}` in
 * {@link LOOP_STALL_WATCHDOG_SOURCE}), so it may reference nothing outside itself, and it declares no named inner
 * function: the tsx and bundle transforms keep names with a module-level `__name` helper the worker lacks.
 */
export function foldStallChunk(fold: StallFold | undefined, profile: CpuProfile,
  forwarding: readonly RegExp[], sourceOf?: (url: string, line: number) => string | undefined,
  bundledNameAt?: (url: string, line: number, column: number) => string | undefined): StallFold {
  const into: StallFold = fold ?? { chunks: 0, profiledUs: 0, self: new Map(), inclusive: new Map(),
    callers: new Map(), syncSpawn: new Map(), syncSpawnUs: 0 };
  const bookkeeping = ["(root)", "(idle)", "(program)"];
  const syncApis = ["execFileSync", "execSync", "spawnSync"];
  const byId = new Map<number, CpuProfile["nodes"][number]>();
  const parentOf = new Map<number, number>();
  for (const node of profile.nodes) {
    byId.set(node.id, node);
    for (const child of node.children ?? []) parentOf.set(child, node.id);
  }
  type Ref = { key: string; frame: StallFrameRef };
  type Attribution = { selfKey: string; leaf: StallFrameRef; caller?: StallFrameRef; via?: string;
    innermost?: Ref; scripts: Ref[]; syncChild: boolean };
  const attributed = new Map<number, Attribution>();
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  let at = profile.startTime;
  for (let i = 0; i < samples.length; i++) {
    at += deltas[i] ?? 0;
    const next = i + 1 < samples.length ? at + (deltas[i + 1] ?? 0) : profile.endTime;
    const node = byId.get(samples[i]!);
    const duration = Math.max(0, next - at);
    if (node?.callFrame.functionName === "(program)") into.programUs = (into.programUs ?? 0) + duration;
    if (node?.callFrame.functionName === "(idle)") into.idleUs = (into.idleUs ?? 0) + duration;
    if (!node || bookkeeping.includes(node.callFrame.functionName)) continue;
    let seen = attributed.get(node.id);
    if (seen === undefined) {
      // One walk per sampled node, from the leaf towards the root; every later sample of the node reuses it.
      let caller: Ref | undefined;
      let innermost: Ref | undefined;
      let via: string | undefined;
      let syncChild = false;
      const scripts: Ref[] = [];
      const unnamed: StallFrameRef[] = [];
      for (let id: number | undefined = node.id, depth = 0; id !== undefined; id = parentOf.get(id), depth++) {
        const { functionName, url, lineNumber, columnNumber } = byId.get(id)!.callFrame;
        if (bookkeeping.includes(functionName)) continue;
        if (url.startsWith("node:")) {
          if (caller === undefined && depth > 0) {
            via = functionName;
            syncChild ||= url === "node:child_process" && syncApis.includes(functionName);
          }
          continue;
        }
        const line = lineNumber < 0 ? 0 : lineNumber + 1;
        const source = url === "" || sourceOf === undefined ? undefined : sourceOf(url, line);
        const named = functionName || bundledNameAt?.(url, line, columnNumber ?? -1);
        const frame: StallFrameRef = { function: named || "(anonymous)", url, line };
        if (source !== undefined) frame.module = source;
        // A bundled frame is matched by its source module, so a forwarding entry works in the built daemon too.
        if (url === "" || forwarding.some((pattern) => pattern.test(`at ${frame.function} (${source ?? url}:${line})`))) continue;
        const ref = { key: `${functionName || `:${columnNumber ?? ""}`}\u0000${url}\u0000${lineNumber}`, frame };
        innermost ??= ref;
        if (depth > 0) caller ??= ref;
        if (named) {
          for (const inner of unnamed) inner.function += ` under ${named}`;
          unnamed.length = 0;
        } else unnamed.push(frame);
        if (!scripts.some((script) => script.key === ref.key)) scripts.push(ref);
      }
      const { functionName, url, lineNumber, columnNumber } = node.callFrame;
      const own = innermost !== undefined && innermost !== caller ? innermost.frame.function : functionName;
      const leaf: StallFrameRef = { function: own || "(anonymous)", url, line: lineNumber < 0 ? 0 : lineNumber + 1 };
      const leafModule = url === "" || url.startsWith("node:") || sourceOf === undefined ? undefined : sourceOf(url, leaf.line);
      if (leafModule !== undefined) leaf.module = leafModule;
      seen = { selfKey: `${functionName || `:${columnNumber ?? ""}`}\u0000${url}\u0000${lineNumber}\u0001${via ?? ""}\u0001${caller?.key ?? ""}`,
        leaf, caller: caller?.frame, via, innermost, scripts, syncChild };
      attributed.set(node.id, seen);
    }
    const us = Math.max(0, next - at);
    if (seen.scripts.length) {
      const stack = [...seen.scripts].reverse();
      const key = JSON.stringify(stack.map(ref => ref.key));
      const chains = into.chains ??= new Map();
      const chain = chains.get(key) ?? { stack, us: 0 };
      chain.us += us;
      chains.set(key, chain);
    }
    let self = into.self.get(seen.selfKey);
    if (self === undefined) {
      self = { frame: seen.leaf, us: 0 };
      if (seen.caller !== undefined) self.caller = seen.caller;
      if (seen.via !== undefined) self.via = seen.via;
      into.self.set(seen.selfKey, self);
    }
    self.us += us;
    for (const script of seen.scripts) {
      const total = into.inclusive.get(script.key) ?? { frame: script.frame, us: 0 };
      total.us += us;
      into.inclusive.set(script.key, total);
    }
    if (seen.innermost !== undefined) {
      const credited = into.callers.get(seen.innermost.key) ?? { frame: seen.innermost.frame, us: 0 };
      credited.us += us;
      into.callers.set(seen.innermost.key, credited);
    }
    if (seen.syncChild) {
      into.syncSpawnUs += us;
      if (seen.innermost !== undefined) {
        const spawned = into.syncSpawn.get(seen.innermost.key) ?? { frame: seen.innermost.frame, us: 0 };
        spawned.us += us;
        into.syncSpawn.set(seen.innermost.key, spawned);
      }
    }
  }
  into.chunks++;
  into.profiledUs += Math.max(0, profile.endTime - profile.startTime);
  return into;
}

/** W1-T19097: how often a loop's CPU row is written. Core often restarts within the hour, and an unwritten sum is lost. */
export const THREAD_USE_ROW_MS = 1_800_000;
/** W1-T19097: how many frames each ranking of a CPU row names. */
export const THREAD_USE_FRAMES = 25;

/** W1-T19097: held profiles added up. */
export interface ThreadUse {
  /** Everything the thread ran, attributed as a stall is. */
  ran: StallFold;
  /** Garbage collection only, each sample at the code that ran just before it: V8 takes no stack while it collects. */
  collected: StallFold;
  /** V8's (program): native code with no JavaScript frame above it. */
  nativeUs: number;
  /** Time in profiles dropped because a stall held the watchdog. */
  unreadUs: number;
}

/**
 * W1-T19097: add one held profile to `use`. The watchdog worker runs this from its source text, as it does
 * {@link foldStallChunk}, so the same trap holds: nothing from outside, no named inner function.
 */
export function foldThreadUse(use: ThreadUse | undefined, profile: CpuProfile, forwarding: readonly RegExp[],
  fold: typeof foldStallChunk, sourceOf?: (url: string, line: number) => string | undefined,
  bundledNameAt?: (url: string, line: number, column: number) => string | undefined): ThreadUse {
  const named = new Map<number, string>();
  let root = 0;
  for (const node of profile.nodes) {
    named.set(node.id, node.callFrame.functionName);
    if (node.callFrame.functionName === "(root)") root = node.id;
  }
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const collecting: number[] = [];
  let nativeUs = 0;
  let last = root;
  for (let i = 0; i < samples.length; i++) {
    const name = named.get(samples[i]!);
    // A sample lasts until the next one, as in foldStallChunk; the last one's rest is under one interval.
    const us = Math.max(0, deltas[i + 1] ?? 0);
    if (name === "(program)") nativeUs += us;
    collecting.push(name === "(garbage collector)" ? last : root);
    if (name !== "(garbage collector)") last = samples[i]!;
  }
  return {
    ran: fold(use?.ran, profile, forwarding, sourceOf, bundledNameAt),
    collected: fold(use?.collected, { ...profile, samples: collecting }, forwarding, sourceOf, bundledNameAt),
    nativeUs: (use?.nativeUs ?? 0) + nativeUs,
    unreadUs: use?.unreadUs ?? 0,
  };
}

/** W1-T9361: what a `daemon.loop_stall_profile` row names from a stall's fold. */
export interface StallSummary {
  program_ms: number;
  idle_ms: number;
  unexplained_ms: number;
  top_chains: { outermost: StallFrameRef; innermost: StallFrameRef; total_ms: number }[];
  /** The summed span of every folded chunk: how much of the stall the row attributes. */
  profiled_ms: number;
  chunks: number;
  top_frames: StallFrame[];
  top_inclusive: StallInclusiveFrame[];
  /** The callers that held the loop longest, each sample credited to its innermost script frame. Keyed by
   *  function, url and line, so a later pass can rank who blocks the loop across rows. */
  top_callers: StallCaller[];
  /** The profiled time under a `node:child_process` sync API, beside the meter's `sync_spawn_ms`. */
  sync_spawn_profiled_ms: number;
  sync_spawn_callers: StallCaller[];
}

const toMs = (us: number): number => Math.round(us / 1000);

function apportionMs(sharesUs: number[], totalUs: number): number[] {
  const ms = sharesUs.map(us => Math.floor(us / 1000));
  const ranked = sharesUs.map((us, i) => ({ i, remainder: us / 1000 - ms[i]! }))
    .sort((a, b) => b.remainder - a.remainder || a.i - b.i);
  const leftover = toMs(totalUs) - ms.reduce((sum, value) => sum + value, 0);
  for (let i = 0; i < leftover; i++) ms[ranked[i]!.i]!++;
  return ms;
}

/** The `n` longest entries, longest first. A tie keeps the fold's order: the deeper frame first. */
function longest(entries: Map<string, StallFoldEntry>, n: number): StallFoldEntry[] {
  return [...entries.values()].sort((a, b) => b.us - a.us).slice(0, n);
}

export function summarizeStallFold(fold: StallFold, n = LOOP_STALL_TOP_FRAMES): StallSummary {
  type Group = { stack: { key: string; frame: StallFrameRef }[]; us: number };
  // Order by stack key sequence, never by the fold's insertion order, so the fold order cannot change the result.
  const byKeys = (a: Group["stack"], b: Group["stack"]): number => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i]!.key !== b[i]!.key) return a[i]!.key < b[i]!.key ? -1 : 1;
    }
    return a.length - b.length;
  };
  const groups: Group[] = [];
  const visited = [...(fold.chains?.values() ?? [])]
    .sort((a, b) => b.stack.length - a.stack.length || byKeys(a.stack, b.stack));
  for (const chain of visited) {
    let group: Group | undefined;
    for (const g of groups) {
      const prefixes = chain.stack.length <= g.stack.length && chain.stack.every((ref, i) => g.stack[i]!.key === ref.key);
      if (!prefixes) continue;
      if (group === undefined || g.us > group.us || (g.us === group.us && byKeys(g.stack, group.stack) < 0)) group = g;
    }
    if (group) group.us += chain.us;
    else groups.push({ stack: chain.stack, us: chain.us });
  }
  const selected = groups.sort((a, b) => b.us - a.us || byKeys(a.stack, b.stack)).slice(0, n);
  const unexplainedUs = Math.max(0, fold.profiledUs - selected.reduce((sum, c) => sum + c.us, 0));
  const chainMs = apportionMs([...selected.map(c => c.us), unexplainedUs], fold.profiledUs);
  return {
    program_ms: toMs(fold.programUs ?? 0),
    idle_ms: toMs(fold.idleUs ?? 0),
    unexplained_ms: chainMs[selected.length]!,
    top_chains: selected.map((c, i) => ({ outermost: c.stack[0]!.frame,
      innermost: c.stack[c.stack.length - 1]!.frame, total_ms: chainMs[i]! })),
    profiled_ms: toMs(fold.profiledUs),
    chunks: fold.chunks,
    top_frames: longest(fold.self, n).map(({ frame, caller, via, us }) => ({ ...frame, self_ms: toMs(us),
      ...(caller === undefined ? {} : { caller }), ...(via === undefined ? {} : { via }) })),
    top_inclusive: longest(fold.inclusive, n).map(({ frame, us }) => ({ ...frame, total_ms: toMs(us) })),
    top_callers: longest(fold.callers, n).map(({ frame, us }) => ({ ...frame, self_ms: toMs(us) })),
    sync_spawn_profiled_ms: toMs(fold.syncSpawnUs),
    sync_spawn_callers: longest(fold.syncSpawn, n).map(({ frame, us }) => ({ ...frame, self_ms: toMs(us) })),
  };
}

/** W1-T19097: a loop thread's CPU row. Function and file names and times only. */
export interface ThreadUseSummary {
  profiled_ms: number;
  profiles: number;
  /** The samples that ran something. A profile without samples adds nothing here, so a stuck sampler never reads as busy. */
  busy_ms: number;
  native_ms: number;
  gc_ms: number;
  unread_ms: number;
  top_frames: StallFrame[];
  top_inclusive: StallInclusiveFrame[];
  top_callers: StallCaller[];
  /** The code that ran just before each collection: over many samples, the code that makes the garbage. */
  gc_callers: StallCaller[];
}

export function summarizeThreadUse({ ran, collected, nativeUs, unreadUs }: ThreadUse, n = THREAD_USE_FRAMES): ThreadUseSummary {
  const { profiled_ms, chunks, top_frames, top_inclusive, top_callers } = summarizeStallFold(ran, n);
  let ranUs = 0;
  let gcUs = 0;
  for (const { frame, us } of ran.self.values()) {
    ranUs += us;
    if (frame.function === "(garbage collector)") gcUs += us;
  }
  return { profiled_ms, profiles: chunks, busy_ms: toMs(ranUs + nativeUs), native_ms: toMs(nativeUs), gc_ms: toMs(gcUs),
    unread_ms: toMs(unreadUs), top_frames, top_inclusive, top_callers, gc_callers: summarizeStallFold(collected, n).top_callers };
}

/** The top self-time frames over a stall's profile chunks, each with its caller: {@link foldStallChunk} over every
 *  chunk, read by {@link summarizeStallFold}. */
export function topSelfFrames(profiles: readonly CpuProfile[], n = LOOP_STALL_TOP_FRAMES): StallFrame[] {
  let fold: StallFold | undefined;
  for (const profile of profiles) fold = foldStallChunk(fold, profile, LOOP_STALL_FORWARDING_FRAMES);
  return fold === undefined ? [] : summarizeStallFold(fold, n).top_frames;
}

/** THE WATCHDOG, run as an eval worker from this string so it needs no loader in either the tsx or the
 *  built daemon. It reads builtins through `process.getBuiltinModule`: an eval worker inherits
 *  `--input-type=module`, where `require` is undefined. Its timer starts first and keeps the worker alive
 *  while an inspector reply waits on the main thread: a worker with only a pending reply exits with code 0.
 *  TRAP: the Profiler domain is enabled only at the first stall. A session that ever enabled it resets V8's
 *  process-wide precise coverage to best-effort when it disconnects, so an eager enable would blank the
 *  coverage of every test process that starts a daemon with this telemetry.
 *  W1-T9361: each stopped chunk is folded ({@link foldStallChunk}, run here from its own source) as soon as the
 *  next one has started, and released; `unprofiled_ms` is the stall's time before the first chunk began. */
export const LOOP_STALL_WATCHDOG_SOURCE = `
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
const inspector = process.getBuiltinModule("node:inspector");
const shared = new Int32Array(workerData.shared);
const heldMs = workerData.heldMs;
const cpuMs = workerData.cpuMs;
let session;
let timer;
let attached = false;
let enabled = false;
let busy = false;
let stall;
let held = 0;
let holding = false;
let heldAt = 0;
let use;
let useAt = performance.now();
let unread;
let unreadUs = 0;
let lastBeat = Atomics.load(shared, ${BEAT});
let lastChangeAt = performance.now();
const forwarding = [${LOOP_STALL_FORWARDING_FRAMES.join(", ")}];
${foldStallChunk}
${foldThreadUse}
${bundleSourceModules}
${bundleModuleAt}
${bundleFunctionNames}
const bundles = new Map();
let bundleUnreadable;
const bundleOf = (url) => {
  if (!url.startsWith("file:") || !url.includes("/dist/") || !(url.endsWith(".mjs") || url.endsWith(".js"))) return undefined;
  let index = bundles.get(url);
  if (index === undefined) {
    try {
      const text = process.getBuiltinModule("node:fs").readFileSync(new URL(url), "utf8");
      index = { modules: bundleSourceModules(text), names: bundleFunctionNames(text) };
    } catch (error) {
      // An unreadable bundle names no modules: its frames keep their bundle url, as before this index, and every
      // profile row says why (bundle_unreadable), so a row without modules is never mistaken for one without markers.
      index = { unreadable: String((error && error.message) || error).slice(0, 200) };
    }
    bundles.set(url, index);
  }
  if (index.unreadable !== undefined) {
    bundleUnreadable = index.unreadable;
    return undefined;
  }
  return index;
};
const sourceOf = (url, line) => {
  const index = bundleOf(url);
  return index && bundleModuleAt(index.modules, line);
};
const bundledNameAt = (url, line, column) => bundleOf(url)?.names.get(line + ":" + column);
const fail = (error) => {
  clearTimeout(timer);
  timer = undefined;
  parentPort.postMessage({ kind: "failed", reason: String((error && error.message) || error).slice(0, 200) });
};
const post = (method, params) => new Promise((resolve, reject) =>
  session.post(method, params || {}, (error, result) => (error ? reject(error) : resolve(result))));
const run = (step) => { busy = true; step().then(() => { busy = false; }, fail); };
// W1-T17770: Profiler.start opens only one profile per session, so the held one is a console profile of the same session.
const title = (n) => "'rmd-loop-stall-held-" + n + "'";
const evaluate = async (expression) => {
  const { exceptionDetails } = await post("Runtime.evaluate", { expression });
  if (exceptionDetails) throw new Error("held profile: " + exceptionDetails.text);
};
const hold = async () => {
  const close = holding ? "console.profileEnd(" + title(held) + ");" : "";
  held += 1;
  await evaluate("console.profile(" + title(held) + ");" + close);
  holding = true;
  heldAt = performance.now();
};
// W1-T19097: runs between stalls only, so a stall's own profile never waits behind it.
const readHeld = () => {
  const profile = unread;
  unread = undefined;
  use = foldThreadUse(use, profile, forwarding, foldStallChunk, sourceOf, bundledNameAt);
  if (performance.now() - useAt < cpuMs) return;
  parentPort.postMessage({ kind: "use", use: { ...use, unreadUs } });
  use = undefined;
  useAt = performance.now();
  unreadUs = 0;
};
// W1-T17892: called with no stall profile open, so this closes the last one and V8 ends its sampler thread.
const letGo = async () => {
  holding = false;
  await evaluate("console.profileEnd(" + title(held) + ");");
};
const begin = async (beat, now) => {
  stall = { beat, startedAt: lastChangeAt, chunkAt: now, fold: undefined, unprofiledMs: 0 };
  if (!enabled) {
    await post("Profiler.enable");
    await post("Profiler.setSamplingInterval", { interval: ${SAMPLING_INTERVAL_US} });
    enabled = true;
  }
  if (!holding) await hold();
  await post("Profiler.start");
  stall.unprofiledMs = performance.now() - stall.startedAt;
};
const rotate = async () => {
  // Both commands are sent BEFORE either reply is awaited: the main thread drains its inspector queue in order, so a
  // synchronous child that begins between a stop and a separate start cannot hold the restart (an inspector command
  // waits while the main thread is inside a native call) and leave the whole child wait unprofiled.
  const [{ profile }] = await Promise.all([post("Profiler.stop"), post("Profiler.start")]);
  stall.chunkAt = performance.now();
  stall.fold = foldStallChunk(stall.fold, profile, forwarding, sourceOf, bundledNameAt);
};
const finish = async (recoveredAt) => {
  const { profile } = await post("Profiler.stop");
  const done = stall;
  stall = undefined;
  // A chunk shorter than one interval may hold no sample from a healthy sampler, so it says nothing.
  const stuck = (profile.samples || []).length === 0 && profile.endTime - profile.startTime >= ${SAMPLING_INTERVAL_US};
  parentPort.postMessage({ kind: "profile", beat: done.beat, recoveredAtMs: Math.round(performance.timeOrigin + recoveredAt),
    silent_ms: Math.round(recoveredAt - done.startedAt),
    unprofiled_ms: Math.round(done.unprofiledMs), fold: foldStallChunk(done.fold, profile, forwarding, sourceOf, bundledNameAt),
    bundle_unreadable: bundleUnreadable, ...(stuck ? { sampler_reset: true } : {}) });
  if (stuck) await letGo();
};
const tick = () => {
  timer = setTimeout(tick, Math.max(1, Atomics.load(shared, ${PERIOD})));
  if (!attached || busy) return;
  const now = performance.now();
  const beat = Atomics.load(shared, ${BEAT});
  if (beat !== lastBeat) {
    lastBeat = beat;
    lastChangeAt = now;
    if (stall) run(() => finish(now));
    else if (holding && now - heldAt >= heldMs) run(hold);
    else if (unread) readHeld();
    return;
  }
  const bound = Atomics.load(shared, ${BOUND});
  const onset = Atomics.load(shared, ${ONSET});
  if (!stall && onset > 0 && now - lastChangeAt > onset) run(() => begin(beat, now));
  else if (stall && now - heldAt >= heldMs) run(hold);
  else if (stall && now - stall.chunkAt >= bound) run(rotate);
};
tick();
try {
  session = new inspector.Session();
  session.connectToMainThread();
  if (cpuMs) session.on("Profiler.consoleProfileFinished", ({ params: { profile } }) => {
    if (unread) unreadUs += unread.endTime - unread.startTime;
    unread = profile;
  });
  attached = true;
  parentPort.postMessage({ kind: "ready" });
} catch (error) {
  // Reason: no session means no watchdog; fail() reports why, and the main thread disables it for the boot.
  fail(error);
}
`;

/** The rows a profiler writes: the stall's profile, the failure that disabled it for the boot, and the thread's CPU. */
export interface LoopStallSteps {
  profile: string;
  failed: string;
  /** W1-T19097: the row that says what the loop's thread spends its CPU on; absent, no such row is written. */
  cpu?: string;
}

/** The daemon's rows, the default. */
export const DAEMON_LOOP_STALL_STEPS: LoopStallSteps = {
  profile: "daemon.loop_stall_profile",
  failed: "daemon.loop_stall_profile_failed",
  cpu: "daemon.main_thread_cpu",
};

export interface LoopStallProfilerOptions {
  /** W1-T10074: the step names its rows carry; absent, {@link DAEMON_LOOP_STALL_STEPS}. */
  steps?: LoopStallSteps;
  /** The full sync-spawn meter reading since the previous heartbeat, including its bounded caller shares. */
  takeSyncSpawn?: () => LagIntervalReading;
  /** Numeric-only fallback when takeSyncSpawn is absent: one heartbeat's share of W1-T7745's window. */
  takeSyncSpawnMs?: () => number;
  /** Seam: the loop thread's own time. Defaults to {@link readThreadTime}. */
  threadTime?: () => ThreadTime;
  /** Seam: start the watchdog from its source. Defaults to an eval worker that does not hold the process open. */
  spawn?: (source: string, workerData: { shared: SharedArrayBuffer; heldMs: number; cpuMs?: number }) => Worker;
}

export interface LoopStallProfiler {
  /** Record one tick's lag. The first reading starts the watchdog; each one moves the bound. */
  observe(reading: LoopLagReading, log: StallLog): void;
  /** The bound in force, or undefined before the daemon has reported an interval. */
  boundMs(): number | undefined;
  /** True once the watchdog's inspector session is attached; false if it failed or was stopped first. */
  ready(): Promise<boolean>;
  stop(): void;
}

interface ProfileMessage {
  kind: "profile";
  beat: number;
  recoveredAtMs: number;
  silent_ms: number;
  unprofiled_ms: number;
  fold: StallFold;
  /** Why the bundle these frames ran in could not be read, so they carry no {@link StallFrameRef.module}. */
  bundle_unreadable?: string;
  /** W1-T17892: the sampler returned no sample for a whole chunk, so every profile was closed to end its thread. */
  sampler_reset?: true;
}
type WatchdogMessage = { kind: "ready" } | { kind: "failed"; reason: string } | { kind: "use"; use: ThreadUse } | ProfileMessage;

export function startLoopStallProfiler(options: LoopStallProfilerOptions = {}): LoopStallProfiler {
  const steps = options.steps ?? DAEMON_LOOP_STALL_STEPS;
  const shared = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
  const lags: number[] = [];
  const threadTime = options.threadTime ?? (() => readThreadTime());
  const beats = new Map<number, { lagMs: number; recoveredAtMs: number; syncSpawnMs: number; syncSpawn?: LagIntervalReading;
    thread: Record<string, number> }>();
  let intervalMs: number | undefined;
  let sink: StallLog | undefined;
  let worker: Worker | undefined;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let lastBeatAtMs = 0;
  let lastThreadTime: ThreadTime;
  let off = false;
  let resolveReady: (attached: boolean) => void = () => {};
  const readiness = new Promise<boolean>((resolve) => { resolveReady = resolve; });
  const halt = (): void => {
    off = true;
    resolveReady(false);
    clearTimeout(heartbeat);
    const held = worker;
    worker = undefined;
    void held?.terminate();
  };
  const disable = (reason: string): void => {
    if (off) return;
    halt();
    try {
      sink?.(steps.failed, { reason: reason.slice(0, 200) });
    } catch (error) {
      // Reason: the row is the only record of this failure; a throwing logger loses it, never the loop.
      void error;
    }
  };
  const period = (): number => Atomics.load(shared, PERIOD);
  const beat = (): void => {
    try {
      const nowMs = performance.now();
      const count = Atomics.add(shared, BEAT, 1) + 1;
      const syncSpawn = options.takeSyncSpawn?.();
      const syncSpawnMs = syncSpawn?.sync_spawn_ms ?? options.takeSyncSpawnMs?.() ?? 0;
      const thread = threadTime();
      beats.set(count, {
        thread: threadTimeFields(lastThreadTime, thread),
        lagMs: Math.max(0, nowMs - lastBeatAtMs - period()),
        recoveredAtMs: Math.round(performance.timeOrigin + nowMs),
        syncSpawnMs,
        syncSpawn,
      });
      beats.delete(count - BEATS_KEPT);
      lastBeatAtMs = nowMs;
      lastThreadTime = thread;
      heartbeat = setTimeout(beat, period());
      heartbeat.unref();
    } catch (error) {
      // Reason: a timer callback must not throw into the daemon; disable() records it as the failure row.
      disable(`heartbeat: ${String((error as Error)?.message ?? error)}`);
    }
  };
  const record = (message: ProfileMessage): void => {
    const closing = beats.get(message.beat + 1);
    const lagMs = Math.round(closing?.lagMs ?? message.silent_ms);
    const syncSpawnMs = Math.round(closing?.syncSpawnMs ?? 0);
    const reading = closing?.syncSpawn;
    const summary = summarizeStallFold(message.fold);
    sink?.(steps.profile, {
      lag_ms: lagMs,
      sync_spawn_ms: syncSpawnMs,
      ...(reading?.top === undefined ? {} : { sync_spawn_top: reading.top }),
      ...(reading?.by_caller === undefined ? {} : { sync_spawn_by_caller: reading.by_caller }),
      ...(reading?.unnamed_ms === undefined ? {} : { sync_spawn_unnamed_ms: reading.unnamed_ms }),
      unattributed_ms: Math.max(0, lagMs - syncSpawnMs - summary.profiled_ms),
      bound_ms: Atomics.load(shared, BOUND),
      unprofiled_ms: message.unprofiled_ms,
      ...closing?.thread,
      ...(message.bundle_unreadable === undefined ? {} : { bundle_unreadable: message.bundle_unreadable }),
      ...(message.sampler_reset === undefined ? {} : { sampler_reset: true }),
      ...summary,
    }, closing?.recoveredAtMs ?? message.recoveredAtMs);
  };
  const start = (): void => {
    lastBeatAtMs = performance.now();
    lastThreadTime = threadTime();
    heartbeat = setTimeout(beat, period());
    heartbeat.unref();
    const workerData = { shared: shared.buffer as SharedArrayBuffer, heldMs: LOOP_STALL_HELD_PROFILE_MS,
      ...(steps.cpu === undefined ? {} : { cpuMs: THREAD_USE_ROW_MS }) };
    const held = options.spawn?.(LOOP_STALL_WATCHDOG_SOURCE, workerData)
      ?? new Worker(LOOP_STALL_WATCHDOG_SOURCE,
        { eval: true, name: threadName("loopStallWatchdog"), execArgv: [], workerData, env: SHARE_ENV });
    worker = held;
    held.on("message", (message: WatchdogMessage) => {
      if (worker !== held) return;
      try {
        if (message.kind === "ready") resolveReady(true);
        else if (message.kind === "failed") disable(message.reason);
        else if (message.kind === "use") sink?.(steps.cpu!, { ...summarizeThreadUse(message.use) });
        else record(message);
      } catch (error) {
        // Reason: a row that cannot be written ends profiling for the boot; disable() records why.
        disable(`profile row: ${String((error as Error)?.message ?? error)}`);
      }
    });
    held.on("error", (error: Error) => { if (worker === held) disable(`watchdog error: ${error.message}`); });
    held.on("exit", (code: number) => { if (worker === held) disable(`watchdog exited: ${code}`); });
    // After the listeners: a 'message' listener attached after unref() refs the worker, and the daemon could not exit.
    held.unref();
  };
  return {
    observe(reading, log) {
      if (off) return;
      sink = log;
      lags.push(reading.lagMs);
      if (lags.length > LOOP_STALL_LAG_HISTORY) lags.shift();
      // The daemon's own interval: the longest of its tick cadences, since every one of them reports here.
      intervalMs = Math.max(intervalMs ?? 0, reading.intervalMs);
      const bound = loopStallBoundMs(intervalMs, lags);
      Atomics.store(shared, BOUND, bound);
      Atomics.store(shared, ONSET, Math.min(bound, LOOP_STALL_PROFILE_ONSET_MS));
      Atomics.store(shared, PERIOD, Math.max(1, Math.round(Math.min(intervalMs / LOOP_STALL_HEARTBEATS_PER_INTERVAL,
        LOOP_STALL_PROFILE_ONSET_MS / HEARTBEATS_PER_ONSET))));
      if (worker === undefined) {
        try {
          start();
        } catch (error) {
          // Reason: a watchdog that cannot start must cost the profile, never the tick; disable() records why.
          disable(`watchdog start: ${String((error as Error)?.message ?? error)}`);
        }
      }
    },
    boundMs: () => (intervalMs === undefined ? undefined : Atomics.load(shared, BOUND)),
    ready: () => readiness,
    stop: halt,
  };
}
