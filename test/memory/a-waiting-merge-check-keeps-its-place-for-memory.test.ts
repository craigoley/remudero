/**
 * W1-T18591 — A MERGE CHECK THAT WAITS FOR MEMORY KEEPS ITS PLACE.
 *
 * OBSERVED 2026-12-24 04:18-04:42Z on the fleet host: the type check of a passed pull request's merge waited 20 minutes for
 * 3.25 GiB. The daemon did not count it, so at least 13 newer starts took the room, and unlike them it had to fit on top of
 * the whole margin for unmeasured things. Every reading here is injected, and every slot directory is the test's own.
 */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { beforeEach, test, type TestContext } from "node:test";

import "#src/cli/commands/sweep.js"; // registers the merged tree's type check, as every rmd process does
import { awaitMemoryAdmission, resetMemoryAdmissionStateForTests, type AdmissionPorts } from "#src/lib/host-memory-admission.js";
import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { resetShadowMemoryStateForTests, type HostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
import { publishSharedHostMemory, readLaneMemory, type LaneMemoryReading } from "#src/lib/lane-governor.js";
import { mergedHeadTypechecks } from "#src/lib/merge-probe.js";
import * as check from "#src/lib/merged-head-check.js";
import { admitStaticWorkAsync, readLiveStaticWork, type StaticAdmission, type TestSlotOptions } from "#src/lib/test-slot.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 ** 2, PEAK_MIB = 3328, NOW = Date.parse("2026-12-24T04:18:00.000Z");
const POLICY: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10,
  psiFullAvg10Max: 2, serveColdStartReserveMib: 7680, uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024,
  daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};

beforeEach(() => { resetShadowMemoryStateForTests(); resetMemoryAdmissionStateForTests(); });

function slotDir(t: TestContext): string {
  const dir = makeTempDir("t18591-slots");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A host with `availableMib` free, with `others` other daemons whose growth nobody measured (1 GiB of margin each), read through `dir`'s records. */
function host(dir: string, availableMib: number, over: { psi?: number; others?: number; vmstat?: string } = {}): Partial<AdmissionPorts> {
  const psi = (over.psi ?? 0).toFixed(2);
  const files: Record<string, string> = {
    "/proc/meminfo": `MemAvailable: ${availableMib * 1024} kB\n`, "/proc/vmstat": over.vmstat ?? "pswpin 100\n",
    "/proc/pressure/memory": `some avg10=${psi} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`,
    "/sys/fs/cgroup/memory.current": `${2000 * MIB}\n`, "/sys/fs/cgroup/memory.max": `${64_000 * MIB}\n`,
    "/sys/fs/cgroup/memory.swap.current": "0\n", "/sys/fs/cgroup/memory.stat": "anon 1\nfile 1\n",
    "/sys/fs/cgroup/memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n",
    "/proc/777/status": "VmHWM:\t 1048576 kB\nVmRSS:\t 1048576 kB\n",
  };
  // Trees of other daemons, all past their own peak, so they claim nothing themselves.
  const entries = Array.from({ length: over.others || 1 }, (_, i): ReadingEntry => ({
    id: `r${i}`, owner: over.others === 0 ? "state2@c" : `other${i}@c`, workerClass: "advisory", estimateMib: 1500, estimateSource: { kind: "measured", samples: 24 },
    status: "owned", ageMs: 2_398_000, sinceVerifiedMs: 1000, walkComplete: true, path: `/ledger/r${i}.json` } as ReadingEntry));
  const ledger = (): HostMemoryReading => ({ state: "present", scope: "host", dir: "/ledger", entries,
    counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 }, reservedMib: 0 });
  return {
    readFile: (path) => {
      if (files[path] === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return files[path]!;
    },
    readTail: () => `${JSON.stringify({ ts: new Date(NOW - 3_600_000).toISOString(), step: "x" })}\n`,
    readLedger: ledger, policy: () => POLICY, stderr: () => undefined, instance: () => "state2", daemonPid: () => 777, listStateDir: () => [],
    estimate: () => 1500, typical: () => 600, survival: () => ({ factor: 0, samples: 24 }),
    readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }),
    readHostServe: () => ({ state: "present", scenario: "serve-running", basis: "test" }) as never,
    readStaticWork: () => readLiveStaticWork({ dir }), listProc: () => [],
  };
}

/** The daemon reads the host every 30 seconds; `swapInPagesPerSec` is what the host swapped in since the reading before. */
let readAt = NOW, swappedIn = 100;
function numbers(dir: string, availableMib: number, over: Parameters<typeof host>[2] & { swapInPagesPerSec?: number; afterMs?: number } = {}): LaneMemoryReading {
  const afterMs = over.afterMs ?? 30_000, now = (readAt += afterMs);
  swappedIn += (over.swapInPagesPerSec ?? 0) * afterMs / 1000;
  return readLaneMemory("/home/node/Remudero", { ...host(dir, availableMib, { vmstat: `pswpin ${swappedIn}\n`, ...over }),
    clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() } });
}

