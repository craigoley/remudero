// W1-T15480: a static record left by an ended sandbox pid namespace is removed by the container's root namespace.
// OBSERVED 2026-12-01 10:00Z on the fleet host: nine records from bwrap --unshare-pid proof sandboxes sat in pid
// namespaces with no process, 29,952 MiB counted on every scan, because the start scan refuses outside the initial
// namespace. The daemon's container-root /proc lists every live sandbox's processes. Every reading here is injected.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  admitStaticWork, listPidNamespaces, publishStaticWorkProjection, readLiveStaticWork,
  type PidNamespaceListing, type StaticAdmission, type TestSlotHolder, type TestSlotOptions,
} from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const GiB = 1024 ** 3;
const ROOT_NS = "pid:[4026532544]";
const SANDBOX_NS = "pid:[4026532406]";
const LIVE_SANDBOX_NS = "pid:[4026532409]";
const HOST = "95745ddf2241";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ROOT = { pidNs: ROOT_NS, bootId: "boot", host: HOST };

type StaticRecord = TestSlotHolder & { admittedAt?: string };
/** A sandbox typecheck's record: its own pid namespace, this container's host and boot. */
const sandboxRecord = (extra: Partial<StaticRecord> = {}): StaticRecord => ({
  pid: 424_242, host: HOST, bootId: "boot", pidNs: SANDBOX_NS, processStart: "proc:100",
  startedAt: ago(60_000), heartbeatAt: ago(60_000), admittedAt: ago(0), label: "typecheck:npm", memoryBytes: 4 * GiB, ...extra,
});
const listing = (...namespaces: string[]): () => PidNamespaceListing => () => ({ complete: true, namespaces: new Set([ROOT_NS, ...namespaces]) });

function fixture(t: TestContext, publisher: { pidNs?: string; bootId?: string; host?: string } | null = ROOT) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15480-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A small projection: a counted 4 GiB record cannot fit beside the 1 GiB stage, whichever rule admits it.
  if (publisher) publishStaticWorkProjection(2048, Date.now() - 1_000, dir, publisher);
  const rows: Record<string, unknown>[] = [];
  const plant = (held: StaticRecord) => {
    const path = join(dir, `static-${randomUUID()}.json`);
    writeFileSync(path, JSON.stringify(held), { mode: 0o644 });
    return { path, text: readFileSync(path, "utf8") };
  };
  const scanner: Partial<TestSlotOptions> = {
    hostname: () => HOST, bootId: () => "boot", pidNamespace: () => ROOT_NS, isPidAlive: () => true,
    // The container is not the initial pid namespace: the boot-wide start scan proves nothing here.
    processStartScan: () => ({ complete: false, reason: "waiter is not in the initial pid namespace" }),
    pidNamespaceListing: listing(LIVE_SANDBOX_NS),
  };
  const admit = (extra: Partial<TestSlotOptions> = {}): StaticAdmission => {
    const admission = admitStaticWork("typecheck:merge-probe", {
      dir, platform: "linux", memoryBytes: GiB, memoryHeadroom: () => 2 * GiB, waitBoundMs: 0,
      sleep: () => { throw new Error("a zero wait bound never sleeps"); },
      log: line => rows.push(JSON.parse(line)), ...scanner, ...extra,
    });
    t.after(() => admission.release());
    return admission;
  };
  return { dir, rows, plant, admit, scanner };
}

function assertCounted(planted: { path: string; text: string }, admit: () => StaticAdmission, why: string) {
  const admission = admit();
  assert.equal(admission.outcome, "wait_bound_exceeded", `${why}: the record's peak is still counted (${admission.note})`);
  assert.equal(readFileSync(planted.path, "utf8"), planted.text, `${why}: the record is byte-identical`);
}

test("W1-T15480 criterion 1: the container root removes a record whose sandbox namespace has no process", (t) => {
  const f = fixture(t);
  const planted = f.plant(sandboxRecord());
  const admission = f.admit();
  assert.equal(admission.outcome, "admitted", admission.note);
  assert.equal(existsSync(planted.path), false, "the dead sandbox record was removed");
  const removed = f.rows.find(row => row.step === "test_slot.static_record_removed");
  assert.deepEqual({ rung: removed?.rung, pidNs: removed?.pidNs, reason: removed?.reason },
    { rung: "container-root", pidNs: SANDBOX_NS, reason: `no process of this container is in ${SANDBOX_NS}` });
});

