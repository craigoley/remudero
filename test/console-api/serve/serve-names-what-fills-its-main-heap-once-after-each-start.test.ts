// W1-T19553: serve reads its main heap once after each start. A generation samples from its start, writes one row half an
// hour later and turns the sampler off; a log request names the files and functions behind what the heap holds.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DAEMON_HEAP_PROFILE_STEP, startDaemonHeapProfiler, type HeapProfilerSession, type SamplingHeapNode } from "#src/lib/daemon-heap-profiler.js";
import { logRequestGuide, parseLogRequest, renderLogAnswer, type LogRequestAnswer } from "#src/lib/log-request.js";
import { SERVE_HEAP_PROFILE_AFTER_MS, SERVE_HEAP_PROFILE_CALLERS, SERVE_HEAP_PROFILE_FAILED_STEP, SERVE_HEAP_PROFILE_STEP, startServeHeapProfile } from "#src/lib/serve-heap-profile.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const MIB = 1_048_576;
const BUNDLE = "file:///app/dist/child-entries/run-task.mjs";
/** Line 2 is board code and line 4 plan code; the arrow on line 4 has a name only through esbuild's helper. */
const BUNDLE_TEXT = ["// src/lib/board.ts", "function readBoard() {}", "// src/lib/plan.ts", "var loadPlan = /* @__PURE__ */ __name(() => {}, \"loadPlan\");"].join("\n");
const ARROW = BUNDLE_TEXT.split("\n")[3]!.indexOf("() =>");

const node = (functionName: string, url: string, line: number, column: number, selfSize: number, children: SamplingHeapNode[] = []): SamplingHeapNode =>
  ({ callFrame: { functionName, url, lineNumber: line - 1, columnNumber: column }, selfSize, children });
/** The plan's parse holds 300 MiB through a builtin, the board 100 MiB of its own. */
const heap = (): SamplingHeapNode => node("(root)", "", 0, -1, 0, [
  node("", BUNDLE, 4, ARROW, 0, [node("parse", "", 0, -1, 300 * MIB)]), node("readBoard", BUNDLE, 2, 0, 100 * MIB)]);

function sampler(t: TestContext, { failOn, text = () => BUNDLE_TEXT, head = heap() }: { failOn?: string; text?: () => string; head?: SamplingHeapNode } = {}) {
  const posts: string[] = [], rows: Array<[string, Row]> = [], timers: Array<{ fn: () => void; ms: number }> = [];
  const state = { closed: 0 };
  const session: HeapProfilerSession = {
    post: async (method) => {
      posts.push(method);
      if (method === failOn) throw new Error(`${method} refused`);
      return method === "HeapProfiler.getSamplingProfile" ? { profile: { head } } : {};
    },
    close: () => { state.closed++; },
  };
  const ports = { log: (step: string, row: Row) => void rows.push([step, row]), openSession: () => session,
    setTimer: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return {}; }, clearTimer: () => {} };
  const stop = startServeHeapProfile({ ...ports, readText: text });
  t.after(stop);
  const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
  return { posts, rows, timers, state, settle, stop, ports };
}

test("W1-T19553: serve writes one heap row half an hour after its start and then stops sampling", async (t) => {
  const { posts, rows, timers, state, settle } = sampler(t);
  await settle();
  assert.deepEqual(posts, ["HeapProfiler.startSampling"], "sampling starts at once, so the start's own allocations are seen");
  assert.deepEqual(timers.map(({ ms }) => ms), [SERVE_HEAP_PROFILE_AFTER_MS]);
  assert.equal(SERVE_HEAP_PROFILE_AFTER_MS, 1_800_000);
  timers[0]!.fn();
  await settle();
  assert.deepEqual(rows.map(([step]) => step), [SERVE_HEAP_PROFILE_STEP]);
  assert.deepEqual(posts.slice(1), ["HeapProfiler.getSamplingProfile", "HeapProfiler.stopSampling"]);
  assert.equal(state.closed, 1);
  assert.equal(timers.length, 1, "no second reading is planned");
});

test("W1-T19553: a frame of serve's bundle is named by its source file and function, with its callers", async (t) => {
  const { rows, timers, settle } = sampler(t);
  await settle();
  timers[0]!.fn();
  await settle();
  const row = rows[0]![1];
  assert.deepEqual(row.top, [
    { function: "parse", live_bytes: 300 * MIB, callers: [{ function: "loadPlan", url: BUNDLE, module: "src/lib/plan.ts" }] },
    { function: "readBoard", url: BUNDLE, module: "src/lib/board.ts", live_bytes: 100 * MIB, callers: [] },
  ]);
  assert.equal(row.sampled_live_bytes, 400 * MIB);
  assert.ok((row.heap_used_bytes as number) > 0);
  assert.equal(row.bundle_unreadable, undefined);
});

test("W1-T19553: a long call path keeps its nearest callers, and an unreadable bundle still leaves a row that says why", async (t) => {
  let head = node("leaf", "file:///app/src/lib/x.ts", 1, 0, MIB);
  for (let i = 0; i < 12; i++) head = node(`f${i}`, BUNDLE, 2, 0, 0, [head]);
  const { rows, timers, settle } = sampler(t, { head: node("(root)", "", 0, -1, 0, [head]), text: () => { throw new Error("no bundle here"); } });
  await settle();
  timers[0]!.fn();
  await settle();
  const [step, row] = rows[0]!;
  assert.equal(step, SERVE_HEAP_PROFILE_STEP);
  assert.equal(row.bundle_unreadable, "no bundle here");
  const callers = (row.top as Array<{ callers: Row[] }>)[0]!.callers;
  assert.equal(callers.length, SERVE_HEAP_PROFILE_CALLERS);
  assert.deepEqual(callers[0], { function: "f0", url: BUNDLE });
});

