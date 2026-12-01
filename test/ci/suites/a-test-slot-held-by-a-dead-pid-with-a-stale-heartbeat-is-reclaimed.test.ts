/**
 * test/ci/suites/a-test-slot-held-by-a-dead-pid-with-a-stale-heartbeat-is-reclaimed.test.ts — W1-T15110.
 *
 * OBSERVED 2026-11-27: a slot record whose owner had WITHDRAWN its heartbeat cadence (`stop(true)`: covered work
 * ended) and then died before its own unlink kept `workIdentity` but no `heartbeatIntervalMs`. The real tree probe
 * answered `unknown` ("marker absence does not prove complete process-tree quiescence") with a complete quiescent
 * scan, but the `proc-scan-quiescent` class needs a recorded cadence, so no waiter could ever free it.
 *
 * Now such a lease, once its last beat is stale, takes the same two-scan class at the default poll interval.
 * INVARIANT live-holder-kept: a slot whose holder pid is alive is never reclaimed.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  acquireTestSlot, beatTestSlot, INITIAL_PID_NAMESPACE, probeReservedTree, TEST_SLOT_HEARTBEAT_MS, TEST_SLOT_RUN_ENV, TEST_SLOT_SILENT_BEATS,
  testSlotProcessFacts, type TestSlotHolder, type TestSlotOptions,
} from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SPACING = 5_000;
const DEDICATED_SCOPE = { path: "/user.slice/run-t15110.scope", dedicated: true, cgroupNs: "cg:[40]", dev: 8, ino: 40 };
const SILENCE_MS = TEST_SLOT_SILENT_BEATS * TEST_SLOT_HEARTBEAT_MS;
const STALE_MS = SILENCE_MS + 1;
const IDLE = () => ({ cores: 8, load1: 0 });
const failure = (code: string) => Object.assign(new Error(code), { code });

function deadPid(): number {
  const exited = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.equal(exited.status, 0);
  return exited.pid!;
}

function slotDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15110-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A dead owner that withdrew its cadence (covered work ended) and died before unlinking: the observed shape. */
function withdrawn(now: number, fields: Partial<TestSlotHolder> = {}): TestSlotHolder {
  const beat = new Date(now - STALE_MS).toISOString();
  return { pid: fields.pid ?? deadPid(), host: hostname(), bootId: "boot-1", pidNs: INITIAL_PID_NAMESPACE, ownerUid: process.getuid?.(),
    processStart: "proc:500", ownerNonce: "nonce-w", startedAt: beat, heartbeatAt: beat, label: "dead withdrawn owner",
    workIdentity: "reservation-marker-v1", concurrency: 1, ...fields };
}

function writeHolder(path: string, held: TestSlotHolder): void {
  const prior = process.umask(0o022);
  try { writeFileSync(path, JSON.stringify(held), { mode: 0o644 }); }
  finally { process.umask(prior); }
}

type Entry = { start: number; environ?: string | Error; cgroup?: string | Error };
type ScopeFixture = { pidNamespace?: string; pinnedDirectory?: string; directoryError?: Error; procsError?: Error; threadsError?: Error };
const NESTED_PID_NAMESPACE = "pid:[4026533000]";

