/**
 * W1-T19146: core's spawn helper ended one morning and was never started again, so 1,251 programs were started by core
 * itself, 59 ms of its main thread each, against 0.1 ms through the helper. A helper that has ended is started again
 * now, after a wait that grows while helpers keep ending quickly.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { bootSpawnHelper, HELPER_SOURCE, installedSpawnHelper, installSpawnHelper, keepSpawnHelper, runRouted, startSpawnHelper,
  type SpawnHelper, type SpawnHelperOptions } from "#src/lib/spawn-helper.js";
import { makeTempDir } from "#src/lib/tmp.js";

type Row = { step: string } & Record<string, unknown>;
const STEP = "daemon.spawn_helper";

function harness() {
  const rows: Row[] = [];
  const time = { ms: 0 };
  return { rows, time, clock: clockFromMillisFn(() => time.ms),
    log: (step: string, extra: Record<string, unknown> = {}): void => { rows.push({ step, ...extra }); },
    of: (step: string): Row[] => rows.filter((row) => row.step === step) };
}

async function until(what: string, holds: () => boolean): Promise<void> {
  for (let turn = 0; turn < 1_000 && !holds(); turn++) await sleep(10);
  assert.ok(holds(), what);
}

function stopAfter(t: TestContext, helper: SpawnHelper): SpawnHelper {
  t.after(() => { helper.stop(); });
  return helper;
}

/** Helpers without a process: `end` ends the newest one, as its process's exit would. */
function fakeStarts() {
  const started: SpawnHelperOptions[] = [];
  let dead: string | undefined;
  return {
    started,
    end(exitCode = 1): void {
      dead = `helper_exited: ${exitCode}`;
      started.at(-1)!.onEnd!({ reason: dead, exitCode, signal: null, inFlight: 0 });
    },
    start(options: SpawnHelperOptions): SpawnHelper {
      started.push(options);
      dead = undefined;
      return { pid: started.length, unhealthy: () => dead, noteDirect: () => undefined, stop: () => undefined,
        run: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", via: dead === undefined ? "helper" : "direct", sync_ms: 0 }) };
    },
  };
}

test("W1-T19146: a helper that ended is started again, and the request it had taken is not run by the new one", async (t) => {
  const h = harness();
  const helper = stopAfter(t, keepSpawnHelper(STEP, { log: h.log, clock: h.clock }));
  const first = helper.pid!;
  const dir = makeTempDir("helper-ended");
  const ran = join(dir, "ran");
  const taken = helper.run({ file: "sh", args: ["-c", `echo x >> '${ran}'; sleep 0.3`] });
  await until("the request runs", () => existsSync(ran));
  h.time.ms = 90_000;
  process.kill(first, "SIGKILL");
  const lost = await taken;
  assert.deepEqual([lost.via, lost.error], ["helper", "helper_died_in_flight"]);
  await until("the end is logged", () => h.of(`${STEP}_ended`).length === 1);
  assert.deepEqual(h.of(`${STEP}_ended`), [{ step: `${STEP}_ended`, reason: "helper_exited: SIGKILL", exit_code: null, signal: "SIGKILL",
    in_flight: 1, lifetime_ms: 90_000, quick_ends: 0, restart_wait_ms: 0 }]);

  const direct = await helper.run({ file: "echo", args: ["one"] });
  assert.deepEqual([direct.via, direct.stdout], ["direct", "one\n"], "the first request after the end runs directly");
  const routed = await helper.run({ file: "echo", args: ["two"] });
  assert.deepEqual([routed.via, routed.stdout], ["helper", "two\n"], "the next one goes through the new helper");
  assert.notEqual(helper.pid, first);
  assert.deepEqual(h.of(STEP), [{ step: STEP, started: true, pid: helper.pid, restarts: 1 }]);
  await sleep(400);
  assert.equal(readFileSync(ran, "utf8"), "x\n", "the lost request ran once");
});

test("W1-T19146: the wait doubles while helpers end quickly, requests run directly meanwhile, and a healthy life resets it", async () => {
  const h = harness();
  const fake = fakeStarts();
  const helper = keepSpawnHelper(STEP, { log: h.log, clock: h.clock }, fake.start);
  const via = async (): Promise<string> => (await helper.run({ file: "true" })).via;
  const waits: unknown[] = [];
  for (let end = 1; end <= 12; end++) {
    h.time.ms += 5;
    fake.end();
    const wait = Number(h.of(`${STEP}_ended`).at(-1)?.restart_wait_ms);
    waits.push(wait);
    h.time.ms += wait - 1;
    assert.equal(await via(), "direct");
    assert.equal(fake.started.length, end, "none is started before the wait is over");
    h.time.ms += 1;
    assert.equal(await via(), "direct", "the request that finds the wait over still runs directly");
    assert.equal(fake.started.length, end + 1);
    assert.equal(await via(), "helper");
  }
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 600, 600].map((s) => s * 1_000));

  h.time.ms += 60_000;
  fake.end();
  assert.deepEqual([h.of(`${STEP}_ended`).at(-1)?.quick_ends, h.of(`${STEP}_ended`).at(-1)?.restart_wait_ms], [0, 0]);
  helper.noteDirect("git", 1, "unsupported_encoding");
  assert.equal(await via(), "helper", "a start its caller made directly brings the next helper too");
});

