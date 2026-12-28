import { typecheckEnv } from "./typecheck-buildinfo.js";

const MiB = 1024 ** 2;

export interface CompilerBudget {
  reservationBytes: number;
  parentBytes: number;
  nativeBytes: number;
  scratchBytes: number;
  heapBytes: number;
}

/** Price the launcher, observer, native overhead and buffered diagnostics inside the existing admission. */
export function compilerBudget(reservationBytes: number, parentRss = process.memoryUsage().rss): CompilerBudget | undefined {
  const parentBytes = Math.ceil(parentRss / MiB) * MiB + 256 * MiB;
  const nativeBytes = 256 * MiB, scratchBytes = 256 * MiB;
  const heapBytes = Math.min(3 * 1024 * MiB, Math.floor((reservationBytes - parentBytes - nativeBytes - scratchBytes) / MiB) * MiB);
  if (!Number.isSafeInteger(reservationBytes) || heapBytes < 64 * MiB) return undefined;
  return { reservationBytes, parentBytes, nativeBytes, scratchBytes, heapBytes };
}

/** Go's limit is soft; explicit operator limits retain their existing meaning. */
export function compilerEnvironment(env: NodeJS.ProcessEnv, budget: CompilerBudget): NodeJS.ProcessEnv {
  return typecheckEnv(env, env.GOMEMLIMIT ?? `${budget.heapBytes}B`);
}