/** A type check that asks for memory in `dir` while the host's raw headroom is `room.mib`. */
function ask(t: TestContext, dir: string, room: { mib: number }, opts: Partial<TestSlotOptions> = {}): { settled: () => boolean; done: Promise<StaticAdmission> } {
  let settled = false;
  const done = admitStaticWorkAsync("typecheck:merge-probe", { dir, memoryBytes: PEAK_MIB * MIB, memoryHeadroom: () => room.mib * MIB,
    memoryTotal: () => 64_000 * MIB, pollMs: 2, waitBoundMs: 10_000, log: () => {}, holdsMerge: true, ...opts });
  void done.then((admission) => { settled = true; t.after(() => admission.release()); });
  return { settled: () => settled, done };
}
const polls = (ms = 40): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const publish = (dir: string, reading: LaneMemoryReading): void => publishSharedHostMemory(reading, Date.now(), dir);
/** The daemon's last reading left no room, so whoever asks next waits. */
const full = (dir: string): void => publish(dir, { ...numbers(dir, 7000), hostBaseAvailableMib: 100, hostMarginMib: undefined });

/** One new build start against `dir`'s records: the way it got in, or that it waits. */
async function start(dir: string, availableMib: number, size: { estimateMib: number; typicalMib: number; others?: number } = { estimateMib: 1500, typicalMib: 600 }): Promise<string> {
  resetMemoryAdmissionStateForTests();
  const stop = new AbortController(), ports = host(dir, availableMib, { others: size.others }), ledger = ports.readLedger!("")!;
  const outcome = await awaitMemoryAdmission({ workerClass: "implement", root: "/home/node/Remudero", runId: "W1-T1-1", taskId: "W1-T1", signal: stop.signal }, {
    ...ports, readLedger: () => ledger, estimate: () => size.estimateMib, typical: () => size.typicalMib,
    clock: { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() },
    write: () => {}, enforceHere: () => true, withLock: (action) => action(), random: () => 0.5, sleep: async () => { stop.abort(); },
    openReservation: ({ workerClass }) => {
      ledger.entries.push({ ...ledger.entries[0]!, id: "start", workerClass });
      return { id: "start", published: true, workerClass, estimateMib: size.estimateMib, estimateSource: { kind: "measured", samples: 24 },
        bindRoot: () => undefined, releaseOccupancy: () => undefined };
    } });
  return outcome.kind === "admitted" ? outcome.tier === "own-tail" ? "own-tail" : "admitted" : outcome.kind === "abandoned" ? "waits" : JSON.stringify(outcome);
}
const release = async (asked: { done: Promise<StaticAdmission> }): Promise<void> => { (await asked.done).release(); };

function commit(repo: GitRepo, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", "--", path);
  }
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

test("W1-T18591 criterion 1: a waiting merge check is charged its whole peak, so a new start cannot take the room it waits for", async (t) => {
  const dir = slotDir(t), free = numbers(dir, 7000);
  full(dir);
  const waiting = ask(t, dir, { mib: 7000 });
  await polls();
  assert.equal(waiting.settled(), false);
  const held = numbers(dir, 7000);
  assert.equal(free.hostBaseAvailableMib! - held.hostBaseAvailableMib!, PEAK_MIB);
  assert.equal(held.hostWaitingMergeMib, PEAK_MIB);

  assert.equal(await start(dir, 7000), "waits");
  publish(dir, { ...free, hostBaseAvailableMib: 9000 });
  await release(waiting);
  assert.equal(await start(dir, 7000), "admitted", "the same start goes in once the check is done");

  await t.test("a start short only by its own tail waits as well", async (sub) => {
    const own = slotDir(sub), tail = { estimateMib: 3788, typicalMib: 1169, others: 0 };
    assert.equal(await start(own, 4028, tail), "own-tail");
    full(own);
    const other = ask(sub, own, { mib: 7000 });
    await polls();
    assert.equal(other.settled(), false);
    assert.equal(await start(own, 4028, tail), "waits");
  });
});

