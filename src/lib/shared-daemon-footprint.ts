/**
 * lib/shared-daemon-footprint.ts — W1-T18601: each daemon's rolling rss+swap samples, published in the host-memory
 * directory every instance shares, so another instance charges that daemon's MEASURED growth.
 *
 * OBSERVED 2026-12-24 on the core instance (5,081 shadow verdicts since 12-22): a daemon's samples lay only in its own
 * state directory, so core set aside the unmeasured allowance (1 GiB) for every other instance with a running worker.
 * That was 3.4 of them per verdict on 12-24, about 3.4 GiB, and the build lanes were held at one.
 *
 * The daemon writes the same file it already keeps for itself (daemon-footprint.ts), on the same heartbeat: no new timer
 * and no new measurement. NEVER IN THE PATH: a failed publish is named on stderr and the daemon's own file is kept. A
 * reader that finds no file, a torn one or samples that ended too long ago says so, and the caller keeps the allowance.
 */
import { join } from "node:path";

import { daemonFootprintIo, parseFootprintFile, type BootGrowth, type DaemonFootprintIo, type FootprintSample } from "./daemon-footprint.js";

export const SHARED_FOOTPRINT_SUBDIR = "daemon-footprints";

/** Where `instance` (as the reservation ledger names it) publishes its samples, under the shared directory `dir`. */
export function sharedDaemonFootprintPath(dir: string, instance: string): string {
  return join(dir, SHARED_FOOTPRINT_SUBDIR, `${instance.replace(/[^A-Za-z0-9._-]/g, "_") || "_"}.json`);
}

/** The footprint store's io, which also publishes each write at `target()`. */
export function publishingFootprintIo(
  target: () => string,
  io: DaemonFootprintIo = daemonFootprintIo,
  log: (event: Record<string, unknown>) => void = (event) => console.error(JSON.stringify(event)),
): DaemonFootprintIo {
  let named: string | undefined;
  return {
    ...io,
    writeFile: (path, content) => {
      io.writeFile(path, content);
      try {
        io.writeFile(target(), content);
        named = undefined;
      } catch (error) {
        // The daemon's own file is written; the readers keep the allowance. Named once until it works again.
        const reason = error instanceof Error ? error.message : String(error);
        if (reason !== named) log({ event: "shared_daemon_footprint.publish_failed", reason });
        named = reason;
      }
    },
  };
}

/** What `instance`'s daemon published, or why it can't be used: unread, or its newest sample is older than `staleMs`. */
export function readSharedDaemonFootprint(
  dir: string, instance: string, now: number, staleMs: number, readFile: (path: string) => string,
): { samples: FootprintSample[]; boots: BootGrowth[] } | { unread: string } {
  let text: string;
  try {
    text = readFile(sharedDaemonFootprintPath(dir, instance));
  } catch (error) {
    // Not published yet, or unreadable: a third answer, never an empty series. The caller keeps the allowance and names it.
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { unread: code ?? String((error as Error)?.message ?? error).slice(0, 120) };
  }
  const parsed = parseFootprintFile(text);
  if ("unread" in parsed) return parsed;
  const newest = parsed.samples.filter((sample) => sample.at <= now).at(-1);
  if (!newest) return { unread: "no sample" };
  if (now - newest.at > staleMs) return { unread: `stale: its newest sample is ${Math.round((now - newest.at) / 1000)}s old` };
  return parsed;
}
