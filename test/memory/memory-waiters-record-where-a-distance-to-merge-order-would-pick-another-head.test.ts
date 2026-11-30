// W1-T15397 — the memory admission queue records, in shadow, where a distance-to-merge order would put a different start
// at its head. The real order is unchanged: the shadow only writes memory_budget.distance_rank_shadow.
import assert from "node:assert/strict";
import { test } from "node:test";

import { awaitMemoryAdmission, resetMemoryAdmissionStateForTests, type AdmissionPorts } from "#src/lib/host-memory-admission.js";
import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { MERGE_DISTANCE_PRIORITY_PROPOSAL, MERGE_DISTANCE_SHADOW_STEP } from "#src/lib/host-memory-priority.js";
import { resetShadowMemoryStateForTests, type HostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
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

function ports(w: World): Partial<AdmissionPorts> {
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
  second: { workerClass: "advisory" | "fix" | "review" | "implement"; lane?: string }, gapMs: number) {
  resetShadowMemoryStateForTests();
  resetMemoryAdmissionStateForTests();
  const w: World = { rows: [], now: { ms: NOW }, availableMib: 2500, entries: [{ id: "busy" }], sleeps: 0, onSleep: () => undefined };
  let freeAfter = 2;
  w.onSleep = () => { if (w.sleeps >= freeAfter) w.availableMib = 9000; };
  const order: string[] = [];
  const admit = (req: typeof first) => awaitMemoryAdmission({ ...base, ...req }, ports(w)).then((outcome) => {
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
