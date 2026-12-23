/**
 * W1-T18129 — THE WAIT FOR CPU IS A LINE. OBSERVED 2026-12-23: seven reviews in five containers sat in their proofs for 25 to
 * 57 minutes with no ledger row. Any waiter could take a place that opened, so one could wait for ever, and a proof that
 * waited for CPU kept the fleet's shared test slot from every other product review meanwhile.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clockFromMillisFn } from "#src/lib/clock.js";
import {
  acquireProofCpuAdmission, acquireTestSlotAsync, PROOF_CPU_ADMISSION_WAIT_STEP, PROOF_CPU_WAITING_STEP, proofCpuLine, testSlotAcquisition,
  type HostPressure, type ProofCpuAdmissionPorts, type TestSlotLease, type TestSlotOptions,
} from "#src/lib/test-slot.js";

const MIN = 60_000;
/** One core is unstalled, so the whole host has one place for a proof. */
const full: HostPressure = { cores: 8, cpuStallPercent: 90, load1: 60 };

/** One host with one lease directory and a manual clock; `container` is a pid namespace that the others cannot see into. */
function host(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-proof-cpu-line-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "proof-cpu"), queue = `${dir}.queue`;
  let nowMs = Date.now(); // lease mtimes are real, so the manual clock starts at real time
  const clock = clockFromMillisFn(() => nowMs);
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const ports = (container: string, extra: ProofCpuAdmissionPorts = {}): ProofCpuAdmissionPorts => ({ dir, clock, pidNs: `pid:[${container}]`,
    isPidAlive: () => true, readPressure: () => full, log: (step, fields) => rows.push({ step, fields }), ...extra });
  return { root, dir, clock, rows, ports,
    line: (container: string, extra?: ProofCpuAdmissionPorts) => proofCpuLine(ports(container, extra)),
    /** Time passes; every live lease is beaten, as its holder's interval does. */
    pass(ms: number) {
      nowMs += ms;
      for (const name of existsSync(dir) ? readdirSync(dir) : []) utimesSync(join(dir, name), nowMs / 1000, nowMs / 1000);
    },
    leases: () => existsSync(dir) ? readdirSync(dir).length : 0,
    waiting: () => existsSync(queue) ? readdirSync(queue).length : 0 };
}

test("W1-T18129 criterion 1: proofs in different containers get CPU in the order they asked", async (t) => {
  const h = host(t);
  let running = h.line("1").tryTake()!;
  const first = h.line("2"), second = h.line("3");
  assert.equal(first.tryTake(), undefined);
  h.pass(100);
  assert.equal(second.tryTake(), undefined);
  h.pass(1_000);
  running.release();
  // The place is free, and whoever looks first used to take it: the later waiter and a proof that only now arrives both look.
  assert.equal(second.tryTake(), undefined, "the later waiter leaves the place to the one ahead");
  assert.equal(h.line("4").tryTake(), undefined, "so does a new proof");
  running = first.tryTake()!;
  assert.ok(running, "the first in line starts");
  assert.equal(h.leases(), 1);
  assert.equal(second.tryTake(), undefined);
  running.release();
  assert.ok(second.tryTake(), "then the second");
});

test("W1-T18129 criterion 1: a steady stream of new proofs never keeps a waiting proof out", async (t) => {
  const h = host(t);
  let running = h.line("1").tryTake()!, streamed = 0;
  const later: Array<ReturnType<typeof proofCpuLine>> = [];
  const admission = await acquireProofCpuAdmission(h.ports("2", { sleep: async (ms) => {
    h.pass(ms);
    // Before this change this loop had no end: a new proof took each place the moment it opened.
    assert.ok(++streamed < 100, "the waiting proof must get its turn");
    if (streamed % 20 === 0) running.release();
    later.push(h.line("3"));
    for (const line of later) { const place = line.tryTake(); if (place) running = place; }
  } }));
  assert.equal(streamed, 20, "it starts at the first place that opens");
  admission.release();
});

test("W1-T18129 criterion 2: an older review's next proof goes ahead of a newer review's", (t) => {
  const h = host(t);
  const admittedAt = h.clock.now() - 10 * MIN, running = h.line("1").tryTake()!;
  const newer = h.line("2", { turnAtMs: h.clock.now() - MIN });
  assert.equal(newer.tryTake(), undefined);
  h.pass(5_000);
  const older = h.line("3", { turnAtMs: admittedAt });
  assert.equal(older.tryTake(), undefined);
  h.pass(1_000);
  running.release();
  assert.equal(newer.tryTake(), undefined);
  const place = older.tryTake();
  assert.ok(place, "the turn counts from the review's admission, not from this proof's arrival");
  place.release();
  // A proof that finds the place open and only newer reviews in line starts at once.
  assert.ok(h.line("4", { turnAtMs: admittedAt }).tryTake());
});

