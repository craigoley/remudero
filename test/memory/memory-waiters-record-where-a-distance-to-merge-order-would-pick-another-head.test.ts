// W1-T15397 — the memory admission queue records, in shadow, where a distance-to-merge order would put a different start
// at its head. The real order is unchanged: the shadow only writes memory_budget.distance_rank_shadow.
import assert from "node:assert/strict";
import { test } from "node:test";

import { awaitMemoryAdmission, resetMemoryAdmissionStateForTests, type AdmissionPorts } from "#src/lib/host-memory-admission.js";
import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import {
  HOST_MEMORY_PRIORITY_PROPOSAL, MERGE_DISTANCE_PRIORITY_PROPOSAL, MERGE_DISTANCE_SHADOW_STEP, type HostMemoryPriorityPolicy,
} from "#src/lib/host-memory-priority.js";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixedClock } from "#src/lib/clock.js";
import {
  defaultReadTail, LEDGER_TAIL_BYTES, recordShadowMemoryVerdict, resetShadowMemoryStateForTests, type HostMemoryBudgetPolicy,
  type ShadowMemoryPorts,
} from "#src/lib/host-memory-shadow.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { LedgerLine } from "#src/lib/ledger.js";

const NOW = Date.parse("2026-11-30T14:00:00.000Z");
const MIB = 1024 * 1024;
const POLICY: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10,
  psiFullAvg10Max: 2, serveColdStartReserveMib: 7680, uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024,
  daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};

interface World { rows: LedgerLine[]; now: { ms: number }; availableMib: number; entries: Array<Partial<ReadingEntry>>; sleeps: number;
  onSleep: () => void }

function reading(entries: Array<Partial<ReadingEntry>>): HostMemoryReading {
  const full = entries.map((e, i): ReadingEntry => ({
    id: `r${i}`, owner: "state2@c1", workerClass: "implement", estimateMib: 1024, estimateSource: { kind: "measured", samples: 30 },
    status: "owned", ageMs: 1000, sinceVerifiedMs: 1000, walkComplete: true, path: `/ledger/r${i}.json`, ...e,
  }));
  return { state: "present", scope: "host", dir: "/ledger", entries: full,
    counts: { live: full.length, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 },
    reservedMib: full.reduce((sum, e) => sum + e.estimateMib, 0) };
}

function ports(w: World, livePolicy: HostMemoryPriorityPolicy | null = HOST_MEMORY_PRIORITY_PROPOSAL): Partial<AdmissionPorts> {
  return {
    clock: { now: () => w.now.ms, date: () => new Date(w.now.ms), iso: () => new Date(w.now.ms).toISOString() },
    readFile: (path) => {
      const table: Record<string, string> = {
        "/proc/meminfo": `MemAvailable: ${w.availableMib * 1024} kB\n`,
        "/proc/vmstat": "pswpin 100\n",
        "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
        "/sys/fs/cgroup/memory.current": `${2000 * MIB}\n`,
        "/sys/fs/cgroup/memory.max": `${12_000 * MIB}\n`,
        "/sys/fs/cgroup/memory.swap.current": "0\n",
        "/sys/fs/cgroup/memory.stat": "anon 1\nfile 1\n",
        "/sys/fs/cgroup/memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n",
        "/proc/777/status": "VmHWM:\t 1048576 kB\nVmRSS:\t 1048576 kB\n",
      };
      const text = table[path];
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return text;
    },
    readTail: () => `${JSON.stringify({ ts: new Date(NOW - 3_600_000).toISOString(), step: "x" })}\n`,
    readLedger: () => reading(w.entries),
    policy: () => POLICY,
    // W1-T15398 made the distance order the default; this suite tests the shadow against the order it replaced.
    ...(livePolicy === null ? {} : { priorityPolicy: () => livePolicy }),
    write: (_path, row) => void w.rows.push(row as LedgerLine),
    stderr: () => undefined,
    instance: () => "state2",
    daemonPid: () => 777,
    listStateDir: () => [],
    estimate: () => 900,
    readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }),
    enforceHere: () => true,
    withLock: (action) => action(),
    openReservation: (input) => {
      const id = `grant-${w.entries.length}`;
      w.entries.push({ id, workerClass: input.workerClass, estimateMib: 900 });
      return { id, published: true, workerClass: input.workerClass, estimateMib: 900, estimateSource: { kind: "measured", samples: 30 },
        bindRoot: () => undefined, releaseOccupancy: () => undefined };
    },
    random: () => 0.5,
    sleep: async (ms) => {
      w.sleeps += 1;
      w.now.ms += ms;
      w.onSleep();
      await Promise.resolve();
    },
  };
}

const base = { root: "/home/node/Remudero", runId: "W1-T1-1", taskId: "W1-T1" };

