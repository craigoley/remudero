/**
 * lib/daemon-child-priority.ts — W1-T18527: a child the daemon starts runs below the daemon's own loop by default.
 *
 * The daemon's one thread starts every review, build and housekeeping job. A child at the loop's own priority takes half
 * of a core the loop wants. MEASURED 2026-12-23 23:45Z to 23:50Z: the loop ran 45% of the time and waited for a CPU 35%.
 * From 2026-12-24 00:30Z to 00:40Z a retro beside it used 0.38 cores at priority 0, because only the run, garden and
 * cadence children were ever lowered, each at its own start.
 *
 * So the rule is the other way round: every child is lowered, and the few the loop waits for name themselves here.
 * Nice, not a cap: an idle CPU is still the child's. Two places apply it, because a routed child is the spawn helper's
 * and not the daemon's: the meter on `ChildProcess.prototype.spawn` (read-plane.ts) and the helper (spawn-helper.ts).
 *
 * THE EXCEPTIONS
 * - `git` and `gh`: a pass awaits hundreds of these short reads, one after another.
 * - A start inside {@link atLoopPriority}: the spawn helper, whose answers every routed call awaits, and a standby
 *   daemon, which becomes the daemon and can never raise its own priority again.
 * - A synchronous child, which stops the loop until it ends, never reaches either place.
 */
import { readdirSync } from "node:fs";
import { getPriority, setPriority } from "node:os";
import { basename } from "node:path";

/** Below the daemon's loop, and level with the builds and reviews it starts (run-child.ts RUN_CHILD_NICENESS). */
export const DAEMON_CHILD_NICENESS = 10;

/** The short reads a pass awaits one after another. */
const AWAITED_PROGRAMS: ReadonlySet<string> = new Set(["git", "gh"]);

let keepsLoopPriority = false;

/** Run `start`, a synchronous spawn call, so that the child it starts keeps the loop's own priority. */
export function atLoopPriority<T>(start: () => T): T {
  const outer = keepsLoopPriority;
  keepsLoopPriority = true;
  try { return start(); }
  finally { keepsLoopPriority = outer; }
}

/** The niceness a child running `file` starts at, or undefined when it keeps the loop's. */
export function daemonChildNiceness(file: string): number | undefined {
  return keepsLoopPriority || AWAITED_PROGRAMS.has(basename(file)) ? undefined : DAEMON_CHILD_NICENESS;
}

/**
 * Lower a child the daemon just started. A priority belongs to one thread and passes to the threads it starts later, so
 * threads the child started before this call are lowered too. A child already at or below the niceness is left as it is,
 * and nothing here throws: a child that has ended needs no priority, and a refusal costs only the priority.
 */
export function lowerDaemonChild(pid: number | undefined, file: string): void {
  const niceness = daemonChildNiceness(file);
  if (niceness === undefined || pid === undefined || pid <= 0 || pid === process.pid) return;
  try {
    if (getPriority(pid) >= niceness) return;
    setPriority(pid, niceness);
    for (const thread of readdirSync(`/proc/${pid}/task`)) {
      if (Number(thread) !== pid) setPriority(Number(thread), niceness);
    }
  } catch (error) {
    void error; // Reason: the child has ended, or the system has no /proc; run_child.priority_degraded names a host that refuses.
  }
}