test("W1-T18129 criterion 3: a wait writes a row when it starts and every five minutes while it lasts", async (t) => {
  const h = host(t);
  const running = h.line("1").tryTake()!, ahead = h.line("2");
  assert.equal(ahead.tryTake(), undefined);
  h.rows.length = 0;
  let minutes = 0;
  const admission = await acquireProofCpuAdmission(h.ports("3", { sleep: async () => {
    h.pass(MIN);
    if (++minutes === 11) { running.release(); ahead.leave(); } else ahead.tryTake();
  } }));
  admission.release();
  const own = h.rows.filter(row => row.fields.position !== 1);
  assert.deepEqual(own.map(row => [row.step, Number(row.fields.wait_ms) / MIN, row.fields.position, row.fields.in_flight, row.fields.width]), [
    [PROOF_CPU_WAITING_STEP, 0, 2, 1, 1], [PROOF_CPU_WAITING_STEP, 5, 2, 1, 1], [PROOF_CPU_WAITING_STEP, 10, 2, 1, 1],
    [PROOF_CPU_ADMISSION_WAIT_STEP, 11, undefined, 0, 1]]);
  assert.equal((own[0]!.fields.ahead as Array<{ pid: number }>)[0]!.pid, process.pid, "the row names who is ahead");
});

test("W1-T18129 criterion 4: a stopped review leaves the CPU line and the slot line", async (t) => {
  const h = host(t);
  const running = h.line("1").tryTake()!, stop = new AbortController();
  await assert.rejects(acquireProofCpuAdmission(h.ports("2", { signal: stop.signal, sleep: async () => {
    assert.equal(h.waiting(), 1);
    stop.abort(new Error("review stopped"));
  } })), /review stopped/);
  assert.deepEqual([h.waiting(), h.leases()], [0, 1], "no ticket and no lease stay behind");
  running.release();

  const slots = join(h.root, "slots"), held = await acquireTestSlotAsync("holder", { dir: slots, slots: 1, log: () => {} });
  const stopSlot = new AbortController();
  const waiting = acquireTestSlotAsync("review-vitest-proof", { dir: slots, slots: 1, queue: true, pollMs: 5, log: () => {}, say: () => {}, signal: stopSlot.signal });
  stopSlot.abort(new Error("review stopped"));
  await assert.rejects(waiting, /review stopped/);
  assert.deepEqual(existsSync(`${slots}.queue`) ? readdirSync(`${slots}.queue`) : [], []);
  held.release();
});

test("W1-T18129 criterion 5: a waiter that ended never blocks the line, whatever container it was in", (t) => {
  const h = host(t);
  const running = h.line("1").tryTake()!;
  const gone = h.line("2"); // its container is gone: nobody can look its pid up, and it never beats again
  assert.equal(gone.tryTake(), undefined);
  h.pass(1_000);
  const next = h.line("3");
  assert.equal(next.tryTake(), undefined);
  running.release();
  assert.equal(next.tryTake(), undefined, "a waiter that has just beaten keeps its turn");
  for (let i = 0; i < 2; i++) { h.pass(5_000); assert.equal(next.tryTake(), undefined); }
  h.pass(5_000);
  const place = next.tryTake();
  assert.ok(place, "three missed beats, 15 s, and the line goes on");
  place.release();

  // In the waiter's own container its pid answers at once; a live process whose loop stands still is passed over by its beat.
  const holder = h.line("1").tryTake()!, crashed = h.line("3", { pid: 999_999 }), stuck = h.line("3");
  crashed.tryTake();
  holder.release();
  const crashSeen = h.line("3", { isPidAlive: (pid) => pid !== 999_999 }).tryTake();
  assert.ok(crashSeen, "a dead pid of this container is passed over at once");
  stuck.tryTake();
  crashSeen.release();
  h.pass(16_000);
  assert.ok(h.line("3").tryTake());
});