test("W1-T18591 criterion 2: the claim of a check that starts, gives up or has died ends at once", async (t) => {
  await t.test("one that starts is charged like any running type check", async (sub) => {
    const dir = slotDir(sub);
    full(dir);
    const waiting = ask(sub, dir, { mib: 7000 });
    await polls();
    assert.equal(numbers(dir, 7000).hostWaitingMergeMib, PEAK_MIB);
    publish(dir, { ...numbers(dir, 7000), hostBaseAvailableMib: 9000 });
    assert.equal((await waiting.done).outcome, "admitted");
    assert.equal(numbers(dir, 7000).hostWaitingMergeMib, undefined);
  });
  await t.test("one that gives up at its wait bound", async (sub) => {
    const dir = slotDir(sub), free = numbers(dir, 7000);
    full(dir);
    const given = await ask(sub, dir, { mib: 7000 }, { waitBoundMs: 20 }).done;
    assert.equal(given.outcome, "wait_bound_exceeded");
    assert.equal(numbers(dir, 7000).hostWaitingMergeMib, undefined);
    given.release();
    assert.deepEqual(numbers(dir, 7000), free);
  });
  await t.test("one whose process has died", async (sub) => {
    const dir = slotDir(sub);
    full(dir);
    const waiting = ask(sub, dir, { mib: 7000 });
    await polls();
    const name = readdirSync(dir).find((file) => /^static-.*\.json$/.test(file))!;
    const record = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
    assert.equal(record.holdsMerge, true);
    const dead = slotDir(sub);
    writeFileSync(join(dead, name), JSON.stringify(record));
    assert.equal(numbers(dead, 7000).hostWaitingMergeMib, PEAK_MIB, "the same record of a live process counts");
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => gone.on("close", resolve));
    writeFileSync(join(dead, name), JSON.stringify({ ...record, pid: gone.pid }));
    assert.deepEqual(numbers(dead, 7000), numbers(slotDir(sub), 7000));
    assert.equal(waiting.settled(), false);
  });
});

test("W1-T18591 criterion 3: a line of merge checks waits for memory once, and gives the place back when the line is empty", async (t) => {
  const root = makeTempDir("t18591"), dir = slotDir(t);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = gitRepo({ kind: "t18591-origin" });
  t.after(() => origin.cleanup());
  const shared = (first: string, last: string): string => `export const a = ${first};\n${"// line\n".repeat(12)}export const b = ${last};\n`;
  const base = commit(origin, { "package.json": "{\"name\":\"fixture\",\"type\":\"module\"}\n", "package-lock.json": "{}\n",
    "tsconfig.json": `${JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2022", strict: true, skipLibCheck: true, types: ["node"] }, include: ["src", "test"] })}\n`,
    "src/shared.ts": shared("1", "1"), "test/s.test.ts": "export {};\n" }, "base");
  const clone = gitRepo({ cloneFrom: origin.dir, kind: "t18591-clone" });
  t.after(() => clone.cleanup());
  mkdirSync(join(clone.dir, "node_modules", "@types"), { recursive: true });
  symlinkSync(realpathSync(join(REPO_ROOT, "node_modules", "@types/node")), join(clone.dir, "node_modules", "@types", "node"));
  const targets = [1, 2, 3].map((prNumber): check.MergedHeadTarget => {
    origin.git("checkout", "-q", "-b", `pr-${prNumber}`, base);
    const headSha = commit(origin, { "src/shared.ts": shared(String(prNumber + 1), "1") }, `pr ${prNumber}`);
    origin.git("update-ref", `refs/pull/${prNumber}/head`, headSha);
    return { prNumber, baseRef: "main", headSha };
  });
  origin.git("checkout", "-q", "main");
  commit(origin, { "src/shared.ts": shared("1", "2") }, "main moved");
  const places: string[][] = [], records = (): string[] => readdirSync(dir).filter((name) => name.startsWith("static-"));
  check.registerMergedTreeTypecheck((wt, ports) => mergedHeadTypechecks(wt, { ...ports,
    testSlot: { dir, memoryHeadroom: () => 9000 * MIB, load: () => ({ cores: 8, load1: 0 }) as never, log: () => {}, ledger: () => {} },
    spawn: (file, args, options) => { places.push(records()); return spawn(file, [...args], options); } }));
  t.after(() => check.registerMergedTreeTypecheck(mergedHeadTypechecks));
  const judge = (target: check.MergedHeadTarget): Promise<check.MergedHeadJudgement> =>
    check.judgeMergedHead(clone.dir, target, join(root, "check.lock"), true);
  // The first check has no earlier result to start from, so it takes a test slot; it leaves one for the others.
  assert.equal((await judge(targets[0]!)).verdict, "pass");
  assert.deepEqual([places.at(-1), records()], [[], []]);
  places.length = 0;
  const judged = await Promise.all(targets.map(judge));
  assert.deepEqual(judged.map((j) => j.verdict), ["pass", "pass", "pass"], judged.map((j) => j.reason).join(" "));
  assert.equal(new Set(places.flat()).size, 1, `every check ran in one memory place: ${JSON.stringify(places)}`);
  assert.ok(places.length >= 3 && places.every((names) => names.length === 1));
  assert.deepEqual(records(), [], "the empty line holds no memory");
});

