// W1-T19097: the stall profiler keeps a profile open at all times. These tests hold what is read from it when it closes: the
// daemon's `daemon.main_thread_cpu` row, the log request that ranks it, and that a stall's own profile never waits behind it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import v8 from "node:v8";
import { Worker } from "node:worker_threads";

import { logRequestGuide, parseLogRequest, renderLogAnswer } from "#src/lib/log-request.js";
import { DAEMON_LOOP_STALL_STEPS, foldStallChunk, foldThreadUse, LOOP_STALL_FORWARDING_FRAMES, startLoopStallProfiler, summarizeThreadUse,
  type CpuProfile, type LoopStallSteps, type ThreadUse } from "#src/lib/loop-stall-profiler.js";
import { SERVE_LOOP_STALL_STEPS } from "#src/lib/serve.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown> & { step: string };
const CPU = DAEMON_LOOP_STALL_STEPS.cpu!;
const MODULES: Record<number, string> = { 1: "src/lib/plan.ts", 2: "src/lib/sweep.ts" };

/** One held profile: `ran` lists what each 10 ms sample saw. Plan and sweep code are bundled frames, called by nobody. */
function held(ran: ReadonlyArray<"plan" | "sweep" | "gc" | "idle" | "native">): CpuProfile {
  const frame = (functionName: string, url = "", lineNumber = -1) => ({ functionName, url, lineNumber });
  const nodes: CpuProfile["nodes"] = [
    { id: 1, callFrame: frame("(root)"), children: [2, 3, 4, 5, 6] },
    { id: 2, callFrame: frame("parsePlan", "file:///srv/PRIVATE-HOST/dist/run-task.mjs", 0) },
    { id: 3, callFrame: frame("sweepFleet", "file:///srv/PRIVATE-HOST/dist/run-task.mjs", 1) },
    { id: 4, callFrame: frame("(garbage collector)") },
    { id: 5, callFrame: frame("(idle)") },
    { id: 6, callFrame: frame("(program)") },
  ];
  const ids = { plan: 2, sweep: 3, gc: 4, idle: 5, native: 6 };
  // One closing sample, so each listed one lasts its full 10 ms.
  return { nodes, startTime: 0, endTime: ran.length * 10_000, samples: [...ran.map((what) => ids[what]), 5], timeDeltas: [0, ...ran.map(() => 10_000)] };
}
const add = (use: ThreadUse | undefined, profile: CpuProfile): ThreadUse =>
  foldThreadUse(use, profile, LOOP_STALL_FORWARDING_FRAMES, foldStallChunk, (_url, line) => MODULES[line]);
const TWO_PROFILES = add(add(undefined, held(["plan", "gc", "gc", "idle", "sweep", "native"])), held(["plan", "plan", "gc", "idle", "idle", "sweep", "gc"]));

test("W1-T19097: the CPU row adds up its profiles and books garbage collection to the code that ran just before it", () => {
  const row = summarizeThreadUse(TWO_PROFILES);
  assert.deepEqual({ profiled: row.profiled_ms, profiles: row.profiles, busy: row.busy_ms, gc: row.gc_ms, native: row.native_ms, unread: row.unread_ms },
    { profiled: 130, profiles: 2, busy: 100, gc: 40, native: 10, unread: 0 });
  assert.deepEqual(row.gc_callers.map((f) => [f.function, f.module, f.self_ms]), [["parsePlan", "src/lib/plan.ts", 30], ["sweepFleet", "src/lib/sweep.ts", 10]]);
  assert.deepEqual(row.top_callers.map((f) => [f.function, f.self_ms]), [["parsePlan", 30], ["sweepFleet", 20]]);
  assert.deepEqual(row.top_inclusive.map((f) => [f.function, f.total_ms]), [["parsePlan", 30], ["sweepFleet", 20]]);
});

test("W1-T19097: a profile without samples never reads as a busy thread", () => {
  const row = summarizeThreadUse(add(undefined, { ...held([]), samples: [], timeDeltas: [], endTime: 60_000_000 }));
  assert.deepEqual([row.profiled_ms, row.busy_ms, row.gc_ms], [60_000, 0, 0]);
});

test("W1-T19097: a log request ranks the main thread's CPU by function and file, and prints no path of the host", async (t) => {
  const at = "2026-12-20T03:00:00.000Z";
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "main_thread_cpu", since: "2026-12-20T00:00:00.000Z" }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  const summary = summarizeThreadUse(TWO_PROFILES);
  const rows = [{ step: CPU, ts: at, ...summary }, { step: CPU, ts: "2026-12-20T04:00:00.000Z", ...summary, busy_ms: "broken" },
    { step: DAEMON_LOOP_STALL_STEPS.profile, ts: at, lag_ms: 9_000 }];
  const [answer] = await answerLogRequests(writeLedger(rows, { scope: t }).dir, [parsed.request]);
  assert.equal(answer!.read.rows, 2, "a stall's row is no CPU row");
  assert.deepEqual(answer!.tables.map((table) => table.title), ["Time of the main thread, in seconds", "Functions by CPU, with the builtins they called",
    "Functions with everything they called", "Functions that ran when garbage was collected"]);
  assert.deepEqual(answer!.tables[0]!.rows, [["2", "0.3", "0.1", "0.1", "0.0", "0.0"]]);
  assert.deepEqual(answer!.tables[3]!.rows[0]!.slice(1, 5), ["parsePlan", "src/lib/plan.ts", "2", "0.1"]);
  assert.ok(answer!.facts.includes("Times that were missing or unusable, counted as 0: 1"));
  assert.doesNotMatch(renderLogAnswer("q-1", "{}", answer!, at), /PRIVATE-HOST/);
  assert.match(logRequestGuide(), /^\| main_thread_cpu \|/m);
  const [none] = await answerLogRequests(writeLedger([rows[2]!], { scope: t }).dir, [parsed.request]);
  assert.match(none!.facts[0]!, /No CPU row is recorded/);
});

