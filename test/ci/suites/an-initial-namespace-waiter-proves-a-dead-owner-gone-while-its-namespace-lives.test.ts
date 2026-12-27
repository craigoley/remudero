/**
 * W1-T15114: an aged test slot whose owner's pid namespace is still live (a long-lived container) used to be kept
 * UNKNOWN before any scan ran, so a dead owner inside it held the slot until a waiter's bound. From the initial pid
 * namespace, a complete start scan without the owner's start AND a complete marker scan with no carrier now free it.
 * INVARIANT live-owner-or-marker-keeps-slot: a live owner, or a live descendant carrying the marker, keeps the slot.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  acquireTestSlot, probeRecordedPidNamespace, scanProcessStarts, scanRecordedOwner, scanReservationMarkers, TEST_SLOT_RUN_ENV,
  type ReservedTreeProbeHost, type TestSlotHolder, type TestSlotOptions,
} from "#src/lib/test-slot.js";

// All fixture time is injected; no dated fixture is compared with the real clock.
const NOW = Date.parse("2026-11-27T12:00:00Z");
const OWNER_NS = "pid:[4026532544]";
const WAITER_NS = "pid:[4026531836]";
const OWNER_START = "proc:155563263";
const failure = (code: string) => Object.assign(new Error(code), { code });
const holder = (extra: Partial<TestSlotHolder> = {}): TestSlotHolder => ({
  pid: 18, host: "daemon-container", bootId: "boot", pidNs: OWNER_NS, processStart: OWNER_START,
  startedAt: new Date(NOW - 3 * 3_600_000).toISOString(), heartbeatAt: new Date(NOW - 3 * 3_600_000).toISOString(),
  heartbeatIntervalMs: 60_000, label: "retro-preflight:plan-reading-suites", ownerNonce: "dead-owner",
  cgroupScope: { path: "/docker/remudero-daemon", dedicated: false, reason: "not a dedicated cgroup v2 scope" }, ...extra,
});
const stat = (start: string) => `42 (proc with ) spaces) S ${Array(18).fill("0").join(" ")} ${start}\n`;
const zombie = (start: string) => stat(start).replace(") S ", ") Z ");
const marker = (claim: Record<string, unknown> = { nonce: "dead-owner", pid: 18, start: OWNER_START }) =>
  `PATH=/bin\0${TEST_SLOT_RUN_ENV}=${JSON.stringify(claim)}\0`;

/**
 * The waiter is in the initial namespace. The owner's container namespace is LIVE: its init (host pid 42, started
 * before the owner) still runs. Host pid 43 started after the owner, inside that namespace, and carries no marker.
 */
function fakeHost(files: Record<string, string | Error> = {}, extra: Partial<ReservedTreeProbeHost> = {}): ReservedTreeProbeHost {
  const proc: Record<string, string | Error> = {
    "/proc/self/ns/pid": WAITER_NS, "/proc/self/status": "Name:\twaiter\nNSpid:\t77\n",
    "/proc/1/stat": stat("200"), "/proc/1/ns/pid": WAITER_NS, "/proc/1/status": "NSpid:\t1\n", "/proc/1/environ": "PATH=/bin\0",
    "/proc/42/stat": stat("100"), "/proc/42/ns/pid": OWNER_NS, "/proc/42/status": "NSpid:\t42\t1\n", "/proc/42/environ": "PATH=/bin\0",
    "/proc/43/stat": stat("155563300"), "/proc/43/ns/pid": OWNER_NS, "/proc/43/status": "NSpid:\t43\t9\n", "/proc/43/environ": "PATH=/bin\0",
    ...files,
  };
  return {
    platform: "linux", bootId: "boot", list: () => ["self", "1", "42", "43"],
    mountinfo: () => "22 1 0:21 / /proc rw - proc proc rw\n",
    read: path => {
      const value = proc[path];
      if (value instanceof Error) throw value;
      if (value === undefined) throw failure("ENOENT");
      return value;
    }, ...extra,
  };
}

