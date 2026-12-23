// W1-T17892: V8's sampler thread can spin on a sample it never processes, and every later profile is then empty. It
// ends only when no profile is open, so the recorder closes all of them and the next stall starts a new sampler.
import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { startLoopStallProfiler } from "#src/lib/loop-stall-profiler.js";

type Row = { step: string } & Record<string, unknown>;

const PROFILE_STEP = "daemon.loop_stall_profile";
/** Slots of the probe the fake V8 counts into. */
const STUCK = 0;
const SAMPLERS = 1;
const OPEN = 2;
const HELD_CLOSED = 3;
const FEWEST_OPEN = 4;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** V8 in place of the inspector. One sampler serves every open profile: it starts with the first and ends with the last,
 *  and while it is stuck each profile comes back without a sample. */
const FAKE_V8 = `{
const probe = new Int32Array(process.getBuiltinModule("node:worker_threads").workerData.probe);
const vm = process.getBuiltinModule("node:vm");
const open = new Set();
const start = (title) => {
  if (open.size === 0) Atomics.add(probe, ${SAMPLERS}, 1);
  open.add(title);
  Atomics.store(probe, ${OPEN}, open.size);
};
const stop = (title) => {
  if (!open.delete(title)) return;
  if (open.size === 0) Atomics.store(probe, ${STUCK}, 0);
  Atomics.store(probe, ${OPEN}, open.size);
  if (open.size < Atomics.load(probe, ${FEWEST_OPEN})) Atomics.store(probe, ${FEWEST_OPEN}, open.size);
};
const mainConsole = { profile: start, profileEnd: (title) => { stop(title); Atomics.add(probe, ${HELD_CLOSED}, 1); } };
const session = process.getBuiltinModule("node:inspector").Session.prototype;
session.connectToMainThread = function () {};
session.post = function (method, params, reply) {
  let result = {};
  if (method === "Profiler.start") start("the stall");
  if (method === "Profiler.stop") {
    const samples = Atomics.load(probe, ${STUCK}) === 1 ? [] : [2];
    result = { profile: { nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0 }, children: [2] },
      { id: 2, callFrame: { functionName: "busy", url: "file:///busy.js", lineNumber: 0 }, children: [] },
    ], samples, timeDeltas: samples.map(() => 0), startTime: 0, endTime: 300000 } };
    stop("the stall");
  }
  if (method === "Runtime.evaluate") vm.runInNewContext(params.expression, { console: mainConsole });
  setImmediate(() => reply(null, result));
};
}`;

function arm(heldMs?: number) {
  const probe = new Int32Array(new SharedArrayBuffer(5 * Int32Array.BYTES_PER_ELEMENT));
  probe[FEWEST_OPEN] = 99;
  const rows: Row[] = [];
  const profiler = startLoopStallProfiler({ spawn: (source, workerData) => new Worker(`${FAKE_V8}${source}`, {
    eval: true, workerData: { ...workerData, ...(heldMs === undefined ? {} : { heldMs }), probe: probe.buffer } }) });
  profiler.observe({ lagMs: 1, intervalMs: 100 }, (step, extra) => rows.push({ step, ...extra }));
  const read = (slot: number) => Atomics.load(probe, slot);
  return { probe, rows, profiler, read, async stall(): Promise<Row> {
    await sleep(60);
    const seen = rows.length;
    const end = performance.now() + 400;
    while (performance.now() < end) Array.from({ length: 1000 }, (_, i) => i * 31);
    await waitFor(() => rows.length > seen, "the stall's row");
    assert.equal(rows[seen]!.step, PROFILE_STEP, JSON.stringify(rows[seen]));
    return rows[seen]!;
  } };
}

const names = (row: Row) => (row.top_frames as Array<{ function: string }>).map((frame) => frame.function);

test("W1-T17892 criterion 1: an empty profile closes every open profile and the next stall opens a new pair", async () => {
  const { probe, profiler, read, stall } = arm();
  try {
    assert.equal(await profiler.ready(), true);
    assert.deepEqual(names(await stall()), ["busy"]);
    assert.equal(read(OPEN), 1, "a healthy sampler keeps its held profile");
    Atomics.store(probe, STUCK, 1);
    assert.deepEqual(names(await stall()), [], "the stuck sampler names nothing");
    await waitFor(() => read(OPEN) === 0, "every profile to close");
    assert.deepEqual(names(await stall()), ["busy"], "a new sampler names the stall again");
    assert.equal(read(SAMPLERS), 2);
    assert.equal(read(OPEN), 1, "and its held profile is open");
  } finally {
    profiler.stop();
  }
});

test("W1-T17892 criterion 2: the row says the sampler was reset", async () => {
  const { probe, profiler, stall } = arm();
  try {
    assert.equal(await profiler.ready(), true);
    assert.equal("sampler_reset" in (await stall()), false);
    Atomics.store(probe, STUCK, 1);
    assert.equal((await stall()).sampler_reset, true);
    assert.equal("sampler_reset" in (await stall()), false, "only the stall that found it says so");
  } finally {
    profiler.stop();
  }
});

test("W1-T17892 criterion 3: invariant:healthy-sampler-stays-held — a healthy sampler keeps its held profile", async () => {
  const { profiler, read, stall } = arm(50);
  try {
    assert.equal(await profiler.ready(), true);
    await stall();
    await stall();
    const closed = read(HELD_CLOSED);
    await waitFor(() => read(HELD_CLOSED) >= closed + 3, "three replacements between stalls");
    assert.equal(read(SAMPLERS), 1, "one sampler for the whole boot");
    assert.equal(read(FEWEST_OPEN), 1, "each held profile closed only after its successor opened");
  } finally {
    profiler.stop();
  }
});
