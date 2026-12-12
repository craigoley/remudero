// The built daemon runs one bundle (ADR 0006), so every profiled frame's url is dist/child-entries/run-task.mjs.
// LOOP_STALL_FORWARDING_FRAMES match source paths, so in the bundle none matched: the 2026-12-12 core rows credited
// read-plane's sync-spawn meter and ledger-union's gunzip wrapper as callers, with bundle line numbers that move
// every build. A bundled frame is now named by the source module its bundle marker gives, and forwarding is matched
// against that module, so the row names the code that called the shared wrapper.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { bundleModuleAt, bundleSourceModules, foldStallChunk, LOOP_STALL_FORWARDING_FRAMES, startLoopStallProfiler,
  summarizeStallFold, type CpuProfile, type StallFold } from "#src/lib/loop-stall-profiler.js";

type Row = { step: string } & Record<string, unknown>;
type Site = { fn: string; url?: string; line?: number };

/** A bundle as esbuild writes it: each module's code under a `// <source path>` marker line. */
const BUNDLE_TEXT = [
  "#!/usr/bin/env node",          // 1
  "var __name = (f) => f;",       // 2
  "// src/lib/daemon.ts",         // 3
  "function tick() {}",           // 4
  "function sweep() {}",          // 5
  "// src/lib/read-plane.ts",     // 6
  "const wrapper = () => {};",    // 7
  "// scripts/lib/helper.mjs",    // 8
  "export {};",                   // 9
  "// src/lib/ledger-union.ts",   // 10
  "const gunzipSync = (b) => b;", // 11
  "// src/lib/ci-risk-model.json", // 12: esbuild marks a bundled .json module the same way
  "var model = {};",              // 13
  "// packages/api-client/src/client.ts", // 14: a workspace package outside src/
  "var client = {};",             // 15
  "// a prose line inside a template literal", // 16: not a marker
].join("\n");

const fold = (chunks: readonly CpuProfile[], sourceOf?: (url: string, line: number) => string | undefined): StallFold => {
  let into: StallFold | undefined;
  for (const profile of chunks) into = foldStallChunk(into, profile, LOOP_STALL_FORWARDING_FRAMES, sourceOf);
  return into!;
};

/** A chunk whose samples walk `stacks` (outermost first), one sample per stack lasting `ms`; `line` is 1-based. */
function chunk(stacks: { stack: Site[]; ms: number }[]): CpuProfile {
  const nodes: CpuProfile["nodes"] = [{ id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [] }];
  const byPath = new Map<string, number>();
  const samples: number[] = [];
  const timeDeltas: number[] = [];
  let previousUs = 0;
  for (const { stack, ms } of stacks) {
    let parent = nodes[0]!;
    let path = "";
    for (const site of stack) {
      path += `>${site.fn}@${site.url ?? ""}:${site.line ?? 0}`;
      let id = byPath.get(path);
      if (id === undefined) {
        id = nodes.length + 1;
        byPath.set(path, id);
        nodes.push({ id, callFrame: { functionName: site.fn, url: site.url ?? "", lineNumber: (site.line ?? 0) - 1 }, children: [] });
        parent.children!.push(id);
      }
      parent = nodes[id - 1]!;
    }
    samples.push(parent.id);
    timeDeltas.push(previousUs);
    previousUs = ms * 1000;
  }
  return { nodes, startTime: 0, endTime: stacks.reduce((sum, { ms }) => sum + ms * 1000, 0), samples, timeDeltas };
}

const BUNDLE_URL = "file:///home/node/Remudero/remudero/dist/child-entries/run-task.mjs";
const TIMERS: Site = { fn: "listOnTimeout", url: "node:internal/timers", line: 581 };
const TICK: Site = { fn: "tick", url: BUNDLE_URL, line: 4 };
const WRAPPER: Site = { fn: "wrapper", url: BUNDLE_URL, line: 7 };
const EXEC_FILE_SYNC: Site = { fn: "execFileSync", url: "node:child_process", line: 900 };
const SPAWN: Site = { fn: "spawn" };
const SPAWN_STALL = [{ stack: [TIMERS, TICK, WRAPPER, EXEC_FILE_SYNC, SPAWN], ms: 30 }];

