/**
 * W1-T19022: a daemon restart kills git maintenance and leaves `objects/maintenance.lock`. The container is older
 * than that lock, so the bound for this one file is the start of the daemon process. Each case drives
 * `runRepositoryMaintenance` through its seams over a real git directory, so the files it removes are real.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import * as maintenance from "#src/lib/object-reaper.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const policy = { intervalMs: 86400000, probeIntervalMs: 60000, timeoutMs: 300000,
  backoffMs: 60000, maxBackoffMs: 3600000, maxFailures: 3, maxActiveLanes: 1 };
const HOST = "this-host";
const NOW = Date.UTC(2026, 9, 27, 12, 0, 0);
const HOUR = 3600000;
const CONTAINER_START = NOW - 240 * HOUR;
const DAEMON_START = NOW - HOUR;
const LOCK = "objects/maintenance.lock";
/** Files that a git command other than maintenance can own; the daemon's start says nothing about those. */
const OTHERS = ["gc.pid", "objects/pack/tmp_pack_X", "objects/pack/tmp_idx_Y", "refs/remotes/origin/run-x.lock"];

type Deps = Partial<Parameters<typeof maintenance.runRepositoryMaintenance>[4]>;

function plant(path: string, mtimeMs: number, content = ""): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

/** One store whose leftovers all carry `mtimeMs`, and one maintenance pass over it. */
async function pass(kind: string, mtimeMs: number, deps: Deps = {}, prepare: (gitDir: string) => void = () => {}) {
  // No seed commit: it can start a detached git maintenance that takes the lock planted here.
  const store = gitRepo({ kind: `daemon-restart-${kind}`, seedCommit: false });
  const gitDir = join(store.dir, ".git");
  plant(join(gitDir, LOCK), mtimeMs);
  for (const rel of OTHERS) plant(join(gitDir, rel), mtimeMs, rel === "gc.pid" ? "4242 a-gone-host\n" : "");
  prepare(gitDir);
  const rows: Array<Record<string, unknown>> = [];
  let runs = 0;
  await maintenance.runRepositoryMaintenance(store.dir, join(store.dir, "maintenance.json"), policy, (_step, fields) => rows.push(fields), {
    clock: fixedClock(NOW), random: () => 0, hostname: () => HOST, listProcesses: () => [],
    context: () => ({ activeLanes: 0, disk: "healthy" }),
    survey: async () => ({ readable: true, looseCount: 6000, looseBytes: 12000, gcLog: null, activeLanes: 0, disk: "healthy" }),
    run: async () => { runs++; return { ok: true, stdout: "" }; },
    readStart: () => CONTAINER_START, readDaemonStart: () => DAEMON_START, ...deps,
  } as Parameters<typeof maintenance.runRepositoryMaintenance>[4]);
  const last = rows.at(-1) ?? {};
  const kept = last.leftovers_kept as string[];
  return { gitDir, runs, reclaimed: last.leftovers_reclaimed as string[], kept,
    lockReason: kept.find((line) => line.startsWith(`${LOCK}: `)) ?? "",
    present: [LOCK, ...OTHERS].filter((rel) => existsSync(join(gitDir, rel))) };
}

test("W1-T19022 criterion 1: a lock older than this daemon process is cleared though the container is older", async () => {
  const result = await pass("cleared", NOW - 13 * HOUR);
  assert.deepEqual(result.reclaimed, [LOCK]);
  assert.deepEqual(result.present, OTHERS, "a leftover that other git commands can own keeps the container's bound");
  assert.equal(result.runs, 1);
  const receipt = JSON.parse(readFileSync(join(result.gitDir, maintenance.BOOT_RECEIPT_DIR, HOST), "utf8"));
  assert.deepEqual(receipt, { boot: CONTAINER_START }, "the receipt for other instances keeps the container's start");
});

test("W1-T19022 criterion 2: a lock younger than this daemon process is kept", async () => {
  const result = await pass("younger", DAEMON_START + 1);
  assert.deepEqual(result.reclaimed, []);
  assert.deepEqual(result.present, [LOCK, ...OTHERS]);
  assert.match(result.lockReason, /does not predate/);
});

test("W1-T19022 criterion 3: a live git maintenance process keeps every leftover", async () => {
  // This age is before the container too, so only the process list can keep the files.
  const old = CONTAINER_START - HOUR;
  const args = "/usr/lib/git-core/git maintenance run --auto --quiet";
  const live = await pass("live", old, { listProcesses: () => [{ pid: 77, args }] });
  assert.deepEqual(live.present, [LOCK, ...OTHERS]);
  assert.match(live.lockReason, /live git process 77/);
  const blind = await pass("blind", old, { listProcesses: () => { throw new Error("ps gone"); } });
  assert.deepEqual(blind.present, [LOCK, ...OTHERS]);
  assert.match(blind.lockReason, /process list unavailable.*ps gone/);
});