test("W1-T18129 criterion 5: a holder that ended gives its place to the first in line", (t) => {
  const h = host(t);
  h.line("1").tryTake(); // never released: its container is gone
  const first = h.line("2"), second = h.line("3");
  const poll = () => [first, second].map((line) => { const place = line.tryTake(); h.pass(0); return place !== undefined; });
  assert.deepEqual(poll(), [false, false]);
  const lease = join(h.dir, readdirSync(h.dir)[0]!), silent = h.clock.now() / 1000;
  h.pass(4 * MIN);
  utimesSync(lease, silent, silent);
  second.tryTake(); // both beat again after the pause
  assert.deepEqual(poll(), [true, false]);
});

test("W1-T18129 criterion 6: a waiter that was only slow is back at its own place", (t) => {
  const h = host(t);
  const running = h.line("1").tryTake()!, slow = h.line("2"), next = h.line("3");
  assert.equal(slow.tryTake(), undefined);
  h.pass(100);
  assert.equal(next.tryTake(), undefined);
  h.pass(20_000);
  assert.equal(next.tryTake(), undefined); // reads the silent ticket away
  assert.equal(h.waiting(), 1);
  assert.equal(slow.tryTake(), undefined);
  running.release();
  assert.equal(next.tryTake(), undefined);
  assert.ok(slow.tryTake(), "it kept its turn");
});

/** One slot shared by the host, and the poll a waiter would do at each step of `wait`. */
function slotHost(t: TestContext) {
  const h = host(t), dir = join(h.root, "slots");
  const take = (label: string, extra: TestSlotOptions = {}) => {
    const run = testSlotAcquisition(label, { dir, slots: 1, clock: h.clock, queue: true, log: () => {}, say: () => {}, ...extra });
    return { poll: (): TestSlotLease | undefined => { const step = run.next(); return step.done ? step.value : undefined; } };
  };
  return { ...h, slotTaken: () => existsSync(join(dir, "slot-1.json")), take };
}

test("W1-T18129 criterion 7: a proof that waits for CPU holds no test slot, and takes both together", (t) => {
  const h = slotHost(t);
  const running = h.line("1").tryTake()!, proof = h.take("review-vitest-proof", { proofCpu: h.line("2") });
  assert.equal(proof.poll(), undefined);
  assert.equal(h.slotTaken(), false, "the slot stays open while CPU is short");
  h.pass(1_000);
  running.release();
  const lease = proof.poll();
  assert.equal(lease?.outcome, "acquired");
  assert.deepEqual([h.slotTaken(), h.leases(), h.waiting()], [true, 1, 0]);
  lease!.proofCpu!.release();
  lease!.release();
  assert.deepEqual([h.slotTaken(), h.leases()], [false, 0]);
});

test("W1-T18129 criterion 7: a proof that waits for a test slot keeps no CPU place or turn from others", (t) => {
  const h = slotHost(t);
  const busy = h.line("1").tryTake()!, proof = h.take("review-vitest-proof", { proofCpu: h.line("2") });
  assert.equal(proof.poll(), undefined);
  assert.equal(h.waiting(), 1, "it waits for CPU while the slot is open");
  const other = h.take("author-check", { queue: false }).poll();
  assert.equal(other?.outcome, "acquired");
  h.pass(1_000);
  assert.equal(proof.poll(), undefined);
  assert.equal(h.waiting(), 0, "the slot is held now, so it left the CPU line");
  busy.release();
  const place = h.line("3").tryTake();
  assert.ok(place, "a proof that needs no slot takes the free place");
  place.release();
  other!.release();
  h.pass(1_000);
  assert.equal(proof.poll()?.outcome, "acquired");
});

test("W1-T18129 criterion 7: while the oldest review waits an hour for a held slot, other proofs run, and it then gets both places first", (t) => {
  const h = slotHost(t);
  const admittedAt = h.clock.now(), held = h.take("retro-check", { queue: false }).poll()!;
  const oldest = h.take("review-vitest-proof", { proofCpu: h.line("2", { turnAtMs: admittedAt }) });
  let coreProofs = 0;
  for (let minute = 0; minute < 40; minute++) {
    h.pass(MIN);
    assert.equal(oldest.poll(), undefined);
    const core = h.line("3", { turnAtMs: h.clock.now() }).tryTake(); // needs only the CPU place
    assert.ok(core, "the review waiting for the slot keeps the CPU place from nobody");
    coreProofs++;
    core.release();
  }
  assert.equal(coreProofs, 40);

  // The slot frees while a core proof runs and two more wait: the oldest review gets the next CPU place, and the slot with it.
  const running = h.line("3").tryTake()!, waiting = [h.line("3"), h.line("4")];
  h.pass(0); // beats the new lease at the manual clock
  for (const line of waiting) assert.equal(line.tryTake(), undefined);
  held.release();
  assert.equal(oldest.poll(), undefined);
  assert.equal(h.slotTaken(), false);
  h.pass(1_000);
  running.release();
  for (const line of waiting) assert.equal(line.tryTake(), undefined);
  const lease = oldest.poll();
  assert.equal(lease?.outcome, "acquired");
  assert.ok(lease!.proofCpu);
  assert.equal(h.leases(), 1);
});

