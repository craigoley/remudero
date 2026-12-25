/**
 * W1-T17834: in the daemon, the shared tree sampler also names a process no tracked tree holds once it passes the
 * descendant memory bound, and never signals it. /proc, the signal and the rows are fakes: no process is signalled.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { Worker } from "node:worker_threads";

import { fixedClock } from "#src/lib/clock.js";
import type { DescendantBoundPorts } from "#src/lib/descendant-memory-bound.js";
import type { HostMemoryLedgerOptions, ProcessListing } from "#src/lib/host-memory-ledger.js";
import type { TreeSamplerPorts, UntrackedWatch } from "#src/lib/host-memory-learning.js";
import { DAEMON_PID_ENV, markDaemonProcessActor } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { withTempDir } from "#src/lib/tmp.js";

// Spied before the module loads: what the process's shared sampler arms at load is the daemon's idle timer.
const armedAtLoad: number[] = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => {
  armedAtLoad.push(ms);
  return realSetInterval(fn, ms);
}) as typeof setInterval;
const {
  TREE_SAMPLE_MS, createTreePeakSampler, daemonUntrackedWatch, openLearnedReservation, resetLearnedEstimateCacheForTests,
} = await import("#src/lib/host-memory-learning.js");
globalThis.setInterval = realSetInterval;

const NOW = Date.parse("2026-12-25T00:00:00.000Z");
const GIB_KB = 1024 * 1024;
const DAEMON = 900;
const STEP = "worker.untracked_memory_over_bound";
const DAEMON_ENV = { REMUDERO_DAEMON_PROCESS: "1", [DAEMON_PID_ENV]: String(DAEMON) };

interface Proc { parent: number; start: string; argv: string[]; rssKb: number; name?: string }

const proc = (parent: number, start: number, argv: string[], rssKb = 10 * 1024): Proc =>
  ({ parent, start: `proc:${start}`, argv, rssKb });

/** tini (1) over the daemon (900), and a hand-started python (500) under a shell (400) that passed the bound. */
function container(): Map<number, Proc> {
  return new Map<number, Proc>([
    [1, { ...proc(0, 1, ["/sbin/tini"]), name: "tini" }],
    [DAEMON, proc(1, 9000, ["node", "rmd", "daemon"], 12 * GIB_KB)],
    [400, { ...proc(1, 4000, ["bash"]), name: "bash" }],
    [500, proc(400, 5000, ["/usr/bin/python3", "train.py", "--token=hunter2secret", "x".repeat(900)], 9 * GIB_KB)],
  ]);
}

const errno = (code: string): Error => Object.assign(new Error(code), { code });

function fakeProc(procs: Map<number, Proc>, denied: Map<string, string> = new Map()) {
  const timers: Array<() => void> = [];
  let cleared = 0;
  const ports: Partial<TreeSamplerPorts> = {
    listProcesses: (): ProcessListing => ({ rows: [...procs].map(([pid, p]) => ({ pid, parent: p.parent, start: p.start })), complete: true }),
    readFile: (path) => {
      const code = denied.get(path);
      if (code) throw errno(code);
      const pid = Number(/\/proc\/(\d+)\//.exec(path)?.[1]);
      const p = procs.get(pid);
      if (!p) throw errno("ENOENT");
      if (path.endsWith("/stat")) return `${pid} (x) S ${p.parent} ${"0 ".repeat(17)}${p.start.replace("proc:", "")} 0 0`;
      if (path.endsWith("/cmdline")) return `${p.argv.join("\0")}\0`;
      if (path.endsWith("/comm")) return `${p.name ?? "node"}\n`;
      return `VmRSS:\t${p.rssKb} kB\nVmHWM:\t${p.rssKb} kB\n`;
    },
    setTimer: (fn) => {
      timers.push(fn);
      return { unref: () => undefined };
    },
    clearTimer: () => void (cleared += 1),
  };
  return { ports, timers, cleared: () => cleared };
}

/** The daemon's watch with its rows kept, over the fake /proc. */
function watched(procs: Map<number, Proc>, denied?: Map<string, string>, write?: UntrackedWatch["write"]) {
  const rows: Array<Record<string, unknown>> = [];
  const fake = fakeProc(procs, denied);
  const sampler = createTreePeakSampler({
    ...fake.ports,
    untracked: { ...daemonUntrackedWatch(DAEMON_ENV, DAEMON), write: write ?? ((row) => void rows.push(row)) },
  });
  return { ...fake, sampler, rows, tick: () => fake.timers[0]!(), pids: () => rows.map((row) => row.pid) };
}

function reservationSpace(): HostMemoryLedgerOptions {
  const files = new Map<string, string>();
  const dir = `/ledger/${Math.random().toString(36).slice(2)}`;
  return {
    location: () => ({ dir, scope: "host" }),
    instance: () => ({ name: "state2", hostUnique: true }),
    generation: () => ({ containerId: "c1", initStart: "proc:1" }),
    probe: (pid) => (pid === 10 || pid === 4242 ? { state: "alive", start: `proc:${pid * 10}` } : { state: "gone" }),
    listProcesses: () => ({ rows: [], complete: true }),
    write: (path, content) => void files.set(path, content),
    read: (path) => {
      const content = files.get(path);
      if (content === undefined) throw errno("ENOENT");
      return content;
    },
    list: (d) => [...files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)),
    remove: (path) => void files.delete(path),
    createSentinel: (path, content) => void files.set(path, content),
    clock: fixedClock(NOW),
    log: () => undefined,
    ownerPid: 4242,
  };
}

