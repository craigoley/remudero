import { test } from "node:test";
import assert from "node:assert/strict";
import { foldStallChunk, summarizeStallFold } from "#src/lib/loop-stall-profiler.js";

const profile = { startTime: 0, endTime: 10000, nodes: [
  ...["(root)", "outer", "a", "b", "c", "inner", "other", "(program)", "(idle)"].map((functionName, i) => ({ id: i + 1, callFrame: { functionName, url: i > 0 && i < 7 ? "file:///work.ts" : "", lineNumber: i, columnNumber: 0 }, children: i < 5 ? [i + 2] : [] })),
], samples: [6, 7, 8, 9], timeDeltas: [0, 6000, 2000, 1000] };
const fold = () => foldStallChunk(undefined, profile, []);
test("W1-T13415 criterion 1: bookkeeping time is named", () => {
  const row = summarizeStallFold(fold());
  assert.equal(row.program_ms, 1); assert.equal(row.idle_ms, 1);
});
test("W1-T13415 criterion 2: distinct stacks take distinct places", () => {
  const row = summarizeStallFold(fold());
  assert.equal(row.top_inclusive.length, 5);
  assert.deepEqual(row.top_chains.map(c => [c.outermost.function, c.innermost.function, c.total_ms]), [["outer", "inner", 6], ["other", "other", 2]]);
});
test("W1-T13415 criterion 3: unexplained time closes the profile", () => {
  const row = summarizeStallFold(fold(), 1);
  assert.equal(row.unexplained_ms, 4);
  assert.equal(row.top_chains.reduce((s, c) => s + c.total_ms, row.unexplained_ms), row.profiled_ms);
});
test("W1-T13415 criterion 3: prefix chains group and missing samples stay unexplained", () => {
  const prefixProfile = {
    ...profile,
    samples: [6, 4, 7, 99, 8, 9],
    timeDeltas: [0, 3000, 2000, 1000, 2000, 1000],
  };
  const row = summarizeStallFold(foldStallChunk(undefined, prefixProfile, []), 1);
  assert.equal(row.top_chains.length, 1);
  assert.deepEqual([row.top_chains[0]!.outermost.function, row.top_chains[0]!.innermost.function,
    row.top_chains[0]!.total_ms], ["outer", "inner", 5]);
  assert.equal(row.program_ms, 1);
  assert.equal(row.idle_ms, 1);
  assert.equal(row.unexplained_ms, 5);
  assert.equal(row.top_chains.reduce((sum, chain) => sum + chain.total_ms, row.unexplained_ms), row.profiled_ms);
});
test("W1-T13415 criterion 4: old rankings stay fixed and aggregates stay bounded", () => {
  const once = fold(); const row = summarizeStallFold(once);
  for (let i = 0; i < 100; i++) foldStallChunk(once, profile, []);
  assert.equal(once.chains?.size, 2);
  assert.equal(row.top_chains.length, 2);
  assert.deepEqual(row.top_inclusive.map(f => f.total_ms), [6, 6, 6, 6, 6]);
  assert.equal(row.sync_spawn_profiled_ms, 0);
});

const ORIGIN_MAIN_STALL_PIN = {
  top_frames: [
    { function: "inner", url: "file:///work.ts", line: 6, self_ms: 6,
      caller: { function: "c", url: "file:///work.ts", line: 5 } },
    { function: "other", url: "file:///work.ts", line: 7, self_ms: 2 },
  ],
  top_callers: [
    { function: "inner", url: "file:///work.ts", line: 6, self_ms: 6 },
    { function: "other", url: "file:///work.ts", line: 7, self_ms: 2 },
  ],
};

test("W1-T20389 criterion 1: the preservation fixture's top_frames keep their origin/main values", () => {
  assert.deepEqual(summarizeStallFold(fold()).top_frames, ORIGIN_MAIN_STALL_PIN.top_frames);
});

test("W1-T20389 criterion 2: the preservation fixture's top_callers keep their origin/main values", () => {
  assert.deepEqual(summarizeStallFold(fold()).top_callers, ORIGIN_MAIN_STALL_PIN.top_callers);
});

