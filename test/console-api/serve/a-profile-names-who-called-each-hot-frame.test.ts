import assert from "node:assert/strict";
import { test } from "node:test";
import { deprecate } from "node:util";
import { profileOwnThreads, SERVE_THREAD_PROFILE_CALLER_DEPTH, summarizeCpuProfile, type CpuProfile } from "#src/lib/serve-thread-profile.js";

const frame = (functionName: string, url = "", lineNumber = 0) => ({ functionName, url, lineNumber });

test("W1-T17629 criterion 1: each self frame names its heaviest caller chains, nearest caller first", () => {
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: frame("(root)"), children: [2, 5] },
      { id: 2, callFrame: frame("observerCallback", "node:internal/perf/observe", 552), children: [3] },
      { id: 3, callFrame: frame("deprecate", "node:internal/util", 176) },
      { id: 5, callFrame: frame("bind", "node:async_hooks", 250), children: [6] },
      { id: 6, callFrame: frame("deprecate", "node:internal/util", 176) },
    ],
    samples: [3, 6, 6, 6, 3, 1],
    timeDeltas: [0, 1000, 1000, 1000, 1000, 1000],
  };
  const top = summarizeCpuProfile("MainThread", profile).self[0]!;
  assert.equal(`${top.function}=${top.ms}`, "deprecate=5");
  assert.deepEqual(top.callers, [
    { chain: ["bind@node:async_hooks:251"], ms: 3 },
    { chain: ["observerCallback@node:internal/perf/observe:553"], ms: 2 },
  ]);
});

test("W1-T17629 criterion 1: a caller chain stops at its depth and never names the root", () => {
  const nodes: CpuProfile["nodes"] = [{ id: 1, callFrame: frame("(root)"), children: [2] }];
  const depth = SERVE_THREAD_PROFILE_CALLER_DEPTH + 3;
  for (let i = 2; i <= depth + 1; i++) nodes.push({ id: i, callFrame: frame(`f${i}`, "file:///app/src/lib/x.ts", i), ...(i <= depth ? { children: [i + 1] } : {}) });
  const summary = summarizeCpuProfile("MainThread", { nodes, samples: [depth + 1, 1], timeDeltas: [0, 1000] });
  const chain = summary.self[0]!.callers![0]!.chain;
  assert.equal(chain.length, SERVE_THREAD_PROFILE_CALLER_DEPTH);
  assert.equal(chain[0], `f${depth}@src/lib/x.ts:${depth + 1}`);
  assert.ok(chain.every((c) => !c.startsWith("(root)")));
});

function rebuildsDeprecatedAccessors(rounds: number): number {
  let made = 0;
  for (let i = 0; i < rounds; i++) made += deprecate(() => i, "fixture accessor", "DEP_FIXTURE").length;
  return made;
}

test("W1-T17629 criterion 2: a real in-process profile names the function that keeps calling util.deprecate", async () => {
  const running = profileOwnThreads({ ms: 600, mainName: "MainThread" });
  let done = false;
  void running.finally(() => { done = true; });
  while (!done) {
    rebuildsDeprecatedAccessors(500);
    await new Promise((resolve) => setImmediate(resolve));
  }
  const outcome = await running;
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
  const main = outcome.threads.find((t) => t.thread === "MainThread");
  assert.ok(main, outcome.threads.map((t) => t.thread).join(","));
  const named = main.self.filter((f) => f.callers?.some((c) => c.chain.some((step) => step.startsWith("rebuildsDeprecatedAccessors@"))));
  assert.ok(named.length > 0, JSON.stringify(main.self.slice(0, 4)));
});
