// W1-T17259 — a risk judgment is the last step before a reviewed, green head merges, but its start waited for memory in
// the advisory class, behind every fix, build and older inbox draft. Core #22668's waited 20 min 2026-12-17, then a restart
// ended it unstarted and main moved under the head. A start can now name the class it waits with; it reserves under its own.
import assert from "node:assert/strict";
import { test } from "node:test";

import { awaitMemoryAdmission, resetMemoryAdmissionStateForTests, type AdmissionPorts, type AdmissionRequest } from "#src/lib/host-memory-admission.js";
import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { rankDemand, type WaitingDemand } from "#src/lib/host-memory-priority.js";
import { defaultShadowMemoryPorts, resetShadowMemoryStateForTests, type HostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";

const NOW = Date.parse("2026-12-17T15:19:35.000Z");
const MIN = 60_000;
const MIB = 1024 * 1024;
const POLICY: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10,
  psiFullAvg10Max: 2, serveColdStartReserveMib: 7680, uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024,
  daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};

const waiting = (workerClass: WaitingDemand["workerClass"], minutes: number, rankAs?: WaitingDemand["workerClass"]): WaitingDemand =>
  ({ instance: "state2", workerClass, waitingSinceMs: NOW - minutes * MIN, ...(rankAs === undefined ? {} : { rankAs }) });

/** The daemon's queue when #22668's judgment joined it: a fix, and three advisory starts 12, 11 and 10 minutes old. */
const older = (): WaitingDemand[] => [waiting("fix", 0.1), waiting("advisory", 12), waiting("advisory", 11), waiting("advisory", 10)];

test("W1-T17259 criterion 1: a judgment that waits with the reviews heads the queue #22668's judgment joined last", () => {
  const policy = defaultShadowMemoryPorts().priorityPolicy();
  const asToday = waiting("advisory", 0);
  assert.equal(rankDemand([...older(), asToday], policy, NOW).at(-1), asToday, "positive control: by its own class it is last of five");
  const judge = waiting("advisory", 0, "review");
  assert.equal(rankDemand([...older(), judge], policy, NOW)[0], judge);
});

function admissionWorld() {
  const world = { now: NOW, availableMib: 2500, freeAfter: 2, sleeps: 0, rows: [] as LedgerLine[], reserved: [] as string[] };
  const entry = (id: string, workerClass: ReadingEntry["workerClass"], estimateMib: number): ReadingEntry => ({
    id, owner: "state2@c1", workerClass, estimateMib, estimateSource: { kind: "measured", samples: 30 }, status: "owned",
    ageMs: 1000, sinceVerifiedMs: 1000, walkComplete: true, path: `/ledger/${id}.json` });
  const entries = [entry("busy", "implement", 1024)];
  const reading = (): HostMemoryReading => ({ state: "present", scope: "host", dir: "/ledger", entries: [...entries],
    counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 },
    reservedMib: entries.reduce((sum, e) => sum + e.estimateMib, 0) });
  const ports: Partial<AdmissionPorts> = {
    clock: { now: () => world.now, date: () => new Date(world.now), iso: () => new Date(world.now).toISOString() },
    readFile: (path) => {
      const table: Record<string, string> = {
        "/proc/meminfo": `MemAvailable: ${world.availableMib * 1024} kB\n`, "/proc/vmstat": "pswpin 100\n",
        "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
        "/sys/fs/cgroup/memory.current": `${2000 * MIB}\n`, "/sys/fs/cgroup/memory.max": `${12_000 * MIB}\n`,
        "/sys/fs/cgroup/memory.swap.current": "0\n", "/sys/fs/cgroup/memory.stat": "anon 1\nfile 1\n",
        "/sys/fs/cgroup/memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n",
        "/proc/777/status": "VmHWM:\t 1048576 kB\nVmRSS:\t 1048576 kB\n",
      };
      const text = table[path];
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return text;
    },
    readTail: () => `${JSON.stringify({ ts: new Date(NOW - 3_600_000).toISOString(), step: "x" })}\n`,
    readLedger: reading, policy: () => POLICY, write: (_path, row) => void world.rows.push(row as LedgerLine), stderr: () => undefined,
    instance: () => "state2", daemonPid: () => 777, listStateDir: () => [], estimate: () => 900, enforceHere: () => true,
    readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }), withLock: (action) => action(), random: () => 0.5,
    openReservation: (input) => {
      world.reserved.push(input.workerClass);
      const id = `grant-${world.reserved.length}`;
      entries.push(entry(id, input.workerClass, 900));
      return { id, published: true, workerClass: input.workerClass, estimateMib: 900,
        estimateSource: { kind: "measured", samples: 30 }, bindRoot: () => undefined, releaseOccupancy: () => undefined };
    },
    sleep: async (ms) => {
      world.sleeps += 1;
      world.now += ms;
      if (world.sleeps >= world.freeAfter) world.availableMib = 9000;
      await Promise.resolve();
    },
  };
  return { world, ports };
}

