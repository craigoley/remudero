/**
 * A RUNNING SUITE'S MEMORY IS COUNTED ONCE FOR A WAITING TYPE CHECK.
 *
 * The daemon publishes how much memory is left once every running tree has what it may still take, and a test run has a
 * reservation of its own in that figure. A waiting type check then added the whole peak of each suite's slot to what it
 * needs, so one suite was taken off twice and the check waited for room that was free. Every reading here is injected.
 */
import assert from "node:assert/strict";
import fs, { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { beforeEach, test, type TestContext } from "node:test";

import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { resetShadowMemoryStateForTests, suiteSlotCoversOf, type HostMemoryBudgetPolicy, type ShadowMemoryPorts } from "#src/lib/host-memory-shadow.js";
import { publishSharedHostMemory, readLaneMemory, type LaneMemoryReading } from "#src/lib/lane-governor.js";
import { admitStaticWork, publishStaticWorkProjection, readLiveSuiteSlots, type StaticAdmission } from "#src/lib/test-slot.js";
import { makeTempDir } from "#src/lib/tmp.js";

const MIB = 1024 ** 2, CHECK_MIB = 1500, SLOT_MIB = 3000, DAEMON = 777;
const POLICY: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10,
  psiFullAvg10Max: 2, serveColdStartReserveMib: 7680, uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024,
  daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};
beforeEach(() => resetShadowMemoryStateForTests());

interface Proc { parent: number; start?: number; rssMib?: number; nsPid?: number }
interface Run { root: number; rootStart?: number; over?: Partial<ReadingEntry> }

/** One slot directory, the processes of the host, and the test runs its memory ledger holds. */
function bed(t: TestContext) {
  const dir = makeTempDir("suite-charge");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const procs = new Map<number, Proc>(), runs: Run[] = [];
  const start = (pid: number): number => procs.get(pid)?.start ?? pid * 10;
  const slot = (n: number, pid: number, extra: Record<string, unknown> = {}, mode = 0o644): void => {
    const at = new Date().toISOString();
    writeFileSync(join(dir, `slot-${n}.json`), JSON.stringify({ pid, host: "h", bootId: "boot", pidNs: "pid:[1]", startedAt: at, heartbeatAt: at,
      label: "npm-test", ownerNonce: `nonce-${n}`, processStart: `proc:${start(pid)}`, memoryBytes: SLOT_MIB * MIB, ...extra }), { mode });
  };
  const readFile = (path: string): string => {
    const fixed: Record<string, string> = {
      "/proc/meminfo": `MemAvailable: ${7000 * 1024} kB\n`, "/proc/vmstat": "pswpin 100\n",
      "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
      "/sys/fs/cgroup/memory.current": `${2000 * MIB}\n`, "/sys/fs/cgroup/memory.max": `${64_000 * MIB}\n`,
      "/sys/fs/cgroup/memory.swap.current": "0\n", "/sys/fs/cgroup/memory.stat": "anon 1\nfile 1\n",
      "/sys/fs/cgroup/memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n",
    };
    if (fixed[path] !== undefined) return fixed[path]!;
    const run = /^\/ledger\/r(\d+)\.json$/.exec(path)?.[1];
    if (run !== undefined) {
      const { root, rootStart } = runs[Number(run)]!;
      return JSON.stringify({ roots: [{ pid: root, start: `proc:${rootStart ?? start(root)}` }], tree: [] });
    }
    const [, pid, file] = /^\/proc\/(\d+)\/(stat|status)$/.exec(path) ?? [], proc = procs.get(Number(pid));
    if (!proc) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    if (file === "stat") return `${pid} (node) S ${proc.parent} ${Array(17).fill("0").join(" ")} ${start(Number(pid))} 0`;
    return `VmHWM:\t ${(proc.rssMib ?? 10) * 1024} kB\nVmRSS:\t ${(proc.rssMib ?? 10) * 1024} kB\nVmSwap:\t 0 kB\nNSpid:\t${pid}${proc.nsPid ? `\t${proc.nsPid}` : ""}\n`;
  };
  const ports: Partial<ShadowMemoryPorts> = {
    readFile, policy: () => POLICY, stderr: () => undefined, instance: () => "state", daemonPid: () => DAEMON, listStateDir: () => [], listProc: () => [],
    readTail: () => `${JSON.stringify({ ts: new Date(Date.now() - 3_600_000).toISOString(), step: "x" })}\n`,
    readLedger: (): HostMemoryReading => ({ state: "present", scope: "host", dir: "/ledger", reservedMib: 0,
      counts: { live: runs.length, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 },
      entries: runs.map(({ over }, i): ReadingEntry => ({ id: `r${i}`, owner: "state@c", workerClass: "test", estimateMib: 2500, status: "owned",
        estimateSource: { kind: "measured", samples: 24 }, ageMs: 60_000, sinceVerifiedMs: 1000, walkComplete: true, path: `/ledger/r${i}.json`, ...over })) }),
    estimate: () => 2500, typical: () => 800, survival: () => ({ factor: 1, samples: 24 }),
    readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }) as never,
    readHostServe: () => ({ state: "present", scenario: "serve-running", basis: "test" }) as never,
    readSuiteSlots: () => readLiveSuiteSlots(dir), readStaticWork: () => ({ records: [] }),
  };
  /** The daemon's forecast, published with `leftMib` left after every claim; what it says of the slots is its own. */
  const publish = (leftMib: number): LaneMemoryReading => {
    const reading = readLaneMemory("/state-root", ports);
    publishSharedHostMemory({ ...reading, hostBaseAvailableMib: leftMib, hostMarginMib: undefined }, Date.now(), dir);
    return reading;
  };
  const ask = (): StaticAdmission => {
    const admission = admitStaticWork("typecheck:merge-probe", { dir, platform: "linux", memoryBytes: CHECK_MIB * MIB, memoryHeadroom: () => 7000 * MIB,
      memoryTotal: () => 64_000 * MIB, waitBoundMs: 0, sleep: () => {}, log: () => {}, hostname: () => "h", bootId: () => "boot",
      pidNamespace: () => "pid:[1]", isPidAlive: () => true });
    admission.release();
    return admission;
  };
  return { dir, procs, runs, slot, ports, publish, ask };
}

