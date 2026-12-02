/**
 * W1-T15858 — a gone container's test slot is freed by the host sweep.
 *
 * OBSERVED 2026-12-02: the core container was recreated at 05:29:22Z, and its slot-1.json (pid 52215 on a0e551fdb3f4,
 * last beat 05:29:21Z, same boot id) held the fleet's only test slot for about 12 hours. Every waiter sits in a sibling
 * pid namespace and reads it UNKNOWN (W1-T15112), so none can release it. The host can: its initial namespace runs the
 * namespace proof, and when the operator user cannot read every /proc entry, a docker census shows the container gone.
 *
 * INVARIANT host-sweep-needs-a-gone-owner: the sweep releases only on terminal evidence (an ended pid namespace, or an
 * owner container absent from a complete census); heartbeat silence alone, a live container or an incomplete census keeps it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  dockerContainerCensus, INITIAL_PID_NAMESPACE, ownerContainerGone, sweepEndedNamespaceTestSlots,
  type ContainerCensus, type ReservedTreeProbeHost, type TestSlotHolder,
} from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { main, runNamespaceSweep } from "#scripts/test-slot-namespace-sweep.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-02T17:00:00.000Z");
const GONE = "a0e551fdb3f4";
const OWNER_NS = "pid:[4026532411]";
const clock = { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() };
const failure = (code: string) => Object.assign(new Error(code), { code });

/** The observed record: a container-hostname owner, silent for 11 hours. */
const holder = (extra: Partial<TestSlotHolder> = {}): TestSlotHolder => ({
  pid: 52215, host: GONE, bootId: "boot", pidNs: OWNER_NS, processStart: "proc:1913", ownerUid: process.getuid?.(),
  startedAt: new Date(NOW - 12 * 3_600_000).toISOString(), heartbeatAt: new Date(NOW - 11 * 3_600_000).toISOString(),
  heartbeatIntervalMs: 60_000, workIdentity: "reservation-marker-v1", label: "retro-preflight:plan-reading-suites",
  ownerNonce: "gone-owner", concurrency: 1, ...extra,
});

/** The host's /proc as the non-root operator: initial namespace, but other users' entries are EACCES. */
const operatorProc: ReservedTreeProbeHost = {
  platform: "linux", bootId: "boot",
  list: () => ["self", "1", "2"],
  read: path => {
    if (path === "/proc/self/ns/pid") return INITIAL_PID_NAMESPACE;
    if (path === "/proc/self/status") return "Name:\tsweep\nNSpid:\t77\n";
    throw failure("EACCES");
  },
};
/** The host's /proc as root: complete, and nothing is in the owner's namespace. */
const rootProc: ReservedTreeProbeHost = {
  platform: "linux", bootId: "boot",
  list: () => ["self", "1"],
  read: path => {
    if (path === "/proc/self/ns/pid" || path === "/proc/1/ns/pid") return INITIAL_PID_NAMESPACE;
    if (path === "/proc/self/status") return "Name:\tsweep\nNSpid:\t77\n";
    if (path === "/proc/1/status") return "NSpid:\t1\n";
    if (path === "/proc/1/stat") return `1 (init) S ${Array(18).fill("0").join(" ")} 5\n`;
    throw failure("ENOENT");
  },
};
const id = (prefix: string) => prefix.padEnd(64, "0");
const census = (hosts: string[]): ContainerCensus => ({ complete: true, ids: hosts.map(id), hostnames: hosts });

function slotDir(t: TestContext, held: TestSlotHolder) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15858-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "slot-1.json"), text = JSON.stringify(held);
  const prior = process.umask(0o022);
  try { writeFileSync(path, text, { mode: 0o644 }); } finally { process.umask(prior); }
  return { dir, path, text };
}

