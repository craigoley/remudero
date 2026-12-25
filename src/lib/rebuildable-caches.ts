// src/lib/rebuildable-caches.ts — the caches a waiting run child can drop, because the next read rebuilds them from disk.
//
// WHY: OBSERVED 2026-12-25 on core: a fix round held 423 to 458 MiB of live heap while it only waited for its agent, and a
// build about 90 MB of ledger rows it had read once. A cache pays for itself in a daemon, which asks again every pass. A run
// child asks a few times in an hour, and what it keeps meanwhile is RAM and swap no other run can use.
//
// INVARIANT rebuilt-from-files: a cache is entered here only if it holds nothing but what files say, keyed by those files'
// own identity, and has a cheap stored form on disk. What a run learned, a count, a dedupe set or a plan it pinned never is.
//
// The owners do not import this module: ledger-union.ts is baked into the host's supervisor, whose image lists every import.

import { forgetLedgerMemos } from "./ledger-union.js";
import { forgetPlanParses } from "./plan.js";

/** Each drops what it can and names it, with the time its loading took since it was last dropped. A cache that is being
 *  loaded at that moment is left alone. */
const sources = [forgetLedgerMemos, forgetPlanParses];

export interface ForgottenCaches {
  /** The caches' own accounts of their rows, not a heap reading. */
  forgotten_cache_bytes: number;
  /** The largest ones, as `name=MiB`, so that one row says what a waiting process had been holding. */
  largest_forgotten_caches: string;
  /** Time spent loading the caches this drop let go of, each since it was last dropped. A cache that stays is not in it. */
  cache_load_ms: number;
}

const LARGEST_NAMED = 6;

/** Drops every rebuildable cache of this process. For a run child only: a daemon would load them again on its next pass. */
export function forgetRebuildableCaches(): ForgottenCaches {
  const forgotten = sources.flatMap((forget) => forget()).sort((a, b) => b.approx_bytes - a.approx_bytes);
  return {
    forgotten_cache_bytes: forgotten.reduce((sum, cache) => sum + cache.approx_bytes, 0),
    largest_forgotten_caches: forgotten.slice(0, LARGEST_NAMED)
      .map((cache) => `${cache.name}=${(cache.approx_bytes / (1024 * 1024)).toFixed(1)}`).join(","),
    cache_load_ms: Math.round(forgotten.reduce((sum, cache) => sum + cache.load_ms, 0)),
  };
}