test("W1-T15480 criterion 1: the host projection reader drops the same record and charges nothing for it. W1-T16149: Linux host-projection pruning is exercised on every author host", (t) => {
  const f = fixture(t);
  const planted = f.plant(sandboxRecord());
  const live = f.plant(sandboxRecord({ pidNs: LIVE_SANDBOX_NS, label: "typecheck:preflight" }));
  const read = readLiveStaticWork({ dir: f.dir, ...f.scanner, platform: "linux" });
  assert.ok("records" in read, JSON.stringify(read));
  assert.deepEqual(read.records.map(r => r.label), ["typecheck:preflight"], "only the live sandbox's record is charged");
  assert.equal(existsSync(planted.path), false);
  assert.equal(readFileSync(live.path, "utf8"), live.text);
});

test("W1-T16149: Darwin host projection keeps foreign records without Linux scanning", (t) => {
  const f = fixture(t);
  const planted = f.plant(sandboxRecord());
  const processStartScan = t.mock.fn(() => ({ complete: true as const, starts: new Set<string>() }));
  const pidNamespaceListing = t.mock.fn(listing());
  const read = readLiveStaticWork({ dir: f.dir, ...f.scanner, platform: "darwin", processStartScan, pidNamespaceListing });
  assert.ok("records" in read, JSON.stringify(read));
  assert.deepEqual(read.records.map(({ label, memoryBytes }) => ({ label, memoryBytes })), [
    { label: "typecheck:npm", memoryBytes: 4 * GiB },
  ]);
  assert.equal(readFileSync(planted.path, "utf8"), planted.text);
  assert.equal(processStartScan.mock.callCount(), 0);
  assert.equal(pidNamespaceListing.mock.callCount(), 0);
});

test("W1-T15480 criterion 1: the real listing reads this process's own namespace", () => {
  const seen = listPidNamespaces();
  if (process.platform !== "linux") return;
  if (!seen.complete) { assert.match(seen.reason, /incomplete|unreadable/); return; }
  assert.ok(seen.namespaces.size >= 1);
  assert.deepEqual(listPidNamespaces({ list: () => ["2"] }), { complete: false, reason: "incomplete: /proc lists no pid 1" });
  const eacces = Object.assign(new Error("EACCES"), { code: "EACCES" }), gone = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  assert.equal(listPidNamespaces({ list: () => ["1", "7"], read: p => { if (p.includes("/7/")) throw eacces; return ROOT_NS; } }).complete, false);
  assert.deepEqual(listPidNamespaces({ list: () => ["1", "7"], read: p => { if (p.includes("/7/")) throw gone; return ROOT_NS; } }),
    { complete: true, namespaces: new Set([ROOT_NS]) });
  assert.equal(listPidNamespaces({ list: () => { throw eacces; } }).complete, false);
});

test("W1-T15480 criterion 2: a namespace with a live process keeps its record", (t) => {
  const f = fixture(t);
  assertCounted(f.plant(sandboxRecord()), () => f.admit({ pidNamespaceListing: listing(SANDBOX_NS) }), "live namespace");
});

test("W1-T15480 criterion 2: another host's record is never judged from here", (t) => {
  const f = fixture(t);
  assertCounted(f.plant(sandboxRecord({ host: "another-container" })), () => f.admit(), "another host");
});

test("W1-T15480 criterion 2: an incomplete listing proves nothing", (t) => {
  const f = fixture(t);
  assertCounted(f.plant(sandboxRecord()), () => f.admit({ pidNamespaceListing: () => ({ complete: false, reason: "incomplete: /proc/7/ns/pid unreadable" }) }), "incomplete listing");
});

test("W1-T15480 criterion 2: a sandbox scanner, which is not the published namespace, never judges a sibling", (t) => {
  const f = fixture(t);
  assertCounted(f.plant(sandboxRecord()), () => f.admit({ pidNamespace: () => LIVE_SANDBOX_NS, pidNamespaceListing: listing() }), "sandbox scanner");
});

test("W1-T15480 criterion 2: without a fresh projection naming its publisher no record is judged by absence", (t) => {
  for (const publisher of [null, { pidNs: "pid:[1]", bootId: "boot", host: HOST }, { pidNs: ROOT_NS, bootId: "other", host: HOST },
    { pidNs: ROOT_NS, bootId: "boot", host: "elsewhere" }]) {
    const f = fixture(t, publisher);
    assertCounted(f.plant(sandboxRecord()), () => f.admit(), `publisher ${JSON.stringify(publisher)}`);
  }
  const stale = fixture(t, null);
  publishStaticWorkProjection(2048, Date.now() - 11 * 60_000, stale.dir, ROOT);
  assertCounted(stale.plant(sandboxRecord()), () => stale.admit(), "stale projection");
});

test("W1-T15480 criterion 2: another boot's record is left in place", (t) => {
  const f = fixture(t);
  const planted = f.plant(sandboxRecord({ bootId: "earlier-boot" }));
  f.admit();
  assert.equal(readFileSync(planted.path, "utf8"), planted.text);
});
