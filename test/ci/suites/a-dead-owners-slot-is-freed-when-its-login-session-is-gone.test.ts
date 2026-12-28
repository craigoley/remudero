/**
 * W1-T19776: a login session scope that no longer exists helps to free a dead owner's test slot.
 *
 * A slot's user cannot read every process on a host, so the scan of W1-T14253 can stay incomplete for as long as the host
 * runs. INVARIANT unproven-work-keeps-its-slot: every condition must hold, and a read that fails keeps the slot.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  acquireTestSlot, probeReservedTree, TEST_SLOT_HEARTBEAT_MS, TEST_SLOT_RUN_ENV, TEST_SLOT_SILENT_BEATS,
  TEST_SLOT_WITHDRAWN_SCAN_SPACING_MS, type TestSlotHolder, type TestSlotOptions,
} from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SPACING = TEST_SLOT_WITHDRAWN_SCAN_SPACING_MS;
const STALE_MS = TEST_SLOT_SILENT_BEATS * TEST_SLOT_HEARTBEAT_MS + 1;
const SESSION = "/user.slice/user-1000.slice/session-7.scope";
const CONTAINER = `0::/system.slice/docker-${"a".repeat(64)}.scope`;
const failure = (code: string) => Object.assign(new Error(code), { code });
const DENIED = failure("EACCES");

type Entry = { start: number; environ?: string | Error; cgroup?: string | Error };
interface HostFacts { table: Record<string, Entry>; session?: "gone" | "exists" | "denied"; init?: string; bootId?: string; pidNs?: string }

/** The unreadable processes of a real host: the kernel's, a system service, a container and another login's sshd. */
const UNRELATED: Record<string, Entry> = {
  600: { start: 600, environ: "PATH=/bin\0" },
  601: { start: 601, environ: DENIED, cgroup: "0::/" },
  602: { start: 602, environ: DENIED, cgroup: "0::/system.slice/containerd.service" },
  603: { start: 603, environ: DENIED, cgroup: CONTAINER },
  604: { start: 604, environ: DENIED, cgroup: "0::/user.slice/user-1000.slice/session-8.scope" },
};

function probeHost({ table, session = "gone", init = "0::/init.scope\n", bootId = "boot-1", pidNs = "ns-1" }: HostFacts) {
  return {
    platform: "linux" as const, hostname, bootId, pidNs, list: () => Object.keys(table),
    read: (path: string): string => {
      const [, , pid, file] = path.split("/");
      if (path === "/proc/1/cgroup") return init;
      const entry = table[pid!];
      if (!entry) throw failure("ENOENT");
      if (file === "stat") return `${pid} (node) S ${"0 ".repeat(18)}${entry.start} 0 0`;
      const value = file === "cgroup" ? entry.cgroup ?? DENIED : entry.environ ?? "PATH=/bin\0";
      if (value instanceof Error) throw value;
      return value;
    },
    readCgroup: (path: string): string => {
      if (path === "/sys/fs/cgroup/init.scope/cgroup.events") return "populated 1\n";
      assert.equal(path, `/sys/fs/cgroup${SESSION}/cgroup.events`);
      if (session === "exists") return "populated 1\n";
      throw failure(session === "gone" ? "ENOENT" : "EACCES");
    },
  };
}

function deadPid(): number {
  const exited = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.equal(exited.status, 0);
  return exited.pid!;
}

function holder(now: number, fields: Partial<TestSlotHolder> = {}): TestSlotHolder {
  const beat = new Date(now - STALE_MS).toISOString();
  return { pid: fields.pid ?? deadPid(), host: hostname(), bootId: "boot-1", pidNs: "ns-1", ownerUid: process.getuid?.(),
    processStart: "proc:500", ownerNonce: "nonce-dead", startedAt: beat, heartbeatAt: beat, label: "dead owner",
    workIdentity: "reservation-marker-v1", withdrawnHeartbeatIntervalMs: TEST_SLOT_HEARTBEAT_MS, concurrency: 1,
    cgroupScope: { path: SESSION, dedicated: false, reason: "a login session scope outlives the owner's work" }, ...fields };
}