test("a bundle's module markers name the source module of each bundle line", () => {
  const index = bundleSourceModules(BUNDLE_TEXT);
  assert.deepEqual(index, {
    lines: [3, 6, 8, 10, 12, 14],
    paths: ["src/lib/daemon.ts", "src/lib/read-plane.ts", "scripts/lib/helper.mjs", "src/lib/ledger-union.ts",
      "src/lib/ci-risk-model.json", "packages/api-client/src/client.ts"],
  });
  assert.equal(bundleModuleAt(index, 1), undefined, "a line above the first marker is no module's");
  assert.equal(bundleModuleAt(index, 3), "src/lib/daemon.ts");
  assert.equal(bundleModuleAt(index, 5), "src/lib/daemon.ts");
  assert.equal(bundleModuleAt(index, 7), "src/lib/read-plane.ts");
  assert.equal(bundleModuleAt(index, 11), "src/lib/ledger-union.ts");
  assert.equal(bundleModuleAt(index, 13), "src/lib/ci-risk-model.json");
  assert.equal(bundleModuleAt(index, 500), "packages/api-client/src/client.ts", "the last module runs to the bundle's end");
  // A comment that is not a module path is no marker; a bundle with none names nothing.
  assert.deepEqual(bundleSourceModules("// src/lib/x.ts is where\n// src/a b.ts\ncode"), { lines: [], paths: [] });
  assert.equal(bundleModuleAt(bundleSourceModules(""), 1), undefined);
});

test("a bundled frame names its source module and forwards through read-plane's meter to its caller", () => {
  // Before: no source module, so read-plane's wrapper matched no forwarding entry and was named the caller.
  const before = summarizeStallFold(fold([chunk(SPAWN_STALL)]));
  assert.equal(before.top_frames[0]?.caller?.function, "wrapper");
  assert.equal(before.top_callers[0]?.function, "wrapper");

  const index = bundleSourceModules(BUNDLE_TEXT);
  const sourceOf = (url: string, line: number) => (url === BUNDLE_URL ? bundleModuleAt(index, line) : undefined);
  const after = summarizeStallFold(fold([chunk(SPAWN_STALL)], sourceOf));
  const tick = { function: "tick", url: BUNDLE_URL, line: 4, module: "src/lib/daemon.ts" };
  assert.deepEqual(after.top_frames, [{ function: "spawn", url: "", line: 0, self_ms: 30, caller: tick, via: "execFileSync" }]);
  assert.deepEqual(after.top_callers, [{ ...tick, self_ms: 30 }]);
  assert.deepEqual(after.top_inclusive, [{ ...tick, total_ms: 30 }], "the forwarded wrapper is ranked nowhere");
  assert.deepEqual(after.sync_spawn_callers, [{ ...tick, self_ms: 30 }]);

  // A script leaf in the bundle carries its module too; a frame the source map does not know keeps its url alone.
  const leaf = summarizeStallFold(fold([chunk([{ stack: [TIMERS, { fn: "gunzipSync", url: BUNDLE_URL, line: 11 }], ms: 9 },
    { stack: [TIMERS, { fn: "elsewhere", url: "file:///other.mjs", line: 2 }], ms: 4 }])], sourceOf));
  assert.deepEqual(leaf.top_frames, [
    { function: "gunzipSync", url: BUNDLE_URL, line: 11, module: "src/lib/ledger-union.ts", self_ms: 9, via: "listOnTimeout" },
    { function: "elsewhere", url: "file:///other.mjs", line: 2, self_ms: 4, via: "listOnTimeout" },
  ]);
});

/** Prepended to the watchdog source: a session that attaches without the inspector and serves `chunks` in order,
 *  one per `Profiler.stop` (the last one repeats), counting each in `probe[0]`. */
