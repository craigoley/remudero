// W1-T17770: V8 walks the whole heap to start a profile when no other one is open, inside the stall being recorded.
// The recorder holds one profile open after a boot's first stall, so only that first start pays for the walk.
import assert from "node:assert/strict";
import test from "node:test";
import v8 from "node:v8";
import { Worker } from "node:worker_threads";
import { startLoopStallProfiler } from "#src/lib/loop-stall-profiler.js";

type Row = { step: string } & Record<string, unknown>;

const PROFILE_STEP = "daemon.loop_stall_profile";
const FAILED_STEP = "daemon.loop_stall_profile_failed";
/** Slots of the probe a prelude counts into. */
const WALKS = 0;
const HELD_CLOSED = 1;
const OPEN = 2;
const MOST_OPEN = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** V8 in place of the inspector: it counts the profiles open, and a heap walk for each start that finds none open. */
const FAKE_V8 = `{
const probe = new Int32Array(process.getBuiltinModule("node:worker_threads").workerData.probe);
const vm = process.getBuiltinModule("node:vm");
const open = new Set();
const start = (title) => {
  if (open.size === 0) Atomics.add(probe, ${WALKS}, 1);
  open.add(title);
  Atomics.store(probe, ${OPEN}, open.size);
  if (open.size > Atomics.load(probe, ${MOST_OPEN})) Atomics.store(probe, ${MOST_OPEN}, open.size);
};
const stop = (title) => { if (open.delete(title)) Atomics.store(probe, ${OPEN}, open.size); };
const mainConsole = { profile: start, profileEnd: (title) => { stop(title); Atomics.add(probe, ${HELD_CLOSED}, 1); } };
const session = process.getBuiltinModule("node:inspector").Session.prototype;
session.connectToMainThread = function () {};
session.post = function (method, params, reply) {
  if (method === "Profiler.start") start("the stall");
  if (method === "Profiler.stop") stop("the stall");
  if (method === "Runtime.evaluate") vm.runInNewContext(params.expression, { console: mainConsole });
  const profile = { nodes: [{ id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0 }, children: [] }], samples: [], timeDeltas: [], startTime: 0, endTime: 1 };
  setImmediate(() => reply(null, method === "Profiler.stop" ? { profile } : {}));
};
}`;

/** The real inspector, counting the held profiles V8 itself reports closed: it reports one only if it was open. */
const REAL_V8 = `{
const probe = new Int32Array(process.getBuiltinModule("node:worker_threads").workerData.probe);
const session = process.getBuiltinModule("node:inspector").Session.prototype;
const connect = session.connectToMainThread;
session.connectToMainThread = function () {
  this.on("Profiler.consoleProfileFinished", () => Atomics.add(probe, ${HELD_CLOSED}, 1));
  return connect.call(this);
};
}`;

function arm(prelude: string, heldMs?: number) {
  const probe = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
  const rows: Row[] = [];
  const profiler = startLoopStallProfiler({ spawn: (source, workerData) => new Worker(`${prelude}${source}`, {
    eval: true, workerData: { ...workerData, ...(heldMs === undefined ? {} : { heldMs }), probe: probe.buffer } }) });
  profiler.observe({ lagMs: 1, intervalMs: 100 }, (step, extra) => rows.push({ step, ...extra }));
  const count = (step: string) => rows.filter((row) => row.step === step).length;
  return { probe, rows, profiler, count, /** Resolves with the held profiles replaced while the loop was blocked. */ async stall(ms: number): Promise<number> {
    const seen = count(PROFILE_STEP);
    const closed = Atomics.load(probe, HELD_CLOSED);
    const end = performance.now() + ms;
    while (performance.now() < end) Array.from({ length: 1000 }, (_, i) => i * 31);
    const replaced = Atomics.load(probe, HELD_CLOSED) - closed;
    await waitFor(() => count(PROFILE_STEP) > seen || count(FAILED_STEP) > 0, "the stall's row");
    return replaced;
  } };
}

test("W1-T17770 criterion 1: only the first recorded stall of a boot starts a profile with none open", async () => {
  const { probe, profiler, count, stall } = arm(FAKE_V8);
  try {
    assert.equal(await profiler.ready(), true);
    assert.equal(probe[WALKS], 0, "no profile before the first stall");
    for (let n = 0; n < 3; n++) { await sleep(60); await stall(400); }
    assert.equal(count(PROFILE_STEP), 3, "every stall still writes its row");
    assert.equal(probe[WALKS], 1);
    assert.equal(count(FAILED_STEP), 0);
  } finally {
    profiler.stop();
  }
});

test("W1-T17770 criterion 2: the held profile is replaced while another is open, so its samples stay bounded and no walk returns", async () => {
  const { probe, profiler, stall } = arm(FAKE_V8, 50);
  try {
    assert.equal(await profiler.ready(), true);
    await sleep(60);
    await stall(400);
    await waitFor(() => Atomics.load(probe, HELD_CLOSED) >= 3, "three replacements");
    // One stall many periods long: no beat changes inside it, and the held profile is still replaced.
    const replaced = await stall(1_500);
    assert.ok(replaced >= 3, `replaced ${replaced} times inside one stall`);
    assert.equal(probe[WALKS], 1);
    assert.equal(probe[MOST_OPEN], 3, "one held profile, one for the stall, and one more while the held one is replaced");
  } finally {
    profiler.stop();
  }
});

test("W1-T17770 criterion 3: a held profile that cannot open is a failed row with its reason", async () => {
  const { profiler, rows, stall } = arm(FAKE_V8.replace("setImmediate(() => reply(null, ",
    `if (method === "Runtime.evaluate") return setImmediate(() => reply(null, { exceptionDetails: { text: "no console" } }));
  setImmediate(() => reply(null, `));
  try {
    assert.equal(await profiler.ready(), true);
    await sleep(60);
    await stall(400);
    assert.deepEqual(rows.map((row) => row.step), [FAILED_STEP]);
    assert.match(String(rows[0]!.reason), /held profile: no console/);
  } finally {
    profiler.stop();
  }
});

// LAST: a profile enables V8's Profiler domain, whose disconnect resets this process's precise coverage.
test("W1-T17770 criterion 4: V8 itself holds and replaces the profile between two recorded stalls", async () => {
  const { probe, profiler, count, stall } = arm(REAL_V8, 50);
  try {
    assert.equal(await profiler.ready(), true);
    await sleep(60);
    await stall(400);
    await waitFor(() => Atomics.load(probe, HELD_CLOSED) >= 2, "V8 to report two held profiles closed");
    const replaced = await stall(1_500);
    assert.ok(replaced >= 3, `V8 reported ${replaced} held profiles closed inside one stall`);
    assert.equal(count(PROFILE_STEP), 2);
    assert.equal(count(FAILED_STEP), 0);
  } finally {
    v8.takeCoverage();
    profiler.stop();
  }
});
