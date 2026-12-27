import assert from "node:assert/strict";
import { test } from "node:test";

import { INITIAL_PID_NAMESPACE, probeRecordedPidNamespace, verifyProcfsView, type ProcfsView, type TestSlotHolder } from "#src/lib/test-slot.js";

const ownerNamespace = "pid:[4026532544]";
const holder: TestSlotHolder = {
  pid: 18,
  host: "previous-container",
  bootId: "boot",
  pidNs: ownerNamespace,
  processStart: "proc:100",
  startedAt: "2026-12-12T11:50:00.000Z",
  heartbeatAt: "2026-12-12T11:56:00.000Z",
  label: "old preflight",
};

const rootMount = "21 1 8:1 / / rw - ext4 /dev/sda1 rw\n";
const procMount = "22 21 0:22 / /proc rw - proc proc rw";
const provenView: ProcfsView = {
  mountinfo: `${rootMount}${procMount}\n`,
  procDev: "0:22",
  procMagic: 0x9fa0,
  selfLink: "77",
  selfPid: 77,
  selfStatus: "NSpid:\t77\n",
};

function probe(view: ProcfsView, waiterNamespace = INITIAL_PID_NAMESPACE) {
  return probeRecordedPidNamespace(holder, {
    platform: "linux",
    bootId: holder.bootId,
    procfsView: () => view,
    list: () => ["1"],
    read: path => {
      if (path === "/proc/self/ns/pid") return waiterNamespace;
      if (path === "/proc/self/status") return view.selfStatus;
      if (path === "/proc/1/ns/pid") return waiterNamespace;
      throw new Error(`unexpected procfs read: ${path}`);
    },
  });
}

test("W1-T17084 criterion 1: an unproven procfs view reads as procfs-view-unproven and names the host sweep remedy", () => {
  const hiddenView = { ...provenView, mountinfo: `${rootMount}${procMount},hidepid=2\n` };
  assert.deepEqual(probe(hiddenView), {
    state: "unknown",
    coverage: "pid-namespace-ended",
    reason: "procfs-view-unproven: /proc is mounted with hidepid=2: some processes are invisible; " +
      "recover this slot from a host-namespace sweep; the check is deliberately not loosened",
  });
});

test("W1-T17084 criterion 2: an own-procfs overlay is still unknown, never ended", () => {
  const overlaidView = {
    ...provenView,
    mountinfo: `${provenView.mountinfo}30 22 0:30 / /proc rw - proc proc rw\n`,
    procDev: "0:30",
  };
  const detail = "2 mounts at /proc: the pid root is overlaid or duplicated";
  assert.equal(verifyProcfsView(overlaidView), detail);
  for (const waiterNamespace of [INITIAL_PID_NAMESPACE, ownerNamespace]) {
    const result = probe(overlaidView, waiterNamespace);
    assert.equal(result.state, "unknown");
    assert.ok(result.reason.includes(detail), result.reason);
  }
});

test("W1-T17084 criterion 3: a proven procfs view keeps its probe result and reason", () => {
  assert.equal(verifyProcfsView(provenView), undefined);
  assert.deepEqual(probe(provenView), {
    state: "ended",
    coverage: "pid-namespace-ended",
    reason: "no process member in the recorded pid namespace after a complete scan",
  });
});
