import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  awaitMemoryAdmission, ENFORCE_ADMIT_STEP, MEMORY_ADMISSION_ALERT_QUIET_MS, MEMORY_ADMISSION_HELD_FILE, MEMORY_ADMISSION_STARVATION_MS,
  resetMemoryAdmissionStateForTests, STARVATION_ADMIT_STEP, type AdmissionPorts, type StarvationAlert,
} from "#src/lib/host-memory-admission.js";
import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { resetShadowMemoryStateForTests, type HostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MIN = 60_000;
const START = Date.parse("2026-12-22T07:00:00Z");
const MIB = 1024 * 1024;
const policy: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024,
  swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10, psiFullAvg10Max: 2, serveColdStartReserveMib: 7680,
  uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024, daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};

/** A host under pressure whose gardens ask, are deferred and ask again, as the garden registry's do. */
function fixture(t: TestContext) {
  const reset = () => { resetMemoryAdmissionStateForTests(); resetShadowMemoryStateForTests(); };
  reset();
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}hold-page-`));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  t.after(() => { reset(); rmSync(root, { recursive: true, force: true }); });
  const host = { pressed: true, now: START };
  const rows: LedgerLine[] = [];
  const raised: StarvationAlert[] = [];
  const cleared: string[] = [];
  const entry = (id: string, workerClass: ReadingEntry["workerClass"]): ReadingEntry => ({
    id, owner: "fixture@c1", workerClass, estimateMib: 900, estimateSource: { kind: "measured", samples: 30 },
    status: "owned", ageMs: 1000, sinceVerifiedMs: 1000, walkComplete: true, path: join(stateDir, `${id}.json`),
  });
  const entries = [entry("busy", "implement")];
  const readLedger = (): HostMemoryReading => ({
    state: "present", scope: "host", dir: stateDir, entries: [...entries],
    counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 }, reservedMib: entries.length * 900,
  });
  const ports: Partial<AdmissionPorts> = {
    clock: { now: () => host.now, date: () => new Date(host.now), iso: () => new Date(host.now).toISOString() },
    readFile: (path) => {
      const signals: Record<string, string> = {
        "/proc/meminfo": "MemAvailable: 9216000 kB\n",
        "/proc/vmstat": "pswpin 100\n",
        "/proc/pressure/memory": `some avg10=${host.pressed ? 12 : 0}.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`,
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
    alert: (_root, alert) => void raised.push(alert),
    clearAlert: (_root, _identity, comment) => void cleared.push(comment),
    openReservation: ({ workerClass }) => {
      const id = `grant-${entries.length}`;
      entries.push(entry(id, workerClass));
      return { id, workerClass, estimateMib: 900, published: true, estimateSource: { kind: "measured", samples: 30 },
        bindRoot: () => undefined, releaseOccupancy: () => { entries.find((item) => item.id === id)!.occupancyReleased = true; } };
    },
  };
  /** One ask of a garden; returns the tier it was admitted on, or "deferred". */
  const ask = async (name: string, dueSinceMs?: number): Promise<string> => {
    const deferral = dueSinceMs === undefined ? {} : { deferral: { cadenceMs: 5 * MIN, cadenceBasis: "carried" as const, dueSinceMs } };
    const outcome = await awaitMemoryAdmission({ workerClass: "garden", root, runId: `GARDEN-${name}`, onShortfall: "defer", ...deferral }, ports);
    if (outcome.kind !== "admitted") return outcome.kind;
    outcome.reservation?.releaseOccupancy();
    return outcome.tier;
  };
  return {
    host, rows, raised, cleared, ask, restart: reset,
    heldRecord: () => JSON.parse(readFileSync(join(stateDir, MEMORY_ADMISSION_HELD_FILE), "utf8")).garden as Record<string, unknown> | undefined,
    /** `name` gets through because the host is briefly free. */
    getsThrough: async (name: string) => { host.pressed = false; assert.equal(await ask(name), "fits"); host.pressed = true; },
    /** `minutes` of deferrals for `name`, asked every five minutes so the held record stays fresh. */
    held: async (name: string, minutes: number) => {
      for (let left = minutes; left > 0; left -= 5) { assert.equal(await ask(name), "deferred"); host.now += 5 * MIN; }
    },
  };
}

test("W1-T18464: one garden that starves while others get through pages once, not once per start", async (t) => {
  const world = fixture(t);
  await world.held("stuck", 60);
  assert.equal(await world.ask("other-0"), "starvation");
  assert.equal(world.raised.length, 1, "control: a class nothing got through for an hour is alerted");
  for (let round = 1; round <= 5; round += 1) {
    world.host.now += 5 * MIN;
    await world.getsThrough(`other-${round}`);
    world.host.now += 5 * MIN;
    assert.equal(await world.ask(`special-${round}`), "starvation", "the rung still admits: its clock is unchanged");
  }
  assert.equal(world.raised.length, 1);
  assert.equal(world.cleared.length, 1, "the one alert is closed once");
  const special = world.rows.filter((row) => row.step === STARVATION_ADMIT_STEP);
  assert.deepEqual(special.map((row) => row.alert), ["raised", ...Array(5).fill("class-started-lately")]);
});

test("W1-T18464: the ledger names the garden that starves whenever another gets through", async (t) => {
  const world = fixture(t);
  await world.held("stuck", 60);
  assert.equal(await world.ask("special"), "starvation");
  world.host.now += 30 * MIN;
  await world.getsThrough("other");
  const stuck = { run_id: "GARDEN-stuck", held_since: new Date(START).toISOString() };
  const special = world.rows.find((row) => row.step === STARVATION_ADMIT_STEP);
  assert.deepEqual(special?.oldest_held, { ...stuck, held_ms: 60 * MIN });
  const through = world.rows.find((row) => row.step === ENFORCE_ADMIT_STEP);
  assert.deepEqual(through?.starved, { ...stuck, held_ms: 90 * MIN });
});

test("W1-T18464: a garden held for less than an hour is not named as starved", async (t) => {
  const world = fixture(t);
  await world.held("young", 30);
  await world.getsThrough("other");
  assert.deepEqual(world.rows.filter((row) => row.starved !== undefined), []);
});

test("W1-T18464: a class nothing gets through for another hour is alerted again, dated from its last start", async (t) => {
  const world = fixture(t);
  await world.held("stuck", 60);
  assert.equal(await world.ask("special-1"), "starvation");
  world.host.now += 5 * MIN;
  await world.getsThrough("other-1");
  world.host.now += 5 * MIN;
  await world.getsThrough("other-2");
  const lastStart = world.host.now;
  world.restart();
  world.host.now += MEMORY_ADMISSION_ALERT_QUIET_MS - MIN;
  assert.equal(await world.ask("stuck", START), "deferred");
  assert.equal(await world.ask("special-2"), "starvation");
  assert.equal(world.raised.length, 1, "one minute short of the hour");
  world.host.now += MIN;
  assert.equal(await world.ask("special-3"), "starvation");
  assert.equal(world.raised.length, 2);
  assert.ok(world.raised[1].detail.includes(`has been held since ${new Date(lastStart).toISOString()} (60 min)`), world.raised[1].detail);
});

test("W1-T18464: a restart does not page again for a hold whose class started lately", async (t) => {
  const world = fixture(t);
  await world.held("stuck", 60);
  assert.equal(await world.ask("special-1"), "starvation");
  await world.getsThrough("other-1");
  world.host.now += 10 * MIN;
  await world.getsThrough("other-2");
  const lastStart = world.host.now;
  assert.equal(world.heldRecord()?.started, lastStart, "each start in a row is kept, not only the first");
  assert.equal(await world.ask("special-2"), "starvation");
  assert.equal(world.heldRecord()?.started, lastStart, "a later hold keeps the time");
  world.restart();
  world.host.now += MEMORY_ADMISSION_STARVATION_MS - 5 * MIN;
  assert.equal(await world.ask("stuck", START), "deferred");
  assert.equal(await world.ask("special-3"), "starvation", "the held start's clock still opens the rung");
  assert.equal(world.raised.length, 1, "55 minutes after the last start, 65 after the one before it");
});

test("W1-T18464: a restart does not page again when another start gets through before the held one asks", async (t) => {
  const world = fixture(t);
  await world.held("stuck", 60);
  assert.equal(await world.ask("special-1"), "starvation");
  world.restart();
  world.host.now += 5 * MIN;
  await world.getsThrough("other");
  const lastStart = world.host.now;
  assert.equal(world.heldRecord()?.started, lastStart, "the time is kept although this process knows of no held start");
  world.restart();
  world.host.now += 5 * MIN;
  assert.equal(await world.ask("stuck", START), "deferred");
  assert.equal(await world.ask("special-2"), "starvation", "the held start brings its own old clock");
  assert.equal(world.raised.length, 1);
});

test("W1-T18464: a restart keeps the last start's time when the held start had waited less than an hour", async (t) => {
  const world = fixture(t);
  await world.held("stuck", 50);
  await world.getsThrough("other");
  world.restart();
  world.host.now += 15 * MIN;
  assert.equal(await world.ask("stuck", START), "deferred");
  assert.equal(await world.ask("special"), "starvation");
  assert.equal(world.raised.length, 0, "a start of the class got through 15 minutes ago");
});

test("W1-T18464: a class nothing gets through for an hour after a restart is alerted, dated from its last start", async (t) => {
  const world = fixture(t);
  await world.held("stuck", 60);
  assert.equal(await world.ask("special-1"), "starvation");
  await world.getsThrough("other");
  const lastStart = world.host.now;
  world.restart();
  await world.held("stuck", 60);
  assert.equal(await world.ask("special-2"), "starvation");
  assert.equal(world.raised.length, 2);
  assert.ok(world.raised[1].detail.includes(`has been held since ${new Date(lastStart).toISOString()} (60 min)`), world.raised[1].detail);
});
