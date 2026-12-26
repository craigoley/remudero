/**
 * A memory reservation recorded every process its work ever started and never dropped one. Each heartbeat merged, probed
 * and rewrote the whole list, so the cost grew with how long the work had run.
 *
 * OBSERVED 2026-12-26 on core: in one 30 minute CPU row the sweep took 75 s of the daemon's main thread, and merging the
 * lists made 53 s of garbage over four rows. A sweep now keeps the processes that live, and the roots.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  openMemoryReservation,
  sweepMemoryReservations,
  type HostMemoryLedgerOptions,
  type MemoryReservationEntry,
  type ProbeResult,
  type ProcessRow,
} from "#src/lib/host-memory-ledger.js";
import { residentsOf } from "#src/lib/host-memory-shadow.js";

const OWNER = 100;
const row = (pid: number, parent: number, tick = pid): ProcessRow => ({ pid, parent, start: `proc:${tick}` });
const DAEMON = [row(1, 0), row(OWNER, 1)];

/** Reservations over an in-memory directory, on a machine whose process table a test sets. */
function machine(t: TestContext, dir: string) {
  const files = new Map<string, string>();
  let rows = DAEMON;
  let complete = true;
  const probed: number[] = [];
  let probe = (pid: number): ProbeResult => {
    const seen = rows.find((r) => r.pid === pid);
    return seen ? { state: "alive", start: seen.start } : { state: "gone" };
  };
  const deps: HostMemoryLedgerOptions = {
    location: () => ({ dir, scope: "host" }),
    instance: () => ({ name: "core", hostUnique: true }),
    generation: () => ({ containerId: "c1", initStart: "proc:1" }),
    probe: (pid) => { probed.push(pid); return probe(pid); },
    listProcesses: () => (complete ? { rows, complete } : { rows, complete, reason: "time bound 250ms" }),
    write: (path, content) => void files.set(path, content),
    read: (path) => { const text = files.get(path); if (text === undefined) throw Object.assign(new Error(path), { code: "ENOENT" }); return text; },
    list: (d) => [...files.keys()].filter((key) => key.startsWith(`${d}/`)).map((key) => key.slice(d.length + 1)),
    remove: (path) => void files.delete(path),
    createSentinel: (path, content) => void files.set(path, content),
    log: () => {},
    ownerPid: OWNER,
  };
  const open = (root: number) => {
    const handle = openMemoryReservation({ workerClass: "implement" }, deps);
    handle.bindRoot(root);
    const path = `${dir}/${handle.id}.json`;
    t.after(() => { rows = DAEMON; complete = true; handle.releaseOccupancy(); });
    return { handle, path, tree: () => (JSON.parse(files.get(path)!) as MemoryReservationEntry).tree.map((p) => p.pid) };
  };
  return {
    files, open, probed,
    set: (now: ProcessRow[], whole = true) => { rows = [...DAEMON, ...now]; complete = whole; },
    answer: (pid: number, result: ProbeResult) => { const before = probe; probe = (p) => (p === pid ? result : before(p)); },
    sweep: () => sweepMemoryReservations(deps)!,
  };
}

test("an ended process leaves the reservation's tree, so long work costs a sweep what it runs now, not all it ever ran", (t) => {
  const m = machine(t, "/ended");
  m.set([row(200, OWNER)]);
  const work = m.open(200);
  for (let i = 0; i < 300; i += 1) {
    m.set([row(200, OWNER), row(1_000 + i, 200)]);
    m.sweep();
  }
  assert.deepEqual(work.tree(), [200, 1_299], "the root and the one child that runs now");
  m.probed.length = 0;
  m.sweep();
  assert.deepEqual(m.probed.filter((pid) => pid >= 1_000), [], "none of the 299 ended programs is looked up again");
});

test("a tree's root stays recorded after it ends, so the budget still sees that one tree lies inside another", (t) => {
  const m = machine(t, "/nested");
  m.set([row(200, OWNER), row(300, 200)]);
  const worker = m.open(200);
  const run = m.open(300);
  m.set([row(200, OWNER), row(300, 200), row(310, 300)]);
  m.sweep();
  // The run's root ends while its child lives on under init.
  m.set([row(200, OWNER), row(310, 1)]);
  m.sweep();
  assert.deepEqual(worker.tree(), [200, 300, 310]);
  assert.deepEqual(run.tree(), [300, 310]);
  const read = (path: string): string => {
    const held = m.files.get(path);
    if (held !== undefined) return held;
    const pid = Number(/^\/proc\/(\d+)\//.exec(path)?.[1]);
    if (pid !== 200 && pid !== 310) throw Object.assign(new Error(path), { code: "ENOENT" });
    return path.endsWith("/stat") ? `${pid} (node) S 1 ${"0 ".repeat(17)}${pid} 0` : "VmRSS:\t2048 kB\nVmSwap:\t0 kB\n";
  };
  assert.deepEqual(residentsOf(read, [worker.path, run.path]).map((r) => (r && "mib" in r ? r.mib : r)), [2, 2],
    "the live child is charged to the run it belongs to, and only there");
});

test("a process that a cut-short listing missed, or that can't be read, stays in the tree", (t) => {
  const m = machine(t, "/unsure");
  m.set([row(200, OWNER), row(210, 200), row(220, 200)]);
  const work = m.open(200);
  m.sweep();
  m.set([row(200, OWNER), row(210, 200), row(220, 200)].slice(0, 1), false);
  m.answer(210, { state: "alive", start: "proc:210" });
  m.answer(220, { state: "unknown", reason: "start time unreadable" });
  m.sweep();
  assert.deepEqual(work.tree(), [200, 210, 220]);
});

test("a pid that another process took over leaves the tree", (t) => {
  const m = machine(t, "/reused");
  m.set([row(200, OWNER), row(210, 200)]);
  const work = m.open(200);
  m.sweep();
  assert.deepEqual(work.tree(), [200, 210]);
  m.set([row(200, OWNER), row(210, 1, 9_999)]);
  m.sweep();
  assert.deepEqual(work.tree(), [200]);
});

test("a reservation is still released only once its last recorded process has ended", (t) => {
  const m = machine(t, "/release");
  m.set([row(200, OWNER), row(210, 200)]);
  const work = m.open(200);
  m.sweep();
  m.set([row(210, 1)]);
  work.handle.releaseOccupancy();
  assert.deepEqual(work.tree(), [200, 210], "its child outlives the root and still holds memory");
  m.set([]);
  assert.deepEqual(m.sweep().released, [{ id: work.handle.id, rule: "tree-gone" }]);
});