function sweep(dir: string, host: ReservedTreeProbeHost, containerCensus: () => ContainerCensus) {
  const rows: Record<string, unknown>[] = [];
  const out = sweepEndedNamespaceTestSlots(dir, { host, hostname: () => "azure-vm", bootId: () => "boot",
    pidNamespace: () => INITIAL_PID_NAMESPACE, clock, containerCensus, log: line => rows.push(JSON.parse(line)) });
  return { out, rows };
}

test("W1-T15858 criterion 1: the host sweep frees a gone container's slot when the census lacks it", t => {
  const fixture = slotDir(t, holder());
  const { out, rows } = sweep(fixture.dir, operatorProc, () => census(["7c1d2e3f4a5b", "0123456789ab"]));
  assert.deepEqual(out.map(row => row.outcome), ["released"], JSON.stringify(out));
  assert.equal(existsSync(fixture.path), false);
  const reclaimed = rows.find(row => row.step === "test_slot.reclaimed_quiescent");
  assert.equal(reclaimed?.coverage, "owner-container-gone");
  assert.equal(reclaimed?.host, GONE);
});

test("W1-T15858 criterion 2: a live or unlisted-but-unproven owner keeps its slot byte-identical", t => {
  const cases: { name: string; held?: Partial<TestSlotHolder>; census: () => ContainerCensus; reason: RegExp }[] = [
    { name: "the container still exists (stopped or running)", census: () => census([GONE]), reason: /still exists/ },
    { name: "the container's hostname is reused", census: () => ({ complete: true, ids: [id("ffffffffffff")], hostnames: [GONE] }), reason: /still exists/ },
    { name: "the census is incomplete", census: () => ({ complete: false, reason: "docker census failed: EACCES" }), reason: /docker census failed/ },
    { name: "the record's host is not a docker short id", held: { host: "vm" }, census: () => census([]), reason: /not a docker short id/ },
    { name: "the hold is within its bound", held: { heartbeatAt: new Date(NOW - 60_000).toISOString() }, census: () => census([]), reason: /within its bound/ },
    { name: "the record is of another boot", held: { bootId: "old-boot" }, census: () => census([]), reason: /not of this boot/ },
  ];
  for (const c of cases) {
    const fixture = slotDir(t, holder(c.held));
    const { out, rows } = sweep(fixture.dir, operatorProc, c.census);
    assert.equal(out[0]?.outcome === "released", false, c.name);
    assert.match(out[0]!.reason, c.reason, c.name);
    assert.equal(rows.length, 0, c.name);
    assert.equal(readFileSync(fixture.path, "utf8"), fixture.text, `${c.name}: the record is byte-identical`);
  }
});

test("W1-T15858: a root host proves the namespace ended without asking docker", t => {
  const fixture = slotDir(t, holder());
  let asked = 0;
  const { out, rows } = sweep(fixture.dir, rootProc, () => { asked += 1; return census([GONE]); });
  assert.deepEqual(out.map(row => row.outcome), ["released"]);
  assert.equal(asked, 0, "a complete namespace proof never takes the census");
  assert.equal(rows.find(row => row.step === "test_slot.reclaimed_quiescent")?.coverage, "pid-namespace-ended");
});

test("W1-T15858: private, local and unparseable records are skipped", t => {
  const local = slotDir(t, holder({ host: "azure-vm", pidNs: INITIAL_PID_NAMESPACE }));
  assert.match(sweep(local.dir, operatorProc, () => census([])).out[0]!.reason, /local to this namespace/);
  const priv = slotDir(t, holder());
  writeFileSync(priv.path, priv.text, { mode: 0o600 });
  rmSync(priv.path); writeFileSync(priv.path, priv.text, { mode: 0o600 });
  assert.match(sweep(priv.dir, operatorProc, () => census([])).out[0]!.reason, /private or non-file/);
  const junk = slotDir(t, holder());
  writeFileSync(junk.path, "{not json", { mode: 0o644 });
  assert.match(sweep(junk.dir, operatorProc, () => census([])).out[0]!.reason, /owner identity unknown/);
});