const FAKE_INSPECTOR = `
const fakeData = process.getBuiltinModule("node:worker_threads").workerData;
const fakeProbe = new Int32Array(fakeData.probe);
const fakeSession = process.getBuiltinModule("node:inspector").Session.prototype;
fakeSession.connectToMainThread = function () {};
fakeSession.post = function (method, params, reply) {
  let result = {};
  if (method === "Profiler.stop") {
    const served = Atomics.add(fakeProbe, 0, 1);
    result = { profile: fakeData.chunks[Math.min(served, fakeData.chunks.length - 1)] };
    Atomics.notify(fakeProbe, 0);
  }
  setImmediate(() => reply(null, result));
};
`;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("the watchdog reads the running bundle's markers and its row names the real caller with its module", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-stall-bundle-"));
  try {
    const bundle = join(dir, "dist", "child-entries", "run-task.mjs");
    mkdirSync(join(dir, "dist", "child-entries"), { recursive: true });
    writeFileSync(bundle, BUNDLE_TEXT);
    const url = pathToFileURL(bundle).href;
    const at = (fn: string, line: number): Site => ({ fn, url, line });
    const stall = chunk([{ stack: [TIMERS, at("tick", 4), at("wrapper", 7), EXEC_FILE_SYNC, SPAWN], ms: 30 },
      { stack: [TIMERS, at("sweep", 5), at("gunzipSync", 11)], ms: 12 }]);
    const probe = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const rows: Row[] = [];
    const profiler = startLoopStallProfiler({ spawn: (source, workerData) =>
      new Worker(`${FAKE_INSPECTOR}${source}`, { eval: true, workerData: { ...workerData, probe: probe.buffer, chunks: [stall] } }) });
    try {
      profiler.observe({ lagMs: 1, intervalMs: 250 }, (step, extra) => rows.push({ step, ...extra }));
      assert.equal(await profiler.ready(), true);
      await sleep(100);
      const deadline = performance.now() + 30_000;
      for (let seen = Atomics.load(probe, 0); seen < 1; seen = Atomics.load(probe, 0)) {
        if (performance.now() > deadline) throw new Error("the watchdog served no chunk");
        Atomics.wait(probe, 0, seen, 50);
      }
      const deadlineRow = Date.now() + 20_000;
      let row: Row | undefined;
      while ((row = rows.find((r) => r.step === "daemon.loop_stall_profile")) === undefined) {
        if (Date.now() > deadlineRow) throw new Error(`no profile row: ${JSON.stringify(rows)}`);
        await sleep(10);
      }
      const callers = row.top_callers as { function: string; module?: string }[];
      assert.deepEqual(callers.map((c) => [c.function, c.module]).slice(0, 2),
        [["tick", "src/lib/daemon.ts"], ["gunzipSync", "src/lib/ledger-union.ts"]], JSON.stringify(row));
      assert.ok(!callers.some((c) => c.function === "wrapper"), "read-plane's meter forwards in the bundle");
      assert.equal(rows.filter((r) => r.step === "daemon.loop_stall_profile_failed").length, 0);
    } finally {
      profiler.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable bundle leaves its frames on their bundle url and the row says why", async () => {
  const url = pathToFileURL(join(tmpdir(), "rmd-stall-no-bundle", "dist", "child-entries", "run-task.mjs")).href;
  const stall = chunk([{ stack: [TIMERS, { fn: "tick", url, line: 4 }, { fn: "gunzipSync", url, line: 11 }], ms: 20 }]);
  const probe = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const rows: Row[] = [];
  const profiler = startLoopStallProfiler({ spawn: (source, workerData) =>
    new Worker(`${FAKE_INSPECTOR}${source}`, { eval: true, workerData: { ...workerData, probe: probe.buffer, chunks: [stall] } }) });
  try {
    profiler.observe({ lagMs: 1, intervalMs: 250 }, (step, extra) => rows.push({ step, ...extra }));
    assert.equal(await profiler.ready(), true);
    await sleep(100);
    // Hold the loop until the watchdog has served its chunk: the hold is the stall it profiles.
    const served = performance.now() + 30_000;
    for (let seen = Atomics.load(probe, 0); seen < 1; seen = Atomics.load(probe, 0)) {
      if (performance.now() > served) throw new Error("the watchdog served no chunk");
      Atomics.wait(probe, 0, seen, 50);
    }
    const deadline = Date.now() + 30_000;
    let row: Row | undefined;
    while ((row = rows.find((r) => r.step === "daemon.loop_stall_profile")) === undefined) {
      if (Date.now() > deadline) throw new Error(`no profile row: ${JSON.stringify(rows)}`);
      await sleep(10);
    }
    assert.match(String(row.bundle_unreadable), /ENOENT/, JSON.stringify(row));
    const frames = row.top_frames as { function: string; url: string; module?: string }[];
    assert.deepEqual(frames.map((f) => [f.function, f.url, f.module]), [["gunzipSync", url, undefined]]);
    assert.equal(rows.filter((r) => r.step === "daemon.loop_stall_profile_failed").length, 0);
  } finally {
    profiler.stop();
  }
});
