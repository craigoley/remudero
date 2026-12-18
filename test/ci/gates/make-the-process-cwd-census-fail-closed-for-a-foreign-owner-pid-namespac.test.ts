// @not-a-rule-suite: this file exercises process cwd census behavior.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  describeProcessCwdProbe,
  readBoundedProcessCwdCensus,
  type ProcessCwdCensusDeps,
  type UnreadableCwdDetail,
} from "#src/lib/process-cwd-census.js";

const ownerPath = "/fleet/worktrees/sweep-W1-T15613-1";
const ownNs = "pid:[4026531836]";
const siblingNs = "pid:[4026532999]";
const foreignOwner = { kind: "namespace", pidNs: siblingNs } as const;
const namespacelessOwner = { kind: "namespaceless" } as const;

function onePid(readCwd: (pid: string) => string): ProcessCwdCensusDeps {
  const pids = ["10"];
  return { readNextPid: () => pids.shift() ?? null, readCwd, clock: { now: () => 0 } };
}

test("a sibling namespace owner lock makes the census unknown, never clear", () => {
  assert.deepEqual(readBoundedProcessCwdCensus(ownerPath, {
    ...onePid(() => "/elsewhere"),
    readOwnerPidNs: () => foreignOwner,
    readOwnPidNs: () => ownNs,
  }), { state: "unknown", scanned: 0, reason: "foreign_pid_namespace", ownerPidNs: siblingNs });
});

test("a namespace-less owner lock fails the census closed", () => {
  assert.deepEqual(readBoundedProcessCwdCensus(ownerPath, {
    ...onePid(() => "/elsewhere"),
    readOwnerPidNs: () => namespacelessOwner,
    readOwnPidNs: () => ownNs,
  }), { state: "unknown", scanned: 0, reason: "foreign_pid_namespace", ownerPidNs: null });
});

test("the decline row names foreign_pid_namespace and the lock's namespace", () => {
  for (const [owner, expected] of [[foreignOwner, siblingNs], [namespacelessOwner, "none"]] as const) {
    const census = readBoundedProcessCwdCensus(ownerPath, {
      ...onePid(() => "/elsewhere"),
      readOwnerPidNs: () => owner,
      readOwnPidNs: () => ownNs,
    });
    assert.equal(describeProcessCwdProbe(census), `foreign_pid_namespace owner_pid_ns=${expected}`);
  }
});

test("legacy census behavior is preserved without a foreign namespace", () => {
  for (const owner of [{ kind: "absent" }, { kind: "namespace", pidNs: ownNs }] as const) {
    const paths: string[] = [];
    let detail: UnreadableCwdDetail | undefined;
    const ownership = {
      readOwnerPidNs: (path: string) => { paths.push(path); return owner; },
      readOwnPidNs: () => ownNs,
    };
    assert.deepEqual(readBoundedProcessCwdCensus(ownerPath, {
      ...onePid(() => "/elsewhere"), ...ownership,
    }), { state: "clear", scanned: 1 });
    assert.deepEqual(readBoundedProcessCwdCensus(ownerPath, {
      ...onePid(() => join(ownerPath, "src")), ...ownership,
    }), { state: "occupied", scanned: 1, pid: 10 });
    assert.deepEqual(readBoundedProcessCwdCensus(ownerPath, {
      ...onePid(() => { throw Object.assign(new Error("denied cwd"), { code: "EACCES" }); }),
      ...ownership,
      onUnreadable: (value) => { detail = value; },
    }), { state: "unknown", scanned: 1, reason: "cwd_unreadable" });
    assert.deepEqual(detail, { pid: 10, errno: "EACCES", uid: "unreadable" });
    assert.deepEqual(paths, [ownerPath, ownerPath, ownerPath]);
  }
});

test("an unreadable own namespace keeps the prior census result", () => {
  for (const owner of [foreignOwner, namespacelessOwner]) {
    let reads = 0;
    const ownership = {
      readOwnerPidNs: () => owner,
      readOwnPidNs: () => {
        reads += 1;
        throw Object.assign(new Error("denied namespace"), { code: "EACCES" });
      },
    };
    assert.deepEqual(readBoundedProcessCwdCensus(ownerPath, {
      ...onePid(() => "/elsewhere"), ...ownership,
    }), { state: "clear", scanned: 1 });
    assert.deepEqual(readBoundedProcessCwdCensus(ownerPath, {
      ...onePid(() => ownerPath), ...ownership,
    }), { state: "occupied", scanned: 1, pid: 10 });
    assert.equal(reads, 2);
  }
});

test("the default census reads the sibling run lock and the kernel namespace", (t: TestContext) => {
  if (!existsSync("/proc/self/ns/pid")) return t.skip("host has no procfs pid namespace");
  const root = mkdtempSync(join(tmpdir(), "rmd-cwd-census-ns-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const owner = join(root, "worktree");
  const lockPath = `${owner}.lock`;
  const runLock = { pid: process.pid, run_id: "sweep-W1-T15613", startedAt: new Date().toISOString() };
  const localNs = readlinkSync("/proc/self/ns/pid");
  const foreignNs = localNs === siblingNs ? ownNs : siblingNs;
  mkdirSync(owner);

  assert.deepEqual(readBoundedProcessCwdCensus(owner, { wallMs: -1 }),
    { state: "unknown", scanned: 0, reason: "wall_bound" });
  writeFileSync(lockPath, JSON.stringify({ ...runLock, pidNs: localNs }));
  assert.deepEqual(readBoundedProcessCwdCensus(owner, { wallMs: -1 }),
    { state: "unknown", scanned: 0, reason: "wall_bound" });
  writeFileSync(lockPath, JSON.stringify({ ...runLock, pidNs: foreignNs }));
  assert.deepEqual(readBoundedProcessCwdCensus(owner),
    { state: "unknown", scanned: 0, reason: "foreign_pid_namespace", ownerPidNs: foreignNs });
  for (const raw of [JSON.stringify(runLock), "{torn"]) {
    writeFileSync(lockPath, raw);
    assert.deepEqual(readBoundedProcessCwdCensus(owner),
      { state: "unknown", scanned: 0, reason: "foreign_pid_namespace", ownerPidNs: null });
  }
  rmSync(lockPath);
  mkdirSync(lockPath);
  assert.deepEqual(readBoundedProcessCwdCensus(owner),
    { state: "unknown", scanned: 0, reason: "foreign_pid_namespace", ownerPidNs: null });
});
