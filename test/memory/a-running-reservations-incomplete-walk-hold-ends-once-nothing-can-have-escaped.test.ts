/**
 * W1-T18604: one process listing that was cut short marks every running reservation as uncertain. The mark ends with the
 * next complete listing that shows no process which could have left the tree unseen, instead of lasting as long as the work.
 *
 * OBSERVED 2026-12-24 on core: 101 holds began in three days, 96 at the listing's 250 ms bound and 5 at ESRCH. Every later
 * walk was complete, but the holds stayed until the work ended: 7.9 uncertain entries per verdict, 256 MiB each.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  openMemoryReservation,
  sweepMemoryReservations,
  type HostMemoryLedgerOptions,
  type MemoryReservationEntry,
  type ProcessListing,
  type ProcessRow,
} from "#src/lib/host-memory-ledger.js";

const OWNER = 100;
const row = (pid: number, parent: number): ProcessRow => ({ pid, parent, start: `proc:${pid}` });
/** Core's container as read on 2026-12-24: init, the entry script under it (no reservation names it), the daemon and a
 *  helper of the daemon below the script; then a root started at tick 200 and its child. */
const CONTAINER = [row(1, 0), row(7, 1), row(OWNER, 7), row(120, OWNER)];
const TREE = [...CONTAINER, row(200, OWNER), row(210, 200)];

/** One running reservation over an in-memory directory, whose last walk was cut short at the time bound. */
function heldWhileRunning() {
  const files = new Map<string, string>();
  let rows = TREE;
  const deps = (listing?: ProcessListing, sweeper = OWNER): HostMemoryLedgerOptions => ({
    location: () => ({ dir: "/walk-hold", scope: "host" }),
    instance: () => ({ name: "core", hostUnique: true }),
    generation: () => ({ containerId: "c1", initStart: "proc:1" }),
    probe: (pid) => { const seen = rows.find((r) => r.pid === pid); return seen ? { state: "alive", start: seen.start } : { state: "gone" }; },
    listProcesses: () => listing ?? { rows, complete: true },
    write: (path, content) => void files.set(path, content),
    read: (path) => { const text = files.get(path); if (text === undefined) throw Object.assign(new Error(path), { code: "ENOENT" }); return text; },
    list: (dir) => [...files.keys()].filter((key) => key.startsWith(`${dir}/`)).map((key) => key.slice(dir.length + 1)),
    remove: (path) => void files.delete(path),
    createSentinel: (path, content) => void files.set(path, content),
    log: () => {},
    ownerPid: sweeper,
  });
  const entry = () => JSON.parse([...files].find(([path]) => path.endsWith(".json"))![1]) as MemoryReservationEntry;
  const handle = openMemoryReservation({ workerClass: "implement" }, deps());
  handle.bindRoot(200);
  sweepMemoryReservations(deps());
  sweepMemoryReservations(deps({ rows: CONTAINER, complete: false, reason: "time bound 250ms" }));
  assert.equal(entry().holdReason, "incomplete-process-walk", "the control: the cut-short walk holds the running entry");
  assert.equal(entry().holdCause?.reason, "time bound 250ms");
  return { entry, handle, look: (now: ProcessRow[], sweeper?: number) => { rows = now; return sweepMemoryReservations(deps(undefined, sweeper))!; } };
}

test("W1-T18604 criterion 1: the next complete walk ends a running reservation's hold when nothing can have escaped", () => {
  const { entry, handle, look } = heldWhileRunning();
  // 50 was under init before the root started; 60 came in from outside the container.
  const seen = look([...TREE, row(220, 210), row(50, 1), row(60, 0)]);
  assert.equal(entry().holdReason, undefined);
  assert.equal(entry().holdCause, undefined);
  assert.deepEqual(entry().tree.map((p) => p.pid), [200, 210, 220], "the same walk brings the tree up to date");
  assert.equal(seen.reading.counts.uncertain, 0);
  assert.deepEqual(seen.released, [], "the work still runs, so its memory stays reserved");
  handle.releaseOccupancy();
});

test("W1-T18604 criterion 1: a recorded process that moved under init is known, so it keeps no doubt", () => {
  const { entry, handle, look } = heldWhileRunning();
  look([...CONTAINER, row(210, 1)]);
  assert.equal(entry().holdReason, undefined, "210 was recorded before its parent ended");
  handle.releaseOccupancy();
});

test("W1-T18604 criterion 1: the container's entry script and the daemon under it keep no doubt", () => {
  const { entry, handle, look } = heldWhileRunning();
  look(TREE);
  assert.equal(entry().holdReason, undefined, "the script hangs under init with no reservation, but is older than every root");
  handle.releaseOccupancy();
});

test("W1-T18604 criterion 1: a daemon that restarted in place is not taken for an escaped process", () => {
  const { entry, handle, look } = heldWhileRunning();
  // As read on 2026-12-24: the new daemon hangs under init, is younger than the work it took over, and may own none of it.
  const after = [...TREE, row(300, 1), row(310, 300)];
  look(after);
  assert.equal(entry().holdReason, "incomplete-process-walk", "the control: to another sweeper 300 is an unknown process");
  look(after, 300);
  assert.equal(entry().holdReason, undefined);
  handle.releaseOccupancy();
});

test("W1-T18604 criterion 2: a process that may have escaped the tree keeps the hold for as long as it lives", () => {
  const { entry, handle, look } = heldWhileRunning();
  look([...TREE, row(230, 1)]);
  assert.equal(entry().holdReason, "incomplete-process-walk", "230 is under init and younger than the root");
  look([...TREE, row(230, 225)]);
  assert.equal(entry().holdReason, "incomplete-process-walk", "its parent ended during the listing, so it is about to be under init");
  look(TREE);
  assert.equal(entry().holdReason, undefined, "it ended, and nothing else can have escaped");
  handle.releaseOccupancy();
});