/** Two starts held on memory; room for one opens after two back-offs, then the snapshot fills again until the next. */
async function race(first: { workerClass: "advisory" | "fix" | "review" | "implement"; lane?: string },
  second: { workerClass: "advisory" | "fix" | "review" | "implement"; lane?: string }, gapMs: number,
  livePolicy: HostMemoryPriorityPolicy | null = HOST_MEMORY_PRIORITY_PROPOSAL) {
  resetShadowMemoryStateForTests();
  resetMemoryAdmissionStateForTests();
  const w: World = { rows: [], now: { ms: NOW }, availableMib: 2500, entries: [{ id: "busy" }], sleeps: 0, onSleep: () => undefined };
  let freeAfter = 2;
  w.onSleep = () => { if (w.sleeps >= freeAfter) w.availableMib = 9000; };
  const order: string[] = [];
  const admit = (req: typeof first) => awaitMemoryAdmission({ ...base, ...req }, ports(w, livePolicy)).then((outcome) => {
    order.push(req.workerClass);
    w.availableMib = 2500;
    freeAfter = w.sleeps + 2;
    return outcome;
  });
  const a = admit(first);
  w.now.ms += gapMs;
  const b = admit(second);
  await Promise.all([a, b]);
  return { order, rows: w.rows.filter((row) => row.step === MERGE_DISTANCE_SHADOW_STEP) };
}

test("W1-T15397 criterion 1: a fix queued behind an older advisory start is recorded as the distance-to-merge head", async () => {
  // Live weights tie advisory and fix at 2, so the advisory start that waited 5 minutes longer heads the queue.
  const { order, rows } = await race({ workerClass: "advisory", lane: "retro" }, { workerClass: "fix", lane: "sweep-fix" }, 5 * 60_000);
  assert.deepEqual(order, ["advisory", "fix"], "the real order is the live policy's");
  assert.equal(rows.length, 1, "one row per disagreement, not one per back-off");
  const row = rows[0] as Record<string, unknown>;
  assert.equal(row.worker_class, "advisory");
  assert.equal(row.lane, "retro");
  assert.equal(row.queue_size, 2);
  assert.deepEqual((row.actual_head as Record<string, unknown>).worker_class, "advisory");
  assert.deepEqual((row.would_head as Record<string, unknown>).worker_class, "fix");
  assert.equal((row.would_head as Record<string, unknown>).lane, "sweep-fix");
  assert.equal(row.would_position_of_actual_head, 2);
  assert.deepEqual(row.would_order, ["fix", "advisory"]);
});

test("W1-T15397 criterion 2: where both orders agree no shadow row is written and the order is unchanged", async () => {
  const { order, rows } = await race({ workerClass: "implement" }, { workerClass: "review" }, 1_000);
  assert.deepEqual(order, ["review", "implement"]);
  assert.equal(rows.length, 0);
  // Aging is kept: under the distance weights a fix that waited an hour (3 x 4) still outranks a fresh review (4 x 1).
  const { order: aged, rows: agedRows } = await race({ workerClass: "fix" }, { workerClass: "review" }, 60 * 60_000);
  assert.deepEqual(aged, ["fix", "review"]);
  assert.equal(agedRows.length, 0);
  assert.ok(MERGE_DISTANCE_PRIORITY_PROPOSAL.classWeight.review > MERGE_DISTANCE_PRIORITY_PROPOSAL.classWeight.fix);
  assert.ok(MERGE_DISTANCE_PRIORITY_PROPOSAL.classWeight.fix > MERGE_DISTANCE_PRIORITY_PROPOSAL.classWeight.implement);
  assert.ok(MERGE_DISTANCE_PRIORITY_PROPOSAL.classWeight.implement > MERGE_DISTANCE_PRIORITY_PROPOSAL.classWeight.advisory);
});

test("W1-T15398 criterion 2: under the default policy the fix is admitted first and no shadow row is written", async () => {
  // null pins nothing, so the default ports' policy ranks: now the distance order, so both orders agree.
  const { order, rows } = await race({ workerClass: "advisory", lane: "retro" }, { workerClass: "fix", lane: "sweep-fix" }, 5 * 60_000,
    null);
  assert.deepEqual(order, ["fix", "advisory"], "the fix that unblocks a red head is admitted before the older advisory start");
  assert.equal(rows.length, 0, "both orders agree, so the shadow writes nothing");
});

