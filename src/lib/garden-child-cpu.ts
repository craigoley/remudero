/**
 * lib/garden-child-cpu.ts — W1-T15616: a garden child reports the CPU its pass used, so the garden lifecycle row
 * carries CPU-seconds and not only wall time. A garden child runs niced and in the idle IO class, so its wall time
 * says little about what it cost the host.
 *
 * The parent opens one extra pipe as the child's fd 3 and names it in {@link GARDEN_CPU_FD_ENV}. At the end of its pass
 * the child writes one JSON line there: its own user + system CPU (`process.cpuUsage`) and the CPU of every
 * descendant it waited for (`cutime` + `cstime` in `/proc/self/stat`). A child run by hand has no such pipe and
 * reports nothing.
 */
import { closeSync, fstatSync, readFileSync, writeSync } from "node:fs";

/** The environment variable naming the child's CPU report descriptor. */
export const GARDEN_CPU_FD_ENV = "REMUDERO_GARDEN_CPU_FD";
/** The descriptor the parent opens for the report: the first after stdin, stdout and stderr. */
export const GARDEN_CPU_FD = 3;
/** PRIMARY CONTROL: a report is one short JSON line; anything longer is not one, and the parent keeps no more of it. */
export const GARDEN_CPU_REPORT_MAX_BYTES = 1024;
/** `/proc/<pid>/stat` counts in USER_HZ, which the Linux user ABI fixes at 100 (include/uapi/asm-generic/param.h). */
export const USER_HZ = 100;

export interface GardenChildCpu {
  /** The child's own user + system CPU, in milliseconds. */
  cpuMs: number;
  /** The CPU of the descendants the child waited for, in milliseconds; null where `/proc/self/stat` cannot be read. */
  descendantCpuMs: number | null;
}

const millis = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The descendant CPU in a `/proc/<pid>/stat` line, in milliseconds; undefined when the line does not parse. Pure. */
export function descendantCpuMsFromStat(stat: string): number | undefined {
  // The command name (field 2) is in parentheses and may hold spaces; the fields after its LAST ")" start at field 3.
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = stat.slice(close + 1).trim().split(/ +/);
  // Field 16 is cutime and field 17 cstime (proc(5)); fields[0] is field 3.
  const cutime = Number(fields[13]), cstime = Number(fields[14]);
  if (!Number.isSafeInteger(cutime) || !Number.isSafeInteger(cstime) || cutime < 0 || cstime < 0) return undefined;
  return ((cutime + cstime) * 1000) / USER_HZ;
}

/** A report line from the child; undefined for anything that is not exactly one. Pure. */
export function parseGardenChildCpu(text: string): GardenChildCpu | undefined {
  if (text.length === 0 || text.length > GARDEN_CPU_REPORT_MAX_BYTES) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // deliberate: a line that is not JSON is no report, and the row carries no CPU rather than a wrong one.
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { cpuMs, descendantCpuMs } = raw as Record<string, unknown>;
  if (!millis(cpuMs) || !(descendantCpuMs === null || millis(descendantCpuMs))) return undefined;
  return { cpuMs, descendantCpuMs };
}

export interface GardenChildCpuPorts {
  env: NodeJS.ProcessEnv;
  cpuUsage: () => NodeJS.CpuUsage;
  readStat: () => string;
  isPipe: (fd: number) => boolean;
  write: (fd: number, text: string) => void;
  close: (fd: number) => void;
}

const realPorts = (): GardenChildCpuPorts => ({
  env: process.env,
  cpuUsage: () => process.cpuUsage(),
  readStat: () => readFileSync("/proc/self/stat", "utf8"),
  // A Node "pipe" stdio entry is a Unix socket pair under libuv, not a FIFO; either is the parent's pipe.
  isPipe: (fd) => { const stat = fstatSync(fd); return stat.isSocket() || stat.isFIFO(); },
  write: (fd, text) => void writeSync(fd, text),
  close: (fd) => closeSync(fd),
});

/** What this process has used so far, itself and in the descendants it waited for. */
export function processCpu({ cpuUsage, readStat }: Pick<GardenChildCpuPorts, "cpuUsage" | "readStat"> = realPorts()): GardenChildCpu {
  const { user, system } = cpuUsage();
  let descendantCpuMs: number | null = null;
  try {
    descendantCpuMs = descendantCpuMsFromStat(readStat()) ?? null;
  } catch {
    // deliberate: without /proc the descendants are unmeasured, which null says; the process's own CPU still stands.
  }
  return { cpuMs: (user + system) / 1000, descendantCpuMs };
}

/**
 * Takes the report descriptor out of this process's environment, so no descendant inherits it, and returns the call
 * that reports this pass's CPU there. Without the variable, or when the descriptor is not a pipe, the call does
 * nothing. It reports at most once and returns whether it wrote.
 */
export function gardenChildCpuReporter(ports: Partial<GardenChildCpuPorts> = {}): () => boolean {
  const io = { ...realPorts(), ...ports };
  const named = io.env[GARDEN_CPU_FD_ENV];
  delete io.env[GARDEN_CPU_FD_ENV];
  let done = named !== String(GARDEN_CPU_FD);
  return () => {
    if (done) return false;
    done = true;
    try {
      if (!io.isPipe(GARDEN_CPU_FD)) return false;
    } catch {
      // deliberate: no open descriptor 3 means the parent opened no report pipe, so there is nothing to report to.
      return false;
    }
    const report = processCpu(io);
    try {
      io.write(GARDEN_CPU_FD, `${JSON.stringify(report)}\n`);
      return true;
    } catch {
      // deliberate: a parent that closed its end has stopped reading; the pass's own outcome does not depend on this.
      return false;
    } finally {
      try { io.close(GARDEN_CPU_FD); }
      catch { /* deliberate: an already-closed descriptor has nothing left to release. */ }
    }
  };
}
