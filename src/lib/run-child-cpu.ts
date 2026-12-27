/**
 * lib/run-child-cpu.ts — one run child in {@link RUN_CHILD_CPU_ONE_IN} says what its main thread spent its CPU on. So do
 * some garden passes and the measurement children ({@link sampleChildCpu}).
 *
 * WHY: OBSERVED 2026-12-26, in the first `daemon.container_cpu` row of core: run children and the processes they started used
 * 1.1 of the container's 5.0 cores, more than the daemon's own process. 30 children started in that half hour, so each cost
 * about a minute of CPU, and no row said on what. The daemon has had such a row since W1-T19097.
 *
 * V8's sampling profiler runs in the child from its start, before the run path loads, to its end. A long child closes a
 * profile and opens the next every {@link RUN_CHILD_PROFILE_MS}, so its samples stay bounded. Each closed one is folded as
 * the daemon's are, and the child writes one row as it ends. A child that is killed leaves none.
 *
 * It only measures: no failure here reaches the run. A child whose profiler fails still writes its CPU times, with the reason.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Session } from "node:inspector/promises";

import { systemClock } from "./clock.js";
import { descendantCpuMsFromStat } from "./garden-child-cpu.js";
import type { LedgerLine } from "./ledger.js";
import { bundleFunctionNames, bundleModuleAt, bundleSourceModules, foldStallChunk, foldThreadUse, LOOP_STALL_FORWARDING_FRAMES, summarizeThreadUse,
  type BundleSourceModules, type ThreadUse } from "./loop-stall-profiler.js";

export const RUN_CHILD_CPU_STEP = "run_child.main_thread_cpu";
/** Core starts some 1,400 run children a day and a row holds a few KB, so one in eight adds about 1 MB a day to the ledger. */
export const RUN_CHILD_CPU_ONE_IN = 8;
/** Core ran 104 garden passes in 12.7 hours on 2026-12-26, far fewer than run children, so more of them report. */
export const BACKGROUND_CHILD_CPU_ONE_IN = 3;
/** The functions each ranking of a row names. */
export const RUN_CHILD_CPU_FRAMES = 12;
/** The interval the daemon's profiler samples at. */
const SAMPLING_INTERVAL_US = 10_000;
/** 60,000 samples, about 2 MB. A new profile walks the heap, so a shorter period costs more. */
export const RUN_CHILD_PROFILE_MS = 600_000;

const oneRunIn = (oneIn: number, runId: string): boolean => createHash("sha256").update(runId).digest().readUInt32BE(0) % oneIn === 0;
/** True for the runs that are profiled. The run id decides, so one run is judged the same wherever it is asked. */
export function profilesRunChild(runId: string): boolean {
  return oneRunIn(RUN_CHILD_CPU_ONE_IN, runId);
}
/** The same for a garden pass or a measurement run. */
export function profilesBackgroundChild(runId: string): boolean {
  return oneRunIn(BACKGROUND_CHILD_CPU_ONE_IN, runId);
}

export interface RunChildCpuPorts {
  session?: () => Pick<Session, "connect" | "disconnect" | "post">;
  readText?: (path: string | URL) => string;
  profileMs?: number;
}

/** The folder this child was started from, as a URL. Core starts from another folder after each update, so a row that kept
 *  the full address would be read later as code outside this repository. */
const OWN_ROOT = new URL("../../", import.meta.url).href;

