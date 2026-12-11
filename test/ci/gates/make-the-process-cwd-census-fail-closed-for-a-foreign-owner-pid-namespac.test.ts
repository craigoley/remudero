// @not-a-rule-suite: this is a behavior test for the process cwd census, not a CI rule-suite or census-roster test.
// W1-T15613 — a sibling container sharing the worktrees root has its own pid namespace, so its live process is
// invisible to this `/proc`; an empty scan then proves nothing and the census must answer `unknown`, never `clear`.
import assert from "node:assert/strict";
import { mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  describeProcessCwdProbe,
  readBoundedProcessCwdCensus,
  type OwnerPidNsRead,
  type ProcessCwdCensusDeps,
} from "#src/lib/process-cwd-census.js";

const OWNER = "/fleet/worktrees/fix-W1-T1-1";
const OWN_NS = "pid:[4026531836]";
const SIBLING_NS = "pid:[4026532999]";

function emptyTable(owner: OwnerPidNsRead | undefined, ownNs: string | null = OWN_NS): ProcessCwdCensusDeps {
  const pending = ["10"];
  return {
    readNextPid: () => pending.shift() ?? null,
    readCwd: () => "/elsewhere",
    readOwnPidNs: () => ownNs ?? undefined,
    ...(owner ? { readOwnerPidNs: () => owner } : {}),
  };
}

test("W1-T15613 criterion 1: a sibling namespace owner lock makes the census unknown, never clear", () => {
  const census = readBoundedProcessCwdCensus(OWNER, emptyTable({ kind: "namespace", pidNs: SIBLING_NS }));
  assert.equal(census.state, "unknown");
  assert.equal(census.state === "unknown" && census.reason, "foreign_pid_namespace");
});

test("W1-T15613 criterion 2: a namespace-less owner lock fails the census closed", () => {
  const census = readBoundedProcessCwdCensus(OWNER, emptyTable({ kind: "namespaceless" }));
  assert.equal(census.state, "unknown");
  assert.equal(census.state === "unknown" && census.reason, "foreign_pid_namespace");
});

test("W1-T15613 criterion 3: the decline row names foreign_pid_namespace and the lock's namespace", () => {
  const foreign = readBoundedProcessCwdCensus(OWNER, emptyTable({ kind: "namespace", pidNs: SIBLING_NS }));
  const row = describeProcessCwdProbe(foreign);
  assert.ok(row?.includes("foreign_pid_namespace"), String(row));
  assert.ok(row?.includes(SIBLING_NS), String(row));
  const bare = describeProcessCwdProbe(readBoundedProcessCwdCensus(OWNER, emptyTable({ kind: "namespaceless" })));
  assert.equal(bare, "foreign_pid_namespace owner_pid_ns=none");
});

test("W1-T15613 criterion 4: legacy census behavior is preserved without a foreign namespace", () => {
  assert.equal(readBoundedProcessCwdCensus(OWNER, emptyTable({ kind: "absent" })).state, "clear");
  assert.equal(readBoundedProcessCwdCensus(OWNER, emptyTable({ kind: "namespace", pidNs: OWN_NS })).state, "clear");
  assert.equal(readBoundedProcessCwdCensus(OWNER, emptyTable(undefined)).state, "clear");
  const occupied = readBoundedProcessCwdCensus(OWNER, { ...emptyTable({ kind: "absent" }), readCwd: () => `${OWNER}/src` });
  assert.deepEqual(occupied, { state: "occupied", scanned: 1, pid: 10 });
});

test("W1-T15613 criterion 5: an unreadable own namespace keeps the prior census result", () => {
  for (const owner of [{ kind: "namespace", pidNs: SIBLING_NS }, { kind: "namespaceless" }] as const) {
    assert.equal(readBoundedProcessCwdCensus(OWNER, emptyTable(owner, null)).state, "clear");
  }
});

test("W1-T15613 criterion 1: the default readers judge a real sibling lock file against the real /proc namespace", () => {
  const dir = mkdtempSync(join(tmpdir(), "cwd-census-ns-"));
  try {
    const owner = join(dir, "fix-owner");
    writeFileSync(`${owner}.lock`, JSON.stringify({ pid: 1, pidNs: SIBLING_NS }));
    const foreign = readBoundedProcessCwdCensus(owner);
    assert.equal(foreign.state === "unknown" && foreign.reason, "foreign_pid_namespace");
    assert.equal(foreign.ownerPidNs, SIBLING_NS);
    writeFileSync(`${owner}.lock`, JSON.stringify({ pid: 1 }));
    const bare = readBoundedProcessCwdCensus(owner);
    assert.equal(bare.state === "unknown" && bare.reason, "foreign_pid_namespace");
    writeFileSync(`${owner}.lock`, "{torn");
    const torn = readBoundedProcessCwdCensus(owner);
    assert.equal(torn.state === "unknown" && torn.reason, "foreign_pid_namespace");
    const ownNs = readlinkSync("/proc/self/ns/pid");
    writeFileSync(`${owner}.lock`, JSON.stringify({ pid: 1, pidNs: ownNs }));
    const same = readBoundedProcessCwdCensus(owner);
    assert.ok(same.state !== "unknown" || same.reason !== "foreign_pid_namespace", JSON.stringify(same));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
