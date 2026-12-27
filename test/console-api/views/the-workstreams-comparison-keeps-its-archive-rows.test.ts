// W1-T19201: the thread that compares Workstreams ends after each hourly comparison, and the next one parsed a week of ledger
// archives again. On 2026-12-26 a wake built its first body in 3 to 10 s and then ran on for 2 to 3 minutes, twice to its limit.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import type { Clock } from "#src/lib/clock.js";
import { OPERATOR_ACTIVITY_ROTATION_DIGEST } from "#src/lib/panel-graph.js";
import {
  createReadModelTicker, READ_MODEL_COMPARE_AWAKE_MS, READ_MODEL_COMPARE_EVERY_MS, READ_MODEL_HEAVY_IDLE_MS, READ_MODEL_SWITCH_RECHECK_MS,
  runReadModelViewWorker, threadViews, type ReadModelViewsInput, type ReadModelWorkerMessage,
} from "#src/lib/read-model-worker.js";
import { viewShadowPath } from "#src/lib/view-shadow.js";
import { readShadowCounters } from "#src/lib/view-shadow-store.js";
import { trackWorkerThreads } from "#src/lib/worker-heaps.js";
import { WORKSTREAMS_VIEW_NAME, type WorkstreamsData } from "#src/lib/workstreams-view.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

const PLAN = "- id: A\n  title: a task\n  repo: acme/core\n  type: implement\n  depends_on: []\n  status: queued\n";
const START = Date.now() - 3 * 60 * 60_000;
const iso = (second: number): string => new Date(START + second * 1_000).toISOString();
/** `count` rows, one a second from `from`; every seventh names the same task, as real rows do. */
const lines = (tag: string, count: number, from: number): string => Array.from({ length: count }, (_, i) =>
  `${JSON.stringify({ step: i % 3 === 0 ? "worker.turns" : "run.start", task_id: `${tag}-${i % 7}`, run_id: `${tag}-${i}`, ts: iso(from + i) })}\n`).join("");
const archiveName = (second: number): string => `ledger.${iso(second).replaceAll(/[:.]/g, "-")}.ndjson.gz`;

async function until<T>(found: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = found();
    if (value) return value;
    assert.ok(Date.now() < deadline, what);
    await sleep(5);
  }
}

/** The rows of the ledger that a side shows; every other item carries the time its body was built. */
const activities = (data: unknown) => (data as WorkstreamsData).instances.map(({ instance, activity }) => {
  assert.ok("items" in activity, `no items in ${JSON.stringify(activity)}`);
  return { instance, items: activity.items.filter((item) => item.kind === "activity") };
});

/** One project with a live ledger of 20 rows and two archives, all projected, and threads that compare its Workstreams body. */
function project(t: TestContext) {
  const root = readModelFixtureDir(t, "workstreams-kept-rows").dir;
  const dir = join(root, "state"), planPath = join(root, "tasks.yaml");
  switchViewsOn(dir, [WORKSTREAMS_VIEW_NAME], "shadow");
  writeFileSync(planPath, PLAN);
  const [older, newer] = [archiveName(400), archiveName(800)];
  writeFileSync(join(dir, older), gzipSync(lines("old", 400, 0)));
  writeFileSync(join(dir, newer), gzipSync(lines("new", 100, 700)));
  writeFileSync(join(dir, "ledger.ndjson"), lines("live", 20, 801));
  // A whole second, so that `garble` can put the time back exactly.
  for (const name of [older, newer]) utimesSync(join(dir, name), 1_800_000_000, 1_800_000_000);
  const instances = [{ name: "core", ledgerDir: dir, repo: "acme/core", planPath }];
  const posted: ReadModelWorkerMessage[] = [];
  const projector = createReadModelTicker({ stateDir: dir, instances, holder: "kept-rows", views: [], oracle: "off", post: (m) => void posted.push(m) });
  onReadModelClose(t, () => projector.release());
  projector.start();

  /** A view thread started just now, once it has built Workstreams. */
  const newThread = async (viewsModule?: string) => {
    projector.tick();
    const states = posted.flatMap((m) => m.type === "state" ? [m.instances] : []).at(-1)!;
    const said: ReadModelWorkerMessage[] = [];
    let tell: ((msg: ReadModelViewsInput) => void) | undefined;
    const port = { on: (_event: "message", run: (msg: ReadModelViewsInput) => void) => void (tell = run), postMessage: (m: unknown) => void said.push(m as ReadModelWorkerMessage), close: () => undefined };
    runReadModelViewWorker(port, { stateDir: dir, instances, tickMs: 5, holder: "kept-rows", ...(viewsModule ? { viewsModule } : {}) });
    onReadModelClose(t, () => tell!({ type: "stop" }));
    tell!({ type: "state", instances: states });
    await until(() => said.some((m) => m.type === "body" && m.entry.view === WORKSTREAMS_VIEW_NAME), "the thread built Workstreams");
    return { said, tell: tell! };
  };
  /** What a new view thread prepares for one Workstreams sample. */
  const compareInNewThread = async (samples = [1]) => {
    const { said, tell } = await newThread();
    for (const requests of samples) tell({ type: "shadow-prepare", request: { view: WORKSTREAMS_VIEW_NAME, key: "", requests } });
    const { request } = await until(() => said.find((m) => m.type === "shadow_prepared"), "the comparison was prepared");
    tell({ type: "stop" });
    const { body, legacy } = request.paired!;
    return { requests: request.requests, body: activities(body.data), old: activities(legacy.data), unready: legacy.unready, said };
  };
  const kept = join(dir, "cache", "rotation-digests", OPERATOR_ACTIVITY_ROTATION_DIGEST.holder);
  let setAside = 0;
  return {
    dir, older, newer, newThread, compareInNewThread,
    keptPath: (archive: string) => join(kept, `${archive}.json`),
    keptNames: () => readdirSync(kept).sort(),
    /** The old side computed from the archives alone, by a thread that finds no kept rows. */
    compareWithNothingKept: () => {
      renameSync(kept, `${kept}-aside-${++setAside}`);
      return compareInNewThread();
    },
  };
}