/** A /proc table for the REAL probeReservedTree; the dead owner is absent. */
function procHost(table: Record<string, Entry>, scopeCount: string | Error, fixture: ScopeFixture = {}) {
  const pinned = fixture.pinnedDirectory ?? "/proc/self/fd/19";
  return {
    platform: "linux" as const, hostname, bootId: "boot-1",
    pidNs: fixture.pidNamespace ?? INITIAL_PID_NAMESPACE, list: () => Object.keys(table),
    cgroupNamespace: DEDICATED_SCOPE.cgroupNs,
    withCgroupDirectory: <T>(path: string, use: (pinned: string, identity: { dev: number; ino: number }) => T) => {
      assert.equal(path, DEDICATED_SCOPE.path);
      if (fixture.directoryError) throw fixture.directoryError;
      return use(pinned, DEDICATED_SCOPE);
    },
    readCgroup: (path: string): string => {
      if (path === `/sys/fs/cgroup${DEDICATED_SCOPE.path}/cgroup.procs`) {
        if (fixture.procsError) throw fixture.procsError;
        return "";
      }
      if (path === `/sys/fs/cgroup${DEDICATED_SCOPE.path}/cgroup.events`) throw failure("EACCES");
      if (path === pinned + "/pids.current") {
        if (scopeCount instanceof Error) throw scopeCount;
        return scopeCount;
      }
      assert.ok(path.startsWith(pinned + "/") && path.endsWith("/cgroup.threads"), path);
      if (fixture.threadsError) throw fixture.threadsError;
      if (fixture.pinnedDirectory === undefined) throw failure("EACCES");
      return readFileSync(path, "utf8");
    },
    read: (path: string): string => {
      if (path === "/proc/self/status") return "NSpid:\t1\n";
      const [, , pid, file] = path.split("/");
      const entry = table[pid!];
      if (!entry) throw failure("ENOENT");
      if (file === "stat") return `${pid} (node) S ${"0 ".repeat(18)}${entry.start} 0 0`;
      if (file === "cgroup") {
        if (entry.cgroup instanceof Error) throw entry.cgroup;
        return entry.cgroup ?? "0::/\n";
      }
      if (entry.environ instanceof Error) throw entry.environ;
      return entry.environ ?? "PATH=/bin\0";
    },
  };
}

const QUIET = { 600: { start: 600 }, 3: { start: 1, environ: failure("EACCES") } };
const marker = (held: TestSlotHolder) => `${TEST_SLOT_RUN_ENV}=${JSON.stringify({ nonce: held.ownerNonce, pid: held.pid, start: held.processStart })}\0`;

function fakeTime(start: number) {
  let now = start;
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  return { clock, sleep: (ms: number) => { now += ms; }, advance: (ms: number) => { now += ms; } };
}

/** One waiter poll through the REAL reclaim path, the real tree probe reading `table`. */
function attempt(dir: string, time: ReturnType<typeof fakeTime>, table: Record<string, Entry>, scopeCount: string | Error = "0\n",
  fixture: ScopeFixture = {}) {
  const lines: string[] = [];
  let probes = 0;
  const options: TestSlotOptions = { dir, slots: 1, load: IDLE, hostname, bootId: () => "boot-1",
    pidNamespace: () => fixture.pidNamespace ?? INITIAL_PID_NAMESPACE,
    platform: "linux", waitBoundMs: 0, clock: time.clock, sleep: time.sleep, queue: false,
    treeProbe: record => {
      probes += 1;
      return probeReservedTree(record, procHost(table, scopeCount, fixture));
    }, log: line => lines.push(line) };
  const lease = acquireTestSlot("waiter", options);
  const rows = (step: string) => lines.map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.step === step);
  return { lease, probes, reclaimed: rows("test_slot.reclaimed_quiescent"), withheld: rows("test_slot.reclaim_withheld").map(row => String(row.reason)) };
}

