// A frozen loop's row says whether its thread ran or waited. The profile cannot: a thread that waits for a CPU is sampled in
// whatever it was doing, so a starved loop reads as many slightly slow functions.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Worker } from "node:worker_threads";

import { parseLogRequest, renderLogAnswer, type LogRequestAnswer } from "#src/lib/log-request.js";
import { DAEMON_LOOP_STALL_STEPS, foldStallChunk, readThreadTime, startLoopStallProfiler, type LoopStallProfilerOptions,
  type ThreadTime } from "#src/lib/loop-stall-profiler.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const STEP = DAEMON_LOOP_STALL_STEPS.profile;

/** Holds the thread for `ms` without using a CPU, as a page read from disk does. */
const blockTheThread = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const spinTheThread = (ms: number): void => {
  const from = process.threadCpuUsage();
  for (let used = 0; used < ms * 1_000;) { const now = process.threadCpuUsage(from); used = now.user + now.system; }
};

/** A profiler whose watchdog is this test, so a stall closes when the test says so. */
function profiled(options: LoopStallProfilerOptions) {
  const worker = Object.assign(new EventEmitter(), { unref() {}, terminate: async () => 0 });
  const rows: Row[] = [];
  const profiler = startLoopStallProfiler({ ...options, spawn: () => worker as unknown as Worker });
  return {
    rows, profiler,
    begin: () => profiler.observe({ lagMs: 0, intervalMs: 40 }, (step, extra) => rows.push({ step, ...extra })),
    close: (beat: number) => worker.emit("message", { kind: "profile", beat, silent_ms: 1, unprofiled_ms: 0,
      fold: foldStallChunk(undefined, { nodes: [], startTime: 0, endTime: 0 }, []) }),
  };
}

test("a stall row holds what its thread ran and waited between the two heartbeats around it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const readings: ThreadTime[] = [
    { cpuMs: 100, queuedMs: 10, majorFaults: 5 },
    { cpuMs: 101, queuedMs: 10.4, majorFaults: 5 },
    { cpuMs: 351.2, queuedMs: 1_910.6, majorFaults: 47 },
    { cpuMs: 9_000, queuedMs: 9_000, majorFaults: 900 },
  ];
  const { rows, profiler, begin, close } = profiled({ threadTime: () => readings.shift()! });
  try {
    begin();
    for (let i = 0; i < 3; i++) t.mock.timers.tick(10);
    close(1);
    assert.deepEqual([rows[0]!.step, rows[0]!.cpu_ms, rows[0]!.run_queue_ms, rows[0]!.process_major_faults], [STEP, 250, 1_900, 42]);
    close(500);
    assert.equal(Object.hasOwn(rows[1]!, "cpu_ms"), false, "a stall whose closing heartbeat is gone claims nothing");
  } finally {
    profiler.stop();
  }
});

test("a stall row leaves out the wait for a CPU when the kernel does not say", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const readings of [[{}, {}], [{ queuedMs: 1 }, {}], [{}, { queuedMs: 1 }]]) {
    let calls = 0;
    const { rows, profiler, begin, close } = profiled({ threadTime: () => ({ cpuMs: 0, majorFaults: 0, ...readings[Math.min(1, calls++)] }) });
    try {
      begin();
      t.mock.timers.tick(10);
      close(0);
      assert.deepEqual([rows[0]!.cpu_ms, Object.hasOwn(rows[0]!, "run_queue_ms")], [0, false]);
    } finally {
      profiler.stop();
    }
  }
});

test("a thread that waits uses no CPU in its stall row, and a thread that works does", async () => {
  const stalled = async (hold: (ms: number) => void): Promise<Row> => {
    const { rows, profiler, begin, close } = profiled({});
    try {
      begin();
      hold(600);
      await new Promise((resolve) => setTimeout(resolve, 60));
      close(0);
      return rows[0]!;
    } finally {
      profiler.stop();
    }
  };
  const [waited, worked] = [await stalled(blockTheThread), await stalled(spinTheThread)];
  assert.ok(Number(waited.lag_ms) > 500, `the thread was held: ${JSON.stringify(waited)}`);
  assert.ok(Number(waited.cpu_ms) < 300, `waiting is not running: ${JSON.stringify(waited)}`);
  assert.ok(Number(worked.cpu_ms) >= 590, `work is running: ${JSON.stringify(worked)}`);
});

test("the wait for a CPU is read from schedstat, and a file that is missing, empty or all zero is not a wait of zero", (t) => {
  const { dir } = ownedFixtureDir(t, "schedstat");
  const queued = (text: string): number | undefined => {
    const path = join(dir, "schedstat");
    writeFileSync(path, text);
    return readThreadTime(path).queuedMs;
  };
  assert.equal(queued("1005303670 1051213821 152\n"), 1_051.213821);
  assert.equal(queued("1005303670 0 152\n"), 0, "a thread that ran and never waited");
  assert.deepEqual([queued("0 0 0\n"), queued(""), queued("not a number")], [undefined, undefined, undefined]);
  const missing = readThreadTime(join(dir, "missing"));
  assert.deepEqual([Object.hasOwn(missing, "queuedMs"), missing.cpuMs > 0, missing.majorFaults >= 0], [false, true, true]);
});

async function ask(rows: Row[], t: test.TestContext): Promise<LogRequestAnswer> {
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "loop_blockers", since: "2026-12-20T00:00:00.000Z" }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  return (await answerLogRequests(writeLedger(rows, { scope: t }).dir, [parsed.request]))[0]!;
}
const TITLE = "Where the loop's thread was in those stalls, in seconds";
const stall = (minute: number, more: Row): Row => ({ step: STEP, ts: `2026-12-20T01:${String(minute).padStart(2, "0")}:00.000Z`, lag_ms: 10_000,
  profiled_ms: 9_000, sync_spawn_ms: 0, unattributed_ms: 1_000, unprofiled_ms: 1_000, top_callers: [], ...more });

test("loop blockers: a table says how long the loop's thread ran, waited for a CPU, or waited for something else", async (t) => {
  const answer = await ask([
    stall(1, { cpu_ms: 2_000, run_queue_ms: 5_000, sync_spawn_ms: 1_000, process_major_faults: 40 }),
    stall(2, { cpu_ms: 10_100, run_queue_ms: 0, process_major_faults: 2 }),
    stall(3, {}),
    stall(4, { step: "runtime.loop_stall_profile", cpu_ms: 4_000 }),
    stall(5, { cpu_ms: 3_000, sync_spawn_ms: 1_500 }),
  ], t);
  const found = answer.tables.find((x) => x.title === TITLE)!;
  assert.deepEqual(found.columns.slice(1, 8), ["stalls that say", "blocked", "running", "waiting for a CPU", "in sync children", "waiting for something else",
    "waiting, the kernel does not say for what"]);
  assert.deepEqual(found.rows, [
    [STEP, "3", "30.0", "15.1", "5.0", "2.5", "2.0", "5.5", "42"],
    ["runtime.loop_stall_profile", "1", "10.0", "4.0", "not known", "0.0", "not known", "6.0", "0"],
  ], "a row from before this reading is left out, work past the lag cancels no other stall's wait, and a wait the kernel does not explain is named as neither kind");
  assert.ok(renderLogAnswer("q-1", "{}", answer, "2026-12-20T02:00:00.000Z").includes(TITLE));
});

test("loop blockers: rows from before the reading print no such table", async (t) => {
  const answer = await ask([stall(1, {}), stall(2, { cpu_ms: "2" }), stall(3, { cpu_ms: 5, lag_ms: -1 })], t);
  assert.equal(answer.tables.some((x) => x.title === TITLE), false);
});
