import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import * as spool from "#src/lib/host-escalation-spool.js";
import {
  awaitMemoryAdmission, ENFORCE_ADMIT_STEP, installStarvationAlertSink, MEMORY_ADMISSION_HELD_FILE,
  MEMORY_ADMISSION_STARVATION_MS, resetMemoryAdmissionStateForTests, type AdmissionPorts, type StarvationAlert,
} from "#src/lib/host-memory-admission.js";
import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { resetShadowMemoryStateForTests, type HostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-10-19T15:20:00Z");
const HELD_MS = MEMORY_ADMISSION_STARVATION_MS + 60_000;
const MIB = 1024 * 1024;
const policy: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024,
  swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10, psiFullAvg10Max: 2, serveColdStartReserveMib: 7680,
  uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024, daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};

function fixture(t: TestContext) {
  resetMemoryAdmissionStateForTests();
  resetShadowMemoryStateForTests();
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}starvation-clear-`));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  t.after(() => {
    installStarvationAlertSink(undefined);
    resetMemoryAdmissionStateForTests();
    resetShadowMemoryStateForTests();
    rmSync(root, { recursive: true, force: true });
  });
  const heldPath = join(stateDir, MEMORY_ADMISSION_HELD_FILE);
  const host = { psi: 12, now: NOW };
  const rows: LedgerLine[] = [];
  const entry = (id: string, workerClass: ReadingEntry["workerClass"]): ReadingEntry => ({
    id, owner: "fixture@c1", workerClass, estimateMib: 900, estimateSource: { kind: "measured", samples: 30 },
    status: "owned", ageMs: 1000, sinceVerifiedMs: 1000, walkComplete: true, path: join(stateDir, `${id}.json`),
  });
  const entries = [entry("busy", "implement")];
  const readLedger = (): HostMemoryReading => ({
    state: "present", scope: "host", dir: stateDir, entries: [...entries],
    counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 },
    reservedMib: entries.length * 900,
  });
  const ports: Partial<AdmissionPorts> = {
    clock: { now: () => host.now, date: () => new Date(host.now), iso: () => new Date(host.now).toISOString() },
    readFile: (path) => {
      const signals: Record<string, string> = {
        "/proc/meminfo": "MemAvailable: 9216000 kB\n",
        "/proc/vmstat": "pswpin 100\n",
        "/proc/pressure/memory": `some avg10=${host.psi}.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`,
        "/proc/777/status": "VmHWM:\t 1048576 kB\nVmRSS:\t 1048576 kB\n",
        "/sys/fs/cgroup/memory.current": `${2000 * MIB}\n`,
        "/sys/fs/cgroup/memory.max": `${12_000 * MIB}\n`,
        "/sys/fs/cgroup/memory.stat": "anon 1\nfile 1\n",
        "/sys/fs/cgroup/memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n",
      };
      return signals[path] ?? readFileSync(path, "utf8");
    },
    readLedger, readTail: () => "", policy: () => policy, write: (_path, row) => void rows.push(row),
    stderr: () => undefined, instance: () => "fixture", daemonPid: () => 777, listStateDir: () => [],
    estimate: () => 900, typical: () => 900, readStaticWork: undefined, readHostServe: undefined,
    readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }),
    enforceHere: () => true, withLock: (action) => action(),
    openReservation: ({ workerClass }) => {
      const id = `grant-${entries.length}`;
      entries.push(entry(id, workerClass));
      return { id, workerClass, estimateMib: 900, published: true, estimateSource: { kind: "measured", samples: 30 },
        bindRoot: () => undefined, releaseOccupancy: () => { entries.find((item) => item.id === id)!.occupancyReleased = true; } };
    },
  };
  let run = 0;
  return {
    root, stateDir, heldPath, host, rows, ports,
    start: (age = 0) => awaitMemoryAdmission({
      workerClass: "review", root, runId: `review-${++run}`, sinceMs: host.now - age, onShortfall: "defer",
    }, ports),
  };
}

async function startOn(world: ReturnType<typeof fixture>, tier: "starvation" | "fits", age = 0) {
  const outcome = await world.start(age);
  assert.equal(outcome.kind, "admitted", JSON.stringify(outcome));
  assert.equal(outcome.tier, tier);
  const reservation = outcome.reservation;
  assert.ok(reservation?.published);
  reservation.releaseOccupancy();
}

test("W1-T10255: a cleared starvation hold withdraws its alert once", async (t) => {
  const world = fixture(t);
  const raised: StarvationAlert[] = [];
  const cleared: Parameters<AdmissionPorts["clearAlert"]>[] = [];
  world.ports.alert = (_root, alert) => void raised.push(alert);
  world.ports.clearAlert = (...args) => void cleared.push(args);
  await startOn(world, "starvation", HELD_MS);
  assert.equal(raised.length, 1);
  // A failed held-record write leaves only the alert mark in memory.
  rmSync(world.heldPath);
  world.host.psi = 0;
  await startOn(world, "fits");
  await startOn(world, "fits");
  assert.equal(cleared.length, 1);
  const [root, identity, comment] = cleared[0]!;
  assert.equal(root, world.root);
  assert.deepEqual(identity, { taskId: raised[0]!.taskId, summary: raised[0]!.summary });
  assert.ok(comment.includes("review"));
  assert.ok(comment.includes("fits"));
  assert.ok(comment.includes(`held_since=${new Date(NOW - HELD_MS).toISOString()}`));
  assert.ok(comment.includes(`held_ms=${HELD_MS}`));
});

test("W1-T10255: the starvation clear sink closes a delivered alert with a comment", async (t) => {
  const world = fixture(t);
  const meta = { source: "memory-budget", host: "test-host", clock: fixedClock(NOW) };
  let alert: StarvationAlert | undefined;
  installStarvationAlertSink((root, raised) => {
    alert = raised;
    spool.spoolingStarvationAlert(meta)(root, raised);
  }, spool.spoolingStarvationClear(meta));
  const opened: string[] = [];
  const closed: Array<{ url: string; body: string }> = [];
  const url = "https://github.com/example/project/issues/7";
  const drain = () => spool.drainEscalationSpool(world.stateDir, {
    clock: meta.clock,
    escalate: async (raised) => { opened.push(raised.summary); return url; },
    close: async (url, body) => { closed.push({ url, body }); },
    comment: async () => assert.fail("a clear must close the issue"),
  });

  await startOn(world, "starvation", HELD_MS);
  assert.ok(alert);
  const pending = join(spool.escalationSpoolDir(world.stateDir), `${spool.escalationSpoolKey(alert)}.json`);
  assert.ok(existsSync(pending));
  world.host.psi = 0;
  await startOn(world, "fits");
  assert.equal(existsSync(pending), false);
  assert.deepEqual(await drain(), { delivered: 0, failed: 0 });
  assert.deepEqual(opened, []);

  world.host.psi = 12;
  await startOn(world, "starvation", HELD_MS);
  assert.deepEqual(await drain(), { delivered: 1, failed: 0 });
  assert.deepEqual(opened, [alert.summary]);
  assert.equal(spool.deliveredEscalationUrl(world.stateDir, alert), url);
  world.host.psi = 0;
  await startOn(world, "fits");
  assert.equal(closed.length, 0, "admission only queues the close");
  assert.deepEqual(await drain(), { delivered: 1, failed: 0 });
  assert.equal(closed.length, 1);
  assert.equal(closed[0]!.url, url);
  assert.match(closed[0]!.body, /review.*fits/);
  assert.equal(spool.deliveredEscalationUrl(world.stateDir, alert), "");
});

test("W1-T10255: a failed starvation clear is retried and never changes admission", async (t) => {
  const world = fixture(t);
  const meta = { source: "memory-budget", host: "test-host", clock: fixedClock(NOW) };
  world.ports.alert = spool.spoolingStarvationAlert(meta);
  const clears: Parameters<AdmissionPorts["clearAlert"]>[] = [];
  const clear = spool.spoolingStarvationClear(meta);
  world.ports.clearAlert = (...args) => {
    clears.push(args);
    clear(...args);
  };
  await startOn(world, "starvation", HELD_MS);
  const spoolDir = spool.escalationSpoolDir(world.stateDir);
  const parkedDir = join(world.stateDir, "parked-spool");
  renameSync(spoolDir, parkedDir);
  writeFileSync(spoolDir, "");
  world.host.psi = 0;
  await startOn(world, "fits");
  assert.equal(world.rows.find((row) => row.step === ENFORCE_ADMIT_STEP)?.alert, "clear-failed: ENOTDIR");
  assert.equal(JSON.parse(readFileSync(world.heldPath, "utf8")).review?.alerted, true);
  rmSync(spoolDir);
  renameSync(parkedDir, spoolDir);

  resetMemoryAdmissionStateForTests();
  resetShadowMemoryStateForTests();
  world.host.now += 1000;
  world.host.psi = 12;
  assert.equal((await world.start()).kind, "deferred", "the ended streak cannot age a new shortfall");
  assert.equal(clears.length, 1);

  world.host.psi = 0;
  await startOn(world, "fits");
  await startOn(world, "fits");
  assert.equal(clears.length, 2);
  assert.deepEqual(clears[1], clears[0], "retry the original alert and clear comment");
  assert.equal(existsSync(join(spoolDir, `${spool.escalationSpoolKey(clears[0]![1])}.json`)), false);
  assert.equal(JSON.parse(readFileSync(world.heldPath, "utf8")).review, undefined);
});
