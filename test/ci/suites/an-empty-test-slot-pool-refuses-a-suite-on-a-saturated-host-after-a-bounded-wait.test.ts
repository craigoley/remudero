/**
 * W1-T12303 — a suite that finds nobody holding a test slot still waits while the host's own CPU is saturated, and at the
 * wait bound it is NOT_RUN: OVER_CAPACITY, never run UNSLOTTED. Every reading is injected, every slot directory is the
 * test's own, and the calibrated lines come from the script that writes them on a host.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-expect-error The executable JavaScript module has no declaration file.
import { deriveSuiteAdmissionCalibration } from "#scripts/calibrate-suite-admission.mjs";
import { testSlotQueueDir } from "#src/lib/test-slot-queue.js";
import {
  acquireTestSlot, admitStaticWork, emptyPoolCpuShort, readCpuObservation, readSuiteAdmissionLines, testSlotAcquisition, testSlotExecutionAllowed,
  TEST_SLOT_WAIT_BOUND_MS, TEST_SLOTS_ENV, type CpuObservationReaders, type TestSlotLease, type TestSlotOptions,
} from "#src/lib/test-slot.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { setProcessEnv } from "#test/helpers/process-env.js";

const POLL = 5_000, GIB = 1024 ** 3;
const PID = { holder: 4_190_101, a: 4_190_102, b: 4_190_103 };
/** The calibrated lines every fixture writes: the highest green reading under each timed-out one. */
const LINE = { load: 1.5, psi: 40 };

interface Cpu { cores: number; load1: number; psi: number }
const HEALTHY: Cpu = { cores: 8, load1: 4, psi: 10 };
const SATURATED: Cpu = { cores: 8, load1: 24, psi: 95 };

/** The readings a host at the root cgroup gives; PSI full is always 100, so a judgement on it would show. */
function readers(cpu: () => Cpu, extra: CpuObservationReaders = {}): CpuObservationReaders {
  const files: Record<string, string> = {
    "/proc/self/cgroup": "0::/\n",
    "/proc/self/mountinfo": "29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n",
    "/sys/fs/cgroup/cpu.max": "max 100000\n",
  };
  return {
    platform: "linux", allowedCpus: () => cpu().cores, cgroupNamespace: () => `cgroup:[${0xEFFFFFFB}]`,
    load: () => [cpu().load1, 0, 0],
    pressure: () => `some avg10=${cpu().psi.toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=100.00 avg60=0.00 avg300=0.00 total=1\n`,
    readFile: path => files[path] ?? assert.fail(`unexpected read of ${path}`),
    ...extra,
  };
}

/** The record scripts/calibrate-suite-admission.mjs derives from one green and one timed-out author receipt. */
function calibration(at: string): Record<string, unknown> {
  const receipt = (cohort: "green" | "timedOut", load: number, psi: number) => ({ path: `${cohort}.json`, receipt: {
    version: 1, assurance: "author-only", dryRun: false, verdict: cohort === "green" ? "passed" : "failed", headSha: "a".repeat(40), startedAt: at,
    testSlot: { cpuObservation: { effectiveCores: 8, load: { load1: load * 8, perEffectiveCore: load }, psiSome: { avg10: psi } } },
    steps: [{ name: "affected-tests", ok: cohort === "green", error: cohort === "green" ? null : { code: "ERR_AUTHOR_STEP_TIMEOUT" },
      judge: { reported: 1 }, diagnostics: { stdout: `${cohort}.log` } }],
  } });
  return deriveSuiteAdmissionCalibration([receipt("green", LINE.load, LINE.psi), receipt("timedOut", 6, 90)], at) as Record<string, unknown>;
}

function fixture(t: TestContext, start: Cpu, calibrated = true) {
  setProcessEnv(t, { [TEST_SLOTS_ENV]: undefined });
  const dir = makeTempDir("t12303-slots");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(testSlotQueueDir(dir), { recursive: true, force: true });
  });
  // Ahead of real time, so no fixture record predates this pid namespace's boot.
  const began = Date.now() + 300_000;
  let now = began, cpu = start;
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const calibrationPath = join(dir, "suite-admission-calibration.json");
  if (calibrated) writeFileSync(calibrationPath, JSON.stringify(calibration(clock.iso())));
  const rows: Record<string, unknown>[] = [], ledger: Record<string, unknown>[] = [], said: string[] = [], sleeps: number[] = [];
  const options = (extra: TestSlotOptions = {}): TestSlotOptions => ({
    dir, clock, queue: true, pollMs: POLL, hostname, bootId: () => "boot-1", pidNamespace: () => "ns-1", isPidAlive: () => true,
    load: () => ({ cores: cpu.cores, load1: cpu.load1, cpuStallPercent: cpu.psi }), cpuObservationReaders: readers(() => cpu),
    memoryHeadroom: () => 64 * GIB, sleep: ms => { sleeps.push(ms); now += ms; },
    log: line => rows.push(JSON.parse(line) as Record<string, unknown>), ledger: row => ledger.push(row), say: line => said.push(line), ...extra,
  });
  return {
    dir, calibrationPath, rows, ledger, said, sleeps, options,
    acquire: (extra: TestSlotOptions = {}): TestSlotLease => {
      const lease = acquireTestSlot("suite", options(extra));
      t.after(() => lease.release());
      return lease;
    },
    setCpu: (next: Cpu) => { cpu = next; },
    at: (ms: number) => { now = began + ms; },
    tickets: () => existsSync(testSlotQueueDir(dir)) ? readdirSync(testSlotQueueDir(dir)).filter(name => !name.startsWith("hold-history")) : [],
    slotRecords: () => readdirSync(dir).filter(name => name.startsWith("slot-")),
  };
}