test("W1-T15110 criterion 1: a dead holder with a stale heartbeat is reclaimed when the tree probe is unknown", async t => {
  const nested = { pidNamespace: NESTED_PID_NAMESPACE };
  for (const [cgroupScope, scopeCount, hostFixture, unavailableReason, readableThreads] of [
    [DEDICATED_SCOPE, failure("EACCES"), nested, /scope thread scan unreadable/],
    [DEDICATED_SCOPE, failure("EPERM"), { ...nested, threadsError: failure("EPERM") }, /scope thread scan unreadable.*EPERM/, true],
    [DEDICATED_SCOPE, "0\n", { ...nested, directoryError: failure("EACCES") }, /pinned scope identity unreadable.*EACCES/],
    [DEDICATED_SCOPE, "0\n", { ...nested, directoryError: failure("EPERM"), procsError: failure("EACCES") }, /pinned scope identity unreadable.*EPERM/],
    [DEDICATED_SCOPE, "0\n", { directoryError: failure("ENOENT") }, /pinned scope identity unreadable.*ENOENT/],
    [undefined, "0\n"], [DEDICATED_SCOPE, "0\n"], [DEDICATED_SCOPE, failure("EACCES")],
    [DEDICATED_SCOPE, failure("EACCES"), nested, undefined, true],
    [DEDICATED_SCOPE, failure("ENOENT"), nested, /scope thread scan unreadable/],
    [DEDICATED_SCOPE, "invalid", nested, /pinned scope task count is unparsable/],
  ] as const) {
    const dir = slotDir(t), path = join(dir, "slot-1.json");
    const fixture: ScopeFixture = { ...hostFixture };
    if (readableThreads) {
      fixture.pinnedDirectory = join(dir, "pinned");
      mkdirSync(join(fixture.pinnedDirectory, "child"), { recursive: true });
      writeFileSync(join(fixture.pinnedDirectory, "cgroup.threads"), "");
      writeFileSync(join(fixture.pinnedDirectory, "child", "cgroup.threads"), "");
    }
    const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
    t.after(() => { owner.stdin.destroy(); });
    const exited = once(owner, "exit");
    await once(owner, "spawn");
    const time = fakeTime(Date.now());
    const actualStart = testSlotProcessFacts(owner.pid!)?.start;
    assert.ok(actualStart, "the owner's start is readable before it exits");
    // The injected Linux process table needs a proc start even when this proof runs on a macOS host.
    const processStart = actualStart.startsWith("proc:") ? actualStart : "proc:500";
    const subsequentPid = owner.pid === 600 ? 601 : 600;
    const quietTable = {
      1: { start: 1 },
      2: { start: 1, cgroup: failure("ENOENT") },
      [subsequentPid]: { start: Number(processStart.slice("proc:".length)) + 1 },
    };
    const recorded = withdrawn(time.clock.now(), {
      pid: owner.pid!, processStart, cgroupScope, pidNs: fixture.pidNamespace ?? INITIAL_PID_NAMESPACE, startedAt: time.clock.iso(), heartbeatIntervalMs: TEST_SLOT_HEARTBEAT_MS,
    });
    writeHolder(path, recorded);
    assert.equal(beatTestSlot({
      path, host: recorded.host, bootId: recorded.bootId, pidNs: recorded.pidNs, ownerUid: recorded.ownerUid,
      pid: recorded.pid, processStart: recorded.processStart!, ownerNonce: recorded.ownerNonce!,
      intervalMs: recorded.heartbeatIntervalMs!, coverageEnvironment: {},
    }, { withdraw: true, clock: time.clock }), "withdrawn");
    const held = JSON.parse(readFileSync(path, "utf8")) as TestSlotHolder;
    assert.equal(held.heartbeatIntervalMs, undefined);
    assert.equal(held.withdrawnHeartbeatIntervalMs, TEST_SLOT_HEARTBEAT_MS);
    assert.equal(held.heartbeatAt, time.clock.iso());
    owner.stdin.end();
    assert.deepEqual(await exited, [0, null]);
    assert.equal(testSlotProcessFacts(held.pid), undefined);
    assert.throws(() => process.kill(held.pid, 0), { code: "ESRCH" });

    // The real Linux probe reads a controlled process table and reports a complete scan, but still answers unknown.
    const host = procHost(quietTable, scopeCount, fixture);
    const reads: string[] = [];
    const observed = probeReservedTree(held, {
      ...host,
      read: path => { reads.push(path); return host.read(path); },
      readCgroup: path => { reads.push(path); return host.readCgroup(path); },
    });
    assert.equal(observed.state, "unknown");
    const populationUnavailable = unavailableReason !== undefined;
    const emptyScope = cgroupScope !== undefined && !populationUnavailable;
    const scanPath = `${path}.quiescent-scan.json`;
    assert.equal(attempt(dir, time, quietTable, scopeCount, fixture).lease.outcome, "wait_bound_exceeded", "a fresh withdrawal is kept");
    assert.equal(existsSync(scanPath), false);
    time.advance(SILENCE_MS);
    assert.equal(attempt(dir, time, quietTable, scopeCount, fixture).lease.outcome, "wait_bound_exceeded");
    assert.equal(existsSync(scanPath), false, "at the silence threshold the beat is still fresh");
    time.advance(1);
    const first = attempt(dir, time, quietTable, scopeCount, fixture);
    assert.equal(first.lease.outcome, "wait_bound_exceeded", "one scan never frees it");
    assert.equal(existsSync(scanPath), true, "the first quiescent scan is kept");
    assert.match(first.withheld.join("\n"), /first quiescent scan/);
    if (cgroupScope && !fixture.directoryError && scopeCount instanceof Error && fixture.pidNamespace === NESTED_PID_NAMESPACE) {
      const pinned = fixture.pinnedDirectory ?? "/proc/self/fd/19";
      assert.ok(reads.includes(`/sys/fs/cgroup${cgroupScope.path}/cgroup.events`));
      assert.ok(reads.includes(`${pinned}/pids.current`));
      assert.ok(reads.includes(`${pinned}/cgroup.threads`));
      if (!readableThreads || fixture.threadsError) {
        assert.ok(reads.includes(`/proc/${subsequentPid}/cgroup`), "after all three population reads fail, /proc membership is checked");
      }
    }
    assert.ok(observed.quiescentScan, "the process scan is complete and quiet");
    assert.equal(Boolean(observed.quiescentScan.emptyScope), emptyScope);
    assert.equal(Boolean(observed.quiescentScan.scopePopulationUnavailable), populationUnavailable);
    if (unavailableReason) assert.match(observed.reason, unavailableReason);
    time.advance(SPACING - 1);
    assert.equal(attempt(dir, time, quietTable, scopeCount, fixture).lease.outcome, "wait_bound_exceeded", "a scan inside one poll interval is too early");
    time.advance(1);
    const second = attempt(dir, time, quietTable, scopeCount, fixture);
    assert.equal(second.lease.outcome, "acquired", second.lease.note);
    second.lease.release?.();
    assert.equal(second.reclaimed.length, 1);
    assert.equal(second.reclaimed[0]!.coverage, emptyScope ? "proc-scan-quiescent-scope" : "proc-scan-quiescent");
    assert.equal(second.reclaimed[0]!.ownerNonce, held.ownerNonce);
    assert.equal(second.reclaimed[0]!.scans, 2);
    assert.equal(second.reclaimed[0]!.spacing_ms, SPACING);
    if (populationUnavailable) assert.match(String(second.reclaimed[0]!.reason), /dedicated cgroup population was unreadable/);
    assert.equal(existsSync(scanPath), false, "reclaim clears the kept scan");
  }
});