const marker = (held: TestSlotHolder): string =>
  `${TEST_SLOT_RUN_ENV}=${JSON.stringify({ nonce: held.ownerNonce, pid: held.pid, start: held.processStart })}\0`;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19776-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.now();
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const path = (slot: number): string => join(dir, `slot-${slot}.json`);
  const write = (held: TestSlotHolder, slot = 1): void => {
    const prior = process.umask(0o022);
    try { writeFileSync(path(slot), JSON.stringify(held), { mode: 0o644 }); }
    finally { process.umask(prior); }
  };
  /** One poll of a waiting run through the real reclaim path and the real probe. */
  const poll = (facts: HostFacts, options: Partial<TestSlotOptions> = { slots: 1, load: () => ({ cores: 8, load1: 0 }) }) => {
    const rows: Record<string, unknown>[] = [];
    const lease = acquireTestSlot("waiter", { dir, hostname, bootId: () => facts.bootId ?? "boot-1", pidNamespace: () => facts.pidNs ?? "ns-1",
      platform: "linux", waitBoundMs: 0, clock, sleep: (ms: number) => { now += ms; }, queue: false,
      treeProbe: held => probeReservedTree(held, probeHost(facts)), log: line => rows.push(JSON.parse(line) as Record<string, unknown>), ...options });
    return { lease, freed: rows.filter(row => row.step === "test_slot.reclaimed_quiescent") };
  };
  return { clock, path, write, poll, advance: (ms: number) => { now += ms; } };
}

test("W1-T19776 criterion 1: a dead owner's slot is freed after two scans once its login session is gone", t => {
  const { clock, path, write, poll, advance } = fixture(t);
  for (const cadence of [undefined, TEST_SLOT_HEARTBEAT_MS]) {
    write(holder(clock.now(), { heartbeatIntervalMs: cadence }));
    const first = poll({ table: UNRELATED });
    assert.equal(first.lease.outcome, "wait_bound_exceeded", "one scan never frees it");
    assert.equal(existsSync(`${path(1)}.quiescent-scan.json`), true, "the first scan is kept");
    advance(SPACING);
    const second = poll({ table: UNRELATED });
    assert.equal(second.lease.outcome, "acquired", second.lease.note);
    second.lease.release?.();
    assert.deepEqual(second.freed.map(row => [row.coverage, row.scans, row.ownerNonce]), [["login-session-ended", 2, "nonce-dead"]]);
    assert.match(String(second.freed[0]!.reason), /1 read, 4 unreadable and unrelated/);
  }
});

test("W1-T19776 criterion 2: the next run starts on a full CPU once the dead holders are freed", t => {
  const { clock, path, write, poll, advance } = fixture(t);
  const measured = { load: () => ({ cores: 8, load1: 60 }) };
  write(holder(clock.now()), 1);
  write(holder(clock.now(), { ownerNonce: "nonce-dead-2" }), 2);
  for (let i = 0; i < 3; i += 1) {
    const kept = poll({ table: UNRELATED, session: "exists" }, measured);
    assert.equal(kept.lease.outcome, "wait_bound_exceeded", "two holders and a full CPU admit no run");
    advance(SPACING);
  }
  assert.ok(existsSync(path(1)) && existsSync(path(2)), "holders without proof keep their slots on a full CPU");
  let last = poll({ table: UNRELATED }, measured);
  for (let i = 0; i < 4 && last.lease.outcome !== "acquired"; i += 1) {
    advance(SPACING);
    last = poll({ table: UNRELATED }, measured);
  }
  assert.equal(last.lease.outcome, "acquired", last.lease.note);
  last.lease.release?.();
});

