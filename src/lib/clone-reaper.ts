import { execFile, execFileSync } from "node:child_process";

import { GIT_FETCH_KILL_GRACE_MS } from "./git-fetch-retry.js";
import { boundChildByLoopTime } from "./loop-bounded-child.js";

/** Backstop on an awaited `lsof +D`. MEASURED 2026-10-06: 0.6 s over a 20,943-file
 *  `.git`; lsof stats every file, so the 141,536-object store projects to ~4 s. ~15x that for a loaded host. */
const OPEN_FILE_PROBE_TIMEOUT_MS = 60_000;

/** The count an awaited probe read, or the bound it was killed at — never a count it did not read. */
export type OpenFileProbe = { count: number } | { timedOutAfterMs: number };

/** `exitCode` is null when the child never ran or died by a signal. */
interface BoundedRun {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
}

/** One awaited spawn: SIGTERM at `timeoutMs`, SIGKILL after the grace. Never rejects. */
function runBounded(file: string, args: readonly string[], timeoutMs: number): Promise<BoundedRun> {
  return new Promise((resolve) => {
    const child = execFile(file, [...args], { encoding: "utf8" }, (err, stdout) => {
      bound.cancel();
      const code = (err as { code?: unknown } | null)?.code;
      resolve({ stdout, timedOut: bound.timedOut, exitCode: err === null ? 0 : typeof code === "number" ? code : null });
    });
    // W1-T9651: loop-available time, so a held loop never reports a finished probe as timed out.
    const bound = boundChildByLoopTime(child, timeoutMs, { escalateAfterMs: GIT_FETCH_KILL_GRACE_MS });
  });
}

function nonEmptyLineCount(out: string): number {
  return out.split("\n").filter((l) => l.trim().length > 0).length;
}

/**
 * Real liveness probe: how many open files `lsof` reports anywhere under `dir`. A non-zero
 * count means a live process holds the tree. FAIL-CLOSED: if `lsof` cannot be run at all we
 * return 1 ("something holds it") rather than 0, so a probe failure keeps the directory
 * instead of authorising a delete. `lsof +D` exits non-zero when it finds nothing, so a
 * non-zero exit with empty output is the genuine "nothing holds it" answer.
 */
export function defaultOpenFileCount(dir: string): number {
  try {
    const out = execFileSync("lsof", ["+D", dir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\n").filter((l) => l.trim().length > 0).length;
  } catch (e) {
    const err = e as { status?: number; stdout?: string };
    if (typeof err.status === "number") {
      const out = err.stdout ?? "";
      return out.split("\n").filter((l) => l.trim().length > 0).length;
    }
    return 1; // lsof missing or unrunnable — fail closed, treat as held
  }
}

/** {@link defaultOpenFileCount}, awaited and bounded; same answers, 1 (held) when lsof cannot run. Kept
 *  `+D`: `+d` misses `objects/xx/` handles, and `/proc/<pid>/fd` is Linux-only and misses cwd/mmap. */
export async function defaultOpenFileCountAsync(dir: string, timeoutMs = OPEN_FILE_PROBE_TIMEOUT_MS): Promise<OpenFileProbe> {
  const r = await runBounded("lsof", ["+D", dir], timeoutMs);
  if (r.timedOut) return { timedOutAfterMs: timeoutMs };
  return { count: r.exitCode === null ? 1 : nonEmptyLineCount(r.stdout) };
}