// W1-T20481: outer>a>b>c and outer>a>b>d are two groups; outer>a>b is a prefix of both.
const treeNodes = ["(root)", "outer", "a", "b", "c", "d", "(idle)"].map((functionName, i) => ({
  id: i + 1, callFrame: { functionName, url: i > 0 && i < 6 ? "file:///work.ts" : "", lineNumber: i, columnNumber: 0 },
  children: i < 3 ? [i + 2] : i === 3 ? [5, 6] : [] as number[],
}));
const [ID_B, ID_C, ID_D, ID_IDLE] = [4, 5, 6, 7];
/** Each sample's duration is the next delta; the last one runs to endTime. */
const treeFold = (spans: [number, number][]) => {
  const deltas = [0, ...spans.slice(0, -1).map(([, ms]) => ms * 1000)];
  const endTime = deltas.reduce((s, d) => s + d, 0) + spans[spans.length - 1]![1] * 1000;
  return foldStallChunk(undefined, { startTime: 0, endTime, nodes: treeNodes,
    samples: spans.map(([id]) => id), timeDeltas: deltas }, []);
};
const twoGroups: [number, number][] = [[ID_C, 1], [ID_D, 10], [ID_B, 5], [ID_IDLE, 1]];
const chainsOf = (spans: [number, number][], n?: number) => summarizeStallFold(treeFold(spans), n).top_chains
  .map(c => [c.outermost.function, c.innermost.function, c.total_ms]);

test("W1-T20481 criterion 1: a prefix chain joins the larger of two matching groups, not the first inserted", () => {
  assert.deepEqual(chainsOf(twoGroups), [["outer", "d", 15], ["outer", "c", 1]]);
});

test("W1-T20481 criterion 2: the same samples folded in reverse order give the same top_chains, equal totals included", () => {
  assert.deepEqual(chainsOf([...twoGroups].reverse()), chainsOf(twoGroups));
  const equal: [number, number][] = [[ID_C, 5], [ID_D, 5], [ID_B, 3], [ID_IDLE, 1]];
  const forward = chainsOf(equal);
  assert.deepEqual(forward.map(c => c[2]), [8, 5]);
  assert.deepEqual(chainsOf([...equal].reverse()), forward);
});

test("W1-T20481 criterion 3: a prefix chain of a single group joins that group and is counted once", () => {
  const row = summarizeStallFold(treeFold([[ID_C, 3], [ID_B, 2], [ID_IDLE, 1]]));
  assert.deepEqual(row.top_chains.map(c => [c.outermost.function, c.innermost.function, c.total_ms]), [["outer", "c", 5]]);
  assert.equal(row.unexplained_ms, 1);
  assert.equal(row.profiled_ms, 6);
});

test("W1-T20481 criterion 4: chain totals and unexplained time close profiled_ms on the two-group fixture", () => {
  for (const n of [1, 2, 3]) {
    const row = summarizeStallFold(treeFold(twoGroups), n);
    assert.equal(row.top_chains.reduce((s, c) => s + c.total_ms, row.unexplained_ms), row.profiled_ms, `n=${n}`);
  }
  assert.equal(summarizeStallFold(treeFold(twoGroups), 1).unexplained_ms, 2);
});

test("W1-T20481 criterion 5: the non-chain fields of the two-group fixture keep their values", () => {
  const row = summarizeStallFold(treeFold(twoGroups));
  assert.deepEqual([row.program_ms, row.idle_ms, row.profiled_ms, row.chunks], [0, 1, 17, 1]);
  assert.deepEqual(row.top_frames.map(f => [f.function, f.self_ms]), [["d", 10], ["b", 5], ["c", 1]]);
  assert.deepEqual(row.top_inclusive.map(f => [f.function, f.total_ms]),
    [["b", 16], ["a", 16], ["outer", 16], ["d", 10], ["c", 1]]);
  assert.deepEqual(row.top_callers.map(f => [f.function, f.self_ms]), [["d", 10], ["b", 5], ["c", 1]]);
});
