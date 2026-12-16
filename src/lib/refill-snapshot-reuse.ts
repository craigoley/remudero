/**
 * lib/refill-snapshot-reuse.ts — W1-T14893: a lane refill reuses the tick read published moments ago.
 *
 * Each lane refill used to await a full tick read before choosing work, while the tick loop had published
 * one moments earlier. A refill now reuses that published snapshot when it is younger than the measured
 * median interval between the tick's own reads and no GitHub wake since says a pull request closed. Serve keeps
 * the newest such wake apart from the coalesced wake marker, so a later delivery cannot hide it. Any other case reads afresh, exactly as before.
 *
 * INVARIANT unchanged-guards: reuse only chooses which merged set the refill selects against. The dispatch
 * claim, open-PR and pushed-run-branch checks still run on every candidate, so a merge the snapshot missed
 * is still refused before a run starts.
 *
 * W1-T17123: a refill that must read joins the read another refill has in flight, unless a pull request closed at
 * or after the moment that read was asked for. The read plane runs one read at a time, so six lanes refilled by one
 * merge used to wait for six reads in a row.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";

/** A GitHub wake the daemon observed: its event, its action and when serve received it. */
export interface RefillWake {
  deliveryId?: string;
  event: string;
  action?: string;
  atMs: number;
}

export type RefillReadReason = "fresh" | "no-snapshot" | "no-interval" | "stale" | "merge-wake";

export interface RefillReadDecision {
  decision: "reuse" | "read";
  reason: RefillReadReason;
  snapshotAgeMs?: number;
}

/**
 * A wake that can change what is merged: a pull request that closed. A push to a run branch needs no wake here:
 * the pushed-run-branch check refuses that candidate before a run starts.
 */
export function isMergeWake(wake: Pick<RefillWake, "event" | "action">): boolean {
  return wake.event === "pull_request" && wake.action === "closed";
}

/**
 * "reuse" when the published snapshot is younger than the measured median tick read interval and no
 * merge wake arrived after it; "read" otherwise. A missing snapshot or interval always reads.
 */
export function decideRefillRead(input: {
  snapshotAtMs: number | undefined;
  nowMs: number;
  wakesSince: readonly RefillWake[];
  readIntervalMs: number | undefined;
}): RefillReadDecision {
  const { snapshotAtMs, nowMs, wakesSince, readIntervalMs } = input;
  if (snapshotAtMs === undefined) return { decision: "read", reason: "no-snapshot" };
  const snapshotAgeMs = Math.max(0, nowMs - snapshotAtMs);
  if (readIntervalMs === undefined || !(readIntervalMs > 0)) return { decision: "read", reason: "no-interval", snapshotAgeMs };
  if (wakesSince.some((wake) => wake.atMs >= snapshotAtMs && isMergeWake(wake))) {
    return { decision: "read", reason: "merge-wake", snapshotAgeMs };
  }
  if (snapshotAgeMs >= readIntervalMs) return { decision: "read", reason: "stale", snapshotAgeMs };
  return { decision: "reuse", reason: "fresh", snapshotAgeMs };
}

/** The last {@link REFILL_READ_HISTORY} known gaps: a predecessor's, then those between this run's settled reads. */
function recentGapsMs(settledAtMs: readonly number[], earlierGapsMs: readonly number[]): number[] {
  const gaps = [...earlierGapsMs];
  for (let i = 1; i < settledAtMs.length; i++) {
    const gap = settledAtMs[i]! - settledAtMs[i - 1]!;
    if (gap > 0) gaps.push(gap);
  }
  return gaps.slice(-REFILL_READ_HISTORY);
}

/** The median gap between successive settled reads and any a predecessor saved, or undefined with none. */
export function medianReadIntervalMs(settledAtMs: readonly number[], earlierGapsMs: readonly number[] = []): number | undefined {
  const gaps = recentGapsMs(settledAtMs, earlierGapsMs);
  if (gaps.length === 0) return undefined;
  gaps.sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  return gaps.length % 2 === 1 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2;
}

