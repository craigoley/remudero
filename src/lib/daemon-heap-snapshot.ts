/**
 * lib/daemon-heap-snapshot.ts — ONE HEAP SNAPSHOT, ASKED FOR ONCE, WRITTEN AS THE DAEMON LEAVES.
 * Why: on 2026-12-05 every core boot's heap floor still rose about 0.3 GiB/h after #21691, in memory the sampling
 * profiler (lib/daemon-heap-profiler.ts) attributes to `(V8 API)`: native code allocated it, so no script frame names
 * it, and a sampling profile never says what RETAINS an object. Only a snapshot's retainer graph does. The operator
 * allowed one snapshot of the core daemon on 2026-12-05, taken at its idle graceful exit — a second exception to the
 * census module's no-inspector rule, carried here.
 *
 * The request is a marker file the host writes: {@link HEAP_SNAPSHOT_REQUEST_FILE} under the daemon's state dir.
 * {@link takeRequestedHeapSnapshot} runs on the freshness exit after the drain, consumes the marker BEFORE writing (so
 * one request is one snapshot, even if the write kills the process), and writes the snapshot under
 * {@link HEAP_SNAPSHOT_DIR}. With no marker it does nothing. It never throws: a failure is a
 * `daemon.heap_snapshot_failed` row with its reason, and the exit goes on.
 */

import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeHeapSnapshot } from "node:v8";
import { systemClock, type Clock } from "./clock.js";

export const HEAP_SNAPSHOT_REQUEST_FILE = "HEAP_SNAPSHOT_REQUESTED";
export const HEAP_SNAPSHOT_DIR = "heap-snapshots";
export const DAEMON_HEAP_SNAPSHOT_STEP = "daemon.heap_snapshot";
export const DAEMON_HEAP_SNAPSHOT_FAILED_STEP = "daemon.heap_snapshot_failed";

export interface HeapSnapshotRequest {
  stateDir: string;
  log: (step: string, extra: Record<string, unknown>) => void;
  write?: (path: string) => string;
  clock?: Clock;
  pid?: number;
}

/** Writes one heap snapshot when the host asked for one; returns its path, or undefined when none was asked or it failed. */
export function takeRequestedHeapSnapshot(deps: HeapSnapshotRequest): string | undefined {
  const marker = join(deps.stateDir, HEAP_SNAPSHOT_REQUEST_FILE);
  const claimed = `${marker}.taken`;
  try {
    renameSync(marker, claimed);
  } catch (error) {
    // deliberate: no marker is the normal exit; any other rename failure is reported, never retried.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      deps.log(DAEMON_HEAP_SNAPSHOT_FAILED_STEP, { stage: "claim", reason: String((error as Error).message ?? error) });
    }
    return undefined;
  }
  const clock = deps.clock ?? systemClock;
  const startedMs = clock.now();
  try {
    rmSync(claimed, { force: true });
    const dir = join(deps.stateDir, HEAP_SNAPSHOT_DIR);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `daemon-${deps.pid ?? process.pid}-${clock.iso().replace(/[:.]/g, "-")}.heapsnapshot`);
    const written = (deps.write ?? writeHeapSnapshot)(path);
    deps.log(DAEMON_HEAP_SNAPSHOT_STEP, { path: written, bytes: statSync(written).size, duration_ms: Math.max(0, clock.now() - startedMs) });
    return written;
  } catch (error) {
    deps.log(DAEMON_HEAP_SNAPSHOT_FAILED_STEP, { stage: "write", reason: String((error as Error).message ?? error),
      duration_ms: Math.max(0, clock.now() - startedMs) });
    return undefined;
  }
}
