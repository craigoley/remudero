/**
 * test/setup/gh-shim-drain.ts — W1-T15685: the idle drain a suite awaits before it restores `PATH`.
 *
 * Shim events alone cannot say a fixture is done: a read still waiting to spawn has none. So idle also needs the
 * test process to hold no pending work that could launch one. `node --test` runs each file in its own process,
 * and tests in a file run one at a time, so the process's pending work is this fixture's.
 *
 * INVARIANT no-gh-after-restore: the drain resolves only when a whole window passed with no open call, no new
 * start and no pending work. Work behind an unref'd timer or on another thread is not seen.
 */
import { createHook } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { GhShim } from "#test/helpers/gh-shim.js";

/** The sample step of the quiet poll this drain replaces (docs/forensics/sweep-quiet-poll-drain.md). */
export const DRAIN_IDLE_WINDOW_MS = 50;
/** That poll's cap of 600 rounds of 50 ms. */
export const DRAIN_CEILING_MS = 30_000;

/** The runner's own stdio stays open for the whole file, so it is never pending work. */
const STANDING = new Set(["PipeWrap", "TTYWrap"]);

/** Node's longest timer. The test runner holds an interval this long once the loop has drained mid-file; it
 *  cannot fire within a run, so it is not pending work. Seen from import time, before any test runs. */
const NEVER_MS = 2 ** 31 - 1;
const never = new Set<number>();
createHook({
  init(id, type, _trigger, resource) {
    if (type === "Timeout" && (resource as { _idleTimeout?: number })._idleTimeout === NEVER_MS) never.add(id);
  },
  destroy(id) { never.delete(id); },
}).enable();

function pendingWork(): string[] {
  let skip = never.size;
  return process.getActiveResourcesInfo().filter((kind) => !STANDING.has(kind) && !(kind === "Timeout" && skip-- > 0));
}

export async function drainGhShim(shims: GhShim | GhShim[], opts: { ceilingMs?: number } = {}): Promise<void> {
  const all = [shims].flat();
  const ceilingMs = opts.ceilingMs ?? DRAIN_CEILING_MS;
  const deadline = performance.now() + ceilingMs;
  const sample = () => {
    const events = all.flatMap((gh) => gh.events());
    const starts = events.filter((event) => event.phase === "start").length;
    return { starts, open: starts - (events.length - starts), pending: pendingWork() };
  };
  let before = sample();
  for (;;) {
    await sleep(DRAIN_IDLE_WINDOW_MS);
    const after = sample();
    if (after.open === 0 && after.starts === before.starts && before.pending.length === 0 && after.pending.length === 0) return;
    if (performance.now() >= deadline) {
      throw new Error(`drainGhShim: not idle after ${ceilingMs} ms; ${after.open} gh call(s) still open, `
        + `${after.starts} started, pending work: ${after.pending.join(", ") || "none"}`);
    }
    before = after;
  }
}