test("W1-T15858: the default docker census reads ids then hostnames, and any failure is incomplete", () => {
  const calls: string[][] = [];
  const ok = dockerContainerCensus(args => { calls.push(args); return args[0] === "ps" ? `${id("aa")}\n${id("bb")}\n` : "aa0000000000\nweb\n"; });
  assert.deepEqual(ok, { complete: true, ids: [id("aa"), id("bb")], hostnames: ["aa0000000000", "web"] });
  assert.deepEqual(calls[0], ["ps", "-aq", "--no-trunc"]);
  assert.deepEqual(dockerContainerCensus(() => ""), { complete: true, ids: [], hostnames: [] });
  assert.equal(dockerContainerCensus(() => { throw failure("ENOENT"); }).complete, false);
  assert.equal(dockerContainerCensus(() => "short\n").complete, false);
  assert.equal(dockerContainerCensus(args => args[0] === "ps" ? `${id("aa")}\n` : "").complete, false);
  // The real default shells out; on a box without docker it is incomplete, never a false "gone".
  const real = dockerContainerCensus();
  if (!real.complete) assert.match(real.reason, /docker/);
  assert.equal(ownerContainerGone(holder(), { complete: false, reason: "x" }).state, "unknown");
});

test("W1-T15858: the CLI prints one row per slot and refuses an unreadable dir or a bad flag", t => {
  const fixture = slotDir(t, holder());
  const swept = runNamespaceSweep(["--slot-dir", fixture.dir], { host: operatorProc, hostname: () => "azure-vm", bootId: () => "boot",
    pidNamespace: () => INITIAL_PID_NAMESPACE, clock, containerCensus: () => census([]), log: () => {} });
  assert.equal(swept.status, 0);
  assert.deepEqual(swept.rows.map(row => [row.step, row.outcome]), [["test_slot.namespace_sweep", "released"]]);
  assert.equal(runNamespaceSweep(["--slot-dir", join(fixture.dir, "absent")]).status, 1);
  assert.equal(runNamespaceSweep(["--bogus"]).status, 2);
});

test("W1-T15858: the CLI main prints help, one row per record, and returns the status", t => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15858-cli-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const printed: string[] = [];
  assert.equal(main(["--help"], line => printed.push(line)), 0);
  assert.match(printed[0]!, /usage: node --import tsx scripts\/test-slot-namespace-sweep\.mjs/);
  printed.length = 0;
  assert.equal(main(["--slot-dir", dir], line => printed.push(line)), 0);
  assert.equal(printed.length, 0, "an empty slot dir prints no rows");
  assert.equal(main(["--slot-dir", join(dir, "absent")], line => printed.push(line)), 1);
  assert.equal(JSON.parse(printed[0]!).outcome, "refused");
  // The real process: the guard sets the exit code main() returns.
  const real = spawnSync(process.execPath, ["--import", "tsx", "scripts/test-slot-namespace-sweep.mjs", "--slot-dir", join(dir, "absent")],
    { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(real.status, 1, real.stderr);
});

test("W1-T15858: a record that vanishes or fails mid-sweep is never released by the sweep (each catch arm)", t => {
  const vanished = slotDir(t, holder());
  const gone = sweep(vanished.dir, operatorProc, () => { rmSync(vanished.path); return census([]); });
  assert.deepEqual(gone.out.map(row => [row.outcome, row.reason]), [["kept", "reservation changed during the sweep; re-observe"]], JSON.stringify(gone.out));
  const failing = slotDir(t, holder());
  const failed = sweep(failing.dir, operatorProc, () => { throw new Error("census exploded"); });
  assert.equal(failed.out[0]?.outcome, "kept");
  assert.match(failed.out[0]!.reason, /sweep could not verify the reservation: Error: census exploded/);
  assert.equal(readFileSync(failing.path, "utf8"), failing.text);
});
