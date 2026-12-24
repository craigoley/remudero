// @not-a-rule-suite: a unit test of the host slot sweep over a synthetic /proc; it walks no repository population
/**
 * W1-T18329 — a slot whose owner died is freed though the owner's container lives on.
 *
 * OBSERVED 2026-12-23: a process in the site container took the fleet's only open slot at 10:16:42Z and died without
 * releasing it. The container kept running with its daemon parked. The per-minute host sweep kept the slot, because the
 * container and its pid namespace still existed, and eight waiters in three containers stood still for over an hour.
 *
 * INVARIANT only-a-proven-end-frees: a live owner, work that carries its reservation, or a process the scan could not
 * read keeps the slot, however long the owner is silent.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runNamespaceSweep } from "#scripts/test-slot-namespace-sweep.mjs";
import { INITIAL_PID_NAMESPACE, probeOwnerInLiveContainer, type ContainerCensus, type ReservedTreeProbeHost, type TestSlotHolder } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SITE = "2cbb32994c8b", CORE = "d2bed96d6319", SITE_NS = "pid:[4026532563]";
const TAKEN = Date.parse("2026-12-23T10:16:42.567Z"), OWNER_START = 326669833, NONCE = "22b4502e-0b2f-4789-aa7e-a6221461ec54";
/** The record the host held, as written. */
const holder: TestSlotHolder = { pid: 9785, host: SITE, bootId: "a30a056d", startedAt: "2026-12-23T10:13:36.798Z",
  heartbeatAt: "2026-12-23T10:16:42.567Z", label: "review-vitest-proof", ownerNonce: NONCE, processStart: `proc:${OWNER_START}`,
  concurrency: 1, pidNs: SITE_NS, ownerUid: 1000 };

const failure = (code: string) => Object.assign(new Error(code), { code });
interface Proc { start: number; container?: string; inner?: number; environ?: string | Error; state?: string; threads?: number; ns?: string | Error; diesAfterStat?: boolean }

/** The host's process table. `spawned` appears from the second listing on, as a child forked during the scan does. */
function hostOf(table: Record<string, Proc>, spawned: Record<string, Proc> = {}, more: Partial<ReservedTreeProbeHost> = {}): ReservedTreeProbeHost {
  let listings = 0;
  const all = { ...table, ...spawned };
  return {
    platform: "linux", bootId: "a30a056d",
    list: () => Object.keys(++listings > 2 ? all : table),
    read: path => {
      if (path === "/proc/self/ns/pid") return INITIAL_PID_NAMESPACE;
      if (path === "/proc/self/status") return "NSpid:\t77\n";
      const [, , pid, ...rest] = path.split("/"), p = all[pid!], file = rest.join("/");
      if (p === undefined || (p.diesAfterStat && file !== "stat")) throw failure("ENOENT");
      if (file === "stat") return `${pid} (node) ${p.state ?? "S"} ${Array(16).fill("0").join(" ")} ${p.threads ?? 1} 0 ${p.start}\n`;
      if (file === "status") return `NSpid:\t${pid}${p.container ? `\t${p.inner}` : ""}\n`;
      if (file === "cgroup") return p.container ? `0::/system.slice/docker-${p.container.padEnd(64, "0")}.scope\n` : "0::/user.slice\n";
      const value = file === "ns/pid" ? p.ns ?? (p.container === SITE ? SITE_NS : p.container ? "pid:[4026532826]" : INITIAL_PID_NAMESPACE) : p.environ ?? "PATH=/bin\0";
      if (value instanceof Error) throw value;
      return value;
    },
    ...more,
  };
}

/** The table of 11:16Z: the site container's init is alive, its parked supervisor polls, and no process is the owner. */
const LIVING: Record<string, Proc> = {
  "1": { start: 1, environ: failure("EACCES") },
  "400": { start: OWNER_START - 140_000, container: SITE, inner: 1 },
  "410": { start: OWNER_START + 90_000, container: SITE, inner: 10_300 },
  "500": { start: OWNER_START + 50_000, environ: failure("EACCES") },
  "600": { start: OWNER_START + 60_000, container: CORE, inner: 9785, environ: failure("EACCES") },
};

