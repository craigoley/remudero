/**
 * W1-T19778 — WORK THAT IS LEFT BEHIND CHANGES NOTHING MORE. On 2026-12-28 one light pass awaited two pull requests' walks
 * whose answer never came. For hours no pass could start a repair or ask the safety judge, because that pass still ran.
 * A caller that stops waiting calls {@link LeavableWork.leave}. From then on a GitHub write, a git push, a worker's start
 * and a safety ruling asked for inside that work's scope are refused at their own boundary, however late it wakes up.
 * Loading this module arms the live-write guard with that refusal; the transport, git and the provider ask here themselves.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { refuseLiveWritesOfLeftWork } from "./live-write-guard.js";

/** Thrown at a boundary: the work that asked was left behind, and another run may own its subject now. */
export class LeftBehindWorkError extends RmdError {
  constructor(effect: string, reason: string) {
    super("github", GENERIC_EXIT_CODE, `${effect} refused: this work was left behind (${reason})`, { effect, reason });
    this.name = "LeftBehindWorkError";
  }
}

const scope = new AsyncLocalStorage<LeavableWork>();

export class LeavableWork {
  private asked: string | undefined;
  private leftFor: string | undefined;
  private running = 0;
  private release!: () => void;
  /** Resolves once the work is left. */
  readonly left = new Promise<void>((resolve) => { this.release = resolve; });

  run<T>(start: () => T): T {
    return scope.run(this, start);
  }

  /** Nobody waits for this work any more. With `afterRunning` it is left once every tracked effect has ended: until then
   *  this work still owns its subject, and {@link refusal} says so by staying undefined. */
  leave(reason: string, opts: { afterRunning?: boolean } = {}): void {
    this.asked ??= reason;
    if (opts.afterRunning !== true || this.running === 0) this.end();
  }

  /** Why the work was left; undefined while it still owns its subject. */
  refusal(): string | undefined {
    return this.leftFor;
  }

  /** Counts `effect` as running until it settles. */
  track(effect: Promise<unknown>): void {
    this.running++;
    const ended = (): void => {
      this.running--;
      if (this.asked !== undefined && this.running === 0) this.end();
    };
    effect.then(ended, ended);
  }

  private end(): void {
    this.leftFor ??= this.asked;
    this.release();
  }
}

/** Adds `key` to `held` until the returned release is called, or until the work running here is left: a walk that hangs with
 *  a claim must not keep it from the next one. After either, the release does nothing, so it never frees a later holder. */
export function holdWhileOwned(held: Set<string>, key: string): () => void {
  held.add(key);
  let freed = false;
  const free = (): void => {
    if (!freed) held.delete(key);
    freed = true;
  };
  void scope.getStore()?.left.then(free);
  return free;
}

export function currentLeavableWork(): LeavableWork | undefined {
  return scope.getStore();
}

/** Why the work running here was left behind; undefined for work somebody still waits for. */
export function leftBehindReason(): string | undefined {
  return scope.getStore()?.refusal();
}

/** The check every effect boundary makes: nothing happens unless the work running here was left behind. */
export function refuseIfLeftBehind(effect: string): void {
  const reason = leftBehindReason();
  if (reason !== undefined) throw new LeftBehindWorkError(effect, reason);
}
refuseLiveWritesOfLeftWork(refuseIfLeftBehind);

/** `effect`, which changes something, once it has started: the work running here owns its subject until it has settled. */
export function trackEffect<T>(effect: Promise<T>): Promise<T> {
  scope.getStore()?.track(effect);
  return effect;
}