test("W1-T12303 criterion 1: healthy empty pool admits with its measured inputs", t => {
  const f = fixture(t, HEALTHY);
  const lease = f.acquire();
  assert.equal(lease.outcome, "acquired", lease.note);
  assert.deepEqual(f.sleeps, [], "admitted on the first poll");
  assert.match(lease.note, /empty pool: effective capacity 8 core\(s\) \(allowed-online-and-visible-cgroup-v2\), headroom 6 core\(s\)/);
  assert.match(lease.note, /load per effective core 0\.5 \(line 1\.5\), CPU PSI some avg10 10 \(line 40\)$/);
  assert.equal(lease.cpuObservation?.effectiveCores, 8);
  assert.equal(lease.cpuObservation?.psiSome.avg10, 10, "the lease carries the readings that admitted it");
});

test("W1-T12303 criterion 1: one high reading with a worker's headroom, or no headroom under both lines, still admits", t => {
  // 16 load on 8 cores is over the load line, but PSI says 6 cores are free.
  const roomy = fixture(t, { cores: 8, load1: 16, psi: 0 }).acquire();
  assert.equal(roomy.outcome, "acquired", roomy.note);
  assert.match(roomy.note, /headroom 6 core\(s\), load per effective core 2 \(line 1\.5\)/);
  // Two cores less the reserved two leave no headroom, and neither reading is over its line.
  const small = fixture(t, { cores: 2, load1: 1, psi: 10 }).acquire();
  assert.equal(small.outcome, "acquired", small.note);
  assert.match(small.note, /headroom 0 core\(s\), load per effective core 0\.5 \(line 1\.5\)/);
});

test("W1-T12303 criterion 2: saturated empty pool returns bounded NOT_RUN over capacity", t => {
  const f = fixture(t, SATURATED);
  const lease = f.acquire();
  assert.equal(lease.outcome, "over_capacity", lease.note);
  assert.equal(lease.executionAllowed, false);
  assert.equal(testSlotExecutionAllowed(lease), false);
  assert.equal(lease.waitedMs, TEST_SLOT_WAIT_BOUND_MS, "the existing bound, no longer and no shorter");
  assert.match(lease.note, /^NOT_RUN: OVER_CAPACITY after 2700s; /);
  assert.match(lease.note, /load per effective core 3 \(line 1\.5\), CPU PSI some avg10 95 \(line 40\)/);
  assert.doesNotMatch(lease.note, /unslotted/i);
  assert.equal(lease.cpuObservation?.load.load1, 24);
  assert.deepEqual([f.slotRecords(), f.tickets()], [[], []], "no slot was taken and the ticket is gone");

  const waiting = f.rows.filter(row => row.step === "test_slot.waiting");
  assert.equal(waiting.length, 1);
  assert.match(String((waiting[0]!.holders as string[])[0]), /^CPU saturated with no slot held: /);
  assert.equal(waiting[0]!.position, 1);
  assert.match(f.said[0]!, /^test slot: place 1 in the queue; CPU saturated with no slot held: /);
  assert.equal(f.said.length, 1, "an unchanged wait is said once");
  assert.deepEqual(f.ledger.map(row => row.step), ["test_slot.waiting", "test_slot.over_capacity"]);
  const { emptyPool, waitedMs } = f.ledger[1] as { emptyPool: Record<string, unknown>; waitedMs: number };
  assert.equal(waitedMs, TEST_SLOT_WAIT_BOUND_MS);
  assert.deepEqual([emptyPool.effectiveCores, emptyPool.loadPerEffectiveCore, emptyPool.loadLine, emptyPool.psiSomeAvg10, emptyPool.psiSomeLine],
    [8, 3, LINE.load, 95, LINE.psi]);
});

