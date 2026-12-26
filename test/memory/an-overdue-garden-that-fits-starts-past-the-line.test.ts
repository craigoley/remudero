/**
 * W1-T19233: a garden that is not first in the memory line was refused on rank before memory was looked at. MEASURED
 * 2026-12-19 to 26: 9,801 of 12,267 rank refusals came after the garden was already past its own cadence.
 * Fixture: a review too large for the host heads the line and waits. A garden asks behind it, on a host it fits.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { childGardenPassSpawn } from "#src/lib/garden-registry.js";
import {
  ENFORCE_ADMIT_STEP, ENFORCE_DEFER_STEP, awaitMemoryAdmission, openDeferralStreaks, resetMemoryAdmissionStateForTests, waitingStarts,
  type AdmissionOutcome, type AdmissionPorts, type AdmissionRequest,
} from "#src/lib/host-memory-admission.js";
import { MEMORY_ADMISSION_LOCK_BUSY, type HostMemoryReading, type ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { resetShadowMemoryStateForTests, type HostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-26T20:00:00.000Z");
const MIB = 1024 * 1024;
const MIN = 60_000;
const CADENCE_MS = 10 * MIN;
const ROOT = "/home/node/Remudero";
const GARDEN_MIB = 900;
const REVIEW_MIB = 20_000;

const POLICY: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10,
  psiFullAvg10Max: 2, serveColdStartReserveMib: 7680, uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024,
  daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};

interface World {
  rows: LedgerLine[];
  now: number;
  availableMib: number;
  psi: number;
  entries: ReadingEntry[];
  /** Ends the review's current back-off. */
  wake: () => void;
  over: Partial<AdmissionPorts>;
}

function reading(entries: ReadingEntry[]): HostMemoryReading {
  return { state: "present", scope: "host", dir: "/ledger", entries,
    counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 },
    reservedMib: entries.reduce((sum, e) => sum + e.estimateMib, 0) };
}

function proc(w: World, path: string): string {
  const table: Record<string, string> = {
    "/proc/meminfo": `MemAvailable: ${w.availableMib * 1024} kB\n`,
    "/proc/vmstat": "pswpin 100\n",
    "/proc/pressure/memory": `some avg10=${w.psi.toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`,
    "/sys/fs/cgroup/memory.current": `${2000 * MIB}\n`,
    "/sys/fs/cgroup/memory.max": `${60_000 * MIB}\n`,
    "/sys/fs/cgroup/memory.swap.current": "0\n",
    "/sys/fs/cgroup/memory.stat": "anon 1\nfile 1\n",
    "/sys/fs/cgroup/memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n",
    "/proc/777/status": "VmHWM:\t 1048576 kB\nVmRSS:\t 1048576 kB\n",
  };
  const text = table[path];
  if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  return text;
}

function ports(w: World): Partial<AdmissionPorts> {
  return {
    clock: { now: () => w.now, date: () => new Date(w.now), iso: () => new Date(w.now).toISOString() },
    readFile: (path) => proc(w, path),
    readTail: () => `${JSON.stringify({ ts: new Date(NOW - 3_600_000).toISOString(), step: "x" })}\n`,
    readLedger: () => reading(w.entries),
    policy: () => POLICY,
    write: (_path, row) => void w.rows.push(row),
    stderr: () => undefined,
    instance: () => "state2",
    daemonPid: () => 777,
    listStateDir: () => [],
    estimate: (workerClass) => workerClass === "review" ? REVIEW_MIB : GARDEN_MIB,
    typical: (workerClass) => workerClass === "review" ? REVIEW_MIB : GARDEN_MIB,
    survival: undefined,
    readHostServe: undefined,
    writeFile: () => undefined,
    readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }),
    enforceHere: () => true,
    withLock: (action) => action(),
    openReservation: (input) => {
      const estimateMib = input.workerClass === "review" ? REVIEW_MIB : GARDEN_MIB;
      const entry: ReadingEntry = { id: `grant-${w.entries.length}`, owner: "state2@c1", workerClass: input.workerClass, estimateMib,
        estimateSource: { kind: "measured", samples: 30 }, status: "owned", ageMs: 1000, sinceVerifiedMs: 1000, walkComplete: true, path: "/ledger/x.json" };
      w.entries.push(entry);
      return { id: entry.id, published: true, workerClass: input.workerClass, estimateMib, estimateSource: { kind: "measured", samples: 30 },
        bindRoot: () => undefined, releaseOccupancy: () => { w.entries = w.entries.filter((e) => e !== entry); } };
    },
    random: () => 0.5,
    sleep: () => new Promise<void>((resolve) => { w.wake = resolve; }),
    ...w.over,
  };
}

