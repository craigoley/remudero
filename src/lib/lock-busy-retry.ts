/**
 * Retry an operation while another holder has its lock, instead of failing the caller on a lock
 * held for seconds. Measured 2026-09-30: 11 of 42 build runs ended "managed checkout refresh
 * refused: another dispatch holds <lock>" because a peer dispatch held the refresh lock while it
 * set up its worktree. Any other failure, or a lock that outlasts the waits, is rethrown as before.
 */
export async function retryWhileLockBusy<T>(
  attempt: () => T,
  isLockBusy: (error: unknown) => boolean,
  opts: {
    log?: (step: string, extra?: Record<string, unknown>) => void;
    sleep?: (ms: number) => Promise<void>;
    waitsMs?: readonly number[];
  } = {},
): Promise<T> {
  const waits = opts.waitsMs ?? [5_000, 10_000, 15_000, 20_000, 25_000];
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let i = 0; ; i++) {
    try {
      return attempt();
    } catch (error) {
      if (i >= waits.length || !isLockBusy(error)) throw error;
      opts.log?.("lock.busy_wait", { attempt: i + 1, wait_ms: waits[i] });
      await sleep(waits[i]!);
    }
  }
}

/** How often a build looks at the checkout lock again, and how long it lets ONE holder keep it: the longest hold seen on
 *  2026-12-24 was 198 s, with ten builds starting together on a busy host. */
export const CHECKOUT_LOCK_POLL_MS = 5_000;
export const CHECKOUT_LOCK_HOLDER_PATIENCE_MS = 9 * 60_000;

/**
 * W1-T18779: wait for a lock while it passes from holder to holder, and at most {@link CHECKOUT_LOCK_HOLDER_PATIENCE_MS} for
 * any one of them. {@link retryWhileLockBusy} counts 75 s whoever holds the lock, so four builds that waited behind one slow
 * worktree were thrown away together. The acquirer itself takes over a dead holder's lock, so the bound is only for a live
 * holder that never finishes. `holderOf` names the holder that a busy error met.
 */
export async function waitOutLockHolders<T>(
  attempt: () => T,
  isLockBusy: (error: unknown) => boolean,
  holderOf: (error: unknown) => string,
  opts: { log?: (step: string, extra?: Record<string, unknown>) => void; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let holder: string | undefined;
  let waitedMs = 0;
  for (;;) {
    try {
      return attempt();
    } catch (error) {
      if (!isLockBusy(error)) throw error;
      const met = holderOf(error);
      if (met !== holder) {
        // One row for each holder waited for, not one for each look.
        opts.log?.("lock.busy_wait", { holder: met });
        holder = met;
        waitedMs = 0;
      } else if (waitedMs >= CHECKOUT_LOCK_HOLDER_PATIENCE_MS) throw error;
      await sleep(CHECKOUT_LOCK_POLL_MS);
      waitedMs += CHECKOUT_LOCK_POLL_MS;
    }
  }
}