test("W1-T19553: an inspector failure writes serve's own failure row and ends the sampler", async (t) => {
  for (const [failOn, stage] of [["HeapProfiler.startSampling", "start"], ["HeapProfiler.getSamplingProfile", "read"]] as const) {
    const { rows, timers, state, settle } = sampler(t, { failOn });
    await settle();
    timers[0]?.fn();
    await settle();
    assert.deepEqual(rows, [[SERVE_HEAP_PROFILE_FAILED_STEP, { stage, reason: `${failOn} refused` }]]);
    assert.equal(state.closed, 1);
  }
});

test("W1-T19553: a server that ends before its reading stops the sampler and writes nothing", async (t) => {
  const { posts, rows, timers, settle, stop } = sampler(t);
  await settle();
  stop();
  timers[0]!.fn();
  await settle();
  assert.deepEqual(posts, ["HeapProfiler.startSampling", "HeapProfiler.stopSampling"]);
  assert.deepEqual(rows, []);
});

test("W1-T19553: the daemon's own profiler keeps its steps, its row and its rhythm", async (t) => {
  const { ports, settle, timers, rows } = sampler(t);
  await settle();
  timers.length = 0;
  t.after(startDaemonHeapProfiler(ports));
  for (let i = 0; i < 3; i++) { await settle(); timers[i]!.fn(); }
  await settle();
  assert.deepEqual(rows.map(([step]) => step), Array(3).fill(DAEMON_HEAP_PROFILE_STEP));
  assert.equal(typeof (rows[0]![1].top as Row[])[0]!.frame, "string");
  assert.equal(timers.length, 4, "the next reading is planned after each one");
});

const kept: object[][] = [];
function keepRowsForTheHeapReading(): void {
  kept.push(Array.from({ length: 200_000 }, (_, i) => ({ id: i, name: `row-${i}` })));
}

test("W1-T19553: the real sampler names the function that allocated what the heap still holds", async (t) => {
  const rows: Array<[string, Row]> = [], timers: Array<() => void> = [];
  const stop = startServeHeapProfile({ log: (step, row) => void rows.push([step, row]), setTimer: (fn) => { timers.push(fn); return {}; }, clearTimer: () => {} });
  t.after(() => { stop(); kept.length = 0; });
  const until = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setImmediate(r)); };
  await until(() => timers.length > 0);
  keepRowsForTheHeapReading();
  timers[0]!();
  await until(() => rows.length > 0);
  const [step, row] = rows[0]!;
  assert.equal(step, SERVE_HEAP_PROFILE_STEP, JSON.stringify(row));
  const named = (row.top as Array<Row & { callers: Row[] }>).flatMap((frame) => [frame, ...frame.callers]);
  assert.ok(named.some((frame) => frame.function === "keepRowsForTheHeapReading"), JSON.stringify(row.top).slice(0, 2_000));
});

const SINCE = "2026-12-20T00:00:00.000Z";
async function ask(t: TestContext, rows: Row[]): Promise<LogRequestAnswer> {
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "serve_heap", since: SINCE }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  return (await answerLogRequests(writeLedger(rows, { scope: t }).dir, [parsed.request]))[0]!;
}

test("W1-T19553: a log request ranks the files behind the newest heap reading, and prints no path or text of the host", async (t) => {
  const at = (hour: number): string => `2026-12-20T0${hour}:00:00.000Z`;
  const reading = (hour: number, live: number): Row => ({ step: SERVE_HEAP_PROFILE_STEP, ts: at(hour), sampled_live_bytes: 400 * MIB, heap_used_bytes: 500 * MIB, read_ms: 800, top: [
    { function: "parse", live_bytes: live, callers: [{ function: "loadPlan", url: BUNDLE, module: "src/lib/plan.ts" }, { function: "serveCommand", url: BUNDLE, module: "src/run-task.ts" }] },
    { function: "readBoard", url: BUNDLE, module: "src/lib/board.ts", live_bytes: 60 * MIB, callers: [] },
    { function: "secret text", url: "file:///home/someone/private.js", live_bytes: 20 * MIB, callers: [] }, "not a frame"] });
  // The older reading comes last in the ledger, and still does not count.
  const answer = await ask(t, [reading(5, 300 * MIB), { step: SERVE_HEAP_PROFILE_FAILED_STEP, ts: at(4), stage: "read", reason: "x" }, reading(3, MIB)]);
  assert.deepEqual(answer.tables[0]!.rows, [["src/lib/plan.ts", "300.0", "75.0%"], ["src/lib/board.ts", "60.0", "15.0%"], ["-", "20.0", "5.0%"], ["(native)", "0.0", "0.0%"]]);
  assert.deepEqual(answer.tables[1]!.rows[0], ["parse", "(native)", "300.0", "75.0%", "loadPlan src/lib/plan.ts < serveCommand src/run-task.ts"]);
  assert.match(answer.facts.join("\n"), /The newest of 2 readings, written 2026-12-20T05:00:00\.000Z\nReadings that failed: 1\nHeap in use at the reading: 500\.0 MiB; held by sampled objects: 400\.0 MiB; pause: 800 ms/);
  const page = renderLogAnswer("0100-heap", "{}", answer, at(6));
  assert.doesNotMatch(page, /someone|private|secret|\/app\//);
  assert.match(logRequestGuide(), /^\| serve_heap \|/m);
  const none = await ask(t, [{ step: "serve.memory", ts: at(1) }]);
  assert.match(none.facts[0]!, /No heap reading of serve/);
  assert.deepEqual(none.tables, []);
});
