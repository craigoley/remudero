/**
 * W1-T12890 — a pid namespace slot probe verifies its procfs view before treating a missing member as ended.
 *
 * A scan of /proc that finds no member of the recorded pid namespace proves the namespace ended only if /proc is
 * the waiter's own namespace and shows every process. A procfs from another namespace, a hidepid or subset mount,
 * a stacked or bind-mounted root, or a mount shadowing a pid entry shows a partial table, and a partial table finds
 * no member of a LIVE namespace too. Each such view leaves the probe unknown and the slot record byte-identical.
 * The procfs view is injected; one test reads this host's real one.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  INITIAL_PID_NAMESPACE, acquireTestSlot, probeRecordedPidNamespace, readProcfsView, verifyProcfsView,
  type ProcfsView, type ReservedTreeProbeHost, type TestSlotHolder, type TestSlotOptions,
} from "#src/lib/test-slot.js";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const OWNER_NS = "pid:[4026532544]";
const failure = (code: string) => Object.assign(new Error(code), { code });
const stat = (pid: string, start: string) => `${pid} (init) S ${Array(18).fill("0").join(" ")} ${start}\n`;
const holder = (extra: Partial<TestSlotHolder> = {}): TestSlotHolder => ({
  pid: 18, host: "previous-container", bootId: "boot", pidNs: OWNER_NS, processStart: "proc:100",
  startedAt: new Date(NOW - 600_000).toISOString(), heartbeatAt: new Date(NOW - 240_000).toISOString(),
  heartbeatIntervalMs: 60_000, label: "old preflight", ownerNonce: "old-owner", ...extra,
});

const ROOT_MOUNTS = [
  "21 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
  "22 21 0:22 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
  "23 22 0:23 / /proc/sys/fs/binfmt_misc rw,relatime - binfmt_misc binfmt_misc rw",
  "24 22 0:24 / /proc/kcore\\040masked ro - tmpfs tmpfs ro",
];
const STACKED_ROOT_MOUNTS = ["21 1 8:1 / / rw - ext4 /dev/sda1 rw", "30 21 0:30 / /proc ro - proc proc rw",
  "31 30 0:31 / /proc rw - proc proc rw", "22 31 0:22 / /proc rw - proc proc rw,hidepid=off"];
/** An ordinary bubblewrap run: its own procfs (0:22, the one stat(/proc) reports) mounted over the outer /proc. */
const BWRAP_TWO_ROOT_MOUNTS = ["620 580 0:150 / / rw,nosuid,relatime - overlay overlay rw,lowerdir=/l,upperdir=/u,workdir=/w",
  "621 620 0:5 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
  "22 621 0:22 / /proc rw,nosuid,nodev,relatime - proc proc rw",
  "650 620 0:160 / /tmp rw,nosuid,nodev,relatime - tmpfs tmpfs rw"];
/** The same two roots with the top layer listed first, as mountinfo may order them. */
const BWRAP_REVERSED_MOUNTS = [BWRAP_TWO_ROOT_MOUNTS[0]!, BWRAP_TWO_ROOT_MOUNTS[2]!, BWRAP_TWO_ROOT_MOUNTS[1]!];
/** The host's procfs as the initial namespace's root sees it: one procfs root, no hidepid, nothing over a pid. */
const view = (extra: Partial<ProcfsView> = {}, mounts: string[] = ROOT_MOUNTS): ProcfsView => ({
  mountinfo: `${mounts.join("\n")}\n`, procDev: "0:22", procMagic: 0x9fa0, selfLink: "77", selfPid: 77,
  selfStatus: "Name:\twaiter\nNSpid:\t77\n", ...extra,
});
const withProcOptions = (options: string) => ROOT_MOUNTS.map(line => line.endsWith("- proc proc rw") ? `${line},${options}` : line);