test("W1-T17834 criterion 1: an untracked process over the bound is named once", () => {
  const procs = container();
  const daemon = watched(procs);
  daemon.tick();
  daemon.tick();
  assert.equal(daemon.rows.length, 1, JSON.stringify(daemon.rows));
  const row = daemon.rows[0]!;
  assert.deepEqual(
    [row.step, row.pid, row.start, row.rss_mib, row.bound_mib, row.parent_pid, row.parent_name, row.program],
    [STEP, 500, "proc:5000", 9216, 8192, 400, "bash", "/usr/bin/python3"],
  );
  assert.match(String(row.args), /^train\.py --token=<redacted> x+$/);
  assert.equal(String(row.args).length, 500, "the arguments are cut to a fixed length");
  assert.doesNotMatch(JSON.stringify(row), /hunter2secret/);

  procs.set(500, proc(400, 5001, ["ffmpeg"], 9 * GIB_KB));
  daemon.tick();
  assert.deepEqual(daemon.rows.map((r) => [r.pid, r.start, r.program]).at(-1), [500, "proc:5001", "ffmpeg"],
    "the same pid with another start time is another process");
  assert.equal(daemon.rows.length, 2);
});

test("W1-T17834 criterion 2: an idle daemon still names an untracked process over the bound", async (t) => {
  assert.deepEqual(armedAtLoad, [TREE_SAMPLE_MS], "the shared sampler's timer starts when the module loads");

  const procs = container();
  const daemon = watched(procs);
  assert.equal(daemon.sampler.size(), 0);
  assert.equal(daemon.timers.length, 1, "armed with no tree tracked");
  daemon.tick();
  assert.deepEqual(daemon.pids(), [500]);

  // A tree that comes and goes leaves the daemon's timer running.
  procs.set(10, proc(DAEMON, 100, ["claude"]));
  daemon.sampler.track("run", 10);
  daemon.sampler.finish("run");
  assert.deepEqual([daemon.cleared(), daemon.timers.length], [0, 1]);

  // The marks the daemon's boot really sets make this process the daemon; a child that inherits them is not it.
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  markDaemonProcessActor();
  delete process.env.NODE_TEST_CONTEXT;
  assert.equal(daemonUntrackedWatch().here(), true);
  assert.equal(daemonUntrackedWatch(process.env, process.pid + 1).here(), false);
  const elsewhere = createTreePeakSampler({
    ...fakeProc(procs).ports,
    listProcesses: () => assert.fail("outside the daemon an idle sampler lists nothing"),
    untracked: daemonUntrackedWatch(process.env, process.pid + 1),
  });
  elsewhere.sampleNow();

  // A thread of the daemon shares its pid and its marks, and is still not the daemon: one pass names each process.
  const thread = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     require("tsx/esm/api").register();
     import(workerData).then((m) => parentPort.postMessage(m.daemonUntrackedWatch().here()));`,
    { eval: true, workerData: import.meta.resolve("#src/lib/host-memory-learning.js"), env: { ...process.env } },
  );
  const [inThread] = await once(thread, "message");
  await thread.terminate();
  assert.equal(inThread, false);

  // The default write reaches the ledger under the configured state root.
  await withTempDir("untracked-watch", (dir) => {
    const root = join(dir, "root");
    mkdirSync(join(dir, ".config", "remudero"), { recursive: true });
    mkdirSync(join(root, "state"), { recursive: true });
    writeFileSync(join(dir, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: process.execPath, root }));
    process.env.HOME = dir;
    daemonUntrackedWatch().write({ run_id: "r", task_id: "MEMORY-BUDGET", step: STEP, pid: 500 });
    assert.match(readFileSync(join(root, "state", LEDGER_FILENAME), "utf8"), /worker\.untracked_memory_over_bound/);
  });
});

test("W1-T17834 criterion 3: invariant:names-never-signals — an untracked process is named and never signalled", (t) => {
  const kill = mock.method(process, "kill", () => true);
  t.after(() => kill.mock.restore());
  const procs = container();
  // A standby's parent is the daemon it takes over from: it is never named either.
  procs.set(DAEMON, proc(800, 9000, ["node", "rmd", "daemon", "--standby"], 12 * GIB_KB));
  procs.set(800, proc(1, 8000, ["node", "rmd", "daemon"], 12 * GIB_KB));
  const daemon = watched(procs);
  daemon.tick();
  daemon.tick();
  assert.deepEqual(daemon.pids(), [500], "neither the daemon nor what stands above it");
  assert.equal(kill.mock.callCount(), 0);
});

test("W1-T17834 criterion 5: invariant:unreadable-is-silent — an unreadable process writes no row", () => {
  const procs = container();
  for (const pid of [601, 602, 603, 604, 605]) procs.set(pid, proc(400, pid * 10, ["hog"], 9 * GIB_KB));
  procs.get(604)!.argv = [];
  const denied = new Map([["/proc/601/status", "EACCES"], ["/proc/602/cmdline", "ENOENT"], ["/proc/400/comm", "ENOENT"]]);
  const daemon = watched(procs, denied);
  // 603 exits and its pid is taken between the listing and the reads.
  const listed = daemon.rows;
  const recycled = createTreePeakSampler({
    ...daemon.ports,
    readFile: (path) => path === "/proc/603/stat" ? `603 (x) S 400 ${"0 ".repeat(17)}1 0 0` : daemon.ports.readFile!(path),
    untracked: { ...daemonUntrackedWatch(DAEMON_ENV, DAEMON), write: (row) => void listed.push(row) },
  });
  recycled.sampleNow();
  assert.deepEqual(daemon.pids(), [500, 605], "the readable ones are still named");
  assert.deepEqual(listed.map((row) => row.parent_name), [null, null], "an unreadable parent has no name");

  let failures = 1;
  const written: unknown[] = [];
  const flaky = watched(container(), undefined, (row) => {
    if (failures-- > 0) throw errno("ENOSPC");
    written.push(row.pid);
  });
  flaky.tick();
  flaky.tick();
  flaky.tick();
  assert.deepEqual(written, [500], "a failed write is retried, and a written row is not repeated");

  const partial = createTreePeakSampler({
    ...fakeProc(container()).ports,
    listProcesses: () => ({ rows: [{ pid: 500, parent: 400, start: "proc:5000" }], complete: false, reason: "time bound 250ms" }),
    untracked: { ...daemonUntrackedWatch(DAEMON_ENV, DAEMON), write: () => assert.fail("a partial listing names nothing") },
  });
  partial.sampleNow();
});

test("W1-T17834 criterion 4: invariant:tracked-trees-unchanged — tracked trees are measured and stopped as before", () => {
  resetLearnedEstimateCacheForTests();
  const procs = container();
  procs.set(10, proc(DAEMON, 100, ["claude", "-p"], 9 * GIB_KB));
  procs.set(12, proc(10, 120, ["node", "tsc.js"], 9 * GIB_KB));
  const kills: number[] = [];
  const boundRows: Array<Record<string, unknown>> = [];
  const bound: DescendantBoundPorts = {
    readStart: (pid) => procs.get(pid)!.start,
    kill: (pid) => void kills.push(pid),
    write: (row) => void boundRows.push(row),
  };
  const owner = createTreePeakSampler(fakeProc(procs).ports);
  const daemon = watched(procs);
  const store = { list: () => [] as string[], append: () => undefined, size: () => 0, clock: fixedClock(NOW) };
  const reservation = openLearnedReservation({ workerClass: "implement" },
    { ledger: reservationSpace(), store, sampler: owner, descendantBound: bound });
  // The tree is held by another sampler of this process: the daemon's watch leaves it alone all the same.
  reservation.bindRoot(10);
  daemon.tick();
  owner.sampleNow();

  assert.deepEqual(kills, [12], "the tracked descendant is stopped once; the tracked root is exempt");
  assert.deepEqual(daemon.pids(), [500], "no tracked member is named as untracked");
  reservation.releaseOccupancy();
  assert.deepEqual(boundRows.map((r) => [r.step, r.pid ?? r.max_member_rss_mib]),
    [["worker.descendant_memory_killed", 12], ["worker.descendant_rss_peak", 9216]]);

  // Once its owner finishes the tree, what still runs is held by none.
  daemon.tick();
  assert.deepEqual(daemon.pids(), [500, 10, 12]);
});