test("W1-T15397 criterion 2: an appended shadow row never evicts an in-window daemon sample, so the memory verdict is unchanged", (t) => {
  // Review of deb53e16d: the daemon series read a fixed 4 MiB ledger tail, so one more appended row (this task's shadow row
  // among them) could push the sixth daemon.alive sample of the hour out and turn a fit into an unrealized-reservations hold.
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15397-tail-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const ledger = join(root, "state", "ledger.ndjson");
  // Eight samples five minutes apart, each after a 1 MiB row no reader keeps: a 4 MiB tail holds only the newest four.
  const pad = (n: number) => JSON.stringify({ ts: new Date(NOW - 50 * 60_000 + n).toISOString(), step: "t15397.padding", pad: "x".repeat(MIB) });
  writeFileSync(ledger, `${JSON.stringify({ ts: new Date(NOW - 3 * 60 * 60_000).toISOString(), step: "t15397.start" })}\n`);
  for (let i = 0; i < 8; i++) {
    appendFileSync(ledger, `${pad(i)}\n${JSON.stringify({ ts: new Date(NOW - (40 - i * 5) * 60_000).toISOString(), step: "daemon.alive",
      rss_bytes: (1800 + i * 10) * MIB, vm_swap_bytes: 0, actor_pid: 123 })}\n`);
  }
  const inTail = defaultReadTail(ledger, LEDGER_TAIL_BYTES).split("\n").filter((line) => line.includes("\"daemon.alive\"")).length;
  assert.ok(inTail < POLICY.daemonGrowthMinSamples, `positive control: a fixed 4 MiB tail holds ${inTail} of the hour's 8 samples`);
  const files: Record<string, string> = {
    "/proc/meminfo": `MemTotal: 16371712 kB\nMemAvailable: ${4300 * 1024} kB\n`, "/proc/vmstat": "pswpin 100\n",
    "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
    "/proc/123/status": `Name:\tnode\nVmHWM:\t ${4058 * 1024} kB\nVmRSS:\t ${1800 * 1024} kB\nVmSwap:\t 0 kB\n`,
    "/ledger/r0.json": JSON.stringify({ roots: [], tree: [] }),
  };
  const verdict = (): Record<string, unknown> => {
    resetShadowMemoryStateForTests();
    const rows: LedgerLine[] = [];
    const ports: Partial<ShadowMemoryPorts> = {
      clock: fixedClock(NOW),
      readFile: (path) => {
        const text = files[path];
        if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return text;
      },
      readTail: defaultReadTail, readLedger: () => reading([{ workerClass: "fix", estimateMib: 600 }]), policy: () => POLICY,
      write: (_path, row) => void rows.push(row), stderr: () => undefined, instance: () => "state2", daemonPid: () => 123,
      listStateDir: () => [], estimate: () => 600, typical: () => 256,
      readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }),
    };
    recordShadowMemoryVerdict({ workerClass: "fix", reservationId: "r0", root }, ports);
    const row = rows.find((r) => r.step === "memory_budget.shadow")!;
    const growth = (row.daemon_growth as Array<Record<string, unknown>>)[0]!;
    return { samples: growth.samples, basis: growth.basis, growthMib: growth.growthMib, reasons: row.reasons, admit: row.would_admit };
  };
  const before = verdict();
  assert.equal(before.samples, 8, "THE CLAIM: the series reads every sample of the hour, not only the 4 MiB tail's");
  assert.equal(before.basis, "daemon.alive rows");
  // The shadow row (and any other append) lands: the hour's samples, and so the verdict, are unchanged.
  appendFileSync(ledger, `${JSON.stringify({ ts: new Date(NOW).toISOString(), step: MERGE_DISTANCE_SHADOW_STEP, pad: "y".repeat(MIB) })}\n`);
  assert.deepEqual(verdict(), before, "THE CLAIM: an appended row changes no input the admission decides on");
});

test("W1-T15397 criterion 2: the shadow row is written after the head's decision, so its append cannot change that decision", async () => {
  // Review of f5c7c29b5: the append can rotate a ledger near its bound and drop evidence (a serve or daemon row) the head's
  // own evaluation was about to read. Here the shadow write models that rotation: the NEXT memory read after it sees no room.
  const run = async (rotateOnShadow: boolean) => {
    resetShadowMemoryStateForTests();
    resetMemoryAdmissionStateForTests();
    const w: World = { rows: [], now: { ms: NOW }, availableMib: 2500, entries: [{ id: "busy" }], sleeps: 0, onSleep: () => undefined };
    let rotated = false;
    // Room opens once the second start is queued behind the first, so the head's first evaluation with room is the one the
    // disagreement row lands beside.
    w.onSleep = () => { w.availableMib = 9000; };
    const p = ports(w);
    const readFile = p.readFile!;
    p.readFile = (path) => {
      if (path === "/proc/meminfo" && rotated) { rotated = false; return "MemAvailable: 102400 kB\n"; }
      return readFile(path);
    };
    p.write = (_path, row) => {
      w.rows.push(row as LedgerLine);
      if (rotateOnShadow && (row as LedgerLine).step === MERGE_DISTANCE_SHADOW_STEP) rotated = true;
    };
    const first = awaitMemoryAdmission({ ...base, workerClass: "advisory", lane: "retro" }, p);
    w.now.ms += 5 * 60_000;
    const second = awaitMemoryAdmission({ ...base, workerClass: "fix", lane: "sweep-fix" }, p);
    const [a] = await Promise.all([first, second]);
    return { attempts: (a as { attempts: number }).attempts, kind: a.kind,
      shadowRows: w.rows.filter((row) => row.step === MERGE_DISTANCE_SHADOW_STEP).length };
  };
  const control = await run(false);
  assert.equal(control.shadowRows, 1, "positive control: the head saw the disagreement and wrote its row");
  assert.deepEqual(await run(true), control, "THE CLAIM: the head's admission is the same whether or not its row's append rotates evidence away");
});
