/**
 * W1-T18116: the memory admission line moves when a start leaves it. The next start is evaluated then, and not when its
 * own back-off (5 s doubling to 60 s) ends, and a busy admission lock is tried again within a second. What a start is
 * checked against does not change, so every case moves the clock by hand and reads who was let through.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { benchmarkNonDispatchSpawn } from "#src/lib/benchmark-run.js";
import {
  ADMISSION_BACKOFF, LOCK_RETRY, UNCLAIMED_LEAVE_MS, awaitMemoryAdmission, resetMemoryAdmissionStateForTests, waitingStarts,
  type AdmissionPorts, type AdmissionRequest,
} from "#src/lib/host-memory-admission.js";
import { MEMORY_ADMISSION_LOCK_BUSY, withMemoryAdmissionLock, type ReadingEntry } from "#src/lib/host-memory-ledger.js";
import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { resetShadowMemoryStateForTests, type HostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";

const NOW = Date.parse("2026-12-23T04:00:00.000Z");
const MIB = 1024 * 1024;
const START_MIB = 900;
const POLICY: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10,
  psiFullAvg10Max: 2, serveColdStartReserveMib: 7680, uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024,
  daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};

/** One process's line on a host whose free memory the test sets. A sleep ends only when the test ends it. */
function line(availableMib: number) {
  resetShadowMemoryStateForTests();
  resetMemoryAdmissionStateForTests();
  const now = { ms: NOW }, state = { availableMib }, rows: LedgerLine[] = [];
  const claims: ReadingEntry[] = [claim("other-owner")];
  const sleeps: Array<{ ms: number; end: () => void; signal?: AbortSignal }> = [];
  function claim(id: string): ReadingEntry {
    return { id, owner: "state2@c1", workerClass: "implement", estimateMib: START_MIB, estimateSource: { kind: "measured", samples: 30 },
      status: "owned", ageMs: 1000, sinceVerifiedMs: 1000, walkComplete: true, path: `/ledger/${id}.json` };
  }
  const ports: Partial<AdmissionPorts> = {
    clock: { now: () => now.ms, date: () => new Date(now.ms), iso: () => new Date(now.ms).toISOString() },
    readFile: (path) => {
      const text = ({
        "/proc/meminfo": `MemAvailable: ${state.availableMib * 1024} kB\n`,
        "/proc/vmstat": "pswpin 100\n",
        "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
        "/sys/fs/cgroup/memory.current": `${2000 * MIB}\n`, "/sys/fs/cgroup/memory.max": `${12_000 * MIB}\n`,
        "/sys/fs/cgroup/memory.swap.current": "0\n", "/sys/fs/cgroup/memory.stat": "anon 1\nfile 1\n",
        "/sys/fs/cgroup/memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n",
        "/proc/777/status": "VmHWM:\t 1048576 kB\nVmRSS:\t 1048576 kB\n",
      } as Record<string, string>)[path];
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return text;
    },
    readTail: () => `${JSON.stringify({ ts: new Date(NOW - 3_600_000).toISOString(), step: "x" })}\n`,
    readLedger: () => ({ state: "present", scope: "host", dir: "/ledger", entries: [...claims],
      counts: { live: claims.length, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 },
      reservedMib: claims.length * START_MIB }),
    policy: () => POLICY, write: (_path, row) => void rows.push(row), stderr: () => undefined, instance: () => "state2",
    daemonPid: () => 777, listStateDir: () => [], estimate: () => START_MIB, enforceHere: () => true, random: () => 0.5,
    readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }),
    withLock: (action) => action(),
    openReservation: ({ workerClass }) => {
      const id = `start-${claims.length}`;
      claims.push(claim(id));
      return { id, published: true, workerClass, estimateMib: START_MIB, estimateSource: { kind: "measured", samples: 30 },
        bindRoot: () => undefined, releaseOccupancy: () => undefined } as LearnedReservation;
    },
    sleep: (ms, signal) => new Promise<void>((end) => { sleeps.push({ ms, end, signal }); }),
  };
  const outcomes: Record<string, string> = {};
  const start = (runId: string, request: Partial<AdmissionRequest> = {}, over: Partial<AdmissionPorts> = {}) => {
    const done = awaitMemoryAdmission({ workerClass: "implement", root: "/state2", runId, ...request }, { ...ports, ...over });
    void done.then((outcome) => { outcomes[runId] = outcome.kind; });
    return done;
  };
  return { now, state, rows, claims, claim, sleeps, ports, outcomes, start };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("W1-T18116 criterion 1: the next start is checked when the one ahead is admitted", async () => {
  const f = line(2500);
  const head = f.start("head", { workerClass: "review" });
  const next = f.start("next");
  assert.deepEqual(f.sleeps.map((s) => s.ms), [5000, 5000]);
  f.state.availableMib = 9000;
  f.now.ms += 1000;
  f.sleeps[0]!.end(); // Only the head's back-off ends; the start behind is still inside its own.
  assert.equal((await head).kind, "admitted");
  const admitted = await next;
  assert.equal(admitted.kind, "admitted");
  assert.equal(admitted.kind === "admitted" && admitted.waitedMs, 1000);
  assert.equal(f.sleeps.length, 2, "no second back-off");
  assert.equal(f.sleeps[1]!.signal?.aborted, true, "the unfinished timer is cancelled, not left to run");
  assert.deepEqual(waitingStarts(), []);
});

