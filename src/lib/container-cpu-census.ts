/**
 * lib/container-cpu-census.ts — which work uses the CPU of the daemon's container.
 *
 * On 2026-12-26 the host ran at 799% of its 800% CPU, 704% of it in this container, and no row said what for:
 * `daemon.main_thread_cpu` covers one thread, and the heartbeat one number per container. The shared tree sampler already
 * lists every process of the container every 15 s, and the line it reads holds the process's CPU times. This module adds
 * those up by the work a process belongs to and the program it runs, and writes `daemon.container_cpu` every
 * {@link THREAD_USE_ROW_MS}, as often as the main thread's row.
 *
 * A process too short for the listing still counts: once waited for, its time is in its parent's `cutime` and `cstime`. What
 * the census already counted for a child is a credit against that, so nothing counts twice; the rest is the parent's
 * {@link ENDED_CHILDREN} line. `container_ms` is the kernel's own total for the container, so `unattributed_ms` says what the
 * census missed. The process that adopts orphans is left there on purpose: its waited time may be work already counted.
 *
 * INVARIANT: this module reads /proc and writes a row. It signals no process and starts none.
 */
import { basename } from "node:path";
import type { Clock } from "./clock.js";
import { USER_HZ } from "./garden-child-cpu.js";
import type { ProcessRow } from "./host-memory-ledger.js";
import type { LedgerLine } from "./ledger.js";
import { THREAD_USE_ROW_MS } from "./loop-stall-profiler.js";
import { gitCommandName } from "./spawn-helper.js";
import { startedProcessName } from "./started-processes.js";

export const CONTAINER_CPU_STEP = "daemon.container_cpu";
/** What follows a program's name on the line of the children it waited for and no listing saw in full. */
export const ENDED_CHILDREN = "(ended children)";
/** Lines one row holds. The time of the rest is `omitted_ms`, so a row's lines and that always add up. */
export const CONTAINER_CPU_LINES = 40;
/** BACKSTOP: the different lines held between two rows; past it a new line's time goes to `(other)`. */
const HELD_LINES_MAX = 2_000;
/** The name of a relay. The time of the short children it started is its `(ended children)` line. */
const RELAY_PROGRAM = "spawn helper";
const CGROUP_CPU_STAT = "/sys/fs/cgroup/cpu.stat";

export interface ContainerCpuLine { work: string; program: string; cpu_ms: number }

export interface ContainerCpuPorts {
  readFile: (path: string) => string;
  clock: Clock;
  write: (row: LedgerLine) => void;
  selfPid: number;
  /** Processes that only start others for the daemon: their children are named as the daemon's own. */
  relays: () => ReadonlySet<number>;
}

/** A program's name for one line: a test file or an inline script is a kind, not a name, and git is named with its command. */
export function cpuProgramName(args: readonly string[]): string {
  const name = startedProcessName(args);
  const testAt = args.indexOf("--test");
  const scriptAt = args.findIndex((arg, i) => i > 0 && basename(arg) === name);
  // Before the script the flag is Node's own; after it, the script's.
  if (/^node(?:js)?$/.test(basename(args[0] ?? "")) && testAt > 0 && (scriptAt < 0 || testAt < scriptAt)) return "node --test";
  if (/\.test\.[cm]?[jt]sx?$/.test(name)) return "test file";
  if (/^node(?:js)?$/.test(name)) return args.some((arg) => /^(?:-e|--eval|-p|--print)$/.test(arg)) ? "node -e" : "node";
  return name === "git" ? gitCommandName(args.slice(1)) : name;
}

interface Held { pid: number; parent: number; own: number; waited: number; credit: number; program: string }

/** The container's CPU so far, in ms; undefined without cgroup v2. */
function containerMs(readFile: ContainerCpuPorts["readFile"]): number | undefined {
  try {
    const usec = /^usage_usec (\d+)$/m.exec(readFile(CGROUP_CPU_STAT))?.[1];
    return usec === undefined ? undefined : Number(usec) / 1_000;
  } catch (error) {
    void error; // No cgroup v2 here: the row says null, never a total nobody read.
    return undefined;
  }
}

/**
 * One census per daemon. `workOf` names the tracked tree that holds a process; any other process belongs to the outermost
 * one the daemon started. `rows` must be a COMPLETE listing: in a partial one a live process looks ended. NEVER throws.
 */