/** A host one build holds, with a review at the head of the line that does not fit and has waited 20 minutes. */
async function lineBehindAReview(t: TestContext): Promise<{ w: World; review: Promise<AdmissionOutcome> }> {
  resetShadowMemoryStateForTests();
  resetMemoryAdmissionStateForTests();
  const w: World = { rows: [], now: NOW, availableMib: 9000, psi: 0, wake: () => undefined, over: {}, entries: [] };
  w.entries.push({ id: "build", owner: "state2@c1", workerClass: "implement", estimateMib: GARDEN_MIB, estimateSource: { kind: "measured", samples: 30 },
    status: "owned", ageMs: 1000, sinceVerifiedMs: 1000, walkComplete: true, path: "/ledger/build.json" });
  const review = awaitMemoryAdmission({ workerClass: "review", root: ROOT, taskId: "W1-T1", runId: "review-1", sinceMs: NOW - 20 * MIN }, ports(w));
  await Promise.resolve();
  assert.deepEqual(waitingStarts().map((s) => s.workerClass), ["review"], "the review heads the line and waits for memory");
  t.after(async () => {
    Object.assign(w, { over: {}, psi: 0, availableMib: 60_000 });
    w.wake();
    await review;
  });
  return { w, review };
}

const cadence: AdmissionRequest["deferral"] = { cadenceMs: CADENCE_MS, cadenceBasis: "measured", samples: 5 };
const ask = (w: World, garden: string, deferral: AdmissionRequest["deferral"] = cadence): Promise<AdmissionOutcome> =>
  awaitMemoryAdmission({ workerClass: "garden", root: ROOT, taskId: "GARDEN", runId: `garden-${garden}`, onShortfall: "defer", deferral }, ports(w));
const rowsOf = (w: World, step: string, garden: string) => w.rows.filter((row) => row.step === step && row.run_id === `garden-${garden}`);
const RANK_REFUSAL = { kind: "deferred", reasons: [], basis: "rank" };

test("an overdue garden that fits starts past the line, and its row names the start it passed", async (t) => {
  const { w } = await lineBehindAReview(t);
  assert.deepEqual(await ask(w, "plan"), RANK_REFUSAL, "its first ask opens the streak");
  w.now += CADENCE_MS;
  const outcome = await ask(w, "plan");
  assert.equal(outcome.kind === "admitted" && outcome.tier, "fits");
  assert.ok(outcome.kind === "admitted" && outcome.reservation, "it holds a reservation");
  const [row, ...more] = rowsOf(w, ENFORCE_ADMIT_STEP, "plan");
  assert.equal(more.length, 0);
  assert.equal(row!.path, "overdue-past-rank");
  assert.equal(row!.passed_worker_class, "review");
  assert.equal(row!.passed_run_id, "review-1");
  assert.equal(row!.passed_waited_ms, 20 * MIN + CADENCE_MS);
  assert.equal(row!.waited_ms, CADENCE_MS);
  assert.equal(row!.deferrals, 1);
  assert.deepEqual(openDeferralStreaks(), [], "the start ends its streak");
});

