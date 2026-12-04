// The daemon's sampling heap profiler names the stacks that allocated what its heap still holds. On 2026-12-03 the core
// daemon's post-collection heap floor rose about 0.9 GiB/h and its holder census attributed about 0.6 GiB of it.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DAEMON_HEAP_PROFILE_FAILED_STEP, DAEMON_HEAP_PROFILE_STEP, foldHeapProfile, heapFrameName, rankHeapProfile, startDaemonHeapProfiler,
  type HeapProfileFrame, type HeapProfilerSession, type SamplingHeapNode,
} from "#src/lib/daemon-heap-profiler.js";

function node(functionName: string, url: string, selfSize: number, children: SamplingHeapNode[] = [], lineNumber = 0): SamplingHeapNode {
  return { callFrame: { functionName, url, lineNumber, columnNumber: 0 }, selfSize, children };
}

/** A profile: a root, a cache that parses rows through a shared leaf, and a smaller reader that does too. */
function profile(cacheBytes: number, readerBytes: number): SamplingHeapNode {
  return node("(root)", "", 0, [
    node("tick", "file:///d.js", 0, [
      node("fillCache", "file:///cache.js", 10, [node("parse", "", cacheBytes)], 4),
      node("readRows", "file:///rows.js", 0, [node("parse", "", readerBytes)], 9),
    ]),
    node("(idle)", "", 5),
  ]);
}

test("heap profile criterion 1: live sampled bytes fold per self frame, each named with the script callers on its heaviest path", () => {
  assert.equal(heapFrameName({ functionName: "", url: "file:///a.js", lineNumber: 2, columnNumber: 4 }), "(anonymous) file:///a.js:3:5");
  assert.equal(heapFrameName({ functionName: "parse", url: "", lineNumber: 0, columnNumber: 0 }), "parse");
  const folded = foldHeapProfile(profile(900, 100));
  assert.deepEqual(folded.get("parse"), { frame: "parse", live_bytes: 1000, callers: ["fillCache file:///cache.js:5:1", "tick file:///d.js:1:1"] },
    "the shared leaf sums both paths and names the caller holding most of it");
  assert.equal(folded.get("fillCache file:///cache.js:5:1")?.live_bytes, 10);
  assert.equal(folded.get("(idle)")?.callers.length, 0);
  assert.equal(folded.has("tick file:///d.js:1:1"), false, "a frame holding nothing is not a holder");
});

test("heap profile criterion 2: a row names the frames that cover the live heap, and the frames that grew since the last row", () => {
  const first = foldHeapProfile(profile(900, 100));
  const row1 = rankHeapProfile(first, undefined, 0.9);
  assert.equal(row1.sampled_live_bytes, 1015);
  assert.equal(row1.frames_total, 3);
  assert.deepEqual((row1.top as HeapProfileFrame[]).map((f) => f.frame), ["parse"], "one frame covers 90%: the list stops there");
  assert.equal("grew" in row1, false, "the first row has nothing to grow from");
  const second = foldHeapProfile(node("(root)", "", 0, [
    node("fillCache", "file:///cache.js", 410, [], 4), node("parse", "", 1000), node("(idle)", "", 5), node("fresh", "file:///new.js", 300),
  ]));
  const row2 = rankHeapProfile(second, first, 0.9);
  assert.equal(row2.grew_bytes, 700);
  assert.deepEqual(row2.grew, [
    { frame: "fillCache file:///cache.js:5:1", grew_bytes: 400, live_bytes: 410 },
    { frame: "fresh file:///new.js:1:1", grew_bytes: 300, live_bytes: 300 },
  ], "growth is ranked by growth; a frame that did not grow is not named");
  assert.deepEqual((rankHeapProfile(second, first, 1).top as HeapProfileFrame[]).length, 4, "a full share names every holder");
});