test("W1-T18116 criterion 2: two starts are never admitted on the same free memory", async () => {
  const f = line(2500);
  const head = f.start("head", { workerClass: "review" });
  const stop = new AbortController();
  const next = f.start("next", { signal: stop.signal });
  // Room for one more start above the reserve and the other owner's claim, not for two.
  const probe = async (mib: number) => { f.state.availableMib = mib; f.sleeps.shift()!.end(); await settle(); };
  let mib = 2500;
  while (f.outcomes.head === undefined && mib < 12_000) await probe(mib += 100);
  assert.equal((await head).kind, "admitted");
  await settle();
  assert.deepEqual(f.outcomes, { head: "admitted" }, `at ${mib} MiB the start behind is held`);
  const held = f.rows.filter((row) => row.step === "memory_budget.enforce_wait" && row.run_id === "next");
  assert.equal(held.length, 1, "it was evaluated at once, against a ledger that holds the claim of the start that left");
  assert.equal(f.claims.length, 2);
  // Control: the same free memory without that claim lets it through, so the claim is what holds it.
  f.claims.pop();
  f.sleeps.at(-1)!.end();
  assert.equal((await next).kind, "admitted");
});

test("W1-T18116 criterion 3: a start that leaves by abort, error or deferral wakes the next one", async () => {
  for (const way of ["abort", "error", "deferral"] as const) {
    const f = line(2500), stop = new AbortController();
    let broken = false;
    const head = f.start("head", { workerClass: "review", signal: stop.signal }, {
      withLock: (action) => { if (broken) throw new Error("ledger-unreadable"); return action(); } });
    const next = f.start("next");
    f.now.ms += 1000;
    if (way === "abort") { f.state.availableMib = 9000; stop.abort(); }
    else if (way === "error") { f.state.availableMib = 9000; broken = true; f.sleeps[0]!.end(); }
    else {
      const deferred = f.start("garden", { workerClass: "review", sinceMs: NOW - 60_000, onShortfall: "defer" });
      assert.equal((await deferred).kind, "deferred");
      await settle();
      assert.equal(f.sleeps[1]!.signal?.aborted, true, "the sleeping start ranked itself again");
      stop.abort(); f.state.availableMib = 9000;
    }
    await head;
    if (way === "error") {
      await settle();
      assert.equal(f.sleeps.at(-1)!.ms, UNCLAIMED_LEAVE_MS, "an errored start has claimed nothing yet, so the next one stays back");
      assert.equal(f.outcomes.next, undefined);
      f.sleeps.at(-1)!.end();
    }
    assert.equal((await next).kind, "admitted", way);
    assert.deepEqual(waitingStarts(), []);
  }
});

test("W1-T18116 criterion 3: the late claim of an errored start is counted before the next one is checked", async () => {
  const f = line(2500), stop = new AbortController();
  let broken = false;
  const seen: number[] = [];
  const realSleep: AdmissionPorts["sleep"] = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const head = f.start("head", { workerClass: "review" }, { withLock: (action) => { if (broken) throw new Error("ledger-unreadable"); return action(); } });
  const next = f.start("next", { signal: stop.signal }, { sleep: realSleep, withLock: (action) => { seen.push(f.claims.length); stop.abort(); return action(); } });
  broken = true;
  f.sleeps[0]!.end();
  // What every caller does with an errored admission: claim in the same turn. This host stalls longer than the wait first.
  assert.equal((await head).kind, "error");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, UNCLAIMED_LEAVE_MS + 200);
  f.claims.push(f.claim("late-claim"));
  await next;
  assert.deepEqual(seen, [2]);
});

test("W1-T18116 criterion 4: a busy lock is tried again within a second and does not lengthen the back-off", async () => {
  const f = line(2500);
  let busy = 6;
  const draws = [0, 1, 0.5, 0.25, 0.75, 0.5];
  const stop = new AbortController();
  const pending = f.start("only", { signal: stop.signal }, {
    random: () => draws.shift() ?? 0.5,
    withLock: (action) => { if (busy-- > 0) throw Object.assign(new Error("busy"), { code: MEMORY_ADMISSION_LOCK_BUSY }); return action(); },
  });
  for (let i = 0; i < 6; i++) { f.sleeps[i]!.end(); await settle(); }
  const retries = f.sleeps.slice(0, 6).map((s) => s.ms);
  assert.deepEqual(retries, [300, 900, 600, 450, 750, 600], "spread, so daemons that found it busy together part");
  assert.ok(LOCK_RETRY.baseMs * (1 + LOCK_RETRY.jitter) <= 1000);
  assert.equal(f.sleeps[6]!.ms, ADMISSION_BACKOFF.baseMs, "the shortfall behind the lock starts at the first back-off");
  stop.abort();
  await pending;
});

