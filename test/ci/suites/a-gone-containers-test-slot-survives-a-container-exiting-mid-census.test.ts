// @not-a-rule-suite: a unit test of the docker container census with fixtures; it walks no repository population
/**
 * W1-T16277 — the host test-slot sweep's container census survives a container that exits between listing and
 * inspecting.
 *
 * OBSERVED 2026-12-06: slot-1.json of gone container 423c42c84b2b held the host's test slot for 49 h. The W1-T15858
 * sweep kept it every minute: `docker ps -aq` listed 14 ids, four short-lived containers were removed before the one
 * `docker inspect` over all of them, inspect failed with "no such object" for those four, and the whole census read
 * incomplete, so the gone owner was never proven gone.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  dockerContainerCensus, INITIAL_PID_NAMESPACE, sweepEndedNamespaceTestSlots,
  type ReservedTreeProbeHost, type TestSlotHolder,
} from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-06T20:00:00.000Z");
const GONE = "423c42c84b2b";
const clock = { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() };
const failure = (code: string) => Object.assign(new Error(code), { code });
const id = (prefix: string) => prefix.padEnd(64, "0");

const holder: TestSlotHolder = {
  pid: 2, host: GONE, bootId: "boot", pidNs: "pid:[4026532999]", processStart: "proc:77", ownerUid: process.getuid?.(),
  startedAt: new Date(NOW - 50 * 3_600_000).toISOString(), heartbeatAt: new Date(NOW - 49 * 3_600_000).toISOString(),
  heartbeatIntervalMs: 60_000, workIdentity: "reservation-marker-v1", label: "project-preflight",
  ownerNonce: "gone-owner", concurrency: 1,
};

/** The host's /proc as the non-root operator: other users' entries are EACCES, so the namespace proof is unknown. */
const operatorProc: ReservedTreeProbeHost = {
  platform: "linux", bootId: "boot",
  list: () => ["self", "1"],
  read: path => {
    if (path === "/proc/self/ns/pid") return INITIAL_PID_NAMESPACE;
    if (path === "/proc/self/status") return "Name:\tsweep\nNSpid:\t77\n";
    throw failure("EACCES");
  },
};

/** An execFileSync failure as docker exits 1: found objects on stdout, the rest on stderr. */
const inspectFailure = (stdout: unknown, stderr: string) => Object.assign(new Error("Command failed: docker inspect"), { status: 1, stdout, stderr });

/** docker as the host saw it: three listed, one removed before inspect, then a second listing. */
function docker(opts: { stderr?: string; stdout?: unknown; relisted?: string[] } = {}) {
  const calls: string[][] = [];
  let lists = 0;
  const run = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "ps") {
      lists += 1;
      return `${(lists === 1 ? [id("aa"), id("ee"), id("bb")] : (opts.relisted ?? [id("aa"), id("bb")])).join("\n")}\n`;
    }
    throw inspectFailure("stdout" in opts ? opts.stdout : "aa0000000000\nweb\n", opts.stderr ?? `Error: No such object: ${id("ee")}\n`);
  };
  return { run, calls };
}

function slotDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t16277-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "slot-1.json"), text = JSON.stringify(holder);
  const prior = process.umask(0o022);
  try { writeFileSync(path, text, { mode: 0o644 }); } finally { process.umask(prior); }
  return { dir, path, text };
}

function sweep(dir: string, run: (args: string[]) => string) {
  return sweepEndedNamespaceTestSlots(dir, { host: operatorProc, hostname: () => "azure-vm", bootId: () => "boot",
    pidNamespace: () => INITIAL_PID_NAMESPACE, clock, containerCensus: () => dockerContainerCensus(run), log: () => {} });
}

test("a container exiting mid-census leaves the census complete and frees the gone owner's slot", t => {
  const { run, calls } = docker();
  assert.deepEqual(dockerContainerCensus(run), { complete: true, ids: [id("aa"), id("bb")], hostnames: ["aa0000000000", "web"] });
  assert.deepEqual(calls.map(args => args[0]), ["ps", "inspect", "ps"], "the listing is read again after a removal");
  const fixture = slotDir(t);
  const out = sweep(fixture.dir, docker().run);
  assert.deepEqual(out.map(row => row.outcome), ["released"], JSON.stringify(out));
  assert.equal(existsSync(fixture.path), false);
});

test("any other docker inspect failure still keeps the slot", t => {
  let clean = 0;
  const cases: { name: string; run: (args: string[]) => string; reason: RegExp }[] = [
    { name: "permission denied", run: docker({ stderr: "permission denied while trying to connect to the Docker daemon socket\n" }).run, reason: /docker census failed/ },
    { name: "no such object beside another error", run: docker({ stderr: `Error: No such object: ${id("ee")}\nError: context deadline exceeded\n` }).run, reason: /docker census failed/ },
    { name: "no stdout on the failure", run: docker({ stdout: undefined, stderr: `Error: No such object: ${id("ee")}\n` }).run, reason: /hostname|docker census failed/ },
    { name: "a container first seen in the second listing", run: docker({ relisted: [id("aa"), id("bb"), id("cc")] }).run, reason: /not inspected/ },
    { name: "a container created while every listed id inspects cleanly", run: (args: string[]) => {
      if (args[0] === "inspect") return "aa0000000000\nweb\n";
      return clean++ === 0 ? `${id("aa")}\n${id("bb")}\n` : `${id("aa")}\n${id("bb")}\n${id("dd")}\n`;
    }, reason: /not inspected/ },
    { name: "the second listing prints a bad line", run: docker({ relisted: ["short"] }).run, reason: /not a full container id/ },
    { name: "fewer hostnames than surviving ids", run: docker({ stdout: "aa0000000000\n" }).run, reason: /named 1 hostname\(s\) for 2/ },
  ];
  for (const c of cases) {
    const fixture = slotDir(t);
    const out = sweep(fixture.dir, c.run);
    assert.equal(out[0]?.outcome, "kept", c.name);
    assert.match(out[0]!.reason, c.reason, c.name);
    assert.equal(readFileSync(fixture.path, "utf8"), fixture.text, `${c.name}: the record is byte-identical`);
  }
  // A failure that is not shaped like docker's exit (no stderr string) is incomplete too.
  assert.equal(dockerContainerCensus(args => { if (args[0] === "ps") return `${id("aa")}\n`; throw failure("ETIMEDOUT"); }).complete, false);
});
