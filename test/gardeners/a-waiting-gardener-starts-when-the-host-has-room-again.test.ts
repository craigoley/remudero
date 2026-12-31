// 2026-12-31: gardens that used about 0.1 of a core stood up to 46 minutes behind four or five others like them. Each was
// charged what its last pass used while it ran, and a pass that finds nothing to do is busy for the two seconds it takes to
// start. The line also read the host's load only when a pass settled or another garden joined it, so room that came free in
// between went unused.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { cpuShareGardenPassSpawn, type GardenPassOutcome, type GardenPassSpawn, type RegisteredGardenName } from "#src/lib/garden-registry.js";

const BUSY = 20;
const QUIET = 1;

function line(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = { cores: 8, load1: BUSY, reads: 0 };
  const started: string[] = [];
  const holds = new Map<string, (cpuMs?: number, ranMs?: number) => void>();
  let now = 0;
  const fake: GardenPassSpawn = (name, _args, signal) => new Promise<GardenPassOutcome>((resolve) => {
    signal.admitted?.();
    started.push(name);
    holds.set(name, (cpuMs, ranMs = 0) => {
      now += ranMs;
      if (cpuMs !== undefined) signal.onCpu?.({ cpuMs, descendantCpuMs: null });
      resolve(0);
    });
  });
  // A pass whose garden has not reported its CPU is charged half a core: a busy host has room for two.
  const spawnPass = cpuShareGardenPassSpawn(fake, { load: () => { host.reads += 1; return host; }, nowMs: () => now });
  const settled = async () => { for (let i = 0; i < 3; i++) await setImmediate(); };
  return {
    host, started, settled,
    run: (name: RegisteredGardenName, signal: Parameters<GardenPassSpawn>[2] = { stopped: false }) => spawnPass(name, [], signal),
    aMinute: async () => { t.mock.timers.tick(60_000); await settled(); },
    end: async (name: string, cpuMs?: number, ranMs?: number) => { holds.get(name)!(cpuMs, ranMs); await settled(); },
  };
}

test("a gardener whose last pass was over in seconds is charged its CPU over a minute", async (t) => {
  const l = line(t);
  const names = ["scout", "plan", "test", "config", "gate"] as const;
  for (const name of names) {
    const pass = l.run(name);
    await l.settled();
    await l.end(name, 1_900, 2_000);
    assert.equal(await pass, 0);
  }
  const passes = names.map((name) => l.run(name));
  await l.settled();
  assert.deepEqual(l.started.slice(names.length), [...names], "1.9 s of CPU in each minute is 0.03 of a core, not 0.95");
  for (const name of names) await l.end(name, 1_900, 2_000);
  assert.deepEqual(await Promise.all(passes), names.map(() => 0));
});

test("a gardener that waits for room starts when the host has room again, while a long pass still runs", async (t) => {
  const l = line(t);
  const passes = [l.run("scout"), l.run("plan"), l.run("test"), l.run("config")];
  await l.settled();
  assert.deepEqual(l.started, ["scout", "plan"], "a busy host has room for two");
  await l.aMinute();
  assert.deepEqual(l.started, ["scout", "plan"], "still busy, so the line stands");
  l.host.load1 = QUIET;
  await l.aMinute();
  assert.deepEqual(l.started, ["scout", "plan", "test", "config"], "in the order they asked");
  for (const name of l.started) await l.end(name);
  assert.deepEqual(await Promise.all(passes), [0, 0, 0, 0]);
});

test("the line asks for the host's load only while a gardener waits for room", async (t) => {
  const l = line(t);
  const passes = [l.run("scout"), l.run("plan")];
  await l.settled();
  let reads = l.host.reads;
  await l.aMinute();
  assert.equal(l.host.reads, reads, "nobody waits");
  const stopped = { stopped: false };
  const waiting = l.run("test", stopped);
  reads = l.host.reads;
  await l.aMinute();
  assert.equal(l.host.reads, reads + 1);
  stopped.stopped = true;
  await l.aMinute();
  assert.equal(await waiting, null, "a gardener told to stop leaves the line at the next look");
  assert.deepEqual(l.started, ["scout", "plan"]);
  for (const name of [...l.started]) await l.end(name);
  assert.deepEqual(await Promise.all(passes), [0, 0]);
  reads = l.host.reads;
  await l.aMinute();
  assert.equal(l.host.reads, reads, "an empty line asks nothing");
});