test("W1-T18116 criterion 5: a lock whose owner process has ended is taken over, and retrying it costs almost no CPU", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}admission-lock-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const holder = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN IMMEDIATE"); console.log("held"); setInterval(() => db, 1000);`,
    join(dir, ".admission-lock.sqlite")], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => { holder.kill("SIGKILL"); });
  await once(holder.stdout!, "data");
  const lock: AdmissionPorts["withLock"] = (action) => withMemoryAdmissionLock(action, { dir, scope: "host" });
  const busy = () => assert.throws(() => lock(() => undefined), { code: MEMORY_ADMISSION_LOCK_BUSY });
  busy();
  const before = process.cpuUsage();
  for (let i = 0; i < 50; i++) busy();
  const used = process.cpuUsage(before), perTryMs = (used.user + used.system) / 1000 / 50;
  t.diagnostic(`one busy retry: ${perTryMs.toFixed(3)} ms of CPU`);
  assert.ok(perTryMs < LOCK_RETRY.baseMs / 100, `one retry costs ${perTryMs.toFixed(2)} ms of CPU, over 1% of the wait`);

  const f = line(9000);
  const pending = f.start("only", {}, { withLock: lock });
  assert.equal(f.sleeps.length, 1);
  holder.kill("SIGKILL");
  await once(holder, "exit");
  f.sleeps[0]!.end();
  assert.equal((await pending).kind, "admitted");
});

test("W1-T18116 criterion 6: a start woken early gets no easier check than a new one", async () => {
  // One claim the ledger can't verify widens the margin: with the right free memory only that margin tips the start.
  const unsure = (f: ReturnType<typeof line>): Partial<AdmissionPorts> => ({ readLedger: (root) => {
    const read = f.ports.readLedger!(root);
    return read?.state === "present" ? { ...read, counts: { ...read.counts, uncertain: 1 } } : read;
  } });
  let tipping: number | undefined;
  for (let mib = 2500; mib < 9000 && tipping === undefined; mib += 50) {
    const f = line(mib), stop = new AbortController();
    const probe = f.start("probe", { signal: stop.signal }, unsure(f));
    if (f.rows.some((row) => row.step === "memory_budget.enforce_wait" && row.tier === "uncertain")) tipping = mib;
    stop.abort();
    await probe;
  }
  assert.ok(tipping, "control: some free memory makes the verdict uncertain and nothing worse");
  const f = line(2000), stop = new AbortController();
  const head = f.start("head", { workerClass: "review", signal: stop.signal });
  const next = f.start("next", {}, unsure(f));
  f.state.availableMib = tipping;
  stop.abort();
  await head;
  await settle();
  assert.equal(f.outcomes.next, undefined, "its first look waits one back-off, as a new start's does");
  assert.equal(f.sleeps.at(-1)!.ms, ADMISSION_BACKOFF.baseMs);
  f.sleeps.at(-1)!.end();
  assert.equal((await next).kind, "admitted");
});

test("W1-T18116 criterion 7: the memory line's rows name the lane that waits and the class it ranks as", async () => {
  const args = { cwd: "/unused", prompt: "Judge.", permissionMode: "plan", settingsFile: "/unused", memoryRankAs: "review" } as SpawnWorkerArgs;
  let asked: AdmissionRequest | undefined;
  await benchmarkNonDispatchSpawn("risk-judge", (given) => spawnWorker({ ...given,
    admitWorkerMemory: async (request) => { asked = request; return { kind: "abandoned", reason: "admission-abandoned", waitedMs: 0, attempts: 0 }; } }))(args);
  assert.deepEqual([asked?.workerClass, asked?.lane, asked?.rankAs], ["advisory", "risk-judge", "review"]);
  const f = line(2500), stop = new AbortController();
  const starts = [f.start("head", { workerClass: "review", signal: stop.signal }),
    f.start("judge", { workerClass: "advisory", lane: asked!.lane, rankAs: asked!.rankAs, signal: stop.signal })];
  const queued = f.rows.find((row) => row.step === "memory_budget.enforce_queue" && row.run_id === "judge");
  assert.deepEqual([queued?.lane, queued?.rank_as], ["risk-judge", "review"]);
  const head = f.rows.find((row) => row.step === "memory_budget.enforce_wait");
  assert.deepEqual([head?.lane, head?.rank_as], ["unnamed", "review"], "a start that names neither says so, and which class it ranks by");
  stop.abort();
  await Promise.all(starts);
});