test("W1-T18129 criterion 8: time spent in the CPU line never uses up the wait for a test slot", (t) => {
  const h = slotHost(t);
  const running = h.line("1").tryTake()!, proof = h.take("review-vitest-proof", { proofCpu: h.line("2"), waitBoundMs: 10 * MIN });
  for (let i = 0; i < 90; i++) { assert.equal(proof.poll(), undefined); h.pass(MIN); }
  running.release();
  assert.equal(proof.poll()?.outcome, "acquired", "it kept its turn for 90 minutes");

  // A held slot still ends the wait at the bound, as before.
  const second = h.take("review-vitest-proof", { proofCpu: h.line("2"), waitBoundMs: 10 * MIN });
  assert.equal(second.poll(), undefined);
  h.pass(10 * MIN);
  assert.equal(second.poll()?.outcome, "wait_bound_exceeded");
});

test("W1-T18129 criterion 9: a line that cannot be read orders nobody and stops nobody", async (t) => {
  const h = host(t);
  const running = h.line("1").tryTake()!;
  writeFileSync(`${h.dir}.queue`, "not a directory");
  const waiter = h.line("2");
  assert.equal(waiter.tryTake(), undefined);
  h.pass(1_000);
  assert.equal(waiter.tryTake(), undefined);
  running.release();
  assert.ok(waiter.tryTake());
  assert.match(String(h.rows[0]!.fields.line_error ?? ""), /ENOTDIR|EEXIST/);
});

/** The measured pool on a host whose CPU is full: its own count leaves one slot, whatever the load is made of. */
const busyPool: TestSlotOptions = { slots: undefined, load: () => ({ cores: 8, load1: 60, cpuStallPercent: 90 }) };

test("W1-T18487 criterion 1: the oldest review takes the open slot first, whichever proof came first", (t) => {
  const h = slotHost(t), now = h.clock.now();
  const core = h.line("1").tryTake()!;
  const young = h.take("review-vitest-proof", { ...busyPool, proofCpu: h.line("2", { turnAtMs: now - MIN }) });
  assert.equal(young.poll(), undefined);
  h.pass(1_000);
  const oldest = h.take("review-vitest-proof", { ...busyPool, proofCpu: h.line("3", { turnAtMs: now - 40 * MIN }) });
  assert.equal(oldest.poll(), undefined);
  // A core proof of a review older than the young one asks too: the young proof used to wait behind it with the slot open.
  const olderCore = h.line("4", { turnAtMs: now - 20 * MIN });
  assert.equal(olderCore.tryTake(), undefined);
  h.pass(1_000);
  core.release();
  assert.equal(young.poll(), undefined);
  assert.equal(olderCore.tryTake(), undefined);
  const lease = oldest.poll();
  assert.equal(lease?.outcome, "acquired");
  lease!.proofCpu!.release();
  lease!.release();
  olderCore.tryTake()!.release();
  assert.equal(young.poll()?.outcome, "acquired");
});

test("W1-T18487 criterion 2: a held slot stops no proof that the CPU line has a place for", (t) => {
  const h = slotHost(t);
  const held = h.take("retro-check", { ...busyPool, queue: false }).poll()!;
  const other = h.take("author-check", { ...busyPool, queue: false });
  assert.equal(other.poll(), undefined, "the pool's own count still holds other work back");
  const proof = h.take("review-vitest-proof", { ...busyPool, proofCpu: h.line("2") }).poll();
  assert.equal(proof?.outcome, "acquired");
  // One place for CPU, so the next proof waits for that and for nothing else.
  const next = h.take("review-vitest-proof", { ...busyPool, proofCpu: h.line("3") });
  assert.equal(next.poll(), undefined);
  proof!.proofCpu!.release();
  assert.equal(next.poll()?.outcome, "acquired");
  held.release();
});

