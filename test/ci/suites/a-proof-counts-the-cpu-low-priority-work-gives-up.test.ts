/**
 * W1-T18014 — A PROOF COUNTS THE CPU LOW-PRIORITY WORK GIVES UP. On 2026-12-22 the host's CPU stall read 89-93% while
 * idle and low-priority time went from 0.6 to 3.5 of 8 cores, so the stall share alone held every review to one proof.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clockFromMillisFn } from "#src/lib/clock.js";
import {
  acquireProofCpuAdmission, PROOF_CPU_ADMISSION_WAIT_STEP, readHostCpuTimes, type HostPressure, type ProofCpuAdmissionPorts,
} from "#src/lib/test-slot.js";

const FULL: HostPressure = { cores: 8, cpuStallPercent: 91, load1: 54 };
const FREED: HostPressure = { cores: 8, cpuStallPercent: 40, load1: 6 };
/** Cores per second of each kind, as the host's counters add them (100 ticks a core-second). */
interface Mix { user: number; nice: number; system: number; idle: number }
/** The mix measured at 2026-12-22 21:52Z, and one where normal-priority work fills the host. */
const MEASURED: Mix = { user: 3.07, nice: 3.11, system: 1.82, idle: 0 };
const FILLED: Mix = { user: 5.6, nice: 0.6, system: 1.8, idle: 0 };

/** A host with `peers` live proofs, whose /proc/stat follows `mix` on a manual clock; stall frees after `freesAfter` waits. */
function host(peers: number, mix: (second: number) => Mix, freesAfter = Infinity) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-proof-given-up-"));
  for (let n = 0; n < peers; n++) {
    writeFileSync(join(dir, `peer-${n}.json`), JSON.stringify({ pid: 4000 + n, pidNs: "pid:[2]", host: "peer" }));
  }
  const at = { user: 1_117_831_462, nice: 678_422_792, system: 638_585_956, idle: 108_164_631 };
  let nowMs = Date.now(), sleeps = 0, statReads = 0;
  const rows: Array<Record<string, unknown>> = [];
  const stat = () => `cpu  ${at.user} ${at.nice} ${at.system} ${at.idle} 11405316 0 11713133 0 0 0\ncpu0 1 1 1 1 1 1 1 1 0 0\n`;
  const value: ProofCpuAdmissionPorts = {
    dir, pidNs: "pid:[1]", isPidAlive: () => true, clock: clockFromMillisFn(() => nowMs),
    readPressure: () => (sleeps >= freesAfter ? FREED : FULL),
    readCpuTimes: (now) => { statReads++; return readHostCpuTimes(now, () => stat()); },
    sleep: async (ms) => {
      const now = mix(sleeps++);
      nowMs += ms;
      for (const kind of ["user", "nice", "system", "idle"] as const) at[kind] += Math.round(now[kind] * ms / 10);
    },
    // The row that ends a wait; W1-T18129's row at its start has its own suite.
    log: (step, fields) => { if (step === PROOF_CPU_ADMISSION_WAIT_STEP) rows.push(fields); },
  };
  return { value, rows, sleeps: () => sleeps, statReads: () => statReads, leases: () => readdirSync(dir).length,
    cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("W1-T18014 criterion 1: a waiting proof starts on the cores low-priority work gives up", async () => {
  const two = host(2, () => MEASURED, 30);
  const three = host(3, () => MEASURED, 30);
  try {
    (await acquireProofCpuAdmission(two.value)).release();
    assert.equal(two.sleeps(), 1, "3.11 cores given up hold a third proof after one poll");
    (await acquireProofCpuAdmission(three.value)).release();
    assert.equal(three.sleeps(), 30, "a fourth waits: only the freed host admits it");
  } finally {
    two.cleanup();
    three.cleanup();
  }
});

test("W1-T18014 criterion 1: the cores given up are measured over the last ten seconds", async () => {
  const fixture = host(2, (second) => (second < 20 ? FILLED : MEASURED), 60);
  try {
    (await acquireProofCpuAdmission(fixture.value)).release();
    assert.equal(fixture.sleeps(), 30, "0.6 then 3.11 cores: the window holds 3 whole cores once the old mix has left it");
  } finally {
    fixture.cleanup();
  }
});

test("W1-T18014 criterion 2: the wait row names the cores given up", async () => {
  const fixture = host(1, () => MEASURED);
  try {
    (await acquireProofCpuAdmission(fixture.value)).release();
    assert.deepEqual(fixture.rows, [{ cpu_stall_percent: 91, cores: 8, width: 3, in_flight: 1, wait_ms: 1_000, place_free_ms: 0, given_up_cores: 3.11 }]);
  } finally {
    fixture.cleanup();
  }
});

test("W1-T18014 criterion 3: normal-priority work that fills the host keeps one proof at a time", async () => {
  const fixture = host(1, () => FILLED, 25);
  const alone = host(0, () => FILLED);
  try {
    (await acquireProofCpuAdmission(fixture.value)).release();
    assert.equal(fixture.sleeps(), 25, "the second proof waits until the stall reading itself frees a core");
    (await acquireProofCpuAdmission(alone.value)).release();
    assert.deepEqual([alone.sleeps(), alone.statReads()], [0, 0], "the first proof starts at once and reads no CPU times");
  } finally {
    fixture.cleanup();
    alone.cleanup();
  }
});

test("W1-T18014 criterion 4: unread or unmoved CPU times leave the stall reading to decide", async () => {
  const missing = () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); };
  assert.equal(readHostCpuTimes(0, missing), undefined);
  assert.equal(readHostCpuTimes(0, () => "cpu  1 2 3\n"), undefined, "a line without all eight kinds is no reading");
  const still = readHostCpuTimes(0, () => "cpu  5 5 5 5 5 5 5 5 0 0\n");
  assert.deepEqual(still, { atMs: 0, yielding: 15, total: 40 });
  for (const readCpuTimes of [() => undefined, () => still]) {
    const fixture = host(1, () => MEASURED, 12);
    try {
      (await acquireProofCpuAdmission({ ...fixture.value, readCpuTimes })).release();
      assert.equal(fixture.sleeps(), 12);
      assert.equal("given_up_cores" in fixture.rows[0]!, false);
    } finally {
      fixture.cleanup();
    }
  }
});

test("W1-T18014 criterion 4: the live reader never throws, whatever this machine has", () => {
  const now = readHostCpuTimes(7);
  assert.ok(now === undefined || (now.atMs === 7 && now.total >= now.yielding && now.total > 0));
});