function fakeSession(profiles: SamplingHeapNode[], failOn?: string) {
  const posts: string[] = [];
  let closed = 0;
  const session: HeapProfilerSession = {
    post: async (method) => {
      posts.push(method);
      if (method === failOn) throw new Error(`${method} refused`);
      if (method === "HeapProfiler.getSamplingProfile") return { profile: { head: profiles.shift() } };
      return {};
    },
    close: () => { closed++; },
  };
  return { session, posts, closed: () => closed };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

test("heap profile criterion 3: the profiler starts sampling, writes a row each interval, and stops sampling when stopped", async () => {
  const fake = fakeSession([profile(900, 100), profile(1900, 100)]);
  const rows: Array<[string, Record<string, unknown>]> = [];
  const timers: Array<() => void> = [];
  const stop = startDaemonHeapProfiler({
    log: (step, row) => { rows.push([step, row]); }, openSession: () => fake.session,
    setTimer: (fn) => { timers.push(fn); return {}; }, clearTimer: () => {},
  });
  await settle();
  assert.deepEqual(fake.posts, ["HeapProfiler.startSampling"]);
  timers.shift()!();
  await settle();
  timers.shift()!();
  await settle();
  assert.deepEqual(rows.map(([step]) => step), [DAEMON_HEAP_PROFILE_STEP, DAEMON_HEAP_PROFILE_STEP]);
  assert.equal(rows[1]![1].grew_bytes, 1000, "the second row reads growth against the first");
  assert.equal(typeof rows[0]![1].read_ms, "number");
  stop();
  await settle();
  assert.equal(fake.posts.at(-1), "HeapProfiler.stopSampling");
  assert.equal(fake.closed(), 1);
  stop();
  assert.equal(fake.closed(), 1, "a second stop does nothing");
});

test("heap profile criterion 4: any inspector failure writes its reason and stops the profiler for the boot", async () => {
  for (const [failOn, stage] of [["HeapProfiler.startSampling", "start"], ["HeapProfiler.getSamplingProfile", "read"]] as const) {
    const fake = fakeSession([profile(1, 1)], failOn);
    const rows: Array<[string, Record<string, unknown>]> = [];
    const timers: Array<() => void> = [];
    startDaemonHeapProfiler({ log: (step, row) => { rows.push([step, row]); }, openSession: () => fake.session,
      setTimer: (fn) => { timers.push(fn); return {}; }, clearTimer: () => {} });
    await settle();
    timers.shift()?.();
    await settle();
    assert.deepEqual(rows, [[DAEMON_HEAP_PROFILE_FAILED_STEP, { stage, reason: `${failOn} refused` }]]);
    assert.equal(fake.closed(), 1, `${stage}: the session is closed`);
    assert.equal(timers.length, 0, `${stage}: nothing more is scheduled`);
  }
  const rows: Array<[string, Record<string, unknown>]> = [];
  startDaemonHeapProfiler({ log: (step, row) => { rows.push([step, row]); }, openSession: () => { throw new Error("no inspector"); } });
  assert.deepEqual(rows, [[DAEMON_HEAP_PROFILE_FAILED_STEP, { stage: "open", reason: "no inspector" }]]);
  // A refused stop is written too, and the session still closes.
  const refusing = fakeSession([], "HeapProfiler.stopSampling");
  const stopRows: Array<[string, Record<string, unknown>]> = [];
  const stop = startDaemonHeapProfiler({ log: (step, row) => { stopRows.push([step, row]); }, openSession: () => refusing.session,
    setTimer: () => ({}), clearTimer: () => {} });
  await settle();
  stop();
  await settle();
  assert.deepEqual(stopRows, [[DAEMON_HEAP_PROFILE_FAILED_STEP, { stage: "stop", reason: "HeapProfiler.stopSampling refused" }]]);
  assert.equal(refusing.closed(), 1);
});

const retained: object[][] = [];
function holdManyRowsForTheProfile(): void {
  const rows: object[] = [];
  for (let i = 0; i < 200_000; i++) rows.push({ id: i, name: `row-${i}`, tags: [i, i + 1] });
  retained.push(rows);
}

test("heap profile criterion 5: the real profiler on this thread names the function that allocated what the heap still holds", async () => {
  const rows: Array<[string, Record<string, unknown>]> = [];
  const timers: Array<() => void> = [];
  const stop = startDaemonHeapProfiler({ log: (step, row) => { rows.push([step, row]); },
    setTimer: (fn) => { timers.push(fn); return { unref: () => undefined }; }, clearTimer: () => {} });
  try {
    for (let i = 0; i < 50 && timers.length === 0; i++) await settle();
    assert.equal(timers.length, 1, `positive control: sampling started (${JSON.stringify(rows)})`);
    holdManyRowsForTheProfile();
    timers.shift()!();
    for (let i = 0; i < 50 && rows.length === 0; i++) await settle();
    const [step, row] = rows[0]!;
    assert.equal(step, DAEMON_HEAP_PROFILE_STEP, JSON.stringify(row));
    const named = (row.top as HeapProfileFrame[]).some((frame) =>
      [frame.frame, ...frame.callers].some((name) => name.startsWith("holdManyRowsForTheProfile ")));
    assert.ok(named, `the allocating function is named: ${JSON.stringify(row.top).slice(0, 2000)}`);
  } finally {
    stop();
    retained.length = 0;
  }
});