/** Makes a file unreadable as an archive without changing its size or time, so only opening it can tell. */
function garble(path: string): void {
  const { size, mtime } = statSync(path);
  writeFileSync(path, Buffer.alloc(size, 0x21));
  utimesSync(path, mtime, mtime);
}

test("W1-T19201 criterion 1: a comparison in a new thread opens no archive that an earlier thread's comparison already read", async (t) => {
  const f = project(t);
  const first = await f.compareInNewThread();
  assert.equal(first.unready, undefined);
  assert.deepEqual(first.old, first.body, "positive control: the two sides agree");
  assert.match(JSON.stringify(first.old), /"old-\d/, "positive control: the answer needs the older archive");
  assert.deepEqual(f.keptNames(), [f.older, f.newer].map((name) => `${name}.json`).sort());

  for (const name of [f.older, f.newer]) garble(join(f.dir, name));
  const second = await f.compareInNewThread();
  assert.equal(second.unready, undefined, "an archive that was opened would be named here as unreadable");
  assert.deepEqual(second.old, first.old);

  const control = await f.compareWithNothingKept();
  assert.match(control.unready ?? "", /could not be read/, "positive control: without the kept rows the archives are opened");
});

test("W1-T19201 criterion 2: a changed archive or damaged kept rows are read again, and the old side is the same with and without kept rows", async (t) => {
  const f = project(t);
  const first = await f.compareInNewThread();
  assert.deepEqual((await f.compareInNewThread()).old, first.old, "positive control: kept rows give the same old side");
  const damages: Array<[string, () => void]> = [
    ["a rewritten archive", () => writeFileSync(join(f.dir, f.newer), gzipSync(lines("rewritten", 90, 705)))],
    ["kept rows that are no JSON", () => writeFileSync(f.keptPath(f.newer), "{ not json")],
    ["kept rows of an older reducer", () => writeFileSync(f.keptPath(f.newer), readFileSync(f.keptPath(f.newer), "utf8").replace('"reducerVersion":"', '"reducerVersion":"older-'))],
  ];
  for (const [what, damage] of damages) {
    damage();
    const after = await f.compareInNewThread();
    assert.equal(after.unready, undefined, what);
    assert.match(JSON.stringify(after.old), /"rewritten-\d/, `${what}: the archive's own rows are used`);
    assert.deepEqual(after.old, (await f.compareWithNothingKept()).old, what);
  }
});

test("W1-T19201: samples that arrive while the archives are loaded join the one comparison, and its old side is timed once", async (t) => {
  const f = project(t);
  const { requests, said } = await f.compareInNewThread([1, 2, 4]);
  assert.equal(requests, 7);
  const marks = said.filter((m) => m.type === "shadow_legacy" || m.type === "shadow_prepared");
  assert.deepEqual(marks.map((m) => m.type === "shadow_legacy" ? m.phase : m.type), ["start", "end", "shadow_prepared"]);
  const [start, end] = marks.flatMap((m) => m.type === "shadow_legacy" ? [m.at] : []);
  assert.ok(end! >= start!);
});

test("W1-T19201: a sample compared in the view's own thread waits for the load too, and a load that fails is logged and compares nothing", async (t) => {
  const f = project(t);
  switchViewsOn(f.dir, [WORKSTREAMS_VIEW_NAME, "broken"], "shadow");
  const viewsModule = join(f.dir, "broken.mjs");
  writeFileSync(viewsModule, `export default [{ name: "broken", version: 1, materialize: () => [{ key: "", data: {}, sources: [] }],
    loadLegacy: () => Promise.reject(new Error("no archives here")), legacy: () => ({ data: {}, asOfMs: 0 }) }];`);
  const samples = (view: string): number => readShadowCounters(viewShadowPath(f.dir), true)?.states[view]?.samples ?? 0;
  const { said, tell } = await f.newThread(pathToFileURL(viewsModule).href);
  await until(() => said.some((m) => m.type === "body" && m.entry.view === "broken"), "the thread built the broken view");
  for (const view of ["broken", WORKSTREAMS_VIEW_NAME]) tell({ type: "shadow", request: { view, key: "", requests: 1 } });
  assert.equal(samples(WORKSTREAMS_VIEW_NAME), 0, "positive control: nothing is compared before the load ends");
  await until(() => samples(WORKSTREAMS_VIEW_NAME) === 1, "the sample was compared");
  assert.deepEqual(f.keptNames(), [f.older, f.newer].map((name) => `${name}.json`).sort());
  assert.deepEqual(said.flatMap((m) => m.type === "log" && m.step === "view.shadow_failed" ? [[m.extra.view, m.extra.error]] : []), [["broken", "no archives here"]]);
  assert.equal(samples("broken"), 0);
});

/** A heavy lane that says its old side started a second after `woken`; it ends 40 s later, or never for the view `stuck`. */
const lane = (woken: number): string => `import { parentPort, workerData } from "node:worker_threads";
const lane = workerData.lane;
const alive = setInterval(() => {}, 1000);
const post = (m) => parentPort.postMessage(m);
const body = (view) => ({ view, key: "", version: 1, generation: 1, etag: "e", body: { view, version: 1, generatedAt: "", asOf: null, stale: false, sources: [], data: {} } });
parentPort.on("message", (msg) => {
  if (msg.type === "stop") { clearInterval(alive); return parentPort.close(); }
  if (msg.type === "lane" && lane === "heavy" && msg.heavy) {
    post({ type: "view_unit", view: msg.view, phase: "start" });
    post({ type: "body", entry: body(msg.view) });
    post({ type: "view_unit", view: msg.view, phase: "end" });
    post({ type: "log", step: "fixture.lane", extra: {} });
  }
  if (msg.type === "want" && lane === "fast") post({ type: "view_lane", view: msg.view, heavy: true, dueAt: 0, costMs: 2000 });
  if (msg.type !== "shadow-prepare") return;
  post({ type: "shadow_legacy", phase: "start", at: ${woken} + 1000 });
  if (msg.request.view !== "stuck") {
    post({ type: "shadow_legacy", phase: "end", at: ${woken} + 41000 });
    post({ type: "shadow_prepared", request: { ...msg.request, paired: { ...body(msg.request.view), legacy: { data: {}, asOfMs: 0 } } } });
  }
  post({ type: "log", step: "fixture.asked", extra: {} });
});
`;

for (const [view, awakeMs, ended] of [
  ["workstreams", READ_MODEL_SWITCH_RECHECK_MS, { reason: "compared", legacyMs: 40_000 }],
  ["stuck", READ_MODEL_COMPARE_AWAKE_MS, { reason: "comparison time limit", legacyMs: READ_MODEL_COMPARE_AWAKE_MS - 1_000, legacyUnfinished: true }],
] as const) {
  test(`W1-T19201 criterion 3: the row that ends a comparison wake says how long the old side took (${ended.reason})`, async (t) => {
    const dir = readModelFixtureDir(t, `old-side-${view}`).dir;
    let ms = Date.parse("2026-12-26T12:00:00.000Z");
    const path = join(dir, "lane.mjs");
    writeFileSync(path, lane(ms + READ_MODEL_HEAVY_IDLE_MS + READ_MODEL_COMPARE_EVERY_MS));
    const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
    let check: (() => void) | undefined;
    const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
    const count = (step: string): number => rows.filter((row) => row.step === step).length;
    const book = trackWorkerThreads();
    const lanes = threadViews({
      data: { stateDir: dir, instances: [], tickMs: 50, holder: view }, workerUrl: pathToFileURL(path), clock,
      every: (run) => ((check = run), () => undefined), log: (step, extra) => void rows.push({ step, extra }),
      relay: (m) => void (m.type === "log" && rows.push({ step: m.step, extra: m.extra })),
    });
    onReadModelClose(t, async () => {
      lanes.close();
      await Promise.all(book.live().map(({ thread }) => (thread as Worker).terminate()));
      book.stop();
    });
    lanes.want(view, "");
    await until(() => count("fixture.lane") === 1, "the heavy lane holds the view");
    lanes.state([], { [view]: "shadow" });
    ms += READ_MODEL_HEAVY_IDLE_MS;
    check!();
    assert.equal(count("read_model.view_lane_idle_ended"), 1, "with no read the lane sleeps");
    ms += READ_MODEL_COMPARE_EVERY_MS;
    check!();
    lanes.shadow({ view, key: "", requests: 1 });
    await until(() => count("fixture.asked") === 1, "the hour woke the lane, and it was asked for the old side");
    ms += awakeMs;
    check!();
    const [, row] = await until(() => count("read_model.view_lane_idle_ended") === 2 && rows.filter(({ step }) => step === "read_model.view_lane_idle_ended"), "the wake ended");
    const { reason, legacyMs, legacyUnfinished } = row!.extra;
    assert.deepEqual({ reason, legacyMs, ...(legacyUnfinished === undefined ? {} : { legacyUnfinished }) }, ended);
  });
}
