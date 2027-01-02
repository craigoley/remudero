// A build's type check waited 23 minutes on 2027-01-01 while the published room looked large enough, and its ledger row held the
// length of the wait alone. Each cause needs another remedy, so the row now splits the wait by cause.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { admitStaticWork, publishStaticWorkProjection, StaticPlace, type StaticAdmission, type TestSlotOptions } from "#src/lib/test-slot.js";
import { recordTypecheckPeak, type TypecheckPeakRow } from "#src/lib/typecheck-buildinfo.js";
import { readRelayedTypecheckPeaks, spawnCodexWorker } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MiB = 1024 ** 2;
// Real time: a record older than the container running this test counts as dead.
const START = Date.now();
const PUBLISHER = { pidNs: "pid:[1]", bootId: "boot", host: "waiter-host" };

/** One stage of 1,500 MiB that polls once a second; `world` sets the host up before each poll, numbered from 0. */
function wait(t: TestContext, world: (poll: number, at: { dir: string; project: (mib: number) => void }) => void, extra: Partial<TestSlotOptions> = {}): StaticAdmission {
  const dir = ownedFixtureDir(t, "static-wait-causes").dir;
  let now = START, poll = 0;
  const at = { dir, project: (mib: number) => publishStaticWorkProjection(mib, now, dir, PUBLISHER) };
  world(0, at);
  const admission = admitStaticWork("typecheck:preflight", {
    dir, platform: "linux", memoryBytes: 1500 * MiB, memoryHeadroom: () => 9000 * MiB, memoryTotal: () => 64_000 * MiB,
    clock: clockFromMillisFn(() => now), pollMs: 1_000, sleep: (ms) => { now += ms; world(++poll, at); },
    hostname: () => "waiter-host", bootId: () => "boot", pidNamespace: () => "pid:[1]", isPidAlive: () => true, log: () => {},
    processStartScan: () => ({ complete: false, reason: "not the initial pid namespace" }), ...extra,
  });
  t.after(() => admission.release());
  return admission;
}

const peer = (dir: string, name: string, extra: object): void => writeFileSync(join(dir, name), JSON.stringify({
  pid: process.pid, host: "waiter-host", bootId: "boot", pidNs: "pid:[1]", startedAt: new Date(START).toISOString(),
  heartbeatAt: new Date(START).toISOString(), label: "peer", memoryBytes: 1000 * MiB, ...extra,
}), { mode: 0o644 });

test("a static stage's wait is split by what held it at each poll", (t) => {
  let busy = false;
  const admission = wait(t, (poll, { dir, project }) => {
    if (poll === 0) { peer(dir, "slot-1.json", { ownerNonce: "suite" }); project(1000); }
    if (poll === 2) project(2000);
    if (poll === 5) { rmSync(join(dir, "slot-1.json")); peer(dir, "static-00000000-0000-4000-8000-000000000001.json", {
      pid: 15, pidNs: "pid:[2]", startedAt: new Date(START - 1_000).toISOString(),
    }); }
    if (poll === 9) { project(9000); busy = true; }
    if (poll === 10) busy = false;
  }, { cpuPressure: () => busy ? { tier: "shed", fullPct: 90, shedLinePct: 50, weightShare: 1 } as never : undefined });
  assert.equal(admission.outcome, "admitted", admission.note);
  assert.deepEqual(admission.waitedOn, { memory: 2_000, suites: 3_000, checks: 4_000, cpu: 1_000 });
  assert.equal(admission.waitedMs, 10_000, "the causes add up to the wait");
});

test("with no projection the causes are read from the raw headroom", (t) => {
  let headroom = 1000;
  const admission = wait(t, (poll, { dir }) => {
    if (poll === 0) peer(dir, "slot-1.json", { ownerNonce: "suite" });
    if (poll === 1) headroom = 2000;
    if (poll === 3) headroom = 2500;
  }, { memoryHeadroom: () => headroom * MiB });
  assert.deepEqual(admission.waitedOn, { memory: 1_000, suites: 2_000 });
});

test("a stage that did not wait, or takes over a finished stage's place, names no cause", (t) => {
  const admission = wait(t, (_, { project }) => project(9000));
  assert.equal("waitedOn" in admission, false);
  const place = new StaticPlace();
  place.keep({ ...admission, waitedMs: 5, waitedOn: { memory: 5 } }, MiB);
  assert.equal(place.take(MiB)?.waitedOn, undefined);
});

test("a sandboxed type check's relayed row keeps the known causes of its wait and nothing else", (t) => {
  const said: string[] = [];
  t.mock.method(process.stderr, "write", (text: string) => { said.push(text); return true; });
  recordTypecheckPeak(() => { throw Object.assign(new Error("read-only"), { code: "EROFS" }); }, "preflight", true,
    { peak: 1_093_496_800, rechecked: 1_234, compilerMemoryLimit: "3GiB", reuse: { changed: 12, lost: `packages:${"a".repeat(40)}` } }, "", 2_650_409, 4,
    { memory: 1_000_000.4, suites: 1_000_000, checks: 600_000, cpu: 50_409 });
  const [row] = readRelayedTypecheckPeaks(said.join(""));
  assert.deepEqual(row?.waited_on, { memory: 1_000_000, suites: 1_000_000, checks: 600_000, cpu: 50_409 }, "the longest row still fits the relay");
  const relay = (waited_on: unknown): Array<TypecheckPeakRow["waited_on"]> => readRelayedTypecheckPeaks(
    `rmd-typecheck-peak:${JSON.stringify({ step: "typecheck.peak", entry: "npm", warm: true, peak_rss_bytes: 7, waited_on })}\n`).map((r) => r.waited_on);
  assert.deepEqual(relay({ memory: 3, other: 9, suites: "4", checks: -1, cpu: 1.5 }), [{ memory: 3 }]);
  for (const bad of [null, "memory", [1], {}]) assert.deepEqual(relay(bad), [undefined]);
});

test("a build worker's own type check reaches the ledger with the causes of its wait", async (t) => {
  const root = ownedFixtureDir(t, "codex-wait-causes").dir, cwd = join(root, "tree"), workerHome = join(root, "home");
  mkdirSync(cwd);
  mkdirSync(workerHome);
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough().resume(), stdout, stderr: new PassThrough() });
  const peak = { step: "typecheck.peak", entry: "preflight", warm: true, peak_rss_bytes: 7, waited_ms: 9, waited_on: { suites: 9 } };
  await spawnCodexWorker({
    workerHome, cwd, prompt: "build", settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Bash"], runId: "run-1", taskId: "W1-T1",
    containment: {
      spawn: () => {
        for (const event of [{ type: "thread.started", thread_id: "waits" }, { type: "turn.started" },
          { type: "item.completed", item: { type: "command_execution", aggregated_output: `rmd-typecheck-peak:${JSON.stringify(peak)}\n` } },
          { type: "item.completed", item: { type: "agent_message", text: "done" } }, { type: "turn.completed", usage: {} }]) {
          stdout.write(`${JSON.stringify(event)}\n`);
        }
        stdout.once("end", () => proc.emit("exit", 0));
        stdout.end();
        return { process: proc as never, pid: 17_090 };
      },
      teardown: () => {},
    },
  } as Parameters<typeof spawnCodexWorker>[0], {
    claudeBin: "/unused", root,
    workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome: join(root, "codex-home") },
  } as never);
  const rows = readFileSync(ledgerPathFor({ root }), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.step === "typecheck.peak");
  assert.deepEqual(rows.map((row) => [row.run_id, row.source, row.waited_ms, row.waited_on]), [["run-1", "codex_command", 9, { suites: 9 }]]);
});
