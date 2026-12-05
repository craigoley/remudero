// @not-a-rule-suite: a process-cwd utility fixture, not a CI rule suite
// W1-T11659 — MEASURED on the Azure worker host: pid 1220, `/usr/lib/systemd/systemd --user`, uid 1000, PPID 1,
// made the census answer `unknown` (`cwd_unreadable ... uid=same walk=reached_init`) for the whole owner recovery.
// Only that exactly-identified manager, and (W1-T15026) its exactly-identified `(sd-pam)` helper, are skipped;
// every other unreadable same-uid pid stays fail-closed.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeProcessCwdProbe,
  readBoundedProcessCwdCensus,
  type ProcessCwdCensusDeps,
  type UnreadableCwdDetail,
} from "#src/lib/process-cwd-census.js";

const OWNER = "/fleet/worktrees/fix-W1-T1-1";
const UID = 1000;
const MANAGER_ARGV = "/usr/lib/systemd/systemd\0--user\0";
const MANAGER_CGROUP = `0::/user.slice/user-${UID}.slice/user@${UID}.service/init.scope\n`;

interface FakeProc {
  cwd?: string;
  errno?: string;
  uid?: number;
  ppid?: number;
  cmdline?: string | "unreadable";
  cgroup?: string | "unreadable";
}