test("W1-T18487 criterion 2: where CPU pressure cannot be read, the pool's own count still holds a proof back", (t) => {
  const h = slotHost(t), load = () => ({ cores: 8, load1: 60 });
  h.take("retro-check", { ...busyPool, load, queue: false }).poll();
  const proof = h.take("review-vitest-proof", { ...busyPool, load, proofCpu: h.line("2", { readPressure: () => ({ cores: 8, load1: 60 }) }) });
  assert.equal(proof.poll(), undefined);
});

test("W1-T18487 criterion 3: the memory guard still counts and still stops a proof", (t) => {
  const h = slotHost(t), GiB = 1024 ** 3;
  const room = { ...busyPool, memoryHeadroom: () => 5 * GiB };
  const first = h.take("review-vitest-proof", { ...room, memoryBytes: 3 * GiB, proofCpu: h.line("2") }).poll()!;
  assert.equal(first.outcome, "acquired");
  first.proofCpu!.release(); // CPU is free again, and only memory is short
  const second = h.take("review-vitest-proof", { ...room, memoryBytes: 3 * GiB, proofCpu: h.line("3") });
  assert.equal(second.poll(), undefined);
  assert.deepEqual([h.leases(), h.waiting()], [0, 0], "a proof that waits for memory takes no CPU place or turn");
  first.release();
  h.pass(5_000);
  assert.equal(second.poll()?.outcome, "acquired");
});

test("W1-T18487 criterion 4: other work gets its turn after 30 minutes under a steady stream of proofs", (t) => {
  const h = slotHost(t);
  const running: Array<TestSlotLease> = [];
  let proofs = 0;
  /** One minute of the stream: the last proof ends and a new one, always of an older review than the waiting work, asks. */
  const minute = (): void => {
    for (const lease of running.splice(0)) { lease.proofCpu!.release(); lease.release(); }
    h.pass(MIN);
    stream.push(h.take("review-vitest-proof", { ...busyPool, waitBoundMs: 600 * MIN, proofCpu: h.line("2", { turnAtMs: h.clock.now() - 300 * MIN }) }));
    for (const proof of [...stream]) {
      const lease = proof.poll();
      if (lease) { running.push(lease); proofs++; stream.splice(stream.indexOf(proof), 1); }
    }
  };
  const stream: Array<ReturnType<typeof h.take>> = [];
  minute();
  const retro = h.take("retro-check", { ...busyPool });
  let waited = 0, lease = retro.poll();
  while (lease === undefined && waited < 44) { minute(); waited++; lease = retro.poll(); }
  assert.equal(lease?.outcome, "acquired");
  assert.ok(waited >= 30 && waited <= 32, `it waited ${waited} minutes`);
  assert.ok(proofs >= waited - 3, `proofs ran all that time: ${proofs}`);
});

test("W1-T18487 criterion 5: a review that died leaves its place at once, seen from its own container", (t) => {
  const h = slotHost(t), busy = h.line("1").tryTake()!, now = h.clock.now(), isPidAlive = (pid: number) => pid !== 999_999;
  const seen = { ...busyPool, isPidAlive, pidNamespace: () => "pid:[2]" };
  const died = h.take("review-vitest-proof", { ...seen, pid: 999_999, proofCpu: h.line("2", { pid: 999_999, turnAtMs: now - 40 * MIN }) });
  assert.equal(died.poll(), undefined);
  busy.release();
  assert.equal(h.waiting(), 1);
  assert.equal(h.take("review-vitest-proof", { ...seen, proofCpu: h.line("2", { isPidAlive, turnAtMs: now }) }).poll()?.outcome, "acquired");
});

test("W1-T18487 criterion 6: a wait row says how long a CPU place stood free while the proof waited", (t) => {
  const h = host(t);
  const running = h.line("1").tryTake()!, ahead = h.line("2"), proof = h.line("3");
  assert.equal(ahead.tryTake(), undefined);
  h.pass(100);
  assert.equal(proof.tryTake(), undefined);
  h.pass(4_000);
  running.release();
  assert.equal(proof.tryTake(), undefined); // free, and left to the one ahead
  h.pass(3_000);
  ahead.leave();
  assert.ok(proof.tryTake());
  const row = h.rows.find(({ step }) => step === PROOF_CPU_ADMISSION_WAIT_STEP)!;
  assert.deepEqual([row.fields.wait_ms, row.fields.place_free_ms], [7_000, 3_000]);
});
