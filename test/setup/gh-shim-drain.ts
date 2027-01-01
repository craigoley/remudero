/**
 * test/setup/gh-shim-drain.ts — W1-T15685: the idle drain a suite awaits before it restores `PATH`.
 *
 * Shim events alone cannot say a fixture is done: a read still waiting to spawn has none. Each fixture therefore
 * runs its subject inside its own {@link fixtureWork} scope, which holds W1-T19082's fixture idle signal
 * (docs/forensics/sweep-quiet-poll-drain.md, "admissible idle signal"). The scope reports into that signal every
 * timer (unref'd ones too), child process, pipe, file request and worker the subject creates, so a scheduled
 * refill, a read that outlived its fallback and a queued transport call each hold it not idle.
 *
 * INVARIANT no-gh-after-restore: the drain resolves only when the fixture's signal is idle and a whole window
 * passed with no open call and no new start. Only work started inside the scope is seen.
 */
import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { createFixtureIdleSignal, withFixtureIdleSignal, type FixtureIdleSignal } from "#src/lib/fixture-idle-signal.js";
import type { GhShim } from "#test/helpers/gh-shim.js";

/** The sample step of the quiet poll this drain replaces (docs/forensics/sweep-quiet-poll-drain.md). */
export const DRAIN_IDLE_WINDOW_MS = 50;
/** That poll's cap of 600 rounds of 50 ms. */
export const DRAIN_CEILING_MS = 30_000;

/** Done when destroyed: a timer may fire again, and a handle lives until it closes. */
const HANDLES = new Set(["Timeout", "Immediate", "PROCESSWRAP", "PIPEWRAP", "WORKER"]);
/** Done once the callback has run: their destroy can wait for garbage collection. */
const REQUESTS = new Set(["FSREQCALLBACK", "FSREQPROMISE", "GETADDRINFOREQWRAP"]);

const scope = new AsyncLocalStorage<FixtureIdleSignal>();
const held = new Map<number, { request: boolean; done: () => void }>();
const settle = (id: number): void => {
  held.get(id)?.done();
  held.delete(id);
};
createHook({
  init(id, type) {
    const signal = scope.getStore();
    const request = REQUESTS.has(type);
    if (!signal || (!request && !HANDLES.has(type))) return;
    const job = `${type}#${id}`;
    signal.transport.enqueue(job);
    held.set(id, { request, done: () => signal.transport.finish(job) });
  },
  after(id) { if (held.get(id)?.request) settle(id); },
  destroy: settle,
}).enable();

export interface FixtureWork {
  signal: FixtureIdleSignal;
  /** `subject`, with everything it starts counted against this fixture. */
  wrap<A extends unknown[], R>(subject: (...args: A) => R): (...args: A) => R;
}

let fixtureSequence = 0;
export function fixtureWork(): FixtureWork {
  const signal = createFixtureIdleSignal(`gh-shim-fixture-${++fixtureSequence}`);
  return {
    signal,
    wrap: (subject) => (...args) => scope.run(signal, () => withFixtureIdleSignal(signal, () => subject(...args))),
  };
}

export async function drainGhShim(shims: GhShim | GhShim[], work: FixtureWork,
  opts: { ceilingMs?: number } = {}): Promise<void> {
  const all = [shims].flat();
  const ceilingMs = opts.ceilingMs ?? DRAIN_CEILING_MS;
  const deadline = performance.now() + ceilingMs;
  const sample = () => {
    const events = all.flatMap((gh) => gh.events());
    const starts = events.filter((event) => event.phase === "start").length;
    return { starts, open: starts - (events.length - starts), pending: work.signal.snapshot().outstanding };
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