function denied(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function manager(over: Partial<FakeProc> = {}): FakeProc {
  return { errno: "EACCES", uid: UID, ppid: 1, cmdline: MANAGER_ARGV, cgroup: MANAGER_CGROUP, ...over };
}

function table(procs: Record<string, FakeProc>, seen: UnreadableCwdDetail[] = []): ProcessCwdCensusDeps {
  const pending = Object.keys(procs);
  return {
    readNextPid: () => pending.shift() ?? null,
    readCwd: (pid) => {
      const p = procs[pid];
      if (!p) throw denied("ENOENT");
      if (p.errno) throw denied(p.errno);
      return p.cwd ?? "/";
    },
    readStatus: (pid) => {
      const p = procs[pid];
      if (!p) throw denied("ENOENT");
      return [
        "Name:\tfake",
        ...(p.uid === undefined ? [] : [`Uid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}`]),
        ...(p.ppid === undefined ? [] : [`PPid:\t${p.ppid}`]),
      ].join("\n");
    },
    readCmdline: (pid) => {
      const c = procs[pid]?.cmdline;
      if (c === undefined || c === "unreadable") throw denied("EACCES");
      return c;
    },
    readCgroup: (pid) => {
      const c = procs[pid]?.cgroup;
      if (c === undefined || c === "unreadable") throw denied("EACCES");
      return c;
    },
    ownUid: UID,
    clock: { now: () => 0 },
    onUnreadable: (d) => seen.push(d),
  };
}

test("a verified per-user systemd manager is skipped and the census reaches clear", () => {
  const census = readBoundedProcessCwdCensus(OWNER, table({ "1220": manager(), "40": { cwd: "/tmp" } }));
  assert.equal(census.state, "clear");
  assert.equal(census.skippedUserManagers, 1);
  assert.equal(describeProcessCwdProbe(census), "clear skipped_user_manager=1");
});

test("a verified per-user systemd manager is skipped under a nested init", () => {
  const census = readBoundedProcessCwdCensus(OWNER, table({ "1220": manager({ ppid: 2 }) }));
  assert.equal(census.state, "clear");
  assert.equal(census.skippedUserManagers, 1);
});

test("a same-uid child under the owner path stays occupied beside a skipped manager", () => {
  const census = readBoundedProcessCwdCensus(OWNER, table({
    "1220": manager(),
    "1300": { cwd: `${OWNER}/src`, uid: UID, ppid: 1220 },
  }));
  assert.equal(census.state, "occupied");
  assert.equal((census as { pid: number }).pid, 1300);
  assert.equal(census.skippedUserManagers, 1);
});

test("an unreadable cwd under a manager-shaped parent is still unknown", () => {
  const seen: UnreadableCwdDetail[] = [];
  const census = readBoundedProcessCwdCensus(OWNER, table({
    "1220": manager(),
    "1300": { errno: "EACCES", uid: UID, ppid: 1220 },
  }, seen));
  assert.equal(census.state, "unknown");
  assert.equal(seen[0]?.pid, 1300);
});

// W1-T15026: systemd renames the manager's PAM helper over the original argv area, so the kernel reports the
// name padded with the zeroed remainder of `/usr/lib/systemd/systemd\0--user\0`.
const PAM_HELPER_ARGV = `(sd-pam)${"\0".repeat(24)}`;

function pamHelper(over: Partial<FakeProc> = {}): FakeProc {
  return { errno: "EACCES", uid: UID, ppid: 1220, cmdline: PAM_HELPER_ARGV, cgroup: MANAGER_CGROUP, ...over };
}

test("W1-T15026 the verified manager's (sd-pam) helper is skipped and the census reaches clear", () => {
  const seen: UnreadableCwdDetail[] = [];
  const census = readBoundedProcessCwdCensus(OWNER, table({ "1220": manager(), "1221": pamHelper(), "40": { cwd: "/tmp" } }, seen));
  assert.equal(census.state, "clear");
  assert.equal(census.skippedUserManagers, 2);
  assert.deepEqual(seen, []);
});

test("W1-T15026 a skipped (sd-pam) helper never hides a same-uid occupant", () => {
  const census = readBoundedProcessCwdCensus(OWNER, table({
    "1220": manager(),
    "1221": pamHelper(),
    "1300": { cwd: `${OWNER}/nested`, uid: UID, ppid: 1220 },
  }));
  assert.equal(census.state, "occupied");
  assert.equal((census as { pid: number }).pid, 1300);
});

const PAM_HELPER_NEAR_MATCHES: Array<[string, Record<string, FakeProc>]> = [
  ["renamed to something else", { "1220": manager(), "1221": pamHelper({ cmdline: "(sd-pam)x\0" }) }],
  ["argv not padded with NULs", { "1220": manager(), "1221": pamHelper({ cmdline: "(sd-pam) --user" }) }],
  ["unreadable cmdline", { "1220": manager(), "1221": pamHelper({ cmdline: "unreadable" }) }],
  ["another cgroup", { "1220": manager(), "1221": pamHelper({ cgroup: `0::/user.slice/user-${UID}.slice/session-3.scope\n` }) }],
  ["unreadable cgroup", { "1220": manager(), "1221": pamHelper({ cgroup: "unreadable" }) }],
  // A higher parent pid, so the scan meets the helper first and the parent's own unreadability is not what answers.
  ["parent is not a manager", { "1221": pamHelper({ ppid: 1500 }), "1500": manager({ cmdline: "bash\0" }) }],
  ["parent is a near-match manager", {
    "1221": pamHelper({ ppid: 1500 }), "1500": manager({ cmdline: "/usr/lib/systemd/systemd\0--system\0" }),
  }],
  ["parent on another uid", { "1220": manager({ uid: 0 }), "1221": pamHelper() }],
  ["parent exited", { "1221": pamHelper() }],
  ["parent is init", { "1221": pamHelper({ ppid: 1 }) }],
  ["no PPid", { "1220": manager(), "1221": pamHelper({ ppid: undefined }) }],
];

for (const [label, procs] of PAM_HELPER_NEAR_MATCHES) {
  test(`W1-T15026 a near-match (sd-pam) helper (${label}) stays unknown`, () => {
    const seen: UnreadableCwdDetail[] = [];
    const census = readBoundedProcessCwdCensus(OWNER, table(procs, seen));
    assert.equal(census.state, "unknown");
    assert.equal(seen[0]?.pid, 1221);
  });
}

const NEAR_MATCHES: Array<[string, Partial<FakeProc>]> = [
  ["wrong argv flag", { cmdline: "/usr/lib/systemd/systemd\0--system\0" }],
  ["wrong argv binary", { cmdline: "/usr/bin/systemd\0--user\0" }],
  ["extra argv", { cmdline: "/usr/lib/systemd/systemd\0--user\0--x\0" }],
  ["malformed argv", { cmdline: "/usr/lib/systemd/systemd --user" }],
  ["another uid's cgroup", { cgroup: "0::/user.slice/user-1001.slice/user@1001.service/init.scope\n" }],
  ["wrong cgroup leaf", { cgroup: `0::/user.slice/user-${UID}.slice/user@${UID}.service/app.slice\n` }],
  ["cgroup suffix", { cgroup: `0::/user.slice/user-${UID}.slice/user@${UID}.service/init.scope/x\n` }],
  ["cgroup v1 only", { cgroup: `1:name=systemd:/user.slice/user-${UID}.slice/user@${UID}.service/init.scope\n` }],
  ["ambiguous cgroup", { cgroup: `${MANAGER_CGROUP}0::/other\n` }],
  ["unreadable cmdline", { cmdline: "unreadable" }],
  ["unreadable cgroup", { cgroup: "unreadable" }],
];

for (const [name, over] of NEAR_MATCHES) {
  test(`a near-match manager (${name}) stays unknown`, () => {
    const census = readBoundedProcessCwdCensus(OWNER, table({ "1220": manager(over) }));
    assert.equal(census.state, "unknown");
    assert.equal(census.skippedUserManagers, undefined);
  });
}

test("a manager-shaped process on a foreign uid keeps its foreign skip", () => {
  const census = readBoundedProcessCwdCensus(OWNER, table({ "1220": manager({ uid: 0 }) }));
  assert.equal(census.state, "clear");
  assert.equal(census.skippedForeign, 1);
  assert.equal(census.skippedUserManagers, undefined);
});

test("a supplied process table with no identity readers never reads the real /proc", () => {
  const base = table({ "1220": manager() });
  const census = readBoundedProcessCwdCensus(OWNER, {
    readNextPid: base.readNextPid, readCwd: base.readCwd, readStatus: base.readStatus,
    ownUid: UID, clock: base.clock,
  });
  assert.equal(census.state, "unknown");
});