export function createContainerCpuCensus(ports: ContainerCpuPorts): (rows: readonly ProcessRow[], workOf: ReadonlyMap<number, string>) => void {
  let held: Map<string, Held> | undefined;
  let lines = new Map<string, number>();
  let since = 0;
  let sinceContainer: number | undefined;

  const count = (work: string, program: string, ticks: number): void => {
    if (ticks <= 0) return;
    const named = JSON.stringify([work, program]);
    const key = lines.has(named) || lines.size < HELD_LINES_MAX ? named : JSON.stringify(["(other)", "(other)"]);
    lines.set(key, (lines.get(key) ?? 0) + ticks);
  };

  const programOf = (pid: number, relays: ReadonlySet<number>): string => {
    if (pid === ports.selfPid) return "daemon";
    if (relays.has(pid)) return RELAY_PROGRAM;
    try {
      return cpuProgramName(ports.readFile(`/proc/${pid}/cmdline`).split("\0").filter((arg) => arg !== ""));
    } catch (error) {
      void error; // It ended after the listing: its time still counts, under no name.
      return "unknown";
    }
  };

  const write = (now: number): void => {
    const total = containerMs(ports.readFile);
    const ms = (ticks: number): number => Math.round((ticks * 1_000) / USER_HZ);
    const all = [...lines].map(([key, ticks]) => ({ ticks, named: JSON.parse(key) as [string, string] })).sort((a, b) => b.ticks - a.ticks);
    const sum = (part: typeof all): number => ms(part.reduce((ticks, line) => ticks + line.ticks, 0));
    const container = total === undefined || sinceContainer === undefined ? null : Math.round(total - sinceContainer);
    ports.write({ run_id: "container-cpu-census", task_id: "HOST-CPU", step: CONTAINER_CPU_STEP, window_ms: now - since,
      container_ms: container, attributed_ms: sum(all), unattributed_ms: container === null ? null : container - sum(all),
      lines: all.slice(0, CONTAINER_CPU_LINES).map(({ ticks, named: [work, program] }): ContainerCpuLine => ({ work, program, cpu_ms: ms(ticks) })),
      omitted_lines: Math.max(0, all.length - CONTAINER_CPU_LINES), omitted_ms: sum(all.slice(CONTAINER_CPU_LINES)) });
    // Reached only once the row is written: a failed write keeps its window for the next pass.
    lines = new Map();
    since = now;
    sinceContainer = total;
  };

  const observe = (rows: readonly ProcessRow[], workOf: ReadonlyMap<number, string>): void => {
    const now = ports.clock.now();
    const relays = ports.relays();
    const before = held;
    const next = new Map<string, Held>();
    const live = new Map<number, Held>();
    for (const { pid, parent, start, cpu } of rows) {
      if (cpu === undefined) continue;
      const known = before?.get(`${pid}:${start}`);
      const entry = { pid, parent, own: cpu.own, waited: cpu.waited, credit: known?.credit ?? 0, program: known?.program ?? programOf(pid, relays) };
      next.set(`${pid}:${start}`, entry);
      live.set(pid, entry);
    }
    held = next;
    if (before === undefined) {
      since = now;
      sinceContainer = containerMs(ports.readFile);
      return;
    }
    // What an ended process had used was counted while it ran, or before the census began: its nearest living ancestor is
    // about to show it again as waited time.
    const parents = new Map([...before.values()].map((entry) => [entry.pid, entry.parent]));
    for (const [key, entry] of before) {
      if (next.has(key)) continue;
      const seen = new Set<number>();
      let above: number | undefined = entry.parent;
      while (above !== undefined && !live.has(above) && !seen.has(above)) { seen.add(above); above = parents.get(above); }
      const heir = above === undefined ? undefined : live.get(above);
      if (heir) heir.credit += entry.own + entry.waited + entry.credit;
    }
    const workFor = (entry: Held): string => {
      if (entry.pid === ports.selfPid) return "daemon";
      const seen = new Set<number>();
      let top = entry;
      for (let at: Held | undefined = entry; at !== undefined && !seen.has(at.pid); at = live.get(at.parent)) {
        const tracked = workOf.get(at.pid);
        if (tracked !== undefined) return tracked;
        if (at !== entry && (at.pid === ports.selfPid || at.pid === 1 || relays.has(at.pid))) break;
        seen.add(at.pid);
        top = at;
      }
      return top.program;
    };
    for (const [key, entry] of next) {
      const known = before.get(key);
      const work = workFor(entry);
      count(work, entry.program, entry.own - (known?.own ?? 0));
      const waited = entry.waited - (known?.waited ?? 0);
      const counted = Math.min(waited, entry.credit);
      entry.credit -= counted;
      if (entry.pid !== 1 || ports.selfPid === 1) count(work, `${entry.program} ${ENDED_CHILDREN}`, waited - counted);
    }
    if (now - since >= THREAD_USE_ROW_MS) write(now);
  };

  return (rows, workOf) => {
    try {
      observe(rows, workOf);
    } catch (error) {
      void error; // Reason: a census that failed loses a row; the memory sampler that calls it goes on.
    }
  };
}
