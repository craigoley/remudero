/**
 * lib/serve-heap-profile.ts — serve names the code that allocated what its main heap still holds, once after each start.
 *
 * WHY: OBSERVED 2026-12-27, serve's main heap held about 1.1 GB in every `serve.memory` row, and its holders name only part
 * of it. A test server with core's plan and no pull requests or logs held 277 MiB, so the rest is live data without a name.
 *
 * V8's sampling heap profiler runs on serve's own thread from the start of a generation. After {@link SERVE_HEAP_PROFILE_AFTER_MS}
 * it is read once, one `serve.heap_profile` row is written, and the sampler is off until the next start. It is the daemon's
 * profiler ({@link startDaemonHeapProfiler}): no heap snapshot, nothing on disk, and a failure only writes a row.
 *
 * COST, measured 2026-12-27: about 2.5% more CPU while it samples, and one pause of 0.8 s (median of 34 readings of core's
 * daemon, 1.6 s at most). The operator allowed it on 2026-12-28.
 */
import { readFileSync } from "node:fs";
import { startDaemonHeapProfiler, type DaemonHeapProfilerOptions, type HeapProfileFrame } from "./daemon-heap-profiler.js";
import { bundleFunctionNames, bundleModuleAt, bundleSourceModules } from "./loop-stall-profiler.js";

export const SERVE_HEAP_PROFILE_STEP = "serve.heap_profile";
export const SERVE_HEAP_PROFILE_FAILED_STEP = "serve.heap_profile_failed";
/** Late enough that the boot's own garbage is collected and the first refreshes have run; a generation usually serves for hours. */
export const SERVE_HEAP_PROFILE_AFTER_MS = 30 * 60_000;
/** The callers a frame keeps, nearest first: enough to leave a shared leaf such as `JSON.parse`. */
export const SERVE_HEAP_PROFILE_CALLERS = 8;

export interface ServeHeapFrame { function: string; url?: string; module?: string }

/** Turns the profiler's `function url:line:column` into its parts, and names the source file and function of a bundled frame. */
function frameNamer(readText: (url: URL) => string, unreadable: (reason: string) => void): (frame: string) => ServeHeapFrame {
  const bundles = new Map<string, { modules: ReturnType<typeof bundleSourceModules>; names: Map<string, string> } | undefined>();
  const bundleOf = (url: string): ReturnType<typeof bundles.get> => {
    if (!url.startsWith("file:") || !url.includes("/dist/")) return undefined;
    if (!bundles.has(url)) {
      try {
        const text = readText(new URL(url));
        bundles.set(url, { modules: bundleSourceModules(text), names: bundleFunctionNames(text) });
      } catch (error) {
        // Carried: the row's `bundle_unreadable` names it, and frames keep their bundle's address.
        unreadable(String((error as Error)?.message ?? error).slice(0, 200));
        bundles.set(url, undefined);
      }
    }
    return bundles.get(url);
  };
  return (frame) => {
    const parts = /^(.*?) ?(\S+):(\d+):(\d+)$/.exec(frame);
    if (parts === null) return { function: frame };
    const [, name, url, line, column] = parts as unknown as [string, string, string, string, string];
    const bundle = bundleOf(url);
    const module = bundle && bundleModuleAt(bundle.modules, Number(line));
    // The index counts columns from 0, the profiler's names count them from 1.
    const own = name === "(anonymous)" ? bundle?.names.get(`${line}:${Number(column) - 1}`) ?? name : name;
    return { function: own, url, ...(module === undefined ? {} : { module }) };
  };
}

export interface ServeHeapProfileOptions extends Pick<DaemonHeapProfilerOptions, "log" | "openSession" | "setTimer" | "clearTimer"> {
  readText?: (url: URL) => string;
}

/** Starts sampling now, writes one row after {@link SERVE_HEAP_PROFILE_AFTER_MS} and stops. Returns the stop. */
export function startServeHeapProfile({ readText = (url) => readFileSync(url, "utf8"), ...opts }: ServeHeapProfileOptions): () => void {
  return startDaemonHeapProfiler({
    ...opts, steps: { profile: SERVE_HEAP_PROFILE_STEP, failed: SERVE_HEAP_PROFILE_FAILED_STEP }, intervalMs: SERVE_HEAP_PROFILE_AFTER_MS, readings: 1,
    describe: (row) => {
      let unreadable: string | undefined;
      const named = frameNamer(readText, (reason) => { unreadable = reason; });
      const top = (row.top as HeapProfileFrame[]).map(({ frame, live_bytes, callers }) =>
        ({ ...named(frame), live_bytes, callers: callers.slice(0, SERVE_HEAP_PROFILE_CALLERS).map(named) }));
      return { ...row, top, heap_used_bytes: process.memoryUsage().heapUsed, ...(unreadable === undefined ? {} : { bundle_unreadable: unreadable }) };
    },
  });
}