/** BACKSTOP: how many recent tick-read gaps, and wakes, the refill reader keeps; the median needs only a handful. */
export const REFILL_READ_HISTORY = 32;

/** W1-T17056: where a daemon keeps the gaps between its tick reads for its successor, in its state dir. */
export const REFILL_READ_GAPS_FILE = "refill-read-gaps.json";

/** Where a reader's starting gaps came from: a predecessor's file, none on disk, or a file it could not use. */
export type RefillGapsSource = "restored" | "fresh" | `unreadable: ${string}`;

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The gaps a predecessor saved. A missing, unreadable or malformed file gives none, and `source` says which. */
export function loadRefillReadGaps(stateDir: string): { gapsMs: number[]; source: RefillGapsSource } {
  try {
    const saved = JSON.parse(readFileSync(join(stateDir, REFILL_READ_GAPS_FILE), "utf8")) as { gapsMs?: unknown } | null;
    const gapsMs = saved?.gapsMs;
    if (!Array.isArray(gapsMs) || !gapsMs.every((gap) => Number.isFinite(gap) && gap > 0)) throw new Error("not a tick-read gap history");
    return { gapsMs: gapsMs.slice(-REFILL_READ_HISTORY), source: "restored" };
  } catch (error) {
    return { gapsMs: [], source: (error as NodeJS.ErrnoException).code === "ENOENT" ? "fresh" : `unreadable: ${errorText(error)}` };
  }
}

/** Saves the gaps atomically. Read times are never saved, so a successor cannot count its downtime as a gap. */
export function saveRefillReadGaps(stateDir: string, gapsMs: readonly number[]): void {
  writeAtomic(join(stateDir, REFILL_READ_GAPS_FILE), `${JSON.stringify({ gapsMs })}\n`);
}

/**
 * W1-T17124: the daemon's {@link NextRunnableOpts.isLiveMergeCredited}. A live read can see a pull request merged that
 * the merged list in use still calls open. Whether that merge credits the task is the list's rule, not this one's, so
 * the task waits while the list was read no later than the first sighting, and the next list decides. `onSighted`
 * asks for that list. With no published list the answer is false and selection behaves as it did.
 */
export function createLiveMergeHold(options: {
  listReadAtMs: () => number | undefined;
  clock: Clock;
  onSighted: (prNumber: number) => void;
}): (taskId: string, prNumber: number) => boolean {
  const sightedAtMs = new Map<string, number>();
  return (taskId, prNumber) => {
    const listReadAtMs = options.listReadAtMs();
    if (listReadAtMs === undefined) return false;
    const key = `${taskId}#${prNumber}`;
    const known = sightedAtMs.get(key);
    const atMs = known ?? options.clock.now();
    if (known === undefined) {
      sightedAtMs.set(key, atMs);
      options.onSighted(prNumber);
    }
    return listReadAtMs <= atMs;
  };
}

/** A wake marker as serve writes it (lib/github-event-wake.ts SweepWakeMarker), or nothing. */
type WakeMarkerLike = { deliveryId?: string; event: string; action?: string; receivedAtIso: string } | undefined;

/**
 * The refill's merged-set reader. `read` is the full tick read; `published` is the last snapshot the tick
 * published (its read start and the ids it projected as merged). The tick's own reads feed `observeRead`,
 * and every wake marker the daemon sees feeds `observeWake`.
 *
 * W1-T17056: with a `stateDir` the reader starts from the gaps its predecessor saved and saves each gap it learns.
 * The snapshot, the wakes and the time of the last read are never restored.
 */