test("W1-T15110 criterion 1: a withdrawn lease is still kept while its beat is fresh, a scan is unreadable, or a descendant carries the marker", t => {
  const dir = slotDir(t), path = join(dir, "slot-1.json");
  const time = fakeTime(Date.now());
  // Fresh beat: not stale, so no class at all, however far apart the scans.
  writeHolder(path, withdrawn(time.clock.now(), { heartbeatAt: new Date(time.clock.now()).toISOString() }));
  attempt(dir, time, QUIET);
  time.advance(SPACING);
  const fresh = attempt(dir, time, QUIET);
  assert.equal(fresh.lease.outcome, "wait_bound_exceeded");
  assert.equal(fresh.reclaimed.length, 0);
  assert.equal(existsSync(`${path}.quiescent-scan.json`), false, "a non-stale withdrawn lease keeps no first scan");
  // Stale, but the scan is not quiescent: an unreadable process or a marker carrier withholds every poll.
  const held = withdrawn(time.clock.now());
  writeHolder(path, held);
  for (const table of [{ 600: { start: 600, environ: failure("EACCES") } }, { 600: { start: 600, environ: marker(held) } }]) {
    const a = attempt(dir, time, table);
    time.advance(SPACING);
    const b = attempt(dir, time, table);
    assert.equal(a.lease.outcome, "wait_bound_exceeded");
    assert.equal(b.lease.outcome, "wait_bound_exceeded");
    assert.equal(b.reclaimed.length, 0);
  }
  assert.equal(JSON.parse(readFileSync(path, "utf8")).ownerNonce, "nonce-w");
});