test("W1-T19146: a helper that cannot be started again leaves requests direct and is tried after a longer wait", async () => {
  const h = harness();
  const fake = fakeStarts();
  let refuse = false;
  const helper = keepSpawnHelper(STEP, { log: h.log, clock: h.clock }, (options) => {
    if (refuse) throw new Error("no process left");
    return fake.start(options);
  });
  h.time.ms = 60_000;
  fake.end();
  refuse = true;
  for (const wait of [1_000, 2_000]) {
    assert.equal((await helper.run({ file: "true" })).via, "direct");
    const row = h.of(`${STEP}_ended`).at(-1);
    assert.deepEqual([row?.reason, row?.restart_wait_ms], ["start_failed: no process left", wait]);
    h.time.ms += wait;
  }
  refuse = false;
  await helper.run({ file: "true" });
  assert.equal((await helper.run({ file: "true" })).via, "helper");
});

test("W1-T19146: a helper whose answers cannot be read is ended and replaced, and one that was stopped is not", async (t) => {
  const h = harness();
  let garbling = true;
  const helper = stopAfter(t, keepSpawnHelper(STEP, { log: h.log, clock: h.clock }, (options) => {
    const source = garbling ? `process.stdin.on("data", () => process.stdout.write("not an answer\\n"));` : HELPER_SOURCE;
    garbling = false;
    return startSpawnHelper({ ...options, source });
  }));
  h.time.ms = 60_000;
  assert.equal((await helper.run({ file: "true" })).error, "helper_died_in_flight");
  await until("its process is ended", () => h.of(`${STEP}_ended`).length === 1);
  assert.match(String(h.of(`${STEP}_ended`)[0]?.reason), /^helper_garbled: /, "the first reason is the one logged");
  await helper.run({ file: "true" });
  assert.equal((await helper.run({ file: "true" })).via, "helper");

  const pid = helper.pid!;
  helper.stop();
  await until("the stopped process is gone", () => { try { process.kill(pid, 0); return false; } catch { return true; } });
  assert.equal((await helper.run({ file: "true" })).via, "direct");
  assert.equal(h.of(`${STEP}_ended`).length, 1, "a stop is no end to report");
  assert.equal(helper.pid, pid, "and nothing is started after it");
});

test("W1-T19146: the helper a boot installs is started again", async (t) => {
  const h = harness();
  t.after(() => { installedSpawnHelper()?.stop(); installSpawnHelper(undefined); });
  const helper = bootSpawnHelper(h.log, {}, STEP)!;
  const first = helper.pid!;
  process.kill(first, "SIGTERM");
  await until("the end is logged", () => h.of(`${STEP}_ended`).length === 1);
  assert.equal(h.of(`${STEP}_ended`)[0]?.signal, "SIGTERM");
  for (let turn = 0; turn < 200 && helper.pid === first; turn++) {
    assert.equal((await runRouted({ file: "true" })).exitCode, 0);
    await sleep(20);
  }
  assert.equal((await runRouted({ file: "true" })).via, "helper");
  assert.equal(installedSpawnHelper()?.pid, helper.pid, "readers of the helper's process id see the new one");
});
