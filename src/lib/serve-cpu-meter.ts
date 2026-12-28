/**
 * W1-T13304 — serve's CPU meter: what `serve.cpu_budget` counts, and nothing else.
 *
 * The daily CPU loop (cpu-waste.ts `countedBy`) forgets serve's older days whenever this file changes, because a
 * figure counted another way compares with nothing. So only code that changes those figures belongs here: serve's
 * supervisor changes for many other reasons, and each of those once cost serve its own level (W1-T19541).
 */
import { readdirSync, readFileSync } from "node:fs";
import { systemClock, type Clock } from "./clock.js";
import type { ServeCpuLevel } from "./serve-cpu-level.js";

/** W1-T13304: the container cgroup's total CPU (cpu.stat usage_usec), or undefined when unreadable. */
export function cgroupCpuUsageUsec(path = "/sys/fs/cgroup/cpu.stat"): number | undefined {
  try {
    const match = /^usage_usec (\d+)$/m.exec(readFileSync(path, "utf8"));
    return match ? Number(match[1]) : undefined;
  } catch (_err) {
    // Carried, not erased: unreadable is "unknown" (undefined), never zero.
    return undefined;
  }
}

/** W1-T13304: the CPU seconds each thread name of `pids` has used, plus their reaped children under "children".
 *  Totals are cumulative; the budget row takes the hour's delta. A pid that cannot be read adds nothing.
 *  W1-T17581: a LIVE descendant's threads count too, as `<label>/<thread>`: the label is `<name>` for a child started
 *  with an `--rmd-<name>-process` argv marker (the read-model child), else its process comm. OBSERVED 2026-12-20: the
 *  read-model child ran 0.36 of the container's 0.88 cores and the row's top list never named it, because it is the
 *  generation's child; it reached the row only as "children" in an hour it exited. In that hour a child's CPU can
 *  appear both under its label and under "children". */
export function procCpuConsumers(pids: readonly number[], proc = "/proc", clockTicks = 100): Map<string, number> {
  const out = new Map<string, number>();
  const add = (name: string, ticks: number): void => void out.set(name, (out.get(name) ?? 0) + ticks / clockTicks);
  const fields = (text: string): { comm: string; rest: string[] } | undefined => {
    const close = text.lastIndexOf(")");
    if (close < 0) return undefined;
    return { comm: text.slice(text.indexOf("(") + 1, close), rest: text.slice(close + 2).split(" ") };
  };
  const seen = new Set<number>();
  const roots = new Set(pids);
  /** Adds `pid`'s threads under `prefix`, then each live child's under its own label; returns nothing, adds what it can read. */
  const walk = (pid: number, prefix: string): void => {
    if (seen.has(pid)) return;
    seen.add(pid);
    const children: number[] = [];
    try {
      const own = fields(readFileSync(`${proc}/${pid}/stat`, "utf8"));
      if (own && prefix === "") add("children", Number(own.rest[13]) + Number(own.rest[14]));
      for (const tid of readdirSync(`${proc}/${pid}/task`)) {
        const thread = fields(readFileSync(`${proc}/${pid}/task/${tid}/stat`, "utf8"));
        if (thread) add(`${prefix}${thread.comm}`, Number(thread.rest[11]) + Number(thread.rest[12]));
        try {
          for (const child of readFileSync(`${proc}/${pid}/task/${tid}/children`, "utf8").split(/\s+/)) if (/^\d+$/.test(child)) children.push(Number(child));
        } catch (_err) {
          // Carried, not erased: a kernel without task children lists only the named pids, as before W1-T17581.
        }
      }
    } catch (_err) {
      // Carried, not erased: a pid that exited mid-read only leaves the consumer list shorter.
      return;
    }
    // A named pid is its own root, so the supervisor's generation keeps its unprefixed thread names.
    for (const child of children) if (!roots.has(child)) walk(child, `${descendantLabel(child, proc)}/`);
  };
  for (const pid of pids) walk(pid, "");
  return out;
}