test("W1-T19022 criterion 4: a lock younger than the start another instance advertised is kept", async () => {
  const advertise = (mtimeMs: number) => (gitDir: string) =>
    plant(join(gitDir, maintenance.BOOT_RECEIPT_DIR, "other-host"), mtimeMs, JSON.stringify({ boot: NOW - 20 * HOUR }));
  const fresh = await pass("other-fresh", NOW - 13 * HOUR, {}, advertise(NOW - HOUR));
  assert.deepEqual(fresh.present, [LOCK, ...OTHERS]);
  assert.match(fresh.lockReason, /does not predate/);
});

test("W1-T19022: a receipt that aged out no longer holds the lock", async () => {
  const aged = await pass("other-aged", NOW - 13 * HOUR, {}, (gitDir) =>
    plant(join(gitDir, maintenance.BOOT_RECEIPT_DIR, "other-host"), NOW - 49 * HOUR, JSON.stringify({ boot: NOW - 20 * HOUR })));
  assert.deepEqual(aged.reclaimed, [LOCK]);
});

test("W1-T19022: a lock too close to the daemon's start to order the two is kept", async () => {
  const bound = DAEMON_START - maintenance.DAEMON_START_MARGIN_MS;
  assert.ok(maintenance.DAEMON_START_MARGIN_MS >= 1010, "a file time in whole seconds and one clock tick both fit in the margin");
  for (const [name, mtimeMs] of [["start", DAEMON_START], ["second", DAEMON_START - 1000], ["edge", bound]] as const) {
    const result = await pass(`margin-${name}`, mtimeMs);
    assert.deepEqual(result.reclaimed, [], name);
    assert.match(result.lockReason, /does not predate/, name);
  }
  assert.deepEqual((await pass("margin-past", bound - 1000)).reclaimed, [LOCK]);
});

test("W1-T19022: a daemon start that cannot be read keeps the lock and says why", async () => {
  const old = CONTAINER_START - HOUR;
  for (const [name, readDaemonStart, why] of [
    ["undefined", () => undefined, /the start of this process is unreadable/],
    ["thrown", () => { throw new Error("EACCES: /proc locked down"); }, /EACCES: \/proc locked down/],
  ] as const) {
    const result = await pass(`unreadable-${name}`, old, { readDaemonStart });
    assert.deepEqual(result.present, [LOCK], "the other leftovers predate the container and still go");
    assert.match(result.lockReason, /daemon start evidence unreadable/);
    assert.match(result.lockReason, why);
    assert.equal(result.runs, 1, "maintenance still runs");
  }
});

test("W1-T19022: a caller that names no daemon start keeps the container's bound for the lock", async () => {
  const store = gitRepo({ kind: "daemon-restart-no-daemon", seedCommit: false });
  const lock = join(store.dir, ".git", LOCK);
  plant(lock, NOW - 13 * HOUR);
  const result = await maintenance.reclaimOwnerGoneLeftovers(store.dir,
    { listProcesses: () => [], hostname: () => HOST, bootMs: () => CONTAINER_START });
  assert.deepEqual(result.reclaimed, []);
  assert.equal(existsSync(lock), true);
});

test("W1-T19022: the start of this process comes from its own stat line, in the shared reader's clock", () => {
  const asked: string[] = [];
  // Field 22 is 250 ticks of 10 ms; the process name holds a space and a parenthesis.
  const files: Record<string, string> = { "/proc/stat": "cpu 1 2\nbtime 1000\n",
    "/proc/self/stat": `9 (node (rmd) x) S ${Array.from({ length: 18 }, () => "0").join(" ")} 250 0\n` };
  const read = (path: string): string => { asked.push(path); return files[path] ?? assert.fail(path); };
  assert.equal(maintenance.readProcessStartMs({ platform: "linux", readFile: read }), 1_002_500);
  assert.deepEqual(asked, ["/proc/stat", "/proc/self/stat"]);
  assert.equal(maintenance.readProcessStartMs({ platform: "linux", readFile: () => { throw new Error("no /proc"); } }), undefined,
    "a platform without /proc has no answer, so the lock stays");
  const kernelStart = maintenance.readProcessStartMs({ platform: "darwin", nowMs: () => NOW, uptimeSec: () => 3600 });
  assert.equal(kernelStart, NOW - HOUR, "macOS answers with the kernel's start, never later than the process");

  const uptimeMs = process.uptime() * 1000;
  const own = maintenance.readProcessStartMs();
  assert.ok(own !== undefined && own <= Date.now() - uptimeMs + 10, "the real reading is never later than the real start");
});

test("W1-T19022: with no injected reader the real process start clears an old lock and keeps a new one", async () => {
  // Not one of the injected clocks: the default reader answers in real time.
  const old = await pass("real-old", 1_000_000_000, { readStart: () => 0, readDaemonStart: undefined });
  assert.deepEqual(old.reclaimed, [LOCK]);
  const fresh = await pass("real-new", Date.now(), { readStart: () => 0, readDaemonStart: undefined });
  assert.deepEqual(fresh.reclaimed, []);
  assert.match(fresh.lockReason, /does not predate/);
});
