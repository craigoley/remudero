/**
 * W1-T15725 — the garden lane admits passes by measured CPU share, not a fixed count of two. Each fake pass reports
 * its CPU and is released by hand; the clock and the host load are injected, so every share and budget is exact.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  cpuShareGardenPassSpawn, gardenCpuBudget, UNMEASURED_GARDEN_CPU_SHARE, type GardenPassOutcome, type GardenPassSpawn,
  type RegisteredGardenName,
} from "#src/lib/garden-registry.js";

function lane(load = { cores: 8, load1: 20 }) {
  let now = 0;
  const holds = new Map<string, (cpuMs: number | undefined, elapsedMs: number) => void>();
  const started: string[] = [];
  const fake: GardenPassSpawn = (name, _args, signal) => new Promise<GardenPassOutcome>((resolve) => {
    signal.admitted?.();
    started.push(name);
    holds.set(name, (cpuMs, elapsedMs) => {
      holds.delete(name);
      // The figures below are per second of a pass that lasts a minute: a shorter one is averaged over a minute.
      now += elapsedMs * 60;
      if (cpuMs !== undefined) signal.onCpu?.({ cpuMs: cpuMs * 60, descendantCpuMs: null });
      resolve(0);
    });
  });
  const spawnPass = cpuShareGardenPassSpawn(fake, { load: () => load, nowMs: () => now });
  const run = (name: RegisteredGardenName, signal: Parameters<GardenPassSpawn>[2] = { stopped: false }) => spawnPass(name, [], signal);
  const finish = async (name: string, cpuMs: number | undefined, elapsedMs = 1_000) => {
    await setImmediate();
    holds.get(name)!(cpuMs, elapsedMs);
    await setImmediate();
    await setImmediate();
  };
  /** One measured pass of `name`, alone on the lane, using `share` of a core. */
  const measure = async (name: RegisteredGardenName, share: number) => {
    const pass = run(name);
    await finish(name, share * 1_000);
    assert.equal(await pass, 0);
  };
  return { started, run, finish, measure, holds };
}

test("W1-T15725: the budget is what the host leaves after headroom and non-garden load, never below one core", () => {
  assert.equal(gardenCpuBudget({ cores: 8, load1: 3 }, 0), 3);
  assert.equal(gardenCpuBudget({ cores: 8, load1: 3 }, 1.5), 4.5, "the running passes' own load is not counted twice");
  assert.equal(gardenCpuBudget({ cores: 8, load1: 20 }, 0), 1);
  assert.equal(gardenCpuBudget({ cores: Number.NaN, load1: Number.NaN }, 0), 1);
  assert.equal(gardenCpuBudget({ cores: 8, load1: -1 }, 0), 6);
});

test("W1-T15725: a cold start admits two unmeasured passes, as the fixed width did, and holds the third", async () => {
  const f = lane();
  assert.equal(UNMEASURED_GARDEN_CPU_SHARE, 0.5);
  const passes = [f.run("plan"), f.run("test"), f.run("config")];
  await setImmediate();
  assert.deepEqual(f.started, ["plan", "test"]);
  await f.finish("plan", undefined);
  assert.deepEqual(f.started, ["plan", "test", "config"], "a settled pass frees its share");
  await f.finish("test", undefined);
  await f.finish("config", undefined);
  assert.deepEqual(await Promise.all(passes), [0, 0, 0]);
});

test("W1-T15725: light passes run together, and a pass that does not fit waits in queue order for room", async () => {
  const f = lane();
  await f.measure("config", 0.7);
  await f.measure("export", 0.02);
  await f.measure("gate", 0.06);
  await f.measure("inbox", 0.3);
  const exportPass = f.run("export");
  const gate = f.run("gate");
  const inbox = f.run("inbox");
  await setImmediate();
  assert.deepEqual(f.started.slice(4), ["export", "gate", "inbox"], "0.38 of a core runs at once on a one-core budget");
  const config = f.run("config");
  const test = f.run("test");
  await setImmediate();
  // config (0.7) does not fit beside 0.38, and test (unmeasured, 0.5) does not start ahead of it.
  assert.deepEqual(f.started.slice(4), ["export", "gate", "inbox"]);
  await f.finish("inbox", 300);
  assert.deepEqual(f.started.slice(4), ["export", "gate", "inbox", "config"], "config starts once 0.78 fits");
  await f.finish("config", 700);
  assert.deepEqual(f.started.slice(4), ["export", "gate", "inbox", "config", "test"]);
  await f.finish("export", 20);
  await f.finish("gate", 60);
  await f.finish("test", undefined);
  assert.deepEqual(await Promise.all([exportPass, gate, inbox, config, test]), [0, 0, 0, 0, 0]);
});

test("W1-T15725: with nothing running, a pass wider than the budget still starts", async () => {
  const f = lane();
  await f.measure("config", 3);
  const pass = f.run("config");
  await setImmediate();
  assert.deepEqual(f.started, ["config", "config"]);
  await f.finish("config", 3_000);
  assert.equal(await pass, 0);
});

test("W1-T15725: a stopped pass never starts, and a stopped admitted pass resolves without spawning", async () => {
  const f = lane();
  const first = f.run("plan");
  const second = f.run("test");
  const stopped = { stopped: false };
  const held = f.run("config", stopped);
  await setImmediate();
  stopped.stopped = true;
  await f.finish("plan", undefined);
  assert.equal(await held, null);
  assert.deepEqual(f.started, ["plan", "test"]);
  await f.finish("test", undefined);
  assert.deepEqual(await Promise.all([first, second]), [0, 0]);
  assert.equal(await f.run("plan", { stopped: true }), null, "a pass stopped before it is admitted resolves null");
});