/** W1-T17581: a live descendant's label in serve.cpu_budget: its `--rmd-<name>-process` marker's name, else its comm. */
function descendantLabel(pid: number, proc: string): string {
  try {
    const argv = readFileSync(`${proc}/${pid}/cmdline`, "utf8").split("\0");
    for (const arg of argv) {
      const marker = /^--rmd-([a-z0-9-]+)-process$/.exec(arg);
      if (marker) return marker[1];
    }
  } catch (_err) {
    // Carried, not erased: an unreadable cmdline names the child by its comm below.
  }
  try {
    return readFileSync(`${proc}/${pid}/comm`, "utf8").trim() || `pid-${pid}`;
  } catch (_err) {
    // Carried, not erased: a child gone before its comm was read still has its CPU named, by pid.
    return `pid-${pid}`;
  }
}

/** W1-T13304: how often the supervisor writes `serve.cpu_budget` (incident-invariants.ts's serve-cpu-budget rule reads it). */
export const SERVE_CPU_BUDGET_INTERVAL_MS = 60 * 60_000;

/**
 * W1-T17589: an hour whose steady cores exceed this asks the active generation for a serve.thread_profile. It is
 * incident-invariants.ts's SERVE_STEADY_CPU_BUDGET_CORES, restated so the supervisor's bundle does not import the
 * incident rules; test/serve-holds-a-cpu-budget.test.ts holds the two equal.
 */
export const SERVE_CPU_PROFILE_OVER_CORES = 0.3;

/** W1-T13441: a consumer under this many cores over the hour is left off serve.cpu_budget's `threads` list. */
export const SERVE_CPU_BUDGET_THREAD_FLOOR_CORES = 0.005;

/** W1-T13304: the steps that open and close a boot window, the time serve.cpu_budget leaves out of steady CPU. */
const CPU_BOOT_OPEN_STEPS = new Set(["serve.generation_forked"]);
const CPU_BOOT_CLOSE_STEPS = new Set(["serve.cold_start_ready", "serve.handoff_done", "serve.handoff_aborted", "serve.handoff_failed", "serve.cold_start_failed", "serve.generation_restart_failed"]);
/** BACKSTOP: a window under a minute outside boots is too short to judge, so its steady_cores is null. */
const CPU_BUDGET_MIN_STEADY_MS = 60_000;

/** W1-T13304: the supervisor's CPU budget seams; every default reads this container. */
export interface ServeCpuBudgetOptions {
  usageUsec?: () => number | undefined;
  consumers?: (pids: readonly number[]) => ReadonlyMap<string, number>;
  /** Run `fn` every `ms`; returns a cancel. Defaults to an unref'd setInterval. */
  every?: (ms: number, fn: () => void) => () => void;
  intervalMs?: number;
  /** Serve's own level from the daily CPU loop; unknown when absent. */
  level?: (now: number) => ServeCpuLevel | undefined;
}

/** What the supervisor hands the meter: its own clock, log and seams, and how long a boot may stay open. */
export interface CpuBudgetTrackerOptions {
  log: (step: string, extra?: Record<string, unknown>) => void;
  clock?: Clock;
  cpuBudget?: ServeCpuBudgetOptions;
  bootBoundMs: number;
}

/**
 * W1-T13304: serve's steady CPU. The cgroup's usage is read at each boot's start and end, so the hour's row splits
 * usage exactly into boot and steady parts: steady_cores = (usage outside boots) / (seconds outside boots).
 */