/** A suite in slot 1: process 20 holds the slot and started the test run 30, which holds 1000 MiB and may still take 1500. */
function oneSuite(t: TestContext) {
  const b = bed(t);
  b.procs.set(DAEMON, { parent: 1 }).set(20, { parent: DAEMON }).set(30, { parent: 20, rssMib: 1000 });
  b.runs.push({ root: 30 });
  b.slot(1, 20);
  return b;
}
const needed = (admission: StaticAdmission): number => Number(/(\d+) MiB needed of it|holds (\d+) MiB for this stage/.exec(admission.note)?.slice(1).find(Boolean));

test("a type check starts beside a running suite once the forecast has room for the check and what the suite has not reserved", (t) => {
  const b = oneSuite(t);
  const reading = b.publish(2000);
  assert.deepEqual(reading.hostSuiteSlots, [{ name: "slot-1.json", ownerNonce: "nonce-1", coveredBytes: 2500 * MIB }]);
  const admission = b.ask();
  assert.equal(admission.outcome, "admitted", admission.note);
  assert.match(admission.note, /projection 2000 MiB after the workers' claims, 2000 MiB needed of it/);

  b.publish(1999);
  assert.equal(b.ask().outcome, "wait_bound_exceeded", "the 500 MiB of the slot's peak that no reservation holds is still added");
});

test("a suite is recognised when its own process holds the slot, and when it holds it from inside a sandbox", (t) => {
  const own = bed(t);
  own.procs.set(30, { parent: DAEMON, rssMib: 1000 });
  own.runs.push({ root: 30 });
  own.slot(1, 30);
  own.publish(2000);
  assert.equal(own.ask().outcome, "admitted");

  const boxed = bed(t);
  boxed.procs.set(30, { parent: 20, rssMib: 1000 }).set(20, { parent: 19, nsPid: 4 }).set(19, { parent: DAEMON });
  boxed.runs.push({ root: 30 });
  boxed.slot(1, 4, { processStart: "proc:200" });
  assert.equal(boxed.publish(2000).hostSuiteSlots?.length, 1);
  assert.equal(boxed.ask().outcome, "admitted");
});

test("a suite that the forecast cannot match to a whole measured run keeps its full charge", async (t) => {
  const cases: Record<string, (b: ReturnType<typeof bed>) => void> = {
    "no run in the ledger": (b) => { b.runs.length = 0; },
    "a run that has ended": (b) => { b.runs[0]!.over = { occupancyReleased: true }; },
    "a reservation that is not a test run's": (b) => { b.runs[0]!.over = { workerClass: "implement" }; },
    "a run whose owner is uncertain": (b) => { b.runs[0]!.over = { status: "uncertain" }; },
    "a run whose tree was not listed whole": (b) => { b.runs[0]!.over = { walkComplete: false }; },
    "a run whose process id was reused": (b) => { b.runs[0]!.rootStart = 1; },
    "a run whose parent has exited": (b) => { b.procs.delete(20); },
    "a holder with two slots": (b) => { b.slot(2, 20, { memoryBytes: 1 }); },
    "a slot that the daemon holds": (b) => { b.slot(1, DAEMON); },
    "a slot with no owner mark": (b) => { b.slot(1, 20, { ownerNonce: undefined }); },
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, (sub) => {
      const b = oneSuite(sub);
      change(b);
      assert.equal(b.publish(2000).hostSuiteSlots, undefined);
      const admission = b.ask();
      assert.equal(admission.outcome, "wait_bound_exceeded", admission.note);
      assert.ok(needed(admission) >= CHECK_MIB + SLOT_MIB, admission.note);
    });
  }
});

