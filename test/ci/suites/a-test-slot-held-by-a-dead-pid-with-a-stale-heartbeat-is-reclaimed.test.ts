/**
 * test/ci/suites/a-test-slot-held-by-a-dead-pid-with-a-stale-heartbeat-is-reclaimed.test.ts — W1-T15110.
 *
 * OBSERVED 2026-11-27: a slot record whose owner had WITHDRAWN its heartbeat cadence (`stop(true)`: covered work
 * ended) and then died before its own unlink kept `workIdentity` but no `heartbeatIntervalMs`. The real tree probe
 * answered `unknown` ("marker absence does not prove complete process-tree quiescence") with a complete quiescent
 * scan, but the `proc-scan-quiescent` class needs a recorded cadence, so no waiter could ever free it.
 *
 * Now such a lease, once its last beat is stale, takes the same two-scan class at TEST_SLOT_WITHDRAWN_SCAN_SPACING_MS.
 * INVARIANT live-holder-kept: a slot whose holder pid is alive is never reclaimed.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  acquireTestSlot, probeReservedTree, TEST_SLOT_RUN_ENV, TEST_SLOT_SILENT_BEATS,
  TEST_SLOT_WITHDRAWN_SCAN_SPACING_MS, testSlotProcessFacts, type TestSlotHolder, type TestSlotOptions,
} from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SPACING = TEST_SLOT_WITHDRAWN_SCAN_SPACING_MS;
const STALE_MS = (TEST_SLOT_SILENT_BEATS + 1) * SPACING;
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
  return { pid: deadPid(), host: hostname(), bootId: "boot-1", pidNs: "ns-1", ownerUid: process.getuid?.(),
    processStart: "proc:500", ownerNonce: "nonce-w", startedAt: beat, heartbeatAt: beat, label: "dead withdrawn owner",
    workIdentity: "reservation-marker-v1", concurrency: 1, ...fields };
}

function writeHolder(path: string, held: TestSlotHolder): void {
  const prior = process.umask(0o022);
  try { writeFileSync(path, JSON.stringify(held), { mode: 0o644 }); }
  finally { process.umask(prior); }
}

type Entry = { start: number; environ?: string | Error };

/** A /proc table for the REAL probeReservedTree; the dead owner is absent. */
function procHost(table: Record<string, Entry>) {
  return {
    platform: "linux" as const, hostname, bootId: "boot-1", pidNs: "ns-1", list: () => Object.keys(table),
    read: (path: string): string => {
      const [, , pid, file] = path.split("/");
      const entry = table[pid!];
      if (!entry) throw failure("ENOENT");
      if (file === "stat") return `${pid} (node) S ${"0 ".repeat(18)}${entry.start} 0 0`;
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
function attempt(dir: string, time: ReturnType<typeof fakeTime>, table: Record<string, Entry>,
  isPidAlive: (pid: number) => boolean = () => false) {
  const lines: string[] = [];
  const options: TestSlotOptions = { dir, slots: 1, load: IDLE, hostname, bootId: () => "boot-1", pidNamespace: () => "ns-1",
    isPidAlive, platform: "linux", waitBoundMs: 0, clock: time.clock, sleep: time.sleep, queue: false,
    treeProbe: record => probeReservedTree(record, procHost(table)), log: line => lines.push(line) };
  const lease = acquireTestSlot("waiter", options);
  const rows = (step: string) => lines.map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.step === step);
  return { lease, reclaimed: rows("test_slot.reclaimed_quiescent"), withheld: rows("test_slot.reclaim_withheld").map(row => String(row.reason)) };
}

test("W1-T15110 criterion 1: a dead holder with a stale heartbeat is reclaimed when the tree probe is unknown", t => {
  const dir = slotDir(t), path = join(dir, "slot-1.json");
  const time = fakeTime(Date.now());
  const held = withdrawn(time.clock.now());
  writeHolder(path, held);
  // Positive control: the real probe answers unknown for this record, the observed refusal.
  assert.equal(probeReservedTree(held, procHost(QUIET)).state, "unknown");
  const first = attempt(dir, time, QUIET);
  assert.equal(first.lease.outcome, "wait_bound_exceeded", "one scan never frees it");
  assert.equal(existsSync(`${path}.quiescent-scan.json`), true, "the first quiescent scan is kept");
  time.advance(SPACING);
  const second = attempt(dir, time, QUIET);
  assert.equal(second.lease.outcome, "acquired", second.lease.note);
  second.lease.release?.();
  assert.equal(second.reclaimed.length, 1);
  assert.equal(second.reclaimed[0]!.coverage, "proc-scan-quiescent");
  assert.equal(second.reclaimed[0]!.ownerNonce, "nonce-w");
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

test("W1-T15110 criterion 2: a live holder is never reclaimed", t => {
  const dir = slotDir(t), path = join(dir, "slot-1.json");
  // Withdrawn, stale and quiescent, every condition of criterion 1, but the holder is a REAL live process with its
  // real kernel start, read through the default process-facts seam. Its lease is written after it started (a lease
  // older than its pid's start names a reused pid), and the waiter's clock runs STALE_MS past the last beat.
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
  t.after(() => { live.kill(); });
  const start = testSlotProcessFacts(live.pid!)?.start;
  assert.match(start ?? "", /^proc:[0-9]+$/, "the live holder's start is readable");
  const time = fakeTime(Date.now() + STALE_MS);
  writeHolder(path, withdrawn(time.clock.now(), { pid: live.pid!, processStart: start }));
  for (let i = 0; i < 3; i += 1) {
    const run = attempt(dir, time, QUIET, pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
    assert.equal(run.lease.outcome, "wait_bound_exceeded");
    assert.equal(run.reclaimed.length, 0);
    time.advance(SPACING * 10);
  }
  assert.equal(JSON.parse(readFileSync(path, "utf8")).ownerNonce, "nonce-w");
});