/** An initial-namespace waiter's /proc: the owner's namespace has no member left, unless `files` adds one. */
function fakeHost(procfsView: () => ProcfsView, files: Record<string, string | Error> = {}, waiterNs = INITIAL_PID_NAMESPACE): ReservedTreeProbeHost {
  const proc: Record<string, string | Error> = {
    "/proc/self/ns/pid": waiterNs, "/proc/self/status": "Name:\twaiter\nNSpid:\t77\n",
    "/proc/1/ns/pid": waiterNs, "/proc/1/status": "NSpid:\t1\n", "/proc/1/stat": stat("1", "5"), ...files,
  };
  return {
    platform: "linux", bootId: "boot", procfsView,
    list: () => ["self", ...Object.keys(proc).map(path => path.split("/")[2]!).filter(pid => pid !== "self")]
      .filter((pid, i, all) => all.indexOf(pid) === i),
    read: path => {
      const value = proc[path];
      if (value instanceof Error) throw value;
      if (value === undefined) throw failure("ENOENT");
      return value;
    },
  };
}

function slot(t: TestContext, held = holder()) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t12890-`));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dir + ".queue", { recursive: true, force: true });
  });
  const path = join(dir, "slot-1.json");
  writeFileSync(path, JSON.stringify(held), { mode: 0o644 });
  const before = readFileSync(path, "utf8");
  const rows: Record<string, unknown>[] = [];
  let calls = 0;
  const acquire = (host: ReservedTreeProbeHost, extra: Partial<TestSlotOptions> = {}, waiterNs = INITIAL_PID_NAMESPACE) => {
    const lease = acquireTestSlot("namespace waiter", {
      dir, slots: 1, queue: false, waitBoundMs: 0, platform: "linux",
      clock: { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() },
      hostname: () => "current-container", bootId: () => "boot", pidNamespace: () => waiterNs,
      cgroupNamespace: () => "cgroup:[waiter]", isPidAlive: () => false,
      memoryHeadroom: () => undefined, load: () => ({ cores: 8, load1: 0 }),
      log: line => rows.push(JSON.parse(line)), say: () => {},
      pidNamespaceProbe: record => { calls += 1; return probeRecordedPidNamespace(record, host); }, ...extra,
    });
    t.after(() => lease.release());
    return lease;
  };
  return { path, before, rows, acquire, calls: () => calls };
}

/** Assert one rejected view: the probe is unknown with `reason`, and a real acquire leaves the record untouched. */
function assertKept(t: TestContext, name: string, host: ReservedTreeProbeHost, reason: RegExp, waiterNs = INITIAL_PID_NAMESPACE) {
  const evidence = probeRecordedPidNamespace(holder(), host);
  assert.equal(evidence.state, "unknown", `${name}: ${evidence.reason}`);
  assert.match(evidence.reason, reason, name);
  const fixture = slot(t);
  assert.equal(fixture.acquire(host, {}, waiterNs).outcome, "wait_bound_exceeded", name);
  assert.equal(fixture.calls(), 1, name);
  assert.equal(readFileSync(fixture.path, "utf8"), fixture.before, `${name}: the held record is byte-identical`);
  assert.equal(fixture.rows.some(row => row.step === "test_slot.reclaimed_quiescent"), false, name);
}

test("W1-T12890 criterion 1: a procfs view that is not the waiter's whole namespace never proves absence", t => {
  // Positive control: the same scan from a verified root procfs ends the namespace.
  assert.equal(probeRecordedPidNamespace(holder(), fakeHost(() => view())).state, "ended");
  // An ancestor namespace's procfs: /proc/self is numbered there, and NSpid has two entries.
  assertKept(t, "ancestor procfs", fakeHost(() => view({ selfLink: "4077", selfStatus: "NSpid:\t4077\t77\n" })),
    /procfs-view-unproven: \/proc\/self names 4077, not this process 77.*; recover this slot from a host-namespace sweep; the check is deliberately not loosened/);
  assertKept(t, "ancestor procfs, coincident pid", fakeHost(() => view({ selfStatus: "NSpid:\t77\t12\n" })),
    /procfs-view-unproven: \/proc\/self NSpid is 77 12.*; recover this slot from a host-namespace sweep; the check is deliberately not loosened/);
  // A descendant namespace's (nested) procfs does not number the waiter at all: /proc/self dangles.
  assertKept(t, "nested procfs", fakeHost(() => { throw failure("ENOENT"); }), /procfs view unreadable: .*ENOENT/);
  // The same procfs with every other process hidden finds no member of a live namespace.
  assertKept(t, "hidepid procfs", fakeHost(() => view({}, withProcOptions("hidepid=invisible"))), /hidepid=invisible/);
});

test("W1-T12890 criterion 2: a fully proven procfs keeps the live and ended comparisons", t => {
  let views = 0;
  const counted = (supply: () => ProcfsView) => () => { views += 1; return supply(); };
  // Initial namespace, no member after a complete scan: ended, with the view read before and after the scan.
  const absent = probeRecordedPidNamespace(holder(), fakeHost(counted(() => view())));
  assert.deepEqual([absent.state, views], ["ended", 2], absent.reason);
  assert.match(absent.reason, /no process member/);
  // Explicitly harmless hidepid settings retain the complete-root result.
  for (const mounts of [withProcOptions("hidepid=0"), withProcOptions("hidepid=off")]) {
    assert.equal(probeRecordedPidNamespace(holder(), fakeHost(() => view({}, mounts))).state, "ended", mounts.join(";"));
  }
  // Initial namespace sees the recorded namespace's init: its start against the owner's.
  const member = { "/proc/900/ns/pid": OWNER_NS, "/proc/900/status": "NSpid:\t900\t1\n" };
  for (const [start, state] of [["99", "live"], ["100", "live"], ["101", "ended"]] as const) {
    views = 0;
    const evidence = probeRecordedPidNamespace(holder(), fakeHost(counted(() => view()), { ...member, "/proc/900/stat": stat("900", start) }));
    assert.deepEqual([evidence.state, views], [state, 1], evidence.reason);
  }
  // A waiter inside the recorded namespace compares its own /proc/1.
  for (const [start, state] of [["100", "live"], ["101", "ended"]] as const) {
    views = 0;
    const evidence = probeRecordedPidNamespace(holder(), fakeHost(counted(() => view()), { "/proc/1/stat": stat("1", start) }, OWNER_NS));
    assert.deepEqual([evidence.state, views], [state, 1], evidence.reason);
  }
  // Through the real reclaim path, a proven ended namespace frees the slot.
  const fixture = slot(t);
  assert.equal(fixture.acquire(fakeHost(() => view())).outcome, "acquired");
  assert.equal(fixture.rows.find(row => row.step === "test_slot.reclaimed_quiescent")?.coverage, "pid-namespace-ended");
  assert.equal(JSON.parse(readFileSync(fixture.path, "utf8")).label, "namespace waiter");
});

test("W1-T12890 criterion 3: ambiguous procfs evidence stays unknown and keeps the held record", t => {
  const proc = ROOT_MOUNTS[1]!;
  const cases: Array<[string, ReservedTreeProbeHost, RegExp, string?]> = [
    ["unreadable view", fakeHost(() => { throw failure("EACCES"); }), /procfs view unreadable: .*EACCES/],
    ["non-procfs at /proc", fakeHost(() => view({ procMagic: 0x01021994 })), /not procfs \(f_type 0x1021994\)/],
    ["malformed mountinfo", fakeHost(() => view({}, [...ROOT_MOUNTS, "garbage"])), /malformed mountinfo line 5/],
    ["mountinfo without separator", fakeHost(() => view({}, [proc.replace(" - ", " ")])), /malformed mountinfo line 1/],
    ["non-numeric parent", fakeHost(() => view({}, [proc.replace("22 21", "22 x")])), /malformed mountinfo line 1/],
    ["bad device", fakeHost(() => view({}, [proc.replace("0:22", "zero")])), /malformed mountinfo line 1/],
    ["relative mount point", fakeHost(() => view({}, [proc.replace(" /proc ", " proc ")])), /malformed mountinfo line 1/],
    ["partial mountinfo", fakeHost(() => view({}, [ROOT_MOUNTS[0]!])), /0 mounts at \/proc: the pid root is absent/],
    ["duplicate pid roots", fakeHost(() => view({}, [...ROOT_MOUNTS, proc.replace("22 21", "40 39")])),
      /2 mounts at \/proc: the pid root is overlaid or duplicated/],
    ["stacked pid roots", fakeHost(() => view({}, STACKED_ROOT_MOUNTS)),
      /3 mounts at \/proc: the pid root is overlaid or duplicated/],
    ["stacked pid roots, same-namespace waiter", fakeHost(() => view({}, STACKED_ROOT_MOUNTS), {}, OWNER_NS),
      /3 mounts at \/proc: the pid root is overlaid or duplicated/, OWNER_NS],
    ["bubblewrap procfs over /proc", fakeHost(() => view({}, BWRAP_TWO_ROOT_MOUNTS)),
      /2 mounts at \/proc: the pid root is overlaid or duplicated/],
    ["bubblewrap procfs over /proc, same-namespace waiter", fakeHost(() => view({}, BWRAP_TWO_ROOT_MOUNTS), {}, OWNER_NS),
      /2 mounts at \/proc: the pid root is overlaid or duplicated/, OWNER_NS],
    ["bubblewrap procfs over /proc, top layer listed first", fakeHost(() => view({}, BWRAP_REVERSED_MOUNTS), {}, OWNER_NS),
      /2 mounts at \/proc: the pid root is overlaid or duplicated/, OWNER_NS],
    ["shadowed by a tmpfs", fakeHost(() => view({}, [...ROOT_MOUNTS, "41 22 0:41 / /proc rw - tmpfs tmpfs rw"])),
      /2 mounts at \/proc: the pid root is overlaid or duplicated/],
    ["subdirectory bind", fakeHost(() => view({}, [proc.replace("0:22 / /proc", "0:22 /1 /proc")])), /rooted at \/1, not a procfs root/],
    ["stale mount record", fakeHost(() => view({ procDev: "0:99" })), /the \/proc mount is device 0:22, but stat\(\/proc\) is 0:99/],
    ["subset view", fakeHost(() => view({}, withProcOptions("subset=pid"))), /subset=pid/],
    ["hidepid=2", fakeHost(() => view({}, withProcOptions("hidepid=2"))), /hidepid=2: some processes are invisible/],
    ["mount over a pid", fakeHost(() => view({}, [...ROOT_MOUNTS, "42 22 0:42 / /proc/900 rw - tmpfs tmpfs rw"])), /covers \/proc\/900/],
    ["mount over self", fakeHost(() => view({}, [...ROOT_MOUNTS, "43 22 0:43 / /proc/self/status rw - tmpfs tmpfs rw"])),
      /covers \/proc\/self\/status/],
    ["mount over thread-self", fakeHost(() => view({}, [...ROOT_MOUNTS, "44 22 0:44 / /proc/thread-self rw - tmpfs tmpfs rw"])),
      /covers \/proc\/thread-self/],
    ["alternate pidns", fakeHost(() => view({ selfLink: "self" })), /\/proc\/self names self/],
    ["NSpid absent", fakeHost(() => view({ selfStatus: "Name:\twaiter\n" })), /NSpid is absent/],
    ["same-namespace waiter on a hidden view", fakeHost(() => view({}, withProcOptions("hidepid=1")), {}, OWNER_NS), /hidepid=1/, OWNER_NS],
  ];
  for (const [name, host, reason, waiterNs] of cases) assertKept(t, name, host, reason, waiterNs);
  // A mount appearing mid-scan changes the view, so a scan straddling it proves nothing.
  let reads = 0;
  const changing = fakeHost(() => view({}, ++reads % 2 === 0 ? [...ROOT_MOUNTS, "45 22 0:45 / /proc/sys rw - tmpfs tmpfs rw"] : ROOT_MOUNTS));
  assertKept(t, "view changed during the scan", changing, /procfs view changed during the scan/);
  // A rejected view after a clean scan is reported as rejected.
  let late = 0;
  const lateHidden = fakeHost(() => view({}, ++late % 2 === 0 ? withProcOptions("hidepid=2") : ROOT_MOUNTS));
  assertKept(t, "view hidden after the scan", lateHidden, /procfs-view-unproven: .*hidepid=2.*; recover this slot from a host-namespace sweep; the check is deliberately not loosened/);
});

test("W1-T12890 criterion 4: a beating record is not probed and a changed record survives the recheck", t => {
  let views = 0;
  const fresh = slot(t, holder({ heartbeatAt: new Date(NOW).toISOString() }));
  assert.equal(fresh.acquire(fakeHost(() => { views += 1; return view(); })).outcome, "wait_bound_exceeded");
  assert.deepEqual([fresh.calls(), views], [0, 0], "a recently beating record is neither probed nor viewed");
  assert.equal(readFileSync(fresh.path, "utf8"), fresh.before);
  // The record gains a beat while the probe re-reads its view after the scan: ended evidence, yet no unlink.
  const fixture = slot(t);
  const replacement = JSON.stringify(holder({ heartbeatAt: new Date(NOW).toISOString() }));
  views = 0;
  const lease = fixture.acquire(fakeHost(() => {
    if (++views === 2) writeFileSync(fixture.path, replacement);
    return view();
  }));
  assert.equal(views, 2);
  assert.notEqual(lease.outcome, "acquired");
  assert.equal(readFileSync(fixture.path, "utf8"), replacement, "the changed record is not unlinked");
});

test("W1-T12890: the default seam reads this host's real procfs view", { skip: process.platform !== "linux" }, () => {
  const real = readProcfsView();
  assert.equal(real.procMagic, 0x9fa0);
  assert.equal(real.selfPid, process.pid);
  assert.match(real.mountinfo, / \/proc /);
  assert.match(real.procDev, /^[0-9]+:[0-9]+$/);
  const refused = verifyProcfsView(real);
  const raw = readFileSync("/proc/1/stat", "utf8");
  const start = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[19]!;
  const evidence = probeRecordedPidNamespace(holder({ bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    pidNs: readlinkSync("/proc/self/ns/pid"), processStart: `proc:${start}` }));
  let initNamespace: string | undefined;
  try { initNamespace = readlinkSync("/proc/1/ns/pid"); } catch { /* PID 1 may be unreadable to this runner. */ }
  // The real view decides the route: a single verified procfs root compares this namespace's own init (live);
  // an unreadable PID 1 identity or a stacked/refused root stays unknown.
  if (refused === undefined && initNamespace === readlinkSync("/proc/self/ns/pid")) {
    assert.equal(evidence.state, "live", evidence.reason);
  } else {
    assert.equal(evidence.state, "unknown", evidence.reason);
    if (refused !== undefined) assert.equal(evidence.reason, `procfs-view-unproven: ${refused}; recover this slot from a host-namespace sweep; the check is deliberately not loosened`);
    else if (initNamespace === undefined) assert.match(evidence.reason, /observation unreadable: .*(EACCES|EPERM)/);
    else assert.match(evidence.reason, /pid 1 namespace does not match waiter and record/);
  }
  // This host's real mountinfo, re-stacked under a second procfs at /proc, is refused on its default view.
  const restacked = `${real.mountinfo}999999 1 0:999 / /proc rw - proc proc rw\n`;
  assert.match(verifyProcfsView({ ...real, mountinfo: restacked }) ?? "", /mounts at \/proc: the pid root is overlaid or duplicated/);
});