export function createCpuBudgetTracker(opts: CpuBudgetTrackerOptions, overBudget: (steadyCores: number) => void = () => {}):
  { note(step: string): void; start(pids: () => number[]): void; stop(): void } {
  const clock = opts.clock ?? systemClock;
  const seams = opts.cpuBudget ?? {};
  const usage = seams.usageUsec ?? (() => cgroupCpuUsageUsec());
  const consumers = seams.consumers ?? ((pids: readonly number[]) => procCpuConsumers(pids));
  const every = seams.every ?? ((ms: number, fn: () => void) => {
    const timer = setInterval(fn, ms);
    timer.unref();
    return () => clearInterval(timer);
  });
  const intervalMs = seams.intervalMs ?? SERVE_CPU_BUDGET_INTERVAL_MS;
  let started = false;
  let cancel: (() => void) | undefined;
  let window = { atMs: 0, usage: undefined as number | undefined, bootMs: 0, bootUsec: 0, bootUnread: false };
  let boot: { atMs: number; usage: number | undefined } | undefined;
  let lastConsumers: ReadonlyMap<string, number> = new Map();
  let prevSteady: number | null = null;
  const closeBoot = (now: number, at: number | undefined): void => {
    if (boot === undefined) return;
    window.bootMs += now - Math.max(boot.atMs, window.atMs);
    if (at === undefined || boot.usage === undefined) window.bootUnread = true;
    else window.bootUsec += at - boot.usage;
    boot = undefined;
  };
  const note = (step: string): void => {
    if (!started) return;
    if (CPU_BOOT_OPEN_STEPS.has(step) && boot === undefined) boot = { atMs: clock.now(), usage: usage() };
    else if (CPU_BOOT_CLOSE_STEPS.has(step)) closeBoot(clock.now(), usage());
  };
  const sample = (pids: () => number[]): void => {
    const now = clock.now();
    const at = usage();
    // A boot still open at the hour is split there: its part so far is boot, and it reopens for the next hour.
    const reopen = boot !== undefined && now - boot.atMs < opts.bootBoundMs;
    closeBoot(now, at);
    const windowMs = now - window.atMs;
    const steadyMs = windowMs - window.bootMs;
    const usageUsec = at === undefined || window.usage === undefined ? undefined : at - window.usage;
    const steady = usageUsec === undefined || window.bootUnread || steadyMs < CPU_BUDGET_MIN_STEADY_MS
      ? null : Number((((usageUsec - window.bootUsec) / 1e6) / (steadyMs / 1000)).toFixed(3));
    const nextConsumers = consumers(pids());
    const ranked = [...nextConsumers].map(([name, seconds]) => ({ name, cores: Number((Math.max(0, seconds - (lastConsumers.get(name) ?? 0)) / (windowMs / 1000)).toFixed(3)) }))
      .sort((a, b) => b.cores - a.cores);
    const top = ranked.slice(0, 3);
    const level = seams.level?.(now);
    // W1-T13441: every named thread over the floor, not only three: a named worker below the top three still answers for its cores.
    const threads = ranked.filter((consumer) => consumer.cores >= SERVE_CPU_BUDGET_THREAD_FLOOR_CORES);
    opts.log("serve.cpu_budget", {
      window_ms: windowMs, usage_usec: usageUsec ?? null, boot_ms: window.bootMs, boot_usage_usec: window.bootUnread ? null : window.bootUsec,
      steady_cores: steady, prev_steady_cores: prevSteady, own_level_cores: level?.cores ?? null, grew: level?.grew ?? null, top, threads,
    });
    prevSteady = steady;
    lastConsumers = nextConsumers;
    if (steady !== null && steady > SERVE_CPU_PROFILE_OVER_CORES) overBudget(steady);
    window = { atMs: now, usage: at, bootMs: 0, bootUsec: 0, bootUnread: false };
    if (reopen) boot = { atMs: now, usage: at };
  };
  return {
    note,
    start(pids) {
      if (started) return;
      started = true;
      window = { atMs: clock.now(), usage: usage(), bootMs: 0, bootUsec: 0, bootUnread: false };
      lastConsumers = consumers(pids());
      cancel = every(intervalMs, () => sample(pids));
    },
    stop() {
      cancel?.();
      cancel = undefined;
    },
  };
}