test("W1-T12303 criterion 2: a waiter queued behind another at the bound of a saturated empty pool is not run either", t => {
  const f = fixture(t, SATURATED);
  const head = testSlotAcquisition("head", f.options({ pid: PID.a }));
  t.after(() => head.return(undefined as never));
  assert.equal(head.next().done, false);
  const behind = f.acquire({ pid: PID.b, waitBoundMs: 0 });
  assert.equal(behind.outcome, "over_capacity", behind.note);
  assert.equal(behind.executionAllowed, false);
  assert.match(String((f.ledger.at(-1)!.holders as string[])[0]), /^queued behind 1 waiter/);
});

test("W1-T12303 criterion 2: a dead holder's record is cleared first, and the pool it leaves empty is judged", t => {
  const f = fixture(t, HEALTHY);
  assert.equal(f.acquire({ pid: PID.holder }).outcome, "acquired");
  f.setCpu(SATURATED);
  const lease = f.acquire({ pid: PID.a, waitBoundMs: 0, isPidAlive: pid => pid !== PID.holder });
  assert.equal(lease.outcome, "over_capacity", lease.note);
  assert.deepEqual(f.slotRecords(), []);
});

test("W1-T12303 criterion 2: a wait held by a live holder keeps its own outcome", t => {
  const f = fixture(t, HEALTHY);
  assert.equal(f.acquire({ pid: PID.holder }).outcome, "acquired");
  f.setCpu(SATURATED);
  const lease = f.acquire({ pid: PID.a, waitBoundMs: 0 });
  assert.equal(lease.outcome, "wait_bound_exceeded", lease.note);
  assert.equal(lease.executionAllowed, true);
  assert.match(lease.note, /ran UNSLOTTED/);
  assert.equal(f.ledger.some(row => row.step === "test_slot.over_capacity"), false);
});

