// W1-T15479: a static stage whose own peak exceeds the host's total memory is decided at once, not held to the wait bound.
// OBSERVED 2026-12-01 08:58Z on the fleet host: a fix child's typecheck waited with needMiB 33792 on a host whose MemTotal is
// 32086 MiB, holding the fix-dispatch key for the 45-minute wait bound before it ran anyway. Every reading here is injected.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { admitStaticWork, readMemoryTotal, type StaticAdmission, type TestSlotOptions } from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MiB = 1024 ** 2;
const MEM_TOTAL = 32086 * MiB;
const NS = "pid:[4026531836]";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15479-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows: Record<string, unknown>[] = [];
  let sleeps = 0;
  const admit = (memoryBytes: number, extra: Partial<TestSlotOptions> = {}): StaticAdmission => {
    const admission = admitStaticWork("typecheck:fix-child", {
      dir, platform: "linux", memoryBytes, memoryHeadroom: () => 10046 * MiB, memoryTotal: () => MEM_TOTAL, waitBoundMs: 0,
      sleep: () => { sleeps += 1; },
      hostname: () => "fleet-host", bootId: () => "boot", pidNamespace: () => NS, isPidAlive: () => true,
      processStartScan: () => ({ complete: false, reason: "not the initial pid namespace" }),
      log: line => rows.push(JSON.parse(line)), ...extra,
    });
    t.after(() => admission.release());
    return admission;
  };
  /** A live slot holder on this host and namespace: its peak counts, and it may end. */
  const holder = (memoryBytes: number) => writeFileSync(join(dir, "slot-1.json"), JSON.stringify({
    pid: process.pid, host: "fleet-host", bootId: "boot", pidNs: NS, startedAt: ago(1_000), heartbeatAt: ago(1_000),
    label: "suite", memoryBytes }), { mode: 0o644 });
  return { rows, admit, holder, sleeps: () => sleeps };
}

test("W1-T15479 criterion 1: a stage whose own peak is over MemTotal is decided on its first poll and never sleeps", (t) => {
  const f = fixture(t);
  const admission = f.admit(33792 * MiB, { waitBoundMs: 45 * 60_000 });
  assert.equal(admission.outcome, "exceeds_host_memory", admission.note);
  assert.equal(admission.executionAllowed, true);
  assert.match(admission.note, /this stage's peak 33792 MiB is over MemTotal 32086 MiB/);
  assert.equal(f.sleeps(), 0, "THE CLAIM: no wait, since no wait can make it fit");
  assert.deepEqual(f.rows.filter(row => row.step === "test_slot.static_exceeds_host"),
    [{ step: "test_slot.static_exceeds_host", label: "typecheck:fix-child", memoryMiB: 33792, memTotalMiB: 32086 }]);
  assert.equal(f.rows.some(row => row.step === "test_slot.static_waiting"), false);
});

test("W1-T15479 criterion 1: the default reader is MemTotal from /proc/meminfo on Linux only", () => {
  const meminfo = "MemTotal:       32855932 kB\nMemFree:         1000000 kB\nMemAvailable:   10287616 kB\n";
  assert.equal(readMemoryTotal(() => meminfo, "linux"), 32855932 * 1024);
  assert.equal(readMemoryTotal(() => meminfo, "darwin"), undefined);
  assert.equal(readMemoryTotal(() => "MemFree: 1 kB\n", "linux"), undefined);
  assert.equal(readMemoryTotal(() => { throw new Error("ENOENT"); }, "linux"), undefined);
  if (process.platform === "linux") assert.ok((readMemoryTotal() ?? 0) > 0, "the real host reads a MemTotal");
});

test("W1-T15479 criterion 2: a peak at or under MemTotal waits as before", (t) => {
  const f = fixture(t);
  f.holder(30000 * MiB);
  const admission = f.admit(MEM_TOTAL);
  assert.equal(admission.outcome, "wait_bound_exceeded", admission.note);
  assert.equal(f.rows.some(row => row.step === "test_slot.static_exceeds_host"), false);
});

test("W1-T15479 criterion 2: a need over MemTotal only because of other holders' peaks still waits", (t) => {
  const f = fixture(t);
  f.holder(30000 * MiB);
  const admission = f.admit(3584 * MiB);
  assert.equal(admission.outcome, "wait_bound_exceeded", admission.note);
  assert.equal(f.rows.some(row => row.step === "test_slot.static_exceeds_host"), false);
});

test("W1-T15479 criterion 2: an unreadable or non-Linux MemTotal decides nothing", (t) => {
  for (const extra of [{ memoryTotal: () => undefined }, { memoryTotal: () => Number.NaN }, { memoryTotal: undefined, platform: "darwin" as const }]) {
    const f = fixture(t);
    f.holder(30000 * MiB);
    const admission = f.admit(33792 * MiB, extra);
    assert.notEqual(admission.outcome, "exceeds_host_memory", `${JSON.stringify(extra)}: ${admission.note}`);
    assert.equal(f.rows.some(row => row.step === "test_slot.static_exceeds_host"), false);
  }
});