/** An older inbox draft and a newer judgment, both held on memory, with room for one start at a time. */
async function admitted(judgeRank: AdmissionRequest["rankAs"]) {
  resetShadowMemoryStateForTests();
  resetMemoryAdmissionStateForTests();
  const { world, ports } = admissionWorld();
  const order: string[] = [];
  const admit = (runId: string, rankAs: AdmissionRequest["rankAs"]) => awaitMemoryAdmission({ workerClass: "advisory", root: "/home/node/Remudero",
    runId, taskId: "W1-T1", ...(rankAs === undefined ? {} : { rankAs }) }, ports).then((outcome) => {
    assert.equal(outcome.kind, "admitted", JSON.stringify(outcome));
    order.push(runId);
    world.availableMib = 2500;
    world.freeAfter = world.sleeps + 2;
  });
  const draft = admit("inbox-draft", undefined);
  world.now += 10 * MIN;
  await Promise.all([draft, admit("risk-judge", judgeRank)]);
  return { order, world };
}

test("W1-T17259 criterion 2: the admission loop admits the judgment before an older advisory start, and reserves it as advisory", async () => {
  assert.deepEqual((await admitted(undefined)).order, ["inbox-draft", "risk-judge"], "positive control: by class the older draft goes first");
  const { order, world } = await admitted("review");
  assert.deepEqual(order, ["risk-judge", "inbox-draft"]);
  assert.deepEqual(world.reserved, ["advisory", "advisory"], "the judgment is reserved and measured as the small start it is");
  const admits = world.rows.filter((row) => row.step === "memory_budget.enforce_admit");
  assert.deepEqual(admits.map((row) => [row.run_id, row.worker_class, row.rank_as]),
    [["risk-judge", "advisory", "review"], ["inbox-draft", "advisory", "advisory"]], "each row says which class the start waited with");
});

test("W1-T17259 criterion 2: a worker start hands its queue class to memory admission, and an ordinary start hands none", async () => {
  const seen: AdmissionRequest[] = [];
  const args = { cwd: "/unused", permissionMode: "bypassPermissions", settingsFile: "/unused", prompt: "judge", workerClass: "advisory",
    admitWorkerMemory: async (request: AdmissionRequest) => {
      seen.push(request);
      return { kind: "abandoned", reason: "admission-abandoned", waitedMs: 0, attempts: 0 };
    } } as unknown as SpawnWorkerArgs;
  assert.equal((await spawnWorker({ ...args, memoryRankAs: "review" })).notStarted, "admission-abandoned");
  await spawnWorker(args);
  assert.deepEqual(seen.map((request) => [request.workerClass, request.rankAs]), [["advisory", "review"], ["advisory", undefined]]);
  assert.equal("rankAs" in seen[1]!, false);
});

test("W1-T17259 criterion 4: an advisory start that names no queue class keeps its place, and an aged one still passes a fresh judgment", () => {
  const policy = defaultShadowMemoryPorts().priorityPolicy();
  const draft = waiting("advisory", 5);
  const fix = waiting("fix", 5);
  assert.deepEqual(rankDemand([draft, fix], policy, NOW), [fix, draft]);
  const aged = waiting("advisory", 70);
  const judge = waiting("advisory", 0, "review");
  assert.deepEqual(rankDemand([judge, aged], policy, NOW), [aged, judge], "ageing still ends every wait");
});
