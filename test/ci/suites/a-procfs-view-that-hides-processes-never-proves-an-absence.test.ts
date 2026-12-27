/**
 * W1-T17075 — a scanner's "no such start", "no live owner" or "no marker carrier" is only as complete as its /proc
 * listing. A hidepid mount can hide other users' processes while pid 1 stays listed (the reader may own pid 1), so
 * the listed-pid-1 check alone does not prove the listing whole.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  INITIAL_PID_NAMESPACE, scanProcessStarts, scanRecordedOwner, scanReservationMarkers, verifyProcfsView,
  type ReservedTreeProbeHost, type TestSlotHolder,
} from "#src/lib/test-slot.js";

const OWNER_NS = "pid:[4026532935]";
const failure = (code: string) => Object.assign(new Error(code), { code });
const stat = (start: string) => `42 (proc with ) spaces) S ${Array(18).fill("0").join(" ")} ${start}\n`;
const mounts = (superOptions = "rw", mountOptions = "rw,nosuid,nodev,noexec,relatime") => [
  "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
  `22 29 0:21 / /proc ${mountOptions} shared:13 - proc proc ${superOptions}`,
  "30 22 0:40 / /proc/sys/fs/binfmt_misc rw - binfmt_misc none rw",
].join("\n") + "\n";
const held: TestSlotHolder = {
  pid: 18, host: "daemon-container", bootId: "boot", pidNs: OWNER_NS, processStart: "proc:155563263",
  startedAt: "2026-11-15T09:00:00Z", heartbeatAt: "2026-11-15T09:00:00Z", label: "project-preflight", ownerNonce: "owner",
};

/** An initial-namespace waiter whose listing shows pid 1 and one later process that is not the owner. */
function host(mountinfo: () => string): ReservedTreeProbeHost {
  const proc: Record<string, string> = {
    "/proc/self/ns/pid": INITIAL_PID_NAMESPACE, "/proc/self/status": "Name:\twaiter\nNSpid:\t77\n",
    "/proc/1/stat": stat("200"), "/proc/43/stat": stat("155563300"), "/proc/43/environ": "PATH=/bin\0",
  };
  return {
    platform: "linux", bootId: "boot", list: () => ["self", "1", "43"], mountinfo,
    read: path => {
      const value = proc[path];
      if (value === undefined) throw failure("ENOENT");
      return value;
    },
  };
}
const HIDDEN = () => mounts("rw,hidepid=invisible");
const HIDDEN_REASON = /procfs view unverified: \/proc is mounted with hidepid=invisible/;

function refusal(mountinfo: () => string): string {
  const verdict = verifyProcfsView({ mountinfo });
  assert.equal(verdict.complete, false, JSON.stringify(verdict));
  return verdict.complete ? "" : verdict.reason;
}

test("W1-T17075: a /proc mount with hidepid=2 is refused as an unverified view", () => {
  assert.match(refusal(() => mounts("rw,hidepid=2")), /hidepid=2/);
  // Any hiding value, in either option list, and on any of several mounts at /proc.
  for (const value of ["1", "4", "noaccess", "invisible", "ptraceable"]) {
    assert.match(refusal(() => mounts(`rw,hidepid=${value}`)), new RegExp(`hidepid=${value}`));
  }
  assert.match(refusal(() => mounts("rw", "rw,hidepid=2")), /hidepid=2/);
  assert.match(refusal(() => mounts() + "31 22 0:50 / /proc rw - proc proc rw,hidepid=2\n"), /hidepid=2/);
  // A /proc line that cannot be parsed is not proof either.
  assert.match(refusal(() => "22 29 0:21 / /proc rw\n"), /malformed mountinfo line for \/proc/);
});

test("W1-T17075: a mount table with no /proc mount is refused as an unverified view", () => {
  for (const table of ["", "29 1 8:1 / / rw - ext4 /dev/sda1 rw\n", "30 29 0:40 / /proc/sys rw - proc proc rw\n"]) {
    assert.match(refusal(() => table), /no mount at \/proc/);
  }
});

test("W1-T17075: an unreadable mount table is refused as an unverified view", () => {
  assert.match(refusal(() => { throw failure("EACCES"); }), /mount table unreadable: .*EACCES/);
});

test("W1-T17075: an unrestricted /proc is accepted as a verified view", () => {
  for (const options of ["rw", "rw,hidepid=0", "rw,hidepid=off"]) {
    assert.deepEqual(verifyProcfsView({ mountinfo: () => mounts(options) }), { complete: true }, options);
  }
  // Stacked unhidden mounts are not refused here: that would change verdicts this check must keep.
  assert.deepEqual(verifyProcfsView({ mountinfo: () => mounts() + "31 22 0:50 / /proc rw - proc proc rw\n" }), { complete: true });
});

test("W1-T17075: the default mount table seam reads this host's /proc/self/mountinfo", { skip: process.platform !== "linux" }, () => {
  const hides = readFileSync("/proc/self/mountinfo", "utf8").split("\n")
    .some(line => line.split(" ")[4] === "/proc" && /hidepid=(?!0\b|off\b)/.test(line));
  assert.equal(verifyProcfsView({}).complete, !hides);
});

test("W1-T17075: scanProcessStarts is incomplete on a hidepid /proc even when pid 1 is listed", () => {
  const scan = scanProcessStarts(host(HIDDEN));
  assert.equal(scan.complete, false);
  assert.match(scan.complete ? "" : scan.reason, HIDDEN_REASON);
});

test("W1-T17075: scanReservationMarkers is incomplete on a hidepid /proc even when pid 1 is listed", () => {
  const scan = scanReservationMarkers(held, host(HIDDEN));
  assert.equal(scan.complete, false);
  assert.match(scan.complete ? "" : scan.reason, HIDDEN_REASON);
});

test("W1-T17075: scanRecordedOwner is incomplete on a hidepid /proc even when pid 1 is listed", () => {
  const scan = scanRecordedOwner(held, host(HIDDEN));
  assert.equal(scan.complete, false);
  assert.match(scan.complete ? "" : scan.reason, HIDDEN_REASON);
});

test("W1-T17075: an unrestricted /proc keeps every scanner verdict", () => {
  let tableReads = 0;
  const open = host(() => { tableReads += 1; return mounts(); });
  assert.deepEqual(scanProcessStarts(open), { complete: true, starts: new Set(["proc:200", "proc:155563300"]) });
  assert.deepEqual(scanReservationMarkers(held, open), { complete: true, scanned: 1, carriers: [] });
  assert.deepEqual(scanRecordedOwner(held, open), { complete: true, live: false });
  assert.equal(tableReads, 3, "each scanner asked the mount table before it claimed an absence");
});