function sweep(t: TestContext, host: ReservedTreeProbeHost, silentMs = 60 * 60_000, record: TestSlotHolder = holder) {
  const { dir } = ownedFixtureDir(t, "living-container-slot");
  const path = join(dir, "slot-1.json"), text = JSON.stringify(record), now = TAKEN + silentMs;
  const prior = process.umask(0o022);
  try { writeFileSync(path, text, { mode: 0o644 }); } finally { process.umask(prior); }
  const { rows } = runNamespaceSweep(["--slot-dir", dir], {
    host, hostname: () => "azure-vm", bootId: () => "a30a056d", pidNamespace: () => INITIAL_PID_NAMESPACE, log: () => {},
    clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() },
    containerCensus: (): ContainerCensus => ({ complete: true, ids: [SITE.padEnd(64, "0"), CORE.padEnd(64, "0")], hostnames: [SITE, CORE] }),
  });
  return { row: rows[0]!, kept: existsSync(path) && readFileSync(path, "utf8") === text };
}

test("W1-T18329 a slot whose owner died is freed while its container still runs", t => {
  const freed = sweep(t, hostOf(LIVING));
  assert.equal(freed.row.outcome, "released", freed.row.reason);
  assert.match(freed.row.reason, /no process of container 2cbb32994c8b is owner pid 9785 started at proc:326669833/);
  assert.equal(freed.kept, false);
  // The same answer when this user cannot read the container's namespace link and only the container census says it lives.
  const unreadable = { ...LIVING, "400": { ...LIVING["400"]!, ns: failure("EACCES") } };
  assert.equal(sweep(t, hostOf(unreadable)).row.outcome, "released");
  // A record that beats is judged by the same proof.
  assert.equal(sweep(t, hostOf(LIVING), 60 * 60_000, { ...holder, heartbeatIntervalMs: 60_000 }).row.outcome, "released");
});

test("W1-T18329 a pid another process took since does not hold the dead owner's slot", t => {
  const reused = { ...LIVING, "700": { start: OWNER_START + 70_000, container: SITE, inner: 9785 } };
  assert.equal(sweep(t, hostOf(reused)).row.outcome, "released");
  // Another container's process with the owner's exact start and pid is not the owner either.
  const twin = { ...LIVING, "701": { start: OWNER_START, container: CORE, inner: 9785 } };
  assert.equal(sweep(t, hostOf(twin)).row.outcome, "released");
});

test("W1-T18329 a live owner or live work of its own keeps the slot however long it is silent", t => {
  const day = 24 * 60 * 60_000, marked = `RMD_TEST_SLOT_PARENT=${JSON.stringify({ nonce: NONCE })}\0`;
  const cases: Array<[string, ReservedTreeProbeHost, RegExp]> = [
    ["the owner itself", hostOf({ ...LIVING, "800": { start: OWNER_START, container: SITE, inner: 9785 } }), /owner pid 9785 still runs/],
    ["an orphan with its reservation", hostOf({ ...LIVING, "801": { start: OWNER_START + 5, container: SITE, inner: 9900, environ: marked } }), /pid 801 .* still carries/],
    ["an orphan forked during the scan", hostOf({ ...LIVING, "802": { start: OWNER_START + 4, container: SITE, inner: 9899, diesAfterStat: true } },
      { "803": { start: OWNER_START + 99_000, container: SITE, inner: 9901, environ: marked } }), /pid 803 .* still carries/],
  ];
  for (const [name, host, reason] of cases) {
    const { row, kept } = sweep(t, host, day);
    assert.equal(row.outcome, "kept", `${name}: seen alive, so kept and not reported as stuck`);
    assert.match(row.reason, reason, name);
    assert.equal(kept, true, `${name}: the record is byte-identical`);
  }
});

test("W1-T18329 a scan that could not read everything keeps the slot and reports it", t => {
  const site = (extra: Partial<Proc>): Record<string, Proc> => ({ ...LIVING, "900": { start: OWNER_START + 5, container: SITE, inner: 9900, ...extra } });
  const { "1": _init, ...hidden } = LIVING;
  const cases: Array<[string, ReservedTreeProbeHost, RegExp]> = [
    ["an unreadable process of that container", hostOf(site({ environ: failure("EACCES") })), /\/proc\/900 unreadable/],
    ["a process with no environment", hostOf(site({ environ: "" })), /\/proc\/900 shows no environment/],
    ["a process table that hides pid 1", hostOf(hidden), /lists no pid 1/],
  ];
  for (const [name, host, reason] of cases) {
    const { row, kept } = sweep(t, host);
    assert.equal(row.outcome, "refused", name);
    assert.match(row.reason, reason, name);
    assert.equal(kept, true, name);
  }
  // An exited process nobody reaped runs nothing, and its children are listed by themselves.
  assert.equal(sweep(t, hostOf(site({ environ: "", state: "Z" }))).row.outcome, "released");
});