test("W1-T15110: dedicated scope work or an unproven scope population voids a quiet scan", t => {
  const dir = slotDir(t), path = join(dir, "slot-1.json");
  const time = fakeTime(Date.now());
  const held = withdrawn(time.clock.now(), { cgroupScope: DEDICATED_SCOPE });
  writeHolder(path, held);
  const outside: Record<string, Entry> = { ...QUIET, 1: { start: 1 } };
  const unproven: Record<string, Entry> = { ...outside, 600: { start: 600, cgroup: failure("EACCES") } };
  const malformed: Record<string, Entry> = { ...outside, 600: { start: 600, cgroup: "invalid" } };
  const populated: Record<string, Entry> = { ...outside, 600: { start: 600, cgroup: `0::${DEDICATED_SCOPE.path}/child\n` } };
  for (const [table, scopeCount] of [
    [outside, "2\n"], [unproven, failure("EACCES")], [malformed, failure("EACCES")], [populated, failure("EACCES")],
    [QUIET, failure("EACCES")], [unproven, "invalid"],
  ] as const) {
    assert.equal(attempt(dir, time, outside).lease.outcome, "wait_bound_exceeded");
    assert.equal(existsSync(`${path}.quiescent-scan.json`), true);
    time.advance(SPACING);
    assert.equal(attempt(dir, time, table, scopeCount).lease.outcome, "wait_bound_exceeded");
    assert.equal(existsSync(`${path}.quiescent-scan.json`), false);
    time.advance(SPACING);
  }
  const host = procHost(outside, failure("EACCES"));
  const unprovenProc = probeReservedTree(held, {
    ...host,
    read: path => {
      if (path === "/proc/self/status") throw failure("EACCES");
      return host.read(path);
    },
  });
  assert.equal(unprovenProc.quiescentScan, undefined);
  assert.match(unprovenProc.reason, /process table visibility unproven/);
});

test("W1-T15110: a task outside the waiter's PID namespace still holds the dedicated scope", t => {
  const dir = slotDir(t), path = join(dir, "slot-1.json");
  const pinnedDirectory = join(dir, "pinned");
  mkdirSync(join(pinnedDirectory, "child"), { recursive: true });
  writeFileSync(join(pinnedDirectory, "cgroup.threads"), "");
  const descendantThreads = join(pinnedDirectory, "child", "cgroup.threads");
  writeFileSync(descendantThreads, "");
  const time = fakeTime(Date.now());
  const fixture = { pinnedDirectory, pidNamespace: NESTED_PID_NAMESPACE };
  writeHolder(path, withdrawn(time.clock.now(), { cgroupScope: DEDICATED_SCOPE, pidNs: NESTED_PID_NAMESPACE }));
  assert.equal(attempt(dir, time, QUIET, failure("EACCES"), fixture).lease.outcome, "wait_bound_exceeded");
  assert.equal(existsSync(`${path}.quiescent-scan.json`), true);
  time.advance(SPACING);
  // Linux renders a thread's PID as zero when the reader cannot see it in its namespace.
  writeFileSync(descendantThreads, "0\n");
  assert.equal(attempt(dir, time, QUIET, failure("EACCES"), fixture).lease.outcome, "wait_bound_exceeded");
  assert.equal(existsSync(`${path}.quiescent-scan.json`), false);
});

test("W1-T15110: a visible cgroup member or an incomplete process scan voids the fallback scan in a nested PID namespace", t => {
  const dir = slotDir(t), path = join(dir, "slot-1.json");
  const time = fakeTime(Date.now());
  const held = withdrawn(time.clock.now(), { cgroupScope: DEDICATED_SCOPE, pidNs: NESTED_PID_NAMESPACE });
  writeHolder(path, held);
  const denied = failure("EACCES");
  const scanPath = `${path}.quiescent-scan.json`;
  const quietTable = { 1: { start: 1 }, 600: { start: 600 } };
  for (const directoryError of [undefined, denied]) {
    const fixture = { pidNamespace: NESTED_PID_NAMESPACE, directoryError };
    for (const process of [
      { start: 600, cgroup: `0::${DEDICATED_SCOPE.path}/child\n` },
      { start: 600, cgroup: denied },
      { start: 600, environ: denied },
      { start: 600, environ: marker(held) },
    ]) {
      assert.equal(attempt(dir, time, quietTable, denied, fixture).lease.outcome, "wait_bound_exceeded");
      assert.equal(existsSync(scanPath), true);
      time.advance(SPACING);
      const interrupted = attempt(dir, time, { ...quietTable, 600: process }, denied, fixture);
      assert.equal(interrupted.lease.outcome, "wait_bound_exceeded");
      assert.equal(existsSync(scanPath), false);
      time.advance(SPACING);
    }
  }
  assert.equal(JSON.parse(readFileSync(path, "utf8")).ownerNonce, held.ownerNonce);
});

