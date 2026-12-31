import { AsyncLocalStorage } from "node:async_hooks";

/**
 * lib/fixture-idle-signal.ts — W1-T19082: one fixture's answer to "is any work still outstanding?".
 *
 * A fixture that counts quiet polls can call itself idle while a refill is armed but not started, while a read
 * outlives the fallback that already answered, or while transport work is queued. This signal holds all three
 * until each is reported over. Every instance owns its own books: there is no module-level registry.
 *
 * INVARIANT never-idle-early: an id stays outstanding until its own settle, end or finish. A transition on an id
 * that is not outstanding throws, and so does a second schedule, begin or enqueue of one that is, because either
 * would let the books read empty while work is still running.
 */

export interface FixtureIdleSnapshot {
  fixtureId: string;
  idle: boolean;
  /** Each outstanding item as `<kind> <id> (<state>)`. */
  outstanding: string[];
}

export interface FixtureIdleSignal {
  refill: { schedule(chain: string): void; start(chain: string): void; settle(chain: string): void };
  ownRead: { begin(read: string): void; fallbackAnswered(read: string): void; end(read: string): void };
  transport: { enqueue(job: string): void; start(job: string): void; finish(job: string): void };
  snapshot(): FixtureIdleSnapshot;
  /** Resolves once nothing is outstanding; rejects after `timeoutMs` naming what still is. */
  waitIdle(timeoutMs: number): Promise<void>;
}

export function createFixtureIdleSignal(fixtureId: string): FixtureIdleSignal {
  const waiters = new Set<() => void>();
  const books: Map<string, string>[] = [];
  const names: (() => string[])[] = [];
  const outstanding = (): string[] => names.flatMap((list) => list());

  // Checked a microtask later, so work handed to the next item in the same turn never reads as idle.
  const wakeIfIdle = (): void => queueMicrotask(() => {
    if (books.every((book) => book.size === 0)) for (const wake of [...waiters]) wake();
  });

  /** One kind of work: each outstanding id and the state it is in. */
  const ledger = (kind: string) => {
    const book = new Map<string, string>();
    books.push(book);
    names.push(() => [...book].map(([id, state]) => `${kind} ${id} (${state})`));
    const refuse = (problem: string): never => {
      throw new Error(`fixture idle signal "${fixtureId}": ${problem}`);
    };
    const known = (id: string): void => {
      if (!book.has(id)) refuse(`no outstanding ${kind} "${id}"`);
    };
    return {
      open(id: string, state: string): void {
        if (book.has(id)) refuse(`${kind} "${id}" is already outstanding`);
        book.set(id, state);
      },
      move(id: string, state: string): void {
        known(id);
        book.set(id, state);
      },
      close(id: string): void {
        known(id);
        book.delete(id);
        wakeIfIdle();
      },
    };
  };

  const refills = ledger("refill");
  const reads = ledger("own-read");
  const jobs = ledger("transport");

  return {
    refill: {
      schedule: (chain) => refills.open(chain, "scheduled"),
      start: (chain) => refills.move(chain, "running"),
      settle: (chain) => refills.close(chain),
    },
    ownRead: {
      begin: (read) => reads.open(read, "reading"),
      fallbackAnswered: (read) => reads.move(read, "fallback answered"),
      end: (read) => reads.close(read),
    },
    transport: {
      enqueue: (job) => jobs.open(job, "queued"),
      start: (job) => jobs.move(job, "running"),
      finish: (job) => jobs.close(job),
    },
    snapshot() {
      const held = outstanding();
      return { fixtureId, idle: held.length === 0, outstanding: held };
    },
    waitIdle(timeoutMs) {
      if (outstanding().length === 0) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          clearTimeout(timer);
          waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(() => {
          waiters.delete(wake);
          reject(new Error(`fixture idle signal "${fixtureId}": not idle after ${timeoutMs} ms; `
            + `still waiting on ${outstanding().join(", ")}`));
        }, timeoutMs);
        waiters.add(wake);
      });
    },
  };
}

/** Async descendants of one daemon share its books, including reads started by its producers. */
const daemonIdle = new AsyncLocalStorage<FixtureIdleSignal>();
export const currentFixtureIdleSignal = (): FixtureIdleSignal | undefined => daemonIdle.getStore();
export function withFixtureIdleSignal<T>(signal: FixtureIdleSignal, run: () => T): T {
  return daemonIdle.run(signal, run);
}

let producerSequence = 0;
/** Preserve synchronous producers while holding asynchronous ones through either settlement. */
export function trackFixtureRefill<T>(run: () => T): T {
  const signal = currentFixtureIdleSignal();
  if (!signal) return run();
  const id = String(++producerSequence);
  signal.refill.schedule(id);
  signal.refill.start(id);
  try {
    const result = run();
    if (result instanceof Promise) return result.finally(() => signal.refill.settle(id)) as T;
    signal.refill.settle(id);
    return result;
  } catch (error) {
    signal.refill.settle(id);
    throw error;
  }
}