test("W1-T18591 criterion 4: the margin for unmeasured things holds a merge check only until a newer memory reading, as it holds a start", async (t) => {
  // Six daemons whose growth nobody measured: over 6 GiB of margin on a host with 9,000 MiB free.
  const wide = { others: 6 };
  numbers(slotDir(t), 9000, wide); // the reading before, so the next one can measure the host's swap-in
  await t.test("it starts at the first reading newer than its wait, with the reserve left free", async (sub) => {
    const dir = slotDir(sub), reading = numbers(dir, 9000, wide);
    assert.ok(reading.hostBaseAvailableMib! < PEAK_MIB && 9000 - 2048 >= PEAK_MIB, `${reading.hostBaseAvailableMib}`);
    publish(dir, reading);
    await polls(5);
    const waiting = ask(sub, dir, { mib: 9000 }), other = ask(sub, dir, { mib: 9000 }, { holdsMerge: undefined, waitBoundMs: 300 });
    await polls();
    assert.equal(waiting.settled(), false, "a reading older than the wait is not enough");
    publish(dir, numbers(dir, 9000, wide));
    const admission = await waiting.done;
    assert.equal(admission.outcome, "admitted", admission.note);
    assert.match(admission.note, /MiB a start has holds/);
    admission.release();
    publish(dir, numbers(dir, 9000, wide));
    assert.equal((await other.done).outcome, "wait_bound_exceeded", "a type check no merge waits for keeps the whole margin");
  });
  await t.test("it waits while the reserve would not stay free", async (sub) => {
    const dir = slotDir(sub), free = PEAK_MIB + 2048 - 1;
    full(dir);
    const waiting = ask(sub, dir, { mib: free }, { waitBoundMs: 200 });
    const until = Date.now() + 150;
    while (Date.now() < until) { publish(dir, numbers(dir, free, wide)); await polls(5); }
    assert.equal((await waiting.done).outcome, "wait_bound_exceeded");
  });
  await t.test("it waits for the whole margin while the host is under memory pressure", async (sub) => {
    const dir = slotDir(sub);
    full(dir);
    const waiting = ask(sub, dir, { mib: 9000 }, { waitBoundMs: 200 });
    const until = Date.now() + 150;
    while (Date.now() < until) { publish(dir, numbers(dir, 9000, { ...wide, psi: 40 })); await polls(5); }
    assert.equal((await waiting.done).outcome, "wait_bound_exceeded");
  });
  await t.test("it waits for the whole margin while the host swaps in, though no task stalls on memory", async (sub) => {
    const dir = slotDir(sub);
    full(dir);
    const waiting = ask(sub, dir, { mib: 9000 }, { waitBoundMs: 200 });
    const until = Date.now() + 150;
    while (Date.now() < until) { publish(dir, numbers(dir, 9000, { ...wide, swapInPagesPerSec: 1000 })); await polls(5); }
    assert.equal((await waiting.done).outcome, "wait_bound_exceeded");
  });
  await t.test("a reading that can't tell the host's swap-in gives no room without the margin", (sub) => {
    const dir = slotDir(sub), margin = (over: Parameters<typeof numbers>[2]) => numbers(dir, 9000, { ...wide, ...over }).hostMarginMib;
    assert.ok(margin({})! > 6 * 1024, "measured and calm");
    assert.equal(margin({ swapInPagesPerSec: 1000 }), undefined, "swapping in");
    assert.equal(margin({ afterMs: 1_000 }), undefined, "a second later, the rate read just before still stands");
    assert.ok(margin({})! > 6 * 1024, "calm again");
    assert.equal(margin({ afterMs: POLICY.staleReadingMs + 1 }), undefined, "the reading before is too old to compare with");
    assert.ok(margin({})! > 6 * 1024);
    assert.equal(margin({ vmstat: "nr_free_pages 1\n" }), undefined, "no swap-in counter");
    assert.equal(margin({}), undefined, "the first reading after that has nothing to compare with");
    const unread = host(dir, 9000, wide);
    assert.equal(readLaneMemory("/home/node/Remudero", { ...unread, clock: { now: () => (readAt += 30_000), date: () => new Date(readAt), iso: () => new Date(readAt).toISOString() },
      readFile: (path) => { if (path === "/proc/vmstat") throw new Error("EACCES"); return unread.readFile!(path); } }).hostMarginMib, undefined, "unreadable");
  });
});

test("W1-T18591 criterion 5: invariant:nothing-else-changes — a waiting type check that no merge waits for is not charged", async (t) => {
  const dir = slotDir(t);
  numbers(dir, 7000); // the reading before, so both below measure the host's swap-in
  const free = numbers(dir, 7000);
  full(dir);
  const waiting = ask(t, dir, { mib: 7000 }, { holdsMerge: undefined });
  await polls();
  assert.equal(waiting.settled(), false);
  assert.deepEqual(numbers(dir, 7000), free);
  assert.equal(await start(dir, 7000), "admitted");
});
