import assert from "node:assert/strict";
import test from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { bootSpawnHelper, createRoutedSpawnWindow, startSpawnHelper, stopBootedSpawnHelper } from "#src/lib/spawn-helper.js";

function fixture() {
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  let tick = () => {};
  let cleared = 0, unrefs = 0, time = 0;
  const timer = { unref: () => { unrefs++; } } as ReturnType<typeof setInterval>;
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  const window = createRoutedSpawnWindow(log, {
    clock: clockFromMillisFn(() => time),
    setInterval: ((fn: () => void, ms: number) => { assert.equal(ms, 60_000); tick = fn; return timer; }) as typeof setInterval,
    clearInterval: (() => { cleared++; }) as typeof clearInterval,
  });
  return { rows, log, window, tick: () => tick(), elapsed: (ms: number) => { time += ms; }, cleared: () => cleared, unrefs: () => unrefs };
}

test("W1-T19122 criterion 1: a window of three routed spawns flushes one spawn.routed row with calls 3", () => {
  const f = fixture();
  f.window.note("serve.spawn_helper", { started: true });
  for (const [via, sync_ms, command, reason] of [["helper", 2, "git", undefined], ["direct", 3, "ps", "helper_stopped"], ["helper", 1, "git", undefined]]) {
    f.window.note("spawn.routed", { via, sync_ms, command, reason });
  }
  assert.equal(f.rows.length, 1);
  f.elapsed(60_000);
  f.tick();
  assert.deepEqual(JSON.parse(JSON.stringify(f.rows)), [
    { step: "serve.spawn_helper", started: true },
    { step: "spawn.routed", calls: 3, helper: 2, direct: 1, sync_ms: 6, sync_ms_max: 3, window_ms: 60_000,
      commands: { git: 2, ps: 1 }, reasons: { helper_stopped: 1 } },
  ]);
  f.window.stop();
});

test("W1-T19122: command and reason counts cap named keys and reset after flush", () => {
  const f = fixture();
  for (let i = 0; i < 20; i++) f.window.note("spawn.routed", { via: "direct", command: `cmd${i}`, reason: `reason${i}`, sync_ms: 1 });
  f.window.flush();
  for (const field of ["commands", "reasons"]) {
    const counts = f.rows[0]![field] as Record<string, number>;
    assert.equal(Object.keys(counts).length, 17);
    assert.equal(counts.other, 4);
  }
  f.window.note("spawn.routed", { via: "helper", command: "git", sync_ms: 2 });
  f.window.stop();
  assert.equal(f.rows[1]!.calls, 1);
  assert.equal(f.rows[1]!.sync_ms, 2);
});

test("W1-T19122 criterion 3: an empty window writes no spawn.routed row", () => {
  const f = fixture();
  f.tick(); f.window.flush(); f.window.stop();
  assert.deepEqual(f.rows, []);
});

test("W1-T19122 criterion 4: stop flushes the open window once and a second stop writes nothing", () => {
  const f = fixture();
  f.window.note("spawn.routed", { via: "helper", command: "git", sync_ms: 1 });
  f.window.stop(); f.window.stop(); f.tick();
  assert.equal(f.rows.length, 1);
  assert.equal(f.cleared(), 1);
  assert.equal(f.unrefs(), 1);
});

test("W1-T19122 criterion 7: a serve boot still writes its raw serve.spawn_helper row with its fields", () => {
  const f = fixture();
  bootSpawnHelper(f.window.note, { RMD_SPAWN_HELPER: "off" }, "serve.spawn_helper");
  assert.deepEqual(f.rows, [{ step: "serve.spawn_helper", started: false, reason: "switch_off", switch: "RMD_SPAWN_HELPER", value: "off" }]);
  const helper = bootSpawnHelper(f.window.note, {}, "serve.spawn_helper");
  assert.ok(helper);
  assert.deepEqual(f.rows[1], { step: "serve.spawn_helper", started: true, pid: helper.pid, switch: "RMD_SPAWN_HELPER", value: "unset" });
  stopBootedSpawnHelper(helper); f.window.stop();
});

test("W1-T19122 criterion 8: a routed call through the windowed helper returns the same result as a plain one", async () => {
  const f = fixture();
  const plain = startSpawnHelper();
  const helper = bootSpawnHelper(f.window.note, {}, "serve.spawn_helper");
  assert.ok(helper);
  try {
    const request = { file: process.execPath, args: ["-e", "process.stdout.write('same')"] };
    const { sync_ms: plainMs, ...expected } = await plain.run(request);
    const { sync_ms: windowMs, ...actual } = await helper.run(request);
    assert.deepEqual(actual, expected);
    assert.ok(plainMs >= 0 && windowMs >= 0);
    assert.equal(f.rows.length, 1);
    f.window.flush();
    assert.equal(f.rows[1]!.calls, 1);
    assert.equal(f.rows[1]!.sync_ms, Math.round(windowMs * 100) / 100);
  } finally { plain.stop(); stopBootedSpawnHelper(helper); f.window.stop(); }
});

test("W1-T19122 criterion 9: a daemon-style helper still writes one spawn.routed row per call", async () => {
  const f = fixture();
  const helper = startSpawnHelper({ log: f.log });
  try {
    for (let i = 0; i < 3; i++) await helper.run({ file: process.execPath, args: ["-e", ""] });
    assert.equal(f.rows.length, 3);
    assert.ok(f.rows.every((row) => row.step === "spawn.routed" && row.calls === undefined));
  } finally { helper.stop(); f.window.stop(); }
});

test("W1-T19122 criterion 10: a throwing window never fails a routed spawn or changes its result", async () => {
  const window = createRoutedSpawnWindow(() => { throw new Error("disk full"); });
  const helper = startSpawnHelper({ log: window.note });
  const throwing = startSpawnHelper({ log: () => { throw new Error("note failed"); } });
  try {
    for (const current of [helper, throwing]) {
      const answer = await current.run({ file: process.execPath, args: ["-e", "process.stdout.write('same')"] });
      const { sync_ms, ...result } = answer;
      assert.deepEqual(result, { exitCode: 0, signal: null, stdout: "same", stderr: "", via: "helper" });
      assert.ok(sync_ms >= 0);
    }
    assert.doesNotThrow(window.flush);
    await helper.run({ file: process.execPath, args: ["-e", ""] });
    assert.doesNotThrow(window.stop);
  } finally { helper.stop(); throwing.stop(); window.stop(); }
});
