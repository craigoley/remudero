import { test } from "node:test";
import assert from "node:assert/strict";
import { foldStallChunk, summarizeStallFold } from "#src/lib/loop-stall-profiler.js";

const ref = (name: string) => ({ function: name, url: "file:///work.ts", line: 1 });
function fixture(us = 1600) {
  const frame = (functionName: string, url = "file:///work.ts") => ({ functionName, url, lineNumber: 0 });
  const nodes = [{ id: 1, callFrame: frame("(root)", ""), children: [2, 4, 6, 8, 10, 12, 13] }];
  for (let i = 0; i < 5; i++) {
    nodes.push({ id: 2 + i * 2, callFrame: frame(`outer${i}`), children: [3 + i * 2] });
    nodes.push({ id: 3 + i * 2, callFrame: frame(`inner${i}`), children: [] });
  }
  nodes.push({ id: 12, callFrame: frame("(program)", ""), children: [] },
    { id: 13, callFrame: frame("(idle)", ""), children: [] });
  return foldStallChunk(undefined, { nodes, startTime: 0, endTime: us * 6,
    samples: [3, 5, 7, 9, 11, 12, 13], timeDeltas: [0, us, us, us, us, us, us / 2] }, []);
}

test("W1-T20271 criterion 1: chain totals and unexplained time add up to profiled_ms exactly on fractional microseconds", () => {
  for (const us of [1400, 1600, 1600.25]) {
    for (const n of [0, 1, 3, 5, 10]) {
      const row = summarizeStallFold(fixture(us), n);
      assert.equal(row.top_chains.reduce((sum, c) => sum + c.total_ms, row.unexplained_ms), row.profiled_ms);
    }
  }
  assert.deepEqual(summarizeStallFold(fixture()).top_chains.map(c => c.total_ms), [2, 2, 2, 2, 1]);
});

test("W1-T20271 criterion 2: no chain total moves more than 1 ms from its own rounded value", () => {
  for (let us = 100; us < 2000; us += 100) {
    const row = summarizeStallFold(fixture(us));
    for (const chain of row.top_chains) assert.ok(Math.abs(chain.total_ms - Math.round(us / 1000)) <= 1);
    assert.ok(Math.abs(row.unexplained_ms - Math.round(us / 1000)) <= 1);
  }
});

test("W1-T20271 criterion 3: the chains keep their order and frames on fractional input", () => {
  assert.deepEqual(summarizeStallFold(fixture(), 3).top_chains.map(({ outermost, innermost }) => [outermost, innermost]),
    [0, 1, 2].map(i => [ref(`outer${i}`), ref(`inner${i}`)]));
});

test("W1-T20271 criterion 4: the non-chain fields keep their values on fractional input", () => {
  const { top_chains, unexplained_ms, ...rest } = summarizeStallFold(fixture());
  assert.equal(top_chains.length, 5);
  assert.ok(unexplained_ms >= 0);
  assert.deepEqual(rest, { program_ms: 1, idle_ms: 1, profiled_ms: 10, chunks: 1,
    top_frames: Array.from({ length: 5 }, (_, i) => ({ ...ref(`inner${i}`), self_ms: 2, caller: ref(`outer${i}`) })),
    top_inclusive: ["inner0", "outer0", "inner1", "outer1", "inner2"].map(name => ({ ...ref(name), total_ms: 2 })),
    top_callers: Array.from({ length: 5 }, (_, i) => ({ ...ref(`inner${i}`), self_ms: 2 })),
    sync_spawn_profiled_ms: 0, sync_spawn_callers: [] });
});