test("W1-T12303 criterion 3: unknown admission inputs remain visible without refusal", t => {
  const denied = (what: string) => () => { throw new Error(`${what} denied`); };
  const cases: { name: string; reads?: CpuObservationReaders; file?: unknown; names: RegExp[] }[] = [
    { name: "hidden parent quota", reads: { cgroupNamespace: () => "cgroup:[4026532000]" },
      names: [/effective capacity \(.*parent quotas hidden/, /load per effective core \(/] },
    { name: "no affinity", reads: { allowedCpus: denied("affinity") }, names: [/effective capacity \(.*affinity denied/] },
    { name: "no load", reads: { load: denied("load") }, names: [/load per effective core \(.*load denied/] },
    { name: "no pressure or load", reads: { load: denied("load"), pressure: denied("pressure") }, names: [/CPU PSI some avg10 \(.*pressure denied/, /load per effective core/] },
    { name: "no calibration", file: null, names: [/calibrated load line \(unreadable calibration: ENOENT\)/, /calibrated CPU PSI line \(unreadable calibration: ENOENT\)/] },
    { name: "another schema", file: { schema: "other/v1" }, names: [/calibrated load line \(wrong calibration schema\)/] },
    { name: "malformed line", file: { ...calibration("2026-12-30T00:00:00.000Z"), loadPerEffectiveCore: { line: "1" }, psiSomeAvg10: null },
      names: [/calibrated load line \(malformed calibration line\)/, /calibrated CPU PSI line \(malformed calibration line\)/] },
    { name: "no timed-out receipts", file: deriveSuiteAdmissionCalibration([], "2026-12-30T00:00:00.000Z"),
      names: [/calibrated load line \(empty green or timeout population\)/] },
  ];
  for (const { name, reads, file, names } of cases) {
    const f = fixture(t, SATURATED, file === undefined);
    if (file) writeFileSync(f.calibrationPath, JSON.stringify(file));
    const lease = f.acquire({ cpuObservationReaders: readers(() => SATURATED, reads) });
    assert.equal(lease.outcome, "acquired", `${name}: ${lease.note}`);
    assert.deepEqual(f.sleeps, [], name);
    const unknown = /; UNKNOWN: (.*)$/.exec(lease.note)?.[1] ?? "";
    for (const pattern of names) assert.match(unknown, pattern, name);
  }
});

test("W1-T12303 criterion 3: an unknown reading beside a known one over its line neither refuses nor hides it", t => {
  const f = fixture(t, SATURATED);
  const lines = readSuiteAdmissionLines(f.dir);
  assert.deepEqual(lines, { loadPerEffectiveCore: { line: LINE.load }, psiSomeAvg10: { line: LINE.psi } });
  const noPressure = readCpuObservation(readers(() => SATURATED, { pressure: () => "garbage" }));
  const byLoad = emptyPoolCpuShort(noPressure, lines);
  assert.match(byLoad.short ?? "", /load per effective core 3 \(line 1\.5\)/, "the known load alone is evidence");
  assert.match(byLoad.short ?? "", /UNKNOWN: CPU PSI some avg10/);
  assert.equal(emptyPoolCpuShort(noPressure, { ...lines, loadPerEffectiveCore: { line: "UNKNOWN", reason: "none" } }).short, undefined);
  assert.equal(emptyPoolCpuShort(noPressure, { ...lines, loadPerEffectiveCore: { line: 3 } }).short, undefined, "a reading at its line is not over it");
});

test("W1-T12303 criterion 4: FIFO waiters resume in order after pressure recovers", t => {
  const capable = { ...SATURATED, cores: 16, load1: 48 };
  const f = fixture(t, capable);
  const a = testSlotAcquisition("first", f.options({ pid: PID.a, pollMs: 3_000 }));
  const b = testSlotAcquisition("second", f.options({ pid: PID.b, pollMs: 200 }));
  t.after(() => { a.return(undefined as never); b.return(undefined as never); });
  assert.equal(a.next().done, false, "the head waits");
  f.at(100);
  assert.equal(b.next().done, false);
  assert.equal(f.tickets().length, 2, "both hold their place in one line");
  f.setCpu({ cores: 16, load1: 2, psi: 0 });
  // The later arrival polls first, and the recovered host has room for both.
  for (const ms of [300, 1_500, 2_900]) {
    f.at(ms);
    assert.equal(b.next().done, false, `the second waiter yields to the first at ${ms} ms`);
  }
  f.at(3_000);
  const first = a.next();
  assert.ok(first.done);
  assert.equal(first.value.outcome, "acquired", first.value.note);
  f.at(3_100);
  const second = b.next();
  assert.ok(second.done);
  assert.equal(second.value.outcome, "acquired", second.value.note);
  first.value.release();
  second.value.release();
});

test("W1-T12303 criterion 4: a ticket ahead that nobody polls with does not hold a recovered waiter", t => {
  const f = fixture(t, { ...SATURATED, cores: 16, load1: 48 });
  const idle = testSlotAcquisition("idle", f.options({ pid: PID.a }));
  const waiter = testSlotAcquisition("waiter", f.options({ pid: PID.b }));
  t.after(() => { idle.return(undefined as never); waiter.return(undefined as never); });
  idle.next();
  f.at(100);
  waiter.next();
  f.setCpu({ cores: 16, load1: 2, psi: 0 });
  f.at(3 * POLL);
  assert.equal(waiter.next().done, false, "within three of its polls the head may still come");
  f.at(3 * POLL + 1);
  const admitted = waiter.next();
  assert.ok(admitted.done);
  assert.equal(admitted.value.outcome, "acquired", admitted.value.note);
  admitted.value.release();
});

test("W1-T12303 criterion 5: static-stage admission remains independent", t => {
  const f = fixture(t, SATURATED);
  const suite = f.acquire({ waitBoundMs: 0 });
  assert.equal(suite.outcome, "over_capacity", "a suite is held on this host");
  const stage = { ...f.options(), platform: "linux" as const, memoryBytes: GIB, memoryTotal: () => 128 * GIB, cpuPressure: () => undefined };
  const byMemory = admitStaticWork("static", stage);
  t.after(() => byMemory.release());
  assert.equal(byMemory.outcome, "admitted", byMemory.note);
  byMemory.release();
  // Handed to a slot (private coordination), a static stage is still judged on memory, never on the suite-only rule.
  const bySlot = admitStaticWork("static", { ...stage, ownershipProtocol: "private-capacity-v1" });
  t.after(() => bySlot.release());
  assert.equal(bySlot.outcome, "slot");
  assert.equal(bySlot.executionAllowed, true, bySlot.note);
  assert.doesNotMatch(bySlot.note, /OVER_CAPACITY|empty pool/);
  assert.deepEqual(f.sleeps, [], "no static stage waited");
});

test("W1-T12303 criterion 6: capable hosts are not capped at four workers", t => {
  const f = fixture(t, { cores: 16, load1: 2, psi: 0 });
  const one = f.acquire({ pid: PID.a });
  assert.equal(one.outcome, "acquired", one.note);
  assert.equal(one.concurrency, 14, "sixteen cores less the two reserved, not four");
  assert.match(one.note, /empty pool: effective capacity 16 core\(s\)/, "the empty-pool rule judged this admission");
  one.release();
  const authors = Array.from({ length: 6 }, (_, i) => f.acquire({ pid: PID.b + i, maxConcurrency: 1 }));
  assert.deepEqual(authors.map(lease => lease.outcome), Array(6).fill("acquired"), "six one-worker author runs side by side");
});
