import { typecheckEnv } from "./typecheck-buildinfo.js";

const MiB = 1024 ** 2;
const NATIVE_BYTES = 256 * MiB;
const MIN_HEAP_BYTES = 64 * MiB;
const parentBytesFor = (rss: number): number => Math.ceil(rss / MiB) * MiB + 256 * MiB;

export interface CompilerBudget {
  reservationBytes: number;
  parentBytes: number;
  nativeBytes: number;
  scratchBytes: number;
  heapBytes: number;
}

/** Price the launcher, observer, native overhead and buffered diagnostics inside the existing admission. */
export function compilerBudget(reservationBytes: number, parentRss = process.memoryUsage().rss, scratchBytes = 256 * MiB): CompilerBudget | undefined {
  const parentBytes = parentBytesFor(parentRss);
  const nativeBytes = NATIVE_BYTES;
  const heapBytes = Math.min(3 * 1024 * MiB, Math.floor((reservationBytes - parentBytes - nativeBytes - scratchBytes) / MiB) * MiB);
  if (!Number.isSafeInteger(reservationBytes) || heapBytes < MIN_HEAP_BYTES) return undefined;
  return { reservationBytes, parentBytes, nativeBytes, scratchBytes, heapBytes };
}

/** Learned peaks measure the native child alone; reserve at least enough for its parents and a usable heap. */
export function compilerReservationBytes(peakBytes: number, parentRss: number, scratchBytes: number): number {
  return Math.max(peakBytes, parentBytesFor(parentRss) + NATIVE_BYTES + scratchBytes + MIN_HEAP_BYTES);
}

/** Go's limit is soft; explicit operator limits retain their existing meaning. */
export function compilerEnvironment(env: NodeJS.ProcessEnv, budget: CompilerBudget): NodeJS.ProcessEnv {
  return typecheckEnv(env, env.GOMEMLIMIT ?? `${budget.heapBytes}B`);
}