export function createRefillReader<M>(options: {
  read: (plan: M) => Promise<(id: string) => boolean>;
  published: () => { atMs: number; merged: ReadonlySet<string> } | undefined;
  clock: Clock;
  log: (step: string, extra?: Record<string, unknown>) => void;
  /** The decision the reader consults; the production refresher passes {@link decideRefillRead}. */
  decide?: typeof decideRefillRead;
  /** The daemon's state directory. Absent, the gaps live in memory only. */
  stateDir?: string;
}): {
  refill: (plan: M) => Promise<(id: string) => boolean>;
  observeRead: (settledAtMs: number) => void;
  observeWake: (marker: WakeMarkerLike) => void;
  readIntervalMs: () => number | undefined;
} {
  const { stateDir } = options;
  const history = stateDir === undefined ? undefined : loadRefillReadGaps(stateDir);
  const earlierGapsMs = history?.gapsMs ?? [];
  const reads: number[] = [];
  const wakes: RefillWake[] = [];
  const keep = <T>(list: T[], most: number) => { if (list.length > most) list.splice(0, list.length - most); };
  const readIntervalMs = () => medianReadIntervalMs(reads, earlierGapsMs);
  /** Whose gaps the interval rests on; null when there is none. */
  const intervalFrom = () => {
    const own = recentGapsMs(reads, []).length, known = recentGapsMs(reads, earlierGapsMs).length;
    if (known === 0) return null;
    return own === 0 ? "predecessor" : own < known ? "both" : "this-run";
  };
  const observeWake = (marker: WakeMarkerLike) => {
    if (!marker) return;
    const atMs = Date.parse(marker.receivedAtIso);
    if (!Number.isFinite(atMs)) return;
    if (marker.deliveryId !== undefined && wakes.some((wake) => wake.deliveryId === marker.deliveryId)) return;
    wakes.push({ deliveryId: marker.deliveryId, event: marker.event, action: marker.action, atMs });
    keep(wakes, REFILL_READ_HISTORY);
  };
  // A read the refill itself starts publishes too; only the tick's own reads set the interval.
  let refillReadsInFlight = 0;
  let flight: { askedAtMs: number; merged: Promise<(id: string) => boolean> } | undefined;
  const joinable = () => flight !== undefined && !wakes.some((wake) => wake.atMs >= flight!.askedAtMs && isMergeWake(wake)) ? flight : undefined;
  const readAfresh = (plan: M): Promise<(id: string) => boolean> => {
    refillReadsInFlight++;
    const mine = { askedAtMs: options.clock.now(), merged: (async () => options.read(plan))() };
    flight = mine;
    const settle = () => { refillReadsInFlight--; if (flight === mine) flight = undefined; };
    mine.merged.then(settle, settle);
    return mine.merged;
  };
  return {
    observeRead: (settledAtMs) => {
      if (refillReadsInFlight > 0) return;
      const previous = reads.at(-1);
      reads.push(settledAtMs);
      keep(reads, REFILL_READ_HISTORY + 1);
      if (stateDir === undefined || previous === undefined || settledAtMs <= previous) return;
      try {
        saveRefillReadGaps(stateDir, recentGapsMs(reads, earlierGapsMs));
      } catch (error) {
        // The daemon keeps its own gaps; only a successor's first interval is lost, until a later save works.
        options.log("dispatch.refill_read", { read_interval_save_failed: errorText(error) });
      }
    },
    observeWake,
    readIntervalMs,
    refill: async (plan) => {
      const snapshot = options.published();
      const intervalMs = readIntervalMs();
      const decided = (options.decide ?? decideRefillRead)({ snapshotAtMs: snapshot?.atMs, nowMs: options.clock.now(), wakesSince: wakes, readIntervalMs: intervalMs });
      const joined = decided.decision === "read" ? joinable() : undefined;
      options.log("dispatch.refill_read", { decision: joined ? "join" : decided.decision, reason: decided.reason,
        snapshot_age_ms: decided.snapshotAgeMs ?? null, read_interval_ms: intervalMs ?? null,
        ...(history ? { read_interval_from: intervalFrom(), read_interval_history: history.source } : {}) });
      if (decided.decision === "reuse" && snapshot) {
        const merged = snapshot.merged;
        return (id) => merged.has(id);
      }
      if (!joined) return readAfresh(plan);
      return joined.merged.catch((error: unknown) => {
        // The other refill's read failed; this one reads for itself, and that read's failure is its own.
        options.log("dispatch.refill_read", { joined_read_failed: errorText(error) });
        return readAfresh(plan);
      });
    },
  };
}
