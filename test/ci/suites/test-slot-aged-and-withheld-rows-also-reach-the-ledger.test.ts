/**
 * W1-T15113: a retained aged hold (`test_slot.owner_aged`) and a withheld reclaim (`test_slot.reclaim_withheld`)
 * printed one stdout line and nothing durable. Each now also writes one ledger row, once per observation key,
 * naming the slot path, the owner pid, the waiter pid and the reason. Every slot decision is unchanged.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  acquireTestSlot, TEST_SLOT_LEASE_MS, writeTestSlotLedgerRow,
  type TestSlotHolder, type TestSlotOptions,
} from "#src/lib/test-slot.js";

const NOW = Date.parse("2026-11-11T12:00:00.000Z");
const OWNER_UID = process.getuid?.() ?? 1000;
const WAITER_PID = 31337;

function tempDir(t: TestContext, label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15113-${label}-`));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dir + ".queue", { recursive: true, force: true });
  });
  return dir;
}

function waiter(dir: string, ledger: Record<string, unknown>[], extra: Partial<TestSlotOptions> = {}): TestSlotOptions {
  let now = NOW;
  return {
    dir, slots: 1, queue: false, waitBoundMs: 30, pollMs: 10, platform: "linux", pid: WAITER_PID,
    clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() },
    sleep: (ms: number) => { now += Math.max(1, ms); },
    hostname, bootId: () => "boot", pidNamespace: () => "pid:[waiter]", cgroupNamespace: () => "cgroup:[waiter]", isPidAlive: () => false,
    load: () => ({ cores: 8, load1: 0 }), memoryHeadroom: () => undefined,
    log: () => {}, say: () => {}, ledger: row => ledger.push(row), ...extra,
  };
}

test("W1-T15113 criterion 1: an aged hold and a withheld reclaim each write one ledger row through observeOnce", t => {
  // An aged foreign-namespace hold is retained and ledgered once across several polls.
  const agedDir = tempDir(t, "aged");
  const agedPath = join(agedDir, "slot-1.json");
  const aged: TestSlotHolder = {
    pid: 424242, host: hostname(), bootId: "boot", startedAt: new Date(NOW - 3 * 60 * 60_000).toISOString(),
    heartbeatAt: new Date(NOW - TEST_SLOT_LEASE_MS - 60_000).toISOString(), label: "aged owner", ownerNonce: "aged-owner",
    processStart: "proc:100", pidNs: "pid:[owner]", ownerUid: OWNER_UID,
  };
  writeFileSync(agedPath, JSON.stringify(aged), { mode: 0o644 });
  const agedRows: Record<string, unknown>[] = [];
  acquireTestSlot("aged waiter", waiter(agedDir, agedRows));
  const agedLedger = agedRows.filter(row => row.step === "test_slot.owner_aged");
  assert.equal(agedLedger.length, 1, "one ledger row per observation key, never one per poll");
  assert.equal(agedLedger[0]!.slot_path, agedPath);
  assert.equal(agedLedger[0]!.owner_pid, 424242);
  assert.equal(agedLedger[0]!.waiter_pid, WAITER_PID);
  assert.equal(agedLedger[0]!.reason, "retained: an aged foreign hold is UNKNOWN, never released by heartbeat age");
  assert.equal(agedLedger[0]!.slot, 1);
  assert.equal(agedLedger[0]!.ownerUid, OWNER_UID);

  // A dead owner whose tree cannot be proven quiescent keeps its slot, and the withheld reclaim is ledgered once.
  const withheldDir = tempDir(t, "withheld");
  const withheldPath = join(withheldDir, "slot-1.json");
  const beat = new Date(NOW - 60 * 60_000).toISOString();
  const withheld: TestSlotHolder = {
    pid: 515151, host: hostname(), bootId: "boot", pidNs: "pid:[waiter]", ownerUid: OWNER_UID, processStart: "proc:500",
    ownerNonce: "withheld-owner", startedAt: beat, heartbeatAt: beat, label: "dead owner", workIdentity: "reservation-marker-v1",
    concurrency: 1, heartbeatIntervalMs: 1_000,
  };
  writeFileSync(withheldPath, JSON.stringify(withheld), { mode: 0o644 });
  const before = readFileSync(withheldPath, "utf8");
  const withheldRows: Record<string, unknown>[] = [];
  const lease = acquireTestSlot("withheld waiter", waiter(withheldDir, withheldRows, {
    treeProbe: () => ({ state: "unknown", coverage: "none", reason: "fixture: the tree cannot be observed" }),
  }));
  assert.equal(lease.outcome, "wait_bound_exceeded", "the slot decision is unchanged: the hold is kept");
  assert.equal(readFileSync(withheldPath, "utf8"), before);
  const withheldLedger = withheldRows.filter(row => row.step === "test_slot.reclaim_withheld");
  assert.equal(withheldLedger.length, 1, "one ledger row per observation key, never one per poll");
  assert.equal(withheldLedger[0]!.slot_path, withheldPath);
  assert.equal(withheldLedger[0]!.owner_pid, 515151);
  assert.equal(withheldLedger[0]!.waiter_pid, WAITER_PID);
  assert.ok(String(withheldLedger[0]!.reason).length > 0, "the reason is named");
});

test("W1-T15113: a ledger writer that throws never changes a slot decision", t => {
  const dir = tempDir(t, "throws");
  const path = join(dir, "slot-1.json");
  writeFileSync(path, JSON.stringify({
    pid: 424242, host: hostname(), bootId: "boot", startedAt: new Date(NOW - 3 * 60 * 60_000).toISOString(),
    heartbeatAt: new Date(NOW - TEST_SLOT_LEASE_MS - 60_000).toISOString(), label: "aged owner", ownerNonce: "aged-owner",
    processStart: "proc:100", pidNs: "pid:[owner]", ownerUid: OWNER_UID,
  } satisfies TestSlotHolder), { mode: 0o644 });
  const stderr: string[] = [];
  const real = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (chunk: string | Uint8Array): boolean => { stderr.push(String(chunk)); return true; };
  try {
    const lease = acquireTestSlot("aged waiter", waiter(dir, [], { ledger: () => { throw new Error("ledger disk full"); } }));
    assert.equal(lease.outcome, "wait_bound_exceeded");
  } finally { (process.stderr as { write: unknown }).write = real; }
  assert.ok(stderr.some(line => line.includes("ledger disk full")), stderr.join(""));
});

test("W1-T15113: the default writer appends to the configured live ledger and writes nothing without a config", t => {
  const home = tempDir(t, "home");
  const root = join(home, "Remudero");
  const priorHome = process.env.HOME;
  t.after(() => { if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome; });
  process.env.HOME = home;
  writeTestSlotLedgerRow({ step: "test_slot.owner_aged", slot_path: "/x" });
  assert.throws(() => readFileSync(join(root, "state", "ledger.ndjson"), "utf8"), /ENOENT/, "no config, no ledger");

  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: process.execPath, root }), { mode: 0o600 });
  writeTestSlotLedgerRow({ step: "test_slot.owner_aged", slot_path: "/x", owner_pid: 7, waiter_pid: 8, reason: "why" });
  const lines = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.step, "test_slot.owner_aged");
  assert.equal(lines[0]!.owner_pid, 7);
  assert.equal(lines[0]!.waiter_pid, 8);
});
