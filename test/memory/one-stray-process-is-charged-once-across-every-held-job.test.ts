import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  openMemoryReservation, readMemoryLedger, sweepMemoryReservations,
  type HostMemoryLedgerOptions, type MemoryReservationEntry, type ProcessRow,
} from "#src/lib/host-memory-ledger.js";
import {
  defaultShadowMemoryPorts, evaluateShadowMemory, gatherShadowInputs,
  type HostMemoryBudgetPolicy, type ShadowMemoryPorts,
} from "#src/lib/host-memory-shadow.js";

const MARGIN = 256;
const POLICY: HostMemoryBudgetPolicy = {
  mode: "shadow", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256,
  psiSomeAvg10Max: 10, psiFullAvg10Max: 2, serveColdStartReserveMib: 7680,
  uncertaintyMarginMib: MARGIN, daemonGrowthUnmeasuredMib: 1024, daemonGrowthMinSamples: 6,
  staleReadingMs: 600_000,
};
const row = (pid: number, parent: number): ProcessRow => ({ pid, parent, start: `proc:${pid}` });

function runningJobs(t: TestContext, unknownRoot = false) {
  const root = mkdtempSync(join(tmpdir(), "rmd-one-stray-"));
  const dir = join(root, "memory");
  const rows = [row(1, 0), row(7, 1), row(100, 7), row(200, 100), row(220, 100)];
  if (unknownRoot) rows[3]!.start = "ps:200";
  const generation = { containerId: "core-container", initStart: "proc:1" };
  const listing = { rows, complete: true, reason: "time bound 250ms" };
  const unread = new Set<string>();
  const usage = new Map([[300, { rss: 30, swap: 6 }]]);
  const reads = new Map<string, number>();
  const options: HostMemoryLedgerOptions = {
    location: () => ({ dir, scope: "host" }), instance: () => ({ name: "core", hostUnique: true }),
    generation: () => ({ ...generation }),
    clock: fixedClock(Date.now()), ownerPid: 100, log: () => undefined,
    listProcesses: () => listing,
    probe: (pid) => {
      const process = rows.find((r) => r.pid === pid);
      return process ? { state: "alive", start: process.start } : { state: "gone" };
    },
  };
  const jobs = [200, 220].map((pid) => {
    const handle = openMemoryReservation({ workerClass: "implement", measured: { estimateMib: 1024, samples: 10 } }, options);
    handle.bindRoot(pid);
    return handle;
  });
  t.after(() => {
    for (const job of jobs) job.releaseOccupancy();
    rmSync(root, { recursive: true, force: true });
  });
  const paths = () => jobs.map((job) => join(dir, `${job.id}.json`));
  const entries = () => paths().map((path) => JSON.parse(readFileSync(path, "utf8")) as MemoryReservationEntry);
  const sweep = () => sweepMemoryReservations(options);
  const ports: ShadowMemoryPorts = {
    ...defaultShadowMemoryPorts(), clock: options.clock!, policy: () => POLICY,
    readLedger: () => readMemoryLedger(options),
    readFile: (path) => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      if (unread.has(path)) throw Object.assign(new Error(path), { code: "EACCES" });
      if (path.startsWith(dir)) return readFileSync(path, "utf8");
      const match = /^\/proc\/(\d+)\/(stat|status)$/.exec(path);
      if (match) {
        const process = rows.find((r) => r.pid === Number(match[1]));
        if (process && match[2] === "stat") return `${process.pid} (node) S ${process.parent} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${process.start.slice(5)} 0`;
        if (process) {
          const memory = usage.get(process.pid) ?? { rss: 0, swap: 0 };
          return `VmRSS:\t${memory.rss * 1024} kB\nVmSwap:\t${memory.swap * 1024} kB\n`;
        }
      }
      if (path === "/proc/meminfo") return "MemAvailable: 20000000 kB\n";
      throw Object.assign(new Error(path), { code: "ENOENT" });
    },
    readTail: () => "", readHostServe: undefined, listStateDir: () => [], daemonPid: () => undefined,
    instance: () => "core", estimate: () => 1024, typical: () => 1024, survival: undefined,
    writeFile: () => undefined,
  };
  const inputs = () => gatherShadowInputs({ root, workerClass: "implement", estimateMib: 0 }, ports, POLICY);
  const verdict = () => evaluateShadowMemory(inputs(), POLICY);
  const uncertain = () => verdict().uncertainty.find((u) => u.kind === "uncertain-entry");
  listing.complete = false;
  sweep();
  rows.push(row(300, 1));
  listing.complete = true;
  sweep();
  const finish = (index: number) => {
    const pid = [200, 220][index]!;
    rows.splice(rows.findIndex((process) => process.pid === pid), 1);
    jobs[index]!.releaseOccupancy();
    sweep();
  };
  return { rows, listing, generation, usage, unread, reads, entries, sweep, inputs, uncertain, finish };
}