test("W1-T18337 an exited process nobody reaped does not hold a dead owner's slot", t => {
  const site = (extra: Partial<Proc>): Record<string, Proc> => ({ ...LIVING, "900": { start: OWNER_START + 5, container: SITE, inner: 9900, state: "Z", ...extra } });
  // The kernel refuses a zombie's environment to this user, and tells root that no such process exists.
  for (const code of ["EACCES", "ESRCH"]) {
    const { row, kept } = sweep(t, hostOf(site({ environ: failure(code) })));
    assert.equal(row.outcome, "released", `${code}: ${row.reason}`);
    assert.equal(kept, false);
  }
  // The dead owner itself, when its parent never reaped it.
  const owner = { ...LIVING, "800": { start: OWNER_START, container: SITE, inner: 9785, state: "Z", environ: failure("EACCES") } };
  assert.equal(sweep(t, hostOf(owner)).row.outcome, "released");
});

test("W1-T18337 a process whose first thread ended still counts while its other threads run", t => {
  const first = { container: SITE, state: "Z", threads: 4, environ: failure("EACCES") };
  const work = sweep(t, hostOf({ ...LIVING, "900": { ...first, start: OWNER_START + 5, inner: 9900 } }));
  assert.equal(work.row.outcome, "refused");
  assert.match(work.row.reason, /\/proc\/900 unreadable/);
  assert.equal(work.kept, true);
  const owner = sweep(t, hostOf({ ...LIVING, "800": { ...first, start: OWNER_START, inner: 9785 } }));
  assert.match(owner.row.reason, /owner pid 9785 still runs/);
  assert.equal(owner.kept, true);
});

test("W1-T18329 the owner scan proves nothing without the whole host's process table and an exact identity", () => {
  const host = hostOf(LIVING), read = host.read!;
  let forks = 0;
  const cases: Array<[TestSlotHolder, ReservedTreeProbeHost, RegExp]> = [
    [holder, { ...host, platform: "darwin" }, /requires linux/],
    [holder, { ...host, bootId: "another-boot" }, /boot identity unproven/],
    [{ ...holder, host: "azure-vm" }, host, /not a docker short id/],
    [{ ...holder, processStart: undefined }, host, /identity missing/],
    [holder, { ...host, read: path => path === "/proc/self/ns/pid" ? SITE_NS : read(path) }, /not in the initial pid namespace/],
    [holder, { ...host, read: path => { if (path === "/proc/self/ns/pid") throw failure("EACCES"); return read(path); } }, /scan unreadable/],
    [holder, { ...host, read: path => path === "/proc/410/stat" ? "garbled" : read(path) }, /410\/stat unparseable/],
    [holder, { ...host, read: path => path === "/proc/410/status" ? "Name:\tnode\n" : read(path) }, /no readable namespace pid/],
    [holder, { ...host, list: () => [...Object.keys(LIVING), String(9_000 + forks++)],
      read: path => /^\/proc\/9\d{3}\//.test(path) ? read(path.replace(/^\/proc\/9\d{3}/, "/proc/500")) : read(path) }, /kept starting processes/],
  ];
  for (const [held, probed, reason] of cases) {
    const evidence = probeOwnerInLiveContainer(held, probed);
    assert.equal(evidence.state, "unknown", String(reason));
    assert.match(evidence.reason, reason);
  }
  let stats = 0;
  const reusedMidScan = probeOwnerInLiveContainer(holder, { ...host, read: path => path === "/proc/410/stat" && ++stats > 1
    ? read(path).replace(/\d+\n$/, "999999999\n") : read(path) });
  assert.match(reusedMidScan.reason, /\/proc\/410 changed during the scan/);
  // The real /proc of whatever machine runs this: no process there is the recorded owner.
  assert.notEqual(probeOwnerInLiveContainer(holder, { platform: "linux", bootId: "a30a056d" }).state, "live");
});
