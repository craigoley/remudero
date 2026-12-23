// A fix round's checkout outlived a restart of its container. The restart gave the daemon a new pid namespace, so
// the cwd census answered `foreign_pid_namespace` for good and every later fix of that pull request was refused.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  readBoundedProcessCwdCensus,
  readContainerId,
  readWholeContainerId,
  type ProcessCwdCensusDeps,
} from "#src/lib/process-cwd-census.js";
import { readRunLock, runLockRecord, writeRunLock } from "#src/lib/worker.js";

const BEFORE = "pid:[4026532551]";
const AFTER = "pid:[4026532407]";
const HERE = "a".repeat(64);
const SIBLING = "b".repeat(64);
const owner = "/fleet/worktrees/sweep-W1-T1-1";
const mountinfo = (id: string) =>
  `812 790 8:1 /var/lib/docker/containers/${id}/hostname /etc/hostname rw,relatime - ext4 /dev/root rw\n`;
const WHOLE = "         0          0 4294967295\n";
const SANDBOX = "      1000       1000          1\n";

function census(containerId: string | undefined, own: string | undefined, cwd = "/elsewhere") {
  const pids = ["10"];
  const deps: ProcessCwdCensusDeps = {
    readNextPid: () => pids.shift() ?? null,
    readCwd: () => cwd,
    clock: { now: () => 0 },
    readOwnerPidNs: () => ({ kind: "namespace", pidNs: BEFORE, ...(containerId ? { containerId } : {}) }),
    readOwnPidNs: () => AFTER,
    readOwnContainerId: () => own,
  };
  return readBoundedProcessCwdCensus(owner, deps);
}
const refused = { state: "unknown", scanned: 0, reason: "foreign_pid_namespace", ownerPidNs: BEFORE };

test("W1-T18110 criterion 1: a checkout this container left behind before its restart is scanned, and reads clear when nothing works in it", () => {
  assert.deepEqual(census(HERE, HERE), { state: "clear", scanned: 1 });
});

test("W1-T18110 criterion 2: a process still working in that checkout keeps it occupied after a restart", () => {
  assert.deepEqual(census(HERE, HERE, join(owner, "src")), { state: "occupied", scanned: 1, pid: 10 });
});

test("W1-T18110 criterion 3: invariant:sibling-stays-foreign — a sibling container, an unnamed container or an unproven view still answers unknown", () => {
  assert.deepEqual(census(SIBLING, HERE), refused);
  assert.deepEqual(census(undefined, HERE), refused);
  assert.deepEqual(census(HERE, undefined), refused);
  assert.deepEqual(census(undefined, undefined), refused);
});

test("W1-T18110 criterion 4: only a process that sees the whole container may use its container id to scan", () => {
  const reader = (uidMap: string, mounts: string) => (path: string) => {
    if (path === "/proc/self/uid_map") return uidMap;
    if (path === "/proc/self/mountinfo") return mounts;
    throw new Error(`unexpected read ${path}`);
  };
  const denied = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
  assert.equal(readContainerId(reader(SANDBOX, mountinfo(HERE))), HERE);
  assert.equal(readContainerId(reader(WHOLE, "24 1 8:1 / / rw - ext4 /dev/root rw\n")), undefined);
  assert.equal(readContainerId(denied), undefined);
  assert.equal(readWholeContainerId(reader(WHOLE, mountinfo(HERE))), HERE);
  assert.equal(readWholeContainerId(reader(SANDBOX, mountinfo(HERE))), undefined);
  assert.equal(readWholeContainerId(denied), undefined);
});

test("W1-T18110 criterion 5: a run lock names its writer's container, and the census reads it back from the lock file", () => {
  const info = { pid: 7, run_id: "work-fix-dispatch-W1-T1-1", startedAt: "2026-12-23T02:35:10.156Z" };
  const lock = runLockRecord(info, () => BEFORE, () => HERE);
  assert.deepEqual(lock, { ...info, pidNs: BEFORE, containerId: HERE });
  assert.deepEqual(runLockRecord({ ...info, pidNs: AFTER }, () => BEFORE, () => HERE), { ...info, pidNs: AFTER },
    "a namespace the caller names is not paired with this process's container");
  assert.deepEqual(runLockRecord(info, () => undefined, () => HERE), info, "off Linux nothing is invented");

  const root = mkdtempSync(join(tmpdir(), "rmd-restarted-container-"));
  try {
    const tree = join(root, "sweep-W1-T1-1");
    mkdirSync(tree);
    const read = (own: string) => readBoundedProcessCwdCensus(tree, {
      readOwnPidNs: () => AFTER, readOwnContainerId: () => own, wallMs: -1,
    });
    writeRunLock(tree, lock);
    assert.deepEqual(readRunLock(tree), { kind: "live", info: lock });
    // Past the namespace check the scan starts, and its spent time bound (or an absent /proc) ends it.
    const scanned = read(HERE);
    assert.equal(scanned.state, "unknown");
    assert.notEqual("reason" in scanned && scanned.reason, "foreign_pid_namespace");
    assert.deepEqual(read(SIBLING), refused);
    writeFileSync(`${tree}.lock`, JSON.stringify({ ...lock, containerId: 5 }));
    assert.deepEqual(read(HERE), refused, "a malformed container id names nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