/** Names the module of a frame, and the function of a bundled one. A bundle that cannot be read names none, and `unreadable` says so. */
function bundleSources(readText: (path: string | URL) => string, unreadable: (error: unknown) => void): {
  sourceOf: (url: string, line: number) => string | undefined; bundledNameAt: (url: string, line: number, column: number) => string | undefined } {
  const bundles = new Map<string, { modules: BundleSourceModules; names: Map<string, string> }>();
  const bundleOf = (url: string) => {
    if (!url.startsWith("file:") || !url.includes("/dist/")) return undefined;
    let index = bundles.get(url);
    if (index === undefined) {
      try {
        const text = readText(new URL(url));
        index = { modules: bundleSourceModules(text), names: bundleFunctionNames(text) };
      } catch (error) {
        // Carried: the row's `profile_failed` names it, and frames keep their bundle's address.
        unreadable(error);
        index = { modules: { lines: [], paths: [] }, names: new Map() };
      }
      bundles.set(url, index);
    }
    return index;
  };
  return {
    sourceOf: (url, line) => {
      const index = bundleOf(url);
      if (index !== undefined) return bundleModuleAt(index.modules, line);
      return url.startsWith(OWN_ROOT) ? url.slice(OWN_ROOT.length).split(/[?#]/, 1)[0] : undefined;
    },
    bundledNameAt: (url, line, column) => bundleOf(url)?.names.get(`${line}:${column}`),
  };
}

/** Runs `work` with this thread's CPU profiled, then hands the row's fields to `write`. Returns, or throws, what `work` does. */
export async function withRunChildCpu<T>(work: () => Promise<T>, write: (fields: Record<string, unknown>) => void, ports: RunChildCpuPorts = {}): Promise<T> {
  const readText = ports.readText ?? ((path) => readFileSync(path, "utf8"));
  const startedAt = systemClock.now();
  let failed: string | undefined;
  const fail = (error: unknown): void => { failed ??= String((error as Error)?.message ?? error).slice(0, 200); };
  const { sourceOf, bundledNameAt } = bundleSources(readText, fail);
  let session: ReturnType<NonNullable<RunChildCpuPorts["session"]>> | undefined;
  let use: ThreadUse | undefined;
  const close = async (reopen: boolean): Promise<void> => {
    if (session === undefined) return;
    try {
      // Both are sent before either answer is awaited, so nothing the child does falls between two profiles.
      const [{ profile }] = await Promise.all([session.post("Profiler.stop"), ...(reopen ? [session.post("Profiler.start")] : [])] as const);
      use = foldThreadUse(use, profile, LOOP_STALL_FORWARDING_FRAMES, foldStallChunk, sourceOf, bundledNameAt);
    } catch (error) {
      // Carried: the row's `profile_failed` names it, and the profiles closed before it still count.
      fail(error);
    }
  };
  try {
    session = (ports.session ?? (() => new Session()))();
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL_US });
    await session.post("Profiler.start");
  } catch (error) {
    // Carried: the row's `profile_failed` names it, and the row still holds the CPU times.
    fail(error);
    session = undefined;
  }
  const rotation = setInterval(() => void close(true), ports.profileMs ?? RUN_CHILD_PROFILE_MS);
  rotation.unref();
  try {
    return await work();
  } finally {
    clearInterval(rotation);
    await close(false);
    try {
      session?.disconnect();
      const own = process.cpuUsage();
      const children = descendantCpuMsFromStat(readText("/proc/self/stat"));
      write({ wall_ms: systemClock.now() - startedAt, cpu_ms: Math.round((own.user + own.system) / 1_000),
        ...(children === undefined ? {} : { children_cpu_ms: children }), ...(failed === undefined ? {} : { profile_failed: failed }),
        ...(use === undefined ? {} : summarizeThreadUse(use, RUN_CHILD_CPU_FRAMES)) });
    } catch (error) {
      // Carried, not erased: the child's stderr names a row it could not write, and the run's own result still stands.
      process.stderr.write(`run-child: the CPU row could not be written: ${String(error)}\n`);
    }
  }
}

/** Runs one background child's `work`: a garden pass or a measurement run. One in {@link BACKGROUND_CHILD_CPU_ONE_IN} is
 *  profiled as a run child is, and hands `append` the whole row. */
export async function sampleChildCpu<T>(child: { run_id: string; task_id: string; kind: string }, work: () => Promise<T>,
  append: (row: LedgerLine) => void): Promise<T> {
  if (!profilesBackgroundChild(child.run_id)) return await work();
  return await withRunChildCpu(work, (fields) => append({ ...child, step: RUN_CHILD_CPU_STEP, ...fields }));
}