function slot(t: TestContext, held = holder()) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15114-`));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dir + ".queue", { recursive: true, force: true });
  });
  const path = join(dir, "slot-1.json");
  writeFileSync(path, JSON.stringify(held), { mode: 0o644 });
  const before = readFileSync(path, "utf8");
  const rows: Record<string, unknown>[] = [];
  const acquire = (host = fakeHost(), extra: Partial<TestSlotOptions> = {}) => {
    const lease = acquireTestSlot("initial-namespace waiter", {
      dir, slots: 1, queue: false, waitBoundMs: 0, platform: "linux",
      clock: { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() },
      hostname: () => "host-shell", bootId: () => "boot", pidNamespace: () => WAITER_NS,
      cgroupNamespace: () => "cgroup:[waiter]", isPidAlive: () => false,
      memoryHeadroom: () => undefined, load: () => ({ cores: 8, load1: 0 }),
      log: line => rows.push(JSON.parse(line)), say: () => {},
      pidNamespaceProbe: record => probeRecordedPidNamespace(record, host),
      processStartScan: () => scanProcessStarts(host),
      recordedOwnerScan: record => scanRecordedOwner(record, host),
      reservationMarkerScan: record => scanReservationMarkers(record, host), ...extra,
    });
    t.after(() => lease.release());
    return lease;
  };
  return { path, before, rows, acquire };
}

type Fixture = ReturnType<typeof slot>;
const stepRows = (fixture: Fixture, step: string) => fixture.rows.filter(row => row.step === step);

function assertKept(fixture: Fixture, name: string, reason: RegExp) {
  assert.equal(readFileSync(fixture.path, "utf8"), fixture.before, `${name}: the hold is byte-identical`);
  assert.equal(stepRows(fixture, "test_slot.reclaimed_quiescent").length, 0, name);
  const aged = stepRows(fixture, "test_slot.owner_aged");
  assert.equal(aged.length, 1, `${name}: one owner_aged row`);
  assert.equal(aged[0]!.decision, "retained: an aged foreign hold is UNKNOWN, never released by heartbeat age", name);
  assert.ok((aged[0]!.missingEvidence as string[]).some(line => reason.test(line)), `${name}: ${JSON.stringify(aged[0]!.missingEvidence)}`);
}

test("W1-T15114 criterion 1: an initial-namespace waiter frees a dead owner's aged slot in a live namespace", t => {
  const host = fakeHost();
  const probe = probeRecordedPidNamespace(holder(), host);
  assert.equal(probe.state, "live", "precondition: the owner's namespace is live");
  assert.match(probe.reason, /namespace init 42 start 100 <= owner start 155563263/);
  const fixture = slot(t);
  const lease = fixture.acquire(host);
  assert.equal(lease.outcome, "acquired", lease.note);
  const reclaimed = stepRows(fixture, "test_slot.reclaimed_quiescent");
  assert.equal(reclaimed.length, 1, "one reclaimed_quiescent line");
  assert.equal(reclaimed[0]!.coverage, "boot-start-and-marker-scan");
  assert.equal(reclaimed[0]!.reason, "no live owner on boot boot with recorded start proc:155563263 and none of 1 checked process(es) carries its marker");
  assert.equal(reclaimed[0]!.ownerNonce, "dead-owner");
  assert.equal(stepRows(fixture, "test_slot.owner_aged").length, 0);
  assert.equal(JSON.parse(readFileSync(fixture.path, "utf8")).label, "initial-namespace waiter");
});

test("W1-T15114 criterion 1: a process carrying another reservation's marker does not keep this slot", t => {
  const fixture = slot(t);
  const other = fakeHost({ "/proc/43/environ": marker({ nonce: "another-owner", pid: 18, start: OWNER_START }) });
  assert.equal(fixture.acquire(other).outcome, "acquired");
  assert.deepEqual(stepRows(fixture, "test_slot.reclaimed_quiescent").map(row => row.coverage), ["boot-start-and-marker-scan"]);
});

test("W1-T15114 criterion 1: an unrelated PID with the same start tick does not keep the aged slot", t => {
  const fixture = slot(t);
  const unrelated = fakeHost({ "/proc/43/stat": stat("155563263"), "/proc/43/status": "NSpid:\t43\t9\n" });
  const lease = fixture.acquire(unrelated);
  assert.equal(lease.outcome, "acquired");
  assert.deepEqual(stepRows(fixture, "test_slot.reclaimed_quiescent").map(row => row.coverage), ["boot-start-and-marker-scan"]);
});

test("W1-T15114 criterion 2: a live owner or a marked live descendant keeps the slot", t => {
  const cases: Array<{ name: string; host?: ReservedTreeProbeHost; waiter?: Partial<TestSlotOptions>; reason: RegExp }> = [
    { name: "the owner is alive with its recorded start", host: fakeHost({ "/proc/43/stat": stat("155563263"),
      "/proc/43/status": "NSpid:\t43\t18\n" }),
      reason: /process start scan: a process started at proc:155563263 is live in the recorded namespace and pid/ },
    { name: "the owner candidate's namespace PID cannot be read", host: fakeHost({ "/proc/43/stat": stat("155563263"),
      "/proc/43/status": "Name:\towner\n" }),
      reason: /recorded owner scan: incomplete: \/proc\/43\/status has no readable namespace PID/ },
    { name: "a live descendant carries the owner's marker", host: fakeHost({ "/proc/43/environ": marker() }),
      reason: /reservation marker scan: pid 43 carries the marker/ },
    { name: "a marked descendant survives an inconclusive namespace probe",
      host: fakeHost({ "/proc/42/ns/pid": failure("EACCES"), "/proc/43/environ": marker() }),
      reason: /pid namespace probe: incomplete: .*EACCES.*reservation marker scan: pid 43 carries the marker/ },
    { name: "a descendant's environment is unreadable", host: fakeHost({ "/proc/43/environ": failure("EACCES") }),
      reason: /reservation marker scan: incomplete: \/proc\/43 unreadable: .*EACCES/ },
    { name: "a marked runner exited unreaped after forking past the listing",
      host: fakeHost({ "/proc/43/stat": zombie("155563300"), "/proc/43/environ": "" }),
      reason: /reservation marker scan: incomplete: \/proc\/43 is a zombie whose environment cannot be read/ },
    { name: "the waiter is not in the initial pid namespace", host: fakeHost({ "/proc/self/ns/pid": "pid:[4026532999]" }),
      reason: /waiter is not in the initial pid namespace/ },
    { name: "the injected marker scan throws", waiter: { reservationMarkerScan: () => { throw failure("EIO"); } },
      reason: /reservation marker scan: reservation marker scan failed: .*EIO/ },
    { name: "the default marker scan reads a kernel whose boot id is not the record's", waiter: { reservationMarkerScan: undefined },
      reason: /reservation marker scan: record boot id is not this kernel's/ },
  ];
  for (const item of cases) {
    const fixture = slot(t);
    assert.equal(fixture.acquire(item.host, item.waiter).outcome, "wait_bound_exceeded", item.name);
    assertKept(fixture, item.name, item.reason);
  }
});

test("W1-T15114 criterion 2: the marker scan is complete only when it read every later process", t => {
  const held = holder();
  assert.deepEqual(scanReservationMarkers(held, fakeHost()), { complete: true, scanned: 1, carriers: [] });
  assert.deepEqual(scanReservationMarkers(held, fakeHost({ "/proc/43/environ": marker() })), { complete: true, scanned: 1, carriers: ["43"] });
  // A listed process that exits mid-scan might have forked an inheriting child after the listing.
  assert.deepEqual(scanReservationMarkers(held, fakeHost({ "/proc/43/environ": failure("ESRCH") })),
    { complete: false, reason: "incomplete: /proc/43 vanished during marker scan" });
  const reusedPidHost = fakeHost();
  let pid43StatReads = 0;
  const changedDuringRead: ReservedTreeProbeHost = { ...reusedPidHost, read: path => {
    if (path === "/proc/43/stat" && ++pid43StatReads === 2) return stat("155563301");
    return reusedPidHost.read!(path);
  } };
  assert.deepEqual(scanReservationMarkers(held, changedDuringRead),
    { complete: false, reason: "incomplete: /proc/43 changed during marker scan" });
  let listings = 0;
  const childAppears = fakeHost({}, { list: () => ++listings === 1 ? ["1", "42", "43"] : ["1", "42", "43", "44"] });
  assert.deepEqual(scanReservationMarkers(held, childAppears),
    { complete: false, reason: "incomplete: process table grew during reservation marker scan" });
  let clockReads = 0;
  const clock = t.mock.method(performance, "now", () => clockReads++ === 0 ? 0 : 2_001);
  try {
    assert.deepEqual(scanReservationMarkers(held, fakeHost()),
      { complete: false, reason: "incomplete: reservation marker scan exceeded its bound" });
  } finally {
    clock.mock.restore();
  }
  const incomplete: Array<[string, ReturnType<typeof fakeHost>, RegExp, TestSlotHolder?]> = [
    ["not linux", fakeHost({}, { platform: "darwin" }), /requires linux/],
    ["no recorded start", fakeHost(), /recorded kernel process start missing or invalid/, holder({ processStart: undefined })],
    ["a nested status", fakeHost({ "/proc/self/status": "NSpid:\t77\t5\n" }), /waiter is not in the initial pid namespace/],
    ["a hidepid listing", fakeHost({}, { list: () => ["self", "42", "43"] }), /\/proc lists no pid 1/],
    ["an unparseable stat", fakeHost({ "/proc/43/stat": "malformed" }), /\/proc\/43\/stat unparseable/],
    ["an unreadable stat", fakeHost({ "/proc/43/stat": failure("EACCES") }), /\/proc\/43 unreadable: .*EACCES/],
    ["a malformed marker", fakeHost({ "/proc/43/environ": `${TEST_SLOT_RUN_ENV}={not json\0` }), /malformed reservation marker/],
    // A marked runner that exited unreaped reads an empty environment; its post-listing child may still carry the marker.
    ["an unreaped marked runner", fakeHost({ "/proc/43/stat": zombie("155563300"), "/proc/43/environ": "" }), /\/proc\/43 is a zombie whose environment cannot be read/],
    ["an unreadable process table", fakeHost({}, { list: () => { throw failure("EACCES"); } }), /reservation marker scan unreadable: .*EACCES/],
  ];
  for (const [name, host, reason, record] of incomplete) {
    const scan = scanReservationMarkers(record ?? held, host);
    assert.equal(scan.complete, false, name);
    assert.match((scan as { reason: string }).reason, reason, name);
  }
  // The real default reads this host's /proc: it answers, complete or not, and never throws.
  const real = scanReservationMarkers(held);
  assert.equal(typeof real.complete, "boolean");
});