test("a garden that does not fit, is not overdue or is only seeded is refused on rank", async (t) => {
  const { w } = await lineBehindAReview(t);
  const written: string[] = [];
  w.over = { writeFile: (path) => void written.push(path) };
  assert.deepEqual(await ask(w, "plan"), RANK_REFUSAL);
  w.now += CADENCE_MS - 1;
  assert.deepEqual(await ask(w, "plan"), RANK_REFUSAL, "one millisecond short of its cadence");
  assert.equal(rowsOf(w, ENFORCE_DEFER_STEP, "plan").at(-1)!.past_line_blocked, undefined, "memory was not looked at");
  const seeded = await ask(w, "gate", { ...cadence!, dueSinceMs: w.now - 10 * CADENCE_MS });
  assert.deepEqual(seeded, RANK_REFUSAL, "a restart seed alone admits no first ask");

  w.now += 1;
  w.availableMib = 2500;
  written.length = 0;
  assert.deepEqual(await ask(w, "plan"), RANK_REFUSAL, "a projected shortfall, which the aged rung would pass, does not start it here");
  assert.deepEqual(written.filter((path) => path.includes("memory-admission-held")), [], "a refusal past the line leaves the held record alone");
  w.availableMib = 9000;
  w.psi = 20;
  assert.deepEqual(await ask(w, "plan"), RANK_REFUSAL, "observed pressure");
  w.psi = 0;
  w.over = { withLock: () => { throw Object.assign(new Error("busy"), { code: MEMORY_ADMISSION_LOCK_BUSY }); } };
  assert.deepEqual(await ask(w, "plan"), RANK_REFUSAL, "a busy lock is no evidence that it fits");
  const held = w.entries.length;
  let reads = 0;
  w.over = { readLedger: () => { reads += 1; if (reads > 1) throw new Error("gone"); return reading(w.entries); } };
  assert.deepEqual(await ask(w, "plan"), RANK_REFUSAL, "an error after its reservation opened does not start it");
  assert.equal(w.entries.length, held, "and the reservation is given back");
  assert.equal(rowsOf(w, ENFORCE_ADMIT_STEP, "plan").length + rowsOf(w, ENFORCE_ADMIT_STEP, "gate").length, 0);
});

test("a refusal that looked at memory says why the garden did not start", async (t) => {
  const { w } = await lineBehindAReview(t);
  const blocked = async (): Promise<unknown> => {
    assert.deepEqual(await ask(w, "plan"), RANK_REFUSAL);
    return rowsOf(w, ENFORCE_DEFER_STEP, "plan").at(-1)!.past_line_blocked;
  };
  assert.equal(await blocked(), undefined, "not overdue: memory was not looked at");
  w.now += CADENCE_MS;
  w.availableMib = 2500;
  assert.equal(await blocked(), "unrealized-reservations");
  w.availableMib = 9000;
  w.psi = 20;
  assert.equal(await blocked(), "psi");
  w.psi = 0;
  w.over = { withLock: () => { throw new Error("gone"); } };
  assert.equal(await blocked(), "error: gone");
});

test("a second overdue garden waits until the first one's child ends", async (t) => {
  const { w } = await lineBehindAReview(t);
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}past-line-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const go = join(root, "go");
  const script = join(root, "pass.cjs");
  writeFileSync(script, `const t = setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(go)})) clearInterval(t); }, 20);\n`);
  const spawn = childGardenPassSpawn({ execPath: process.execPath, execArgv: [], entry: script, ionice: "/nonexistent-ionice",
    setPriority: () => undefined, log: () => undefined, root: ROOT, admission: ports(w),
    reserve: () => ports(w).openReservation!({ workerClass: "garden", root: ROOT }) });
  const deferral = { ...cadence!, cadenceBasis: "measured" as const, samples: 5, firstAsk: false };
  assert.deepEqual(await spawn("plan", [], { stopped: false, deferral }), { kind: "deferred", reason: "admission-rank" });
  assert.deepEqual(await ask(w, "gate"), RANK_REFUSAL);
  w.now += CADENCE_MS;
  const running = await new Promise<{ ended: Promise<unknown> }>((resolve) => {
    const ended = spawn("plan", [], { stopped: false, deferral, admitted: () => resolve({ ended }) });
  });
  assert.deepEqual(await ask(w, "gate"), RANK_REFUSAL, "the first one's child still runs");
  assert.equal(rowsOf(w, ENFORCE_DEFER_STEP, "gate").at(-1)!.past_line_blocked, "past-line-child-running");
  writeFileSync(go, "");
  assert.equal(await running.ended, 0);
  const next = await ask(w, "gate");
  assert.equal(next.kind === "admitted" && next.tier, "fits", "once that child ends, the next may start");
});

test("a waiting review keeps its place in line when a garden starts past it", async (t) => {
  const { w, review } = await lineBehindAReview(t);
  await ask(w, "plan");
  w.now += CADENCE_MS;
  const before = waitingStarts().map((s) => ({ ...s, wake: undefined }));
  assert.equal((await ask(w, "plan")).kind, "admitted");
  assert.deepEqual(waitingStarts().map((s) => ({ ...s, wake: undefined })), before, "the same review, waiting since the same time");
  w.availableMib = 60_000;
  w.wake();
  const outcome = await review;
  assert.equal(outcome.kind === "admitted" && outcome.tier, "fits");
  assert.equal(outcome.kind === "admitted" && outcome.waitedMs, CADENCE_MS, "it started on the first look after the memory came free");
});
