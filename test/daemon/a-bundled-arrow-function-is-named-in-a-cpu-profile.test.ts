/**
 * A profile of the built daemon names its arrow functions.
 *
 * esbuild's keepNames wraps each `const finish = (…) => …` in `__name(…)`, and V8 then calls the function anonymous. OBSERVED
 * 2026-12-26 on core: "(anonymous)" of ledger-union.ts held 17.5 s of the longest stall since the daemon's restart, and
 * 11,063 lines of its bundle hold such a function.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";

import { buildSync } from "esbuild";

import { bundleFunctionNames, bundleSourceModules, startLoopStallProfiler, type CpuProfile } from "#src/lib/loop-stall-profiler.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = { step: string } & Record<string, unknown>;
type Frame = { function: string; module?: string };

const SPIN = "{ const until = performance.now() + 120; while (performance.now() < until); return n; }";
const SOURCE = `
const readOnce = (n: number) => ${SPIN};
const readLater = async (n: number) => ${SPIN};
const verbs = { "read-all": (n: number) => ${SPIN}, plain: function (n: number) ${SPIN} };
function declared(n: number) ${SPIN}
const finish = (rows: number[]) => rows.filter((n: number) => ${SPIN});
export async function run() {
  readOnce(1);
  await readLater(1);
  verbs["read-all"](1);
  verbs.plain(1);
  declared(1);
  finish([1]);
}
`;

/** Builds SOURCE the way the daemon's bundle is built, runs it on a thread of its own and returns that thread's profile. */
async function profiled(t: TestContext): Promise<{ bundle: string; profile: CpuProfile }> {
  const { dir } = ownedFixtureDir(t, "bundle-names");
  mkdirSync(join(dir, "src", "lib"), { recursive: true });
  writeFileSync(join(dir, "src", "lib", "reader.ts"), SOURCE);
  const bundle = join(dir, "dist", "child-entries", "run-task.mjs");
  buildSync({ entryPoints: [join(dir, "src", "lib", "reader.ts")], absWorkingDir: dir,
    bundle: true, keepNames: true, format: "esm", platform: "node", outfile: bundle });
  // On another thread: a profiler session resets the coverage of the thread it profiles.
  const worker = new Worker(`
    const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
    const { Session } = process.getBuiltinModule("node:inspector/promises");
    const session = new Session();
    session.connect();
    const { run } = await import(workerData);
    await session.post("Profiler.enable");
    await session.post("Profiler.start");
    await run();
    parentPort.postMessage((await session.post("Profiler.stop")).profile);
  `, { eval: true, workerData: pathToFileURL(bundle).href });
  const profile = await new Promise<CpuProfile>((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
  await worker.terminate();
  return { bundle, profile };
}

/** Serves one profile for every stall, so the watchdog's own reading of it is what the row shows. */
const SERVED_PROFILE = `
const served = process.getBuiltinModule("node:worker_threads").workerData;
const fakeSession = process.getBuiltinModule("node:inspector").Session.prototype;
fakeSession.connectToMainThread = function () {};
fakeSession.post = function (method, params, reply) {
  if (method === "Profiler.stop") { Atomics.add(new Int32Array(served.probe), 0, 1); Atomics.notify(new Int32Array(served.probe), 0); }
  setImmediate(() => reply(null, method === "Profiler.stop" ? { profile: served.profile } : {}));
};
`;

/** The stall row that the watchdog writes for `profile`. */
async function stallRow(profile: CpuProfile): Promise<Row> {
  const probe = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let took: (row: Row) => void;
  const row = new Promise<Row>((resolve) => { took = resolve; });
  const profiler = startLoopStallProfiler({ spawn: (source, workerData) =>
    new Worker(`${SERVED_PROFILE}${source}`, { eval: true, workerData: { ...workerData, probe: probe.buffer, profile } }) });
  try {
    profiler.observe({ lagMs: 1, intervalMs: 250 }, (step, extra) => {
      if (step === "daemon.loop_stall_profile" || step === "daemon.loop_stall_profile_failed") took({ step, ...extra });
    });
    assert.equal(await profiler.ready(), true);
    // This wait holds the loop until the watchdog has taken a profile, so it is the stall the row describes.
    assert.notEqual(Atomics.wait(probe, 0, 0, 30_000), "timed-out");
    return await row;
  } finally {
    profiler.stop();
  }
}

function assertSourceName(fn: string): void {
  // A machine pause is charged to the function on top, which can be the caller.
  const expected = ["(anonymous) under finish", "declared", "plain", "read-all", "readLater", "readOnce", "run"];
  assert.ok(expected.includes(fn), `${fn} is a function of the source`);
}

test("a stall row names the arrow functions of a bundle, and places an inline callback under its caller", async (t) => {
  const { bundle, profile } = await profiled(t);
  const names = bundleFunctionNames(readFileSync(bundle, "utf8"));
  assert.deepEqual([...names.values()].sort(), ["finish", "plain", "read-all", "readLater", "readOnce"]);

  const row = await stallRow(profile);
  const held = (row.top_callers as Frame[]).map((frame) => [frame.function, frame.module]);
  const inclusive = (row.top_inclusive as Frame[]).map((frame) => frame.function);
  for (const [fn] of held) assert.notEqual(fn, "(anonymous)", JSON.stringify(row));
  assert.equal(held.length, 5, "a row names five functions");
  for (const [fn, module] of held) {
    assertSourceName(fn!);
    assert.equal(module, "src/lib/reader.ts");
  }
  assert.ok(inclusive.includes("run"));
});

test("W1-T20704 criterion 2: a pause is charged to run and run is a source name", async (t) => {
  const { profile } = await profiled(t);
  const run = profile.nodes.find((node) => node.callFrame.functionName === "run");
  assert.ok(run);
  assert.ok(profile.samples?.length);
  assert.ok(profile.timeDeltas);
  const capturedSamples = profile.samples.length;
  const capturedUs = profile.endTime - profile.startTime;
  const lastSampleUs = profile.timeDeltas.reduce((total, delta) => total + delta, 0);
  // Start the synthetic pause at the capture's end and make it longer than any captured caller time.
  const pauseUs = capturedUs + 400_000;
  profile.samples.push(run.id, run.id);
  profile.timeDeltas.push(capturedUs - lastSampleUs, pauseUs);
  profile.endTime += pauseUs;
  assert.equal(profile.samples.length, capturedSamples + 2);

  const row = await stallRow(profile);
  const held = row.top_callers as Frame[];
  assert.equal(held[0]?.function, "run");
  for (const frame of held) assertSourceName(frame.function);
});

test("W1-T20578 criterion 2: a name outside the source is refused", () => {
  assert.throws(() => assertSourceName("elsewhere"), { message: "elsewhere is a function of the source" });
});

test("what is kept of a bundle does not keep the bundle's text", () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const held = (): number => {
    /a/.exec("a"); // V8 holds the last text a pattern was run on.
    gc();
    gc();
    return process.memoryUsage().heapUsed;
  };
  const text = (): string => {
    const lines = Array.from({ length: 2_000 }, (_, i) => `// src/lib/a-module-with-a-long-name-${i}.ts\nconst aFunctionWithALongName${i} = /* @__PURE__ */ __name((x) => x, "f");\n${"//".padEnd(20_000, "x")}`);
    return Buffer.from(lines.join("\n")).toString("latin1");
  };
  const before = held();
  const modules = bundleSourceModules(text());
  const names = bundleFunctionNames(text());
  const kept = held() - before;
  assert.equal(modules.paths.length, 2_000);
  assert.equal(names.get("2:55"), "aFunctionWithALongName0", JSON.stringify([...names].slice(0, 2)));
  assert.ok(kept < 10_000_000, `${(kept / 1e6).toFixed(1)} MB kept of two 40 MB texts`);
});