/** The inspector without V8. It reports three held profiles closed as soon as the first stall is being profiled. */
const FAKE_V8 = `{
const session = process.getBuiltinModule("node:inspector").Session.prototype;
let closed = 0;
session.connectToMainThread = function () {};
session.post = function (method, params, reply) {
  const profile = { nodes: [{ id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0 }, children: [] }], samples: [], timeDeltas: [], startTime: 0, endTime: 7000 };
  if (method === "Profiler.start") for (; closed < 3; closed++) this.emit("Profiler.consoleProfileFinished", { params: { profile } });
  setImmediate(() => reply(null, method === "Profiler.stop" ? { profile } : {}));
};
}`;

function arm(options: { prelude?: string; steps?: LoopStallSteps; cpuMs: number }) {
  const rows: Row[] = [];
  const given: Array<{ cpuMs?: number }> = [];
  const profiler = startLoopStallProfiler({ ...(options.steps === undefined ? {} : { steps: options.steps }), spawn: (source, workerData) => {
    given.push(workerData);
    return new Worker(`${options.prelude ?? ""}${source}`, { eval: true, workerData: { ...workerData, heldMs: 50, ...(workerData.cpuMs === undefined ? {} : { cpuMs: options.cpuMs }) } });
  } });
  profiler.observe({ lagMs: 1, intervalMs: 100 }, (step, extra) => rows.push({ step, ...extra }));
  return { rows, given, profiler };
}
function burnTheLoop(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) Array.from({ length: 1_000 }, (_, i) => i * 31);
}
/** Blocks the loop until `done`, again and again: on a busy host the watchdog can sleep through one stall. */
const stallUntil = (done: () => boolean, what: string): Promise<void> => {
  let turns = 0;
  return until(() => {
    if (done()) return true;
    if (turns++ % 50 === 0) burnTheLoop(600);
    return false;
  }, what);
};
async function until(done: () => boolean, what: string): Promise<void> {
  const end = performance.now() + 20_000;
  while (!done()) {
    assert.ok(performance.now() < end, `no ${what} in 20 s`);
    await sleep(20);
  }
}

test("W1-T19097: a stall is reported before any held profile is read, and only the newest one waits for it", async () => {
  const { rows, profiler } = arm({ prelude: FAKE_V8, cpuMs: 1 });
  try {
    assert.equal(await profiler.ready(), true);
    await sleep(60);
    await stallUntil(() => rows.filter((row) => row.step === CPU).length > 0 || rows.some((row) => row.step === DAEMON_LOOP_STALL_STEPS.failed), "CPU row");
    assert.equal(rows[0]!.step, DAEMON_LOOP_STALL_STEPS.profile);
    const cpu = rows.find((row) => row.step === CPU)!;
    assert.deepEqual([cpu.profiles, cpu.profiled_ms, cpu.unread_ms], [1, 7, 14], "two of the three closed profiles were let go, and the row says so");
  } finally {
    profiler.stop();
  }
});

test("W1-T19097: a loop whose steps name no CPU row reads no held profile", async () => {
  const { rows, given, profiler } = arm({ prelude: FAKE_V8, cpuMs: 1, steps: SERVE_LOOP_STALL_STEPS });
  try {
    assert.equal(await profiler.ready(), true);
    await sleep(60);
    await stallUntil(() => rows.length > 0, "stall row");
    await sleep(200);
    assert.deepEqual(rows.map((row) => row.step), [SERVE_LOOP_STALL_STEPS.profile]);
    assert.equal(given[0]!.cpuMs, undefined);
  } finally {
    profiler.stop();
  }
});

// LAST: a profile enables V8's Profiler domain, whose disconnect resets this process's precise coverage.
test("W1-T19097: V8's own held profile names the function that used the main thread between two stalls", async () => {
  const { rows, profiler } = arm({ cpuMs: 300 });
  try {
    assert.equal(await profiler.ready(), true);
    await sleep(60);
    const seen = (): Row | undefined => rows.find((row) => row.step === CPU && (row.top_callers as Array<{ function: string }>).some((f) => f.function === "burnTheLoop"));
    // Nothing is sampled before the watchdog has seen a stall, so the stalls repeat here too.
    let turns = 0;
    await until(() => {
      burnTheLoop(turns++ % 50 === 0 ? 400 : 5);
      return seen() !== undefined || rows.some((row) => row.step === DAEMON_LOOP_STALL_STEPS.failed);
    }, "CPU row that names the function");
    const row = seen();
    assert.ok(row !== undefined && (row.busy_ms as number) > 0, JSON.stringify(rows));
  } finally {
    v8.takeCoverage();
    profiler.stop();
  }
});