test("W1-T20366 criterion 1: two running held jobs charge one stray's rss and swap once", (t) => {
  const m = runningJobs(t);
  assert.deepEqual(m.inputs().entries.map((e) => e.orphanResident), [{ mib: 36, complete: true }, { mib: 0, complete: true }]);
  m.reads.clear();
  assert.deepEqual(m.uncertain(), {
    kind: "uncertain-entry", count: 2, marginMib: 36,
    detail: m.entries().map((entry) => `${entry.id} incomplete-process-walk`).sort(),
  });
  assert.equal(m.reads.get("/proc/300/status"), 1, "the shared stray is measured only once");
  m.usage.set(300, { rss: 900, swap: 10 });
  assert.equal(m.uncertain()?.marginMib, 2 * MARGIN, "the union is capped by the sum of the old margins");
  m.rows.reverse();
  m.sweep();
  assert.equal(m.uncertain()?.marginMib, 2 * MARGIN, "listing order cannot change the charge");
});

test("W1-T20366 criterion 2: a running job held after a missed listing records its possible processes", (t) => {
  const m = runningJobs(t);
  m.rows.push(row(310, 300));
  m.usage.set(310, { rss: 4, swap: 1 });
  m.sweep();
  for (const entry of m.entries()) {
    assert.equal(entry.occupancyReleasedAt, undefined);
    assert.equal(entry.holdReason, "incomplete-process-walk");
    assert.equal(entry.walk?.complete, true);
    assert.deepEqual(entry.orphans, [{ pid: 300, start: "proc:300" }, { pid: 310, start: "proc:310" }]);
  }
  assert.equal(m.uncertain()?.marginMib, 41);
  m.rows.splice(m.rows.findIndex((p) => p.pid === 300), 2);
  m.sweep();
  assert.ok(m.entries().every((entry) => entry.holdReason === undefined && entry.orphans === undefined));
  assert.equal(m.uncertain(), undefined);
});

test("W1-T20366 criterion 1: running and finished holds share one charge without raising the previous ceiling", (t) => {
  const m = runningJobs(t);
  m.finish(0);
  m.reads.clear();
  assert.equal(m.uncertain()?.marginMib, 36);
  assert.equal(m.reads.get("/proc/300/status"), 1, "a finished entry's resident reading shares the same measurement");
  m.finish(1);
  m.usage.set(300, { rss: 900, swap: 10 });
  assert.equal(m.uncertain()?.marginMib, MARGIN, "finished holds retain their previous deduplicated ceiling");
});

test("W1-T20366 criterion 3: unknown possible processes keep each held job's full margin", (t) => {
  const m = runningJobs(t);
  m.listing.complete = false;
  m.sweep();
  assert.equal(m.uncertain()?.marginMib, 2 * MARGIN, "an incomplete last listing keeps both margins");
  m.listing.complete = true;
  m.sweep();
  m.finish(0);
  for (const file of ["stat", "status"]) {
    m.unread.add(`/proc/300/${file}`);
    assert.equal(m.uncertain()?.marginMib, 2 * MARGIN, "one unread shared process keeps BOTH margins");
    m.unread.clear();
  }
  const stray = m.rows.find((process) => process.pid === 300)!;
  stray.start = "invalid";
  assert.equal(m.uncertain()?.marginMib, 2 * MARGIN, "a malformed process identity keeps both margins");
  stray.start = "proc:300";
  m.usage.set(300, { rss: 30, swap: NaN });
  assert.equal(m.uncertain()?.marginMib, 2 * MARGIN, "unreadable swap is unknown even when rss can be read");
  m.usage.set(300, { rss: 30, swap: 6 });
  m.generation.containerId = "another-container";
  assert.equal(m.uncertain()?.marginMib, 2 * MARGIN, "another container's pids cannot be measured locally");
  const unknown = runningJobs(t, true);
  assert.equal(unknown.entries()[0]?.orphans, undefined, "a root without a kernel start tick cannot establish a process list");
  assert.equal(unknown.uncertain()?.marginMib, MARGIN + 36, "a record with no possible process list keeps its margin");
});