test("the next suite in a slot is charged in full until the forecast has seen it", (t) => {
  const b = oneSuite(t);
  b.publish(2000);
  b.slot(1, 20, { ownerNonce: "the-next-run" });
  assert.equal(needed(b.ask()), CHECK_MIB + SLOT_MIB);
  b.publish(2000);
  assert.equal(b.ask().outcome, "admitted");
});

test("a forecast with malformed suite figures charges every slot in full", (t) => {
  const b = oneSuite(t);
  for (const suiteSlots of [[null], [{ name: "slot-1.json" }], [{ name: "slot-1.json", ownerNonce: "nonce-1", coveredBytes: "9" }],
    [{ name: "slot-1.json", ownerNonce: "nonce-1", coveredBytes: -5 }]]) {
    publishStaticWorkProjection(2000, Date.now(), b.dir, undefined, undefined, suiteSlots as never);
    assert.equal(needed(b.ask()), CHECK_MIB + SLOT_MIB);
  }
});

test("two runs under one slot are added up, and the joint memory model names none", () => {
  const entry = { id: "r", owner: "o", workerClass: "test" as const, estimateMib: 1000, estimateSource: { kind: "measured" as const, samples: 24 },
    status: "owned" as const, walkComplete: true, resident: { mib: 400, complete: true }, suiteSlot: { name: "slot-1.json", ownerNonce: "n" } };
  assert.deepEqual(suiteSlotCoversOf({ entries: [entry, entry] }), [{ name: "slot-1.json", ownerNonce: "n", coveredBytes: 2000 * MIB }]);
  assert.deepEqual(suiteSlotCoversOf({ entries: [{ ...entry, resident: { mib: 400, complete: false } }] }), []);
  assert.deepEqual(suiteSlotCoversOf({ entries: [entry], jointClaim: {} as never }), []);
});

test("a slot released while the slots are being read is left out, and the others are still read", (t) => {
  const b = bed(t);
  b.slot(1, 20);
  b.slot(2, 21);
  const lstat = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", ((path: string, ...rest: []) => {
    if (path === join(b.dir, "slot-1.json")) rmSync(path);
    return lstat(path, ...rest);
  }) as never);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(readLiveSuiteSlots(b.dir).map((slot) => slot.name), ["slot-2.json"]);
});

test("only a readable, shared slot record with a holder and a peak is read as a suite's slot", (t) => {
  const b = bed(t);
  assert.deepEqual(readLiveSuiteSlots(join(b.dir, "absent")), []);
  b.slot(1, 20);
  b.slot(2, 21, { memoryBytes: 0 });
  b.slot(3, 22, { processStart: undefined });
  b.slot(4, 23, {}, 0o600);
  writeFileSync(join(b.dir, "slot-5.json"), "{", { mode: 0o644 });
  mkdirSync(join(b.dir, "slot-6.json"));
  assert.deepEqual(readLiveSuiteSlots(b.dir), [{ name: "slot-1.json", ownerNonce: "nonce-1", pid: 20, processStart: "proc:200", memoryBytes: SLOT_MIB * MIB }]);
});
