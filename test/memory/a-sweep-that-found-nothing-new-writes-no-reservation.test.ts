/**
 * A reservation sweep that found nothing new writes nothing.
 *
 * OBSERVED 2026-12-26 on core: 490 sweeps an hour wrote each of about 26 entries again, flushed one by one, on the daemon's
 * loop. That held it for 132 s of the hour, mostly to move the time of the last verification.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { openMemoryReservation, readMemoryLedger, sweepMemoryReservations, UNVERIFIED_AFTER_MS, type HostMemoryLedgerOptions,
  type MemoryReservationEntry } from "#src/lib/host-memory-ledger.js";

const OWNER = 100;
const ROOT = 200;
const START = Date.parse("2026-12-26T16:00:00Z");
/** Core's own pace on 2026-12-26: 490 sweeps an hour. */
const SWEEP_EVERY_MS = 7_300;

function world() {
  const dir = `/ledger/${randomUUID()}`;
  const files = new Map<string, string>();
  const procs = new Map([[OWNER, { start: "proc:10", parent: 1 }], [ROOT, { start: "proc:20", parent: OWNER }]]);
  const state = { now: START, writes: 0, failing: false, listing: { complete: true } as { complete: boolean; reason?: string } };
  const deps = (container = "c1"): HostMemoryLedgerOptions => ({
    location: () => ({ dir, scope: "host" }),
    instance: () => ({ name: container === "c1" ? "core" : "site", hostUnique: true }),
    generation: () => ({ containerId: container, initStart: "proc:1" }),
    probe: (pid) => {
      const found = procs.get(pid);
      return found ? { state: "alive", start: found.start } : { state: "gone" };
    },
    listProcesses: () => ({ rows: [...procs].map(([pid, p]) => ({ pid, ...p })), ...state.listing }),
    write: (path, content) => {
      state.writes += 1;
      if (state.failing) throw new Error("ENOSPC");
      files.set(path, content);
    },
    read: (path) => {
      const content = files.get(path);
      if (content === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return content;
    },
    list: () => [...files.keys()].map((path) => path.slice(dir.length + 1)),
    remove: (path) => void files.delete(path),
    createSentinel: (path, content) => {
      if (files.has(path)) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      files.set(path, content);
    },
    clock: fixedClock(state.now),
    log: () => undefined,
    ownerPid: OWNER,
  });
  const handle = openMemoryReservation({ workerClass: "implement" }, deps());
  handle.bindRoot(ROOT);
  /** Sweeps once, `ms` later, and says how many writes it made. */
  const sweep = (ms = SWEEP_EVERY_MS) => {
    state.now += ms;
    state.writes = 0;
    const result = sweepMemoryReservations(deps());
    return { writes: state.writes, result };
  };
  const onDisk = (): MemoryReservationEntry => JSON.parse([...files].find(([path]) => path.endsWith(".json"))![1]) as MemoryReservationEntry;
  return { files, procs, state, deps, handle, sweep, onDisk };
}

test("sweeps that find nothing new keep a reservation verified for other containers with one write a minute", () => {
  const w = world();
  assert.equal(w.sweep().writes, 1, "the first walk of the tree is new");
  let writes = 0;
  const sweeps = Math.ceil((30 * 60_000) / SWEEP_EVERY_MS);
  for (let i = 0; i < sweeps; i++) {
    const { writes: made, result } = w.sweep();
    writes += made;
    assert.equal(result?.reading.entries[0]?.sinceVerifiedMs, 0, "the sweep's own reading says it was verified just now");
    const seen = readMemoryLedger(w.deps("c2"))?.entries[0];
    assert.equal(seen?.status, "owner-verified");
    assert.ok(seen.sinceVerifiedMs < UNVERIFIED_AFTER_MS / 5, `another container sees it verified ${seen.sinceVerifiedMs} ms ago`);
  }
  assert.ok(writes <= 30, `${writes} writes in ${sweeps} sweeps over 30 minutes`);
  assert.ok(writes >= 20);
});

test("a sweep writes a reservation at once when its tree, its walk or its hold changed", () => {
  const w = world();
  w.sweep();
  assert.equal(w.sweep().writes, 0);

  w.procs.set(300, { start: "proc:30", parent: ROOT });
  assert.equal(w.sweep().writes, 1);
  assert.deepEqual(w.onDisk().tree.map((process) => process.pid), [ROOT, 300]);
  assert.equal(w.sweep().writes, 0);

  w.state.listing = { complete: false, reason: "deadline" };
  assert.equal(w.sweep().writes, 1);
  assert.equal(w.onDisk().holdCause?.reason, "deadline");
  w.state.listing = { complete: true };
  assert.equal(w.sweep().writes, 1);
  assert.equal(w.onDisk().walk?.complete, true);

  w.procs.clear();
  w.procs.set(OWNER, { start: "proc:10", parent: 1 });
  w.handle.releaseOccupancy();
  assert.equal([...w.files.keys()].filter((path) => path.endsWith(".json")).length, 0, "a finished tree is still released");
});

test("a change that could not be written is written by the next sweep", () => {
  const w = world();
  w.sweep();
  w.procs.set(300, { start: "proc:30", parent: ROOT });
  w.state.failing = true;
  w.sweep();
  assert.deepEqual(w.onDisk().tree.map((process) => process.pid), [ROOT]);
  w.state.failing = false;
  assert.ok(w.sweep().writes > 0);
  assert.deepEqual(w.onDisk().tree.map((process) => process.pid), [ROOT, 300]);
});
