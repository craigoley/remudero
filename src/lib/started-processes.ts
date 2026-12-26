import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseProcStat } from "./host-memory-ledger.js";
import { installedSpawnHelper } from "./spawn-helper.js";

/** Not work by itself: the short reads the daemon's ticker starts every few seconds, and the compiler service that a daemon
 *  run from source keeps for its whole life. */
const NOT_WORK: ReadonlySet<string> = new Set(["git", "gh", "esbuild"]);
/** A command whose first argument is its program. */
const RUNTIMES: ReadonlySet<string> = new Set(["node", "bash", "sh"]);
/** Node's options whose value is a file it loads before the program. */
const PRELOADS: ReadonlySet<string> = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader"]);

export interface StartedProcessPorts {
  platform?: NodeJS.Platform;
  parentPid?: number;
  /** The spawn helper lives as long as the daemon, so it is never work. */
  helperPid?: number;
  list?: () => string[];
  read?: (path: string) => string;
}

/** What a child runs, from its argument list: a program's file name and, for the CLI, its verb. Never another argument. */
export function startedProcessName(args: readonly string[]): string {
  const program = basename(args[0] ?? "");
  if (!RUNTIMES.has(program)) return program || "unknown";
  const at = args.findIndex((arg, i) => i > 0 && !/^(?:-|file:)/.test(arg) && !PRELOADS.has(args[i - 1]!) && (/\.(?:m?js|c?ts|sh)$/.test(arg) || basename(arg) === "rmd"));
  if (at < 0) return program;
  const name = basename(args[at]!);
  const verb = args.slice(at + 1).find((arg) => arg !== "--main-entry-source" && !arg.startsWith("{"));
  return /^(?:rmd|run-task\..+)$/.test(name) && verb !== undefined && /^[a-z][a-z-]*$/.test(verb) ? `rmd ${verb}` : name;
}

/**
 * The first process this one started that still works, or undefined. The kernel's own list also holds a child that no registry
 * names: on 2026-12-23 a daemon parked beside a comparison review it had started, and the review's result was lost.
 * Without /proc there is no answer, and undefined says nothing. An unreadable /proc throws.
 */
export function startedProcessStillRunning(ports: StartedProcessPorts = {}): string | undefined {
  if ((ports.platform ?? process.platform) !== "linux") return undefined;
  const read = ports.read ?? ((path) => readFileSync(path, "utf8"));
  const parent = ports.parentPid ?? process.pid;
  const helper = ports.helperPid ?? installedSpawnHelper()?.pid;
  for (const entry of (ports.list ?? (() => readdirSync("/proc")))()) {
    if (!/^[1-9][0-9]*$/.test(entry) || Number(entry) === helper) continue;
    let args: string[];
    try {
      const stat = parseProcStat(read(`/proc/${entry}/stat`));
      if (stat === undefined || stat.parent !== parent || stat.zombie) continue;
      args = read(`/proc/${entry}/cmdline`).split("\0").filter((arg) => arg !== "");
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes(String((error as NodeJS.ErrnoException).code))) continue; // it ended during this read
      throw error;
    }
    const name = startedProcessName(args);
    if (!NOT_WORK.has(name)) return name;
  }
  return undefined;
}