test("W1-T15110: withdrawal uses the previous cadence or the production cadence for older records", t => {
  for (const previousCadence of [TEST_SLOT_HEARTBEAT_MS * 2, undefined]) {
    const dir = slotDir(t), path = join(dir, "slot-1.json");
    const time = fakeTime(Date.now());
    const beat = time.clock.iso();
    writeHolder(path, withdrawn(time.clock.now(), {
      startedAt: beat, heartbeatAt: beat, withdrawnHeartbeatIntervalMs: previousCadence,
    }));
    time.advance(TEST_SLOT_SILENT_BEATS * (previousCadence ?? TEST_SLOT_HEARTBEAT_MS));
    assert.equal(attempt(dir, time, QUIET).lease.outcome, "wait_bound_exceeded");
    assert.equal(existsSync(`${path}.quiescent-scan.json`), false);
    time.advance(1);
    assert.equal(attempt(dir, time, QUIET).lease.outcome, "wait_bound_exceeded");
    time.advance(SPACING);
    const terminal = attempt(dir, time, QUIET);
    assert.equal(terminal.lease.outcome, "acquired", terminal.lease.note);
    terminal.lease.release?.();
  }
});

test("W1-T15110 criterion 2: a live holder is never reclaimed", t => {
  const dir = slotDir(t), path = join(dir, "slot-1.json");
  // Withdrawn, stale and quiescent, every condition of criterion 1, but the holder is a REAL live process with its
  // real kernel start, read through the default process-facts seam. Its lease is written after it started (a lease
  // older than its pid's start names a reused pid), and the waiter's clock runs STALE_MS past the last beat.
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
  t.after(() => { live.kill(); });
  const start = testSlotProcessFacts(live.pid!)?.start;
  assert.ok(start, "the live holder's start is readable");
  const time = fakeTime(Date.now() + STALE_MS);
  for (const [pidNs, cgroupScope] of [[INITIAL_PID_NAMESPACE, undefined], [NESTED_PID_NAMESPACE, DEDICATED_SCOPE]] as const) {
    writeHolder(path, withdrawn(time.clock.now(), { pid: live.pid!, processStart: start, pidNs, cgroupScope }));
    for (let i = 0; i < 3; i += 1) {
      const run = attempt(dir, time, QUIET, failure("EACCES"), { pidNamespace: pidNs });
      assert.equal(run.lease.outcome, "wait_bound_exceeded");
      assert.equal(run.reclaimed.length, 0);
      assert.equal(run.probes, 0, "a live owner is kept before any tree probe");
      time.advance(SPACING * 10);
    }
  }
  // A reused PID also answers the real liveness probe. The general stale-holder predicate sees its later
  // process start, so this case exercises the extra liveness guard on the withdrawn-cadence fallback.
  const reused = withdrawn(time.clock.now(), {
    pid: live.pid!, startedAt: new Date(Date.now() - 15_000).toISOString(),
  });
  writeHolder(path, reused);
  const reusedStart = start.startsWith("proc:") ? Number(start.slice("proc:".length)) : 800;
  const reuseTable = { ...QUIET, [live.pid!]: { start: reusedStart } };
  for (let i = 0; i < 2; i += 1) {
    const run = attempt(dir, time, reuseTable);
    assert.equal(run.probes, 1, "the general stale-holder check admitted the reused PID to tree observation");
    assert.equal(run.lease.outcome, "wait_bound_exceeded");
    assert.equal(existsSync(`${path}.quiescent-scan.json`), false, "a live PID cannot establish a first scan");
    time.advance(SPACING);
  }
  assert.equal(JSON.parse(readFileSync(path, "utf8")).ownerNonce, "nonce-w");
});