test("W1-T19776 criterion 3: a reused process id is neither the living owner nor, by its number, a dead one", t => {
  const { clock, path, write, poll, advance } = fixture(t);
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
  t.after(() => { live.kill(); });
  const beat = new Date(clock.now() - 3_600_000).toISOString();
  const held = holder(clock.now(), { pid: live.pid!, startedAt: beat, heartbeatAt: beat });
  write(held);
  // The same number with the owner's own kernel start is the owner: kept for as long as it runs.
  const owner = { ...UNRELATED, [live.pid!]: { start: 500 } };
  for (let i = 0; i < 3; i += 1) {
    assert.equal(poll({ table: owner }).lease.outcome, "wait_bound_exceeded");
    advance(SPACING);
  }
  assert.equal(JSON.parse(readFileSync(path(1), "utf8")).ownerNonce, "nonce-dead");
  // A later start is another process. It is scanned like any other, so a marker on it keeps the slot.
  const carrier = { ...UNRELATED, [live.pid!]: { start: 900, environ: marker(held) } };
  for (let i = 0; i < 2; i += 1) {
    assert.equal(poll({ table: carrier }).lease.outcome, "wait_bound_exceeded");
    advance(SPACING);
  }
  const reused = { ...UNRELATED, [live.pid!]: { start: 900 } };
  assert.equal(poll({ table: reused }).lease.outcome, "wait_bound_exceeded");
  advance(SPACING);
  const freed = poll({ table: reused });
  assert.equal(freed.lease.outcome, "acquired", freed.lease.note);
  freed.lease.release?.();
});

test("W1-T19776 criterion 4: invariant:unproven-work-keeps-its-slot", async t => {
  const { clock } = fixture(t);
  const held = holder(clock.now());
  const withProcess = (entry: Entry): HostFacts => ({ table: { ...UNRELATED, 700: { start: 700, ...entry } } });
  const denied = (cgroup: string | Error): HostFacts => withProcess({ start: 700, environ: DENIED, cgroup });
  const cases: Record<string, { facts: HostFacts; fields?: Partial<TestSlotHolder> }> = {
    "the session still exists": { facts: { table: UNRELATED, session: "exists" } },
    "the session cannot be read": { facts: { table: UNRELATED, session: "denied" } },
    "a container's view of the cgroups": { facts: { table: UNRELATED, init: "0::/../../../init.scope\n" } },
    "a readable process carries the marker": { facts: withProcess({ start: 700, environ: marker(held) }) },
    "an unreadable systemd-run job of the user": { facts: denied("0::/user.slice/user-1000.slice/user@1000.service/app.slice/run-x.scope") },
    "an unreadable system job scope": { facts: denied("0::/system.slice/run-x.scope") },
    "an unreadable process with an unreadable cgroup": { facts: denied(DENIED) },
    "a scope that is not a login session": { facts: { table: UNRELATED }, fields: { cgroupScope: { path: "/system.slice/run-x.scope", dedicated: false } } },
    "a record without the marker identity": { facts: { table: UNRELATED }, fields: { workIdentity: undefined, heartbeatIntervalMs: TEST_SLOT_HEARTBEAT_MS } },
    "another pid namespace": { facts: { table: UNRELATED, pidNs: "ns-2" } },
  };
  for (const [name, { facts, fields }] of Object.entries(cases)) {
    await t.test(name, st => {
      const f = fixture(st);
      f.write({ ...held, ...fields });
      for (let i = 0; i < 3; i += 1) {
        const run = f.poll(facts);
        assert.equal(run.lease.outcome, "wait_bound_exceeded", `${name}: ${run.lease.note}`);
        assert.equal(run.freed.length, 0, name);
        f.advance(SPACING);
      }
      assert.equal(JSON.parse(readFileSync(f.path(1), "utf8")).ownerNonce, "nonce-dead");
    });
  }
  await t.test("a fresh beat", st => {
    const f = fixture(st);
    f.write(holder(f.clock.now(), { heartbeatAt: f.clock.iso() }));
    for (let i = 0; i < 3; i += 1) {
      assert.equal(f.poll({ table: UNRELATED }).lease.outcome, "wait_bound_exceeded");
      f.advance(SPACING);
    }
  });
  await t.test("another boot proves nothing to the probe", () => {
    const evidence = probeReservedTree(held, probeHost({ table: UNRELATED, bootId: "boot-2" }));
    assert.equal(evidence.state, "unknown");
    assert.equal(evidence.quiescentScan, undefined);
  });
});
