import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Check } from "#src/lib/doctor.js";
import { doctorCommand, type DoctorDeps } from "#src/lib/report-commands.js";
import { readBootId, readCgroupNamespace, readPidNamespace, type TestSlotHolder } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { setProcessEnv } from "#test/helpers/process-env.js";

const proof = "test/doctor-surfaces-an-aged-unknown-test-slot-hold.test.ts";
const nowMs = Date.parse("2026-12-01T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const reportsOnly = "doctor reports only; the owner lane releases via scripts/test-slot-owner-release.mjs";

function holder(silenceMs: number): TestSlotHolder {
  const bootId = readBootId();
  return {
    pid: 177,
    host: "slot-fixture.example",
    ...(bootId === undefined ? {} : { bootId }),
    startedAt: iso(nowMs - 600_000),
    heartbeatAt: iso(nowMs - silenceMs),
    label: "coverage preflight",
    pidNs: "pid:[999999]",
    cgroupScope: { path: "/fixture", dedicated: true, dev: 1, ino: 2, cgroupNs: "cgroup:[999999]" },
    heartbeatIntervalMs: 1_000,
    ownerUid: 1001,
    ownerNonce: "fixture nonce",
    processStart: "proc:1234",
  };
}

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "doctor-slot-holds").dir;
  const slotDir = join(root, "test slots");
  mkdirSync(slotDir);
  setProcessEnv(t, { RMD_TEST_SLOT_DIR: slotDir, RMD_TEST_SLOT_PARENT: undefined });
  return { root, slotDir };
}

async function report(root: string, deps: DoctorDeps = {}, flags = ["--json"]) {
  const lines: string[] = [];
  await doctorCommand(flags, {
    out: line => lines.push(line),
    repoRoot: root,
    loadConfig: () => ({ claudeBin: "/bin/true", root }),
    nowMs,
    readLedgerLines: () => [],
    liveInflightRuns: () => [],
    readLockFiles: () => ({ locks: [] }),
    readMemInfo: () => ({}),
    readGitLocks: () => [],
    readWorkerProcesses: () => ({ count: 0, processes: [] }),
    readCheckoutDepth: () => undefined,
    launchd: { platform: "linux" },
    ...deps,
  });
  assert.equal(lines.length, 1);
  return lines[0]!;
}

function checks(output: string): Check[] {
  return (JSON.parse(output) as { checks: Check[] }).checks.filter(check => check.name === "test-slot-holds");
}

test(`${proof} warns per aged hold and preserves the records and guard`, async t => {
  const { root, slotDir } = fixture(t);
  const aged = holder(4_000);
  const records = new Map([
    ["slot-1.json", JSON.stringify(aged) + "\n"],
    ["slot-2.json", JSON.stringify({ ...aged, label: "second aged owner" })],
    ["slot-3.json", JSON.stringify(holder(2_000))],
    [".slot-1.json.mutation", ""],
  ]);
  for (const [name, bytes] of records) writeFileSync(join(slotDir, name), bytes, { mode: 0o600 });

  const warnings = checks(await report(root));
  assert.deepEqual(warnings.map(check => check.verdict), ["WARN", "WARN"]);
  const recovery = `node --import tsx scripts/test-slot-owner-release.mjs --slot-dir '${slotDir}' --slot 1 --nonce 'fixture nonce' --pid 177 --start proc:1234`;
  assert.match(warnings[0]!.measured, /slot 1.*coverage preflight.*slot-fixture\.example/);
  assert.match(warnings[0]!.measured, /pid:\[999999\].*cgroup:\[999999\]/);
  const finding = warnings[0]!.testSlotHold;
  assert.ok(finding);
  assert.deepEqual(finding.pidNs, { record: aged.pidNs, waiter: readPidNamespace() ?? null });
  assert.deepEqual(finding.cgroupNs, { record: aged.cgroupScope?.cgroupNs, waiter: readCgroupNamespace() ?? null });
  assert.equal(finding.ownerUid, aged.ownerUid);
  assert.equal(finding.bootIdMatch, aged.bootId === undefined ? null : true);
  assert.equal(finding.startedAt, aged.startedAt);
  assert.equal(finding.heartbeatAt, aged.heartbeatAt);
  assert.equal(finding.ageMs, 600_000);
  assert.equal(finding.silentMs, 4_000);
  assert.equal(finding.boundMs, 3_000);
  assert.ok(finding.missingEvidence.includes("host differs: owner pid unprobeable from here"));
  assert.equal(finding.recoveryCommand, recovery);
  assert.ok(warnings[0]!.detail?.split("\n").includes(recovery));
  assert.ok(warnings[0]!.detail?.includes(reportsOnly));
  assert.ok((await report(root, {}, [])).split("\n").includes(recovery));
  assert.deepEqual(readdirSync(slotDir).sort(), [...records.keys()].sort());
  for (const [name, bytes] of records) assert.deepEqual(readFileSync(join(slotDir, name)), Buffer.from(bytes));
});

test(`${proof} reports fresh holds OK and unreadable slots UNKNOWN`, async t => {
  const { root, slotDir } = fixture(t);
  const slot = join(slotDir, "slot-1.json");
  writeFileSync(slot, JSON.stringify(holder(2_000)));
  assert.deepEqual(checks(await report(root)).map(check => check.verdict), ["OK"]);

  symlinkSync(slot, join(slotDir, "slot-2.json"));
  const incomplete = checks(await report(root));
  assert.equal(incomplete.length, 1);
  assert.match(incomplete[0]!.measured, /UNKNOWN.*slot-2\.json/);

  writeFileSync(slot, JSON.stringify(holder(4_000)));
  assert.deepEqual(checks(await report(root)).map(check => check.testSlotHold?.slot), [1, undefined]);

  process.env.RMD_TEST_SLOT_DIR = slot;
  const unreadable = checks(await report(root));
  assert.equal(unreadable.length, 1);
  assert.match(unreadable[0]!.measured, /UNKNOWN/);

  setProcessEnv(t, { RMD_TEST_SLOT_DIR: undefined, NODE_TEST_CONTEXT: "child-v8" });
  assert.deepEqual(checks(await report(root)), [], "native tests without a shared slot directory have no host scan");
});

test(`${proof} includes the slot check when doctor receives an injected reader`, async t => {
  const { root, slotDir } = fixture(t);
  const foreign = holder(4_000);
  if (readPidNamespace() !== undefined) foreign.host = hostname();
  const warnings = checks(await report(root, {
    readTestSlotHolds: () => ({ records: [{ slot: 7, slotDir, holder: foreign }] }),
  }));
  assert.deepEqual(warnings.map(check => [check.verdict, check.testSlotHold?.slot]), [["WARN", 7]]);
});

test(`${proof} marks a capped scan UNKNOWN`, async t => {
  const { root, slotDir } = fixture(t);
  for (let index = 0; index < 1025; index++) writeFileSync(join(slotDir, `extra-${index}`), "");
  const capped = checks(await report(root));
  assert.equal(capped.length, 1);
  assert.match(capped[0]!.measured, /UNKNOWN.*scan exceeded/);
});
