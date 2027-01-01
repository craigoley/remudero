// W1-T11937: serve's heavy view lane held about 0.86 GB of heap while no console was open (serve
// research, 2026-11-10). With no read for READ_MODEL_HEAVY_IDLE_MS the lane ends between builds and
// gives that heap back; the next read starts it again, hands it its units, and the first paint of
// the restart is logged as a ledger row. A restart that fails is told to the caller and retried by
// the next read. These run real threads: a lane stand-in module plays each lane's side.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import type { Clock } from "#src/lib/clock.js";
import { READ_MODEL_COMPARE_AWAKE_MS, READ_MODEL_COMPARE_EVERY_MS, READ_MODEL_HEAVY_IDLE_MS, READ_MODEL_STALL_MS, READ_MODEL_SWITCH_RECHECK_MS, threadViews, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { trackWorkerThreads } from "#src/lib/worker-heaps.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const BUILD_LIMIT_MS = 10 * 60_000;

/**
 * Each lane's side. The fast lane hands `now` to the heavy lane on `want move`; the heavy lane says
 * which units it was handed, starts a build on `want build`, finishes it on `want built`, and paints
 * (a finished build) the unit it is handed when it is restarted. It stays alive until stopped.
 */
const lane = (onStop: string): string => `import { parentPort, workerData, threadId } from "node:worker_threads";
const lane = workerData.lane;
const alive = setInterval(() => {}, 1000);
const say = (step, extra = {}) => parentPort.postMessage({ type: "log", step, extra: { lane, threadId, ...extra } });
parentPort.on("message", (msg) => {
  if (msg.type === "stop") { ${onStop} }
  if (msg.type === "lane") {
    // The paint comes BEFORE the log: the parent reads a port in order, so once the log is seen the
    // unit's start and end already are, and the thread is not mid-build in the parent's eyes.
    if (lane === "heavy" && msg.heavy) {
      parentPort.postMessage({ type: "view_unit", view: msg.view, phase: "start" });
      parentPort.postMessage({ type: "view_unit", view: msg.view, phase: "end" });
    }
    say("fixture.lane", { view: msg.view, heavy: msg.heavy });
  }
  if (msg.type === "read") say("fixture.read", { path: msg.path });
  if (msg.type !== "want") return;
  if (msg.view === "move" && lane === "fast") parentPort.postMessage({ type: "view_lane", view: "now", heavy: true, dueAt: 0, costMs: 2000 });
  if (["build", "block"].includes(msg.view) && lane === "heavy") {
    parentPort.postMessage({ type: "view_unit", view: "now", instance: "core", phase: "start" });
    if (msg.view === "block") { say("fixture.blocked"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }
  }
  if (msg.view === "built" && lane === "heavy") parentPort.postMessage({ type: "view_unit", view: "now", instance: "core", phase: "end" });
  say("fixture.want", { view: msg.view });
});
say("fixture.started");
`;
const LANE = lane(`clearInterval(alive); say("fixture.stopped"); return parentPort.close();`);
/** A lane that starts a build as it is asked to stop, finishes it 2.5 s later, and never exits by itself. */
const STUBBORN = lane(`say("fixture.stopped"); parentPort.postMessage({ type: "view_unit", view: "now", phase: "start" });
    setTimeout(() => { say("fixture.built"); parentPort.postMessage({ type: "view_unit", view: "now", phase: "end" }); }, 2_500); return;`);

/** A lane that dies as it starts, before any paint. */
const DYING = `process.exit(5);\n`;

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done() && Date.now() < deadline) await sleep(5);
  assert.ok(done(), what);
}

function rig(t: Parameters<typeof readModelFixtureDir>[0], name: string) {
  const dir = readModelFixtureDir(t, name).dir;
  const lanePath = join(dir, "lane.mjs");
  const dyingPath = join(dir, "dying.mjs");
  const stubbornPath = join(dir, "stubborn.mjs");
  writeFileSync(lanePath, LANE);
  writeFileSync(dyingPath, DYING);
  writeFileSync(stubbornPath, STUBBORN);
  let ms = Date.parse("2026-11-10T12:00:00.000Z");
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  let check: (() => void) | undefined;
  const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const relayed: ReadModelWorkerMessage[] = [];
  const book = trackWorkerThreads();
  const options: Parameters<typeof threadViews>[0] = {
    data: { stateDir: dir, instances: [], tickMs: 50, holder: name }, workerUrl: pathToFileURL(lanePath), clock,
    every: (run) => { check = run; return () => void (check = undefined); },
    log: (step, extra) => void logs.push({ step, extra }), relay: (msg) => void relayed.push(msg),
  };
  const lanes = threadViews(options);
  onReadModelClose(t, async () => {
    lanes.close();
    await Promise.all(book.live().map(({ thread }) => (thread as Worker).terminate()));
    book.stop();
  });
  const rows = (step: string): Array<Record<string, unknown>> => logs.filter((row) => row.step === step).map((row) => row.extra);
  const said = (step: string): Array<Record<string, unknown>> =>
    relayed.flatMap((msg) => msg.type === "log" && msg.step === step ? [msg.extra] : []);
  const heavyThreads = () => book.live().filter(({ kind }) => kind.endsWith(":spawnHeavyViews"));
  /** Moves `now` to the heavy lane and waits until the heavy thread holds it. */
  const moved = async (): Promise<void> => {
    lanes.want("move", "");
    await until(() => said("fixture.lane").some((row) => row.lane === "heavy"), "the heavy lane was spawned and handed its unit");
  };
  /** Lanes on another stand-in, after the first pair was closed. */
  const reopen = (workerUrl: URL): typeof lanes => {
    const again = threadViews({ ...options, workerUrl });
    onReadModelClose(t, () => again.close());
    return again;
  };
  return {
    reopen, lanes, rows, said, heavyThreads, moved, options, dyingUrl: pathToFileURL(dyingPath), stubbornUrl: pathToFileURL(stubbornPath), laneUrl: pathToFileURL(lanePath),
    advance: (by: number) => void (ms += by),
    check: () => { assert.ok(check, "the lane watch is scheduled"); check(); },
  };
}

test("W1-T11937 criterion 1: a heavy view lane with no read for the idle window ends and releases its heap", async (t) => {
  const r = rig(t, "idle-ends");
  await r.moved();
  const [thread] = r.heavyThreads();
  assert.ok(thread, "control: the heavy lane is a live thread before the window passes");
  r.advance(READ_MODEL_HEAVY_IDLE_MS - 1);
  r.check();
  assert.deepEqual(r.rows("read_model.view_lane_idle_ended"), [], "one millisecond short of the window, the lane keeps running");
  assert.equal(r.heavyThreads().length, 1);

  r.advance(1);
  r.check();
  assert.deepEqual(r.rows("read_model.view_lane_idle_ended"), [{ lane: "heavy", idleMs: READ_MODEL_HEAVY_IDLE_MS, units: 1 }]);
  await until(() => r.heavyThreads().length === 0, "the heavy thread exited, so its isolate and heap are gone");
  assert.equal(thread.thread.threadId, -1, "an exited Worker reads threadId -1: its isolate is destroyed");
  await assert.rejects(Promise.resolve().then(() => thread.thread.getHeapStatistics()), "an ended thread has no heap left to read");
  assert.deepEqual(r.rows("read_model.views_exited"), [], "an idle end is not a death: no respawn is scheduled");
  assert.deepEqual(r.rows("read_model.view_lane_reclaimed"), [], "its units stay the heavy lane's, so the fast lane does not build them");
  r.check();
  assert.equal(r.rows("read_model.view_lane_idle_ended").length, 1, "an ended lane is ended once");
});

test("W1-T11937 criterion 2: the first read after the lane ended restarts it, is answered, and logs the restart's first paint", async (t) => {
  const r = rig(t, "read-restarts");
  await r.moved();
  r.advance(READ_MODEL_HEAVY_IDLE_MS);
  r.check();
  await until(() => r.heavyThreads().length === 0, "the idle lane ended");
  const started = r.said("fixture.started").filter((row) => row.lane === "heavy").length;

  assert.deepEqual(r.lanes.read("/v1/views/now"), { woke: "restarted" }, "the read tells its caller it restarted the lane");
  r.advance(250);
  await until(() => r.rows("read_model.view_lane_restarted").length === 1, "the restart's first paint was logged");
  assert.deepEqual(r.rows("read_model.view_lane_restarted"), [{ lane: "heavy", firstPaintMs: 250, units: 1 }]);
  assert.equal(r.said("fixture.started").filter((row) => row.lane === "heavy").length, started + 1, "a new heavy thread started");
  assert.equal(r.heavyThreads().length, 1);
  // The stand-in paints BEFORE it logs the unit it was handed, so the paint's row can be seen first.
  await until(() => r.said("fixture.lane").filter((row) => row.lane === "heavy").length >= 2, "the restarted lane is handed the units it held");
  await until(() => r.said("fixture.read").some((row) => row.lane === "heavy" && row.path === "/v1/views/now"), "the restarted lane is sent the read");
  assert.deepEqual(r.lanes.read("/v1/views/now"), { woke: "none" }, "a read of a running lane restarts nothing");
});

test("W1-T11937 criterion 3: idleness leaves a heavy build inside its limit running", async (t) => {
  assert.equal(READ_MODEL_HEAVY_IDLE_MS, 10 * 60_000, "the idle window is ten minutes");
  const r = rig(t, "never-mid-build");
  await r.moved();
  await until(() => r.rows("read_model.view_lane_moved").length === 1, "control: the move was relayed");
  // Start a build: `want` is not a read of the lane's views, but it does count as demand, so age past it.
  r.lanes.want("build", "");
  await until(() => r.said("fixture.want").some((row) => row.lane === "heavy" && row.view === "build"), "the heavy lane started its build");
  r.advance(BUILD_LIMIT_MS);
  for (let i = 0; i < 3; i++) {
    r.check();
    await sleep(20);
  }
  assert.deepEqual(r.rows("read_model.view_lane_idle_ended"), [], "a lane mid-build is left to finish inside its build limit");
  assert.equal(r.heavyThreads().length, 1);
  assert.ok(!r.said("fixture.stopped").some((row) => row.lane === "heavy"), "it was never even asked to stop");

  r.lanes.want("built", "");
  await until(() => r.said("fixture.want").some((row) => row.lane === "heavy" && row.view === "built"), "the heavy lane finished its build");
  r.advance(READ_MODEL_HEAVY_IDLE_MS);
  r.check();
  assert.equal(r.rows("read_model.view_lane_idle_ended").length, 1, "once the build ends, the idle lane ends");
  await until(() => r.heavyThreads().length === 0, "the heavy thread exited after its build");
});

test("W1-T20368 criterion 1: a heavy build past ten minutes is ended once with its view, instance and elapsed time", async (t) => {
  const r = rig(t, "build-ended");
  await r.moved();
  r.lanes.want("block", "");
  await until(() => r.said("fixture.blocked").length === 1, "the thread is blocked inside its named build");
  const [running] = r.heavyThreads();
  r.advance(READ_MODEL_STALL_MS);
  r.check();
  assert.equal(r.rows("read_model.view_build_long").length, 1, "the earlier report does not hide the build from later watches");
  r.advance(BUILD_LIMIT_MS - READ_MODEL_STALL_MS);
  r.check();
  assert.equal(r.heavyThreads().length, 1, "the build survives at the limit");
  r.advance(1);
  r.check();
  await until(() => r.heavyThreads().length === 0, "termination ends even a thread that cannot receive stop");
  r.check();
  assert.equal(running!.thread.threadId, -1);
  assert.deepEqual(r.rows("read_model.view_build_ended"), [{ lane: "heavy", view: "now", instance: "core", ms: BUILD_LIMIT_MS + 1, retryInMs: READ_MODEL_COMPARE_EVERY_MS }]);
  assert.deepEqual(r.rows("read_model.view_lane_reclaimed"), [], "the fast lane must not retry the ended build");
  assert.deepEqual(r.rows("read_model.views_exited"), [], "the ended build schedules no crash respawn");
});

test("W1-T20368 criterion 3: a heavy build finishing after one minute records its full time once", async (t) => {
  const r = rig(t, "long-finished");
  await r.moved();
  for (const watched of [true, false]) {
    r.lanes.want("build", "");
    await until(() => r.said("fixture.want").filter((row) => row.lane === "heavy" && row.view === "build").length === (watched ? 1 : 2), "the build started");
    r.advance(READ_MODEL_STALL_MS);
    if (watched) { r.check(); r.check(); }
    r.advance(12_345);
    r.lanes.want("built", "");
    await until(() => r.rows("read_model.view_build_long_finished").length === (watched ? 1 : 2), "the completion was logged even between watches");
    r.check();
  }
  assert.deepEqual(r.rows("read_model.view_build_long_finished"), Array.from({ length: 2 }, () => ({ lane: "heavy", view: "now", instance: "core", ms: READ_MODEL_STALL_MS + 12_345 })));
  assert.equal(r.rows("read_model.view_build_long").length, 1);
  assert.deepEqual(r.rows("read_model.view_build_ended"), []);
});

test("W1-T11937 criterion 3: a lane that starts a build as it is stopped is terminated only after the build ends", async (t) => {
  const r = rig(t, "stop-mid-build");
  r.options.workerUrl = r.stubbornUrl;
  await r.moved();
  r.advance(READ_MODEL_HEAVY_IDLE_MS);
  r.check();
  assert.equal(r.rows("read_model.view_lane_idle_ended").length, 1, "control: the idle lane was asked to stop");
  await until(() => r.said("fixture.stopped").some((row) => row.lane === "heavy"), "the lane began a build as it was stopped");
  await sleep(2_200);
  assert.equal(r.heavyThreads().length, 1, "past the stop wait, a thread still mid-build is not terminated");
  assert.ok(!r.said("fixture.built").length, "control: its build had not ended yet");
  await until(() => r.said("fixture.built").length === 1, "its build ended");
  await until(() => r.heavyThreads().length === 0, "a thread that outlives its stop is terminated once its build has ended");
});

test("W1-T11937 criterion 4: a lane that fails to restart reports it to the caller, and the next read retries it", async (t) => {
  const r = rig(t, "restart-fails");
  await r.moved();
  r.advance(READ_MODEL_HEAVY_IDLE_MS);
  r.check();
  await until(() => r.heavyThreads().length === 0, "the idle lane ended");

  // A restart that cannot construct its thread fails in the read's own call.
  r.options.workerUrl = new URL("http://invalid.example/lane.mjs");
  const refused = r.lanes.read("/v1/views/now");
  assert.equal(refused.woke, "failed");
  assert.match((refused as { error: string }).error, /scheme/i, "the caller is told why the restart failed");
  assert.deepEqual(r.rows("read_model.view_lane_restart_failed").map((row) => row.lane), ["heavy"]);
  assert.equal(r.heavyThreads().length, 0);

  // A restart whose thread dies before its first paint is ledgered, and leaves the lane to the next read.
  r.options.workerUrl = r.dyingUrl;
  assert.deepEqual(r.lanes.read("/v1/views/now"), { woke: "restarted" });
  await until(() => r.rows("read_model.view_lane_restart_failed").length === 2, "the dying restart was reported");
  assert.deepEqual(r.rows("read_model.view_lane_restart_failed")[1], { lane: "heavy", code: 5 });
  assert.deepEqual(r.rows("read_model.views_exited"), [], "a failed restart is not scheduled as a death's respawn");

  r.options.workerUrl = r.laneUrl;
  assert.deepEqual(r.lanes.read("/v1/views/now"), { woke: "restarted" }, "the next read retries the restart");
  await until(() => r.rows("read_model.view_lane_restarted").length === 1, "the retried restart painted");
  assert.equal(r.heavyThreads().length, 1);
});

/**
 * W1-T18498's lanes: the fast one hands four units to the heavy one and posts the readiness it is told; the heavy one keeps
 * 32 MiB alive, builds each unit it is handed into a body, and prepares a comparison of any body it built.
 */
const COMPARING = `import { parentPort, workerData } from "node:worker_threads";
import { existsSync } from "node:fs";
const lane = workerData.lane;
const kept = lane === "heavy" ? Array.from({ length: 4 * 1024 * 1024 }, (_, i) => i + 0.5) : [];
const alive = setInterval(() => kept.length, 1000);
const say = (step, extra = {}) => parentPort.postMessage({ type: "log", step, extra: { lane, ...extra } });
const body = (view, key, data) => ({ type: "body", entry: { view, key, version: 1, generation: 1, etag: "e", body: { view, version: 1, generatedAt: "", asOf: null, stale: false, sources: [], data } } });
const built = new Set();
parentPort.on("message", (msg) => {
  if (msg.type === "stop") { say("fixture.stopped", { save: msg.save === true }); clearInterval(alive); return parentPort.close(); }
  if (msg.type === "lane" && lane === "heavy" && msg.heavy) {
    const key = msg.instance ? "instance=" + msg.instance : "";
    parentPort.postMessage({ type: "view_unit", view: msg.view, instance: msg.instance, phase: "start" });
    if (existsSync(workerData.stateDir + "/block-" + msg.view)) {
      say("fixture.blocked", { view: msg.view, instance: msg.instance });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    if (msg.view !== "stuck" && !existsSync(workerData.stateDir + "/defer-" + msg.view + "-" + msg.instance)) { built.add(msg.view + key); parentPort.postMessage(body(msg.view, key, {})); }
    parentPort.postMessage({ type: "view_unit", view: msg.view, instance: msg.instance, phase: "end" });
    say("fixture.lane", { view: msg.view, ...(msg.instance ? { instance: msg.instance } : {}) });
  }
  if (msg.type === "shadow-prepare" && built.has(msg.request.view + msg.request.key)) {
    parentPort.postMessage({ type: "shadow_prepared", request: { ...msg.request, paired: { ...body(msg.request.view, msg.request.key, {}).entry, legacy: { data: {}, asOfMs: 0 } } } });
  }
  if (msg.type === "shadow") say("fixture.compared", { view: msg.request.view, requests: msg.request.requests });
  if (msg.type === "want" && lane === "heavy" && msg.view === "return") {
    const [view, instance] = JSON.parse(msg.key);
    parentPort.postMessage({ type: "view_lane", view, ...(instance ? { instance } : {}), heavy: false, dueAt: 0, costMs: 1 });
  }
  if (msg.type === "want" && lane === "heavy" && ["build", "built"].includes(msg.view)) {
    parentPort.postMessage({ type: "view_unit", view: "workstreams", phase: msg.view === "build" ? "start" : "end" });
    say("fixture.want", { view: msg.view });
  }
  if (msg.type !== "want" || lane !== "fast") { if (msg.type === "want" && msg.view === "die") process.exit(3); return; }
  if (msg.view === "move") for (const [view, instance] of [["workstreams"], ["now", "core"], ["now", "site"], ["agent", "core"]]) {
    parentPort.postMessage({ type: "view_lane", view, ...(instance ? { instance } : {}), heavy: true, dueAt: 0, costMs: 2000 });
  }
  if (msg.view === "stick") parentPort.postMessage({ type: "view_lane", view: "stuck", heavy: true, dueAt: 0, costMs: 2000 });
  if (msg.view === "old") { parentPort.postMessage({ type: "old_saves", units: [{ view: "now", instance: "core" }] }); say("fixture.old"); }
  if (msg.view === "ready") { parentPort.postMessage(body("read-model", "", { shadow: JSON.parse(msg.key).map(([view, ready]) => ({ view, ready, reason: "", samples: 1, lastRealMs: null })) })); say("fixture.status"); }
});
say("fixture.started");
`;

type Rig = ReturnType<typeof rig>;
/** The lanes with their heavy one asleep, `switches` and `ready` told, and `advance` left to pass the hour. */
async function asleep(t: Parameters<typeof readModelFixtureDir>[0], name: string, switches: Record<string, "auto" | "shadow" | "serve" | "off">, ready: Array<[string, boolean]>, stuck = false): Promise<Rig & { handed: () => string[]; ended: () => Array<Record<string, unknown>> }> {
  const r = rig(t, name);
  writeFileSync(new URL("comparing.mjs", r.laneUrl), COMPARING);
  r.lanes.close();
  const lanes = r.reopen(new URL("comparing.mjs", r.laneUrl));
  const handed = (): string[] => r.said("fixture.lane").filter((row) => row.lane === "heavy").map((row) => `${String(row.view)}${row.instance ? `@${String(row.instance)}` : ""}`);
  lanes.want("move", "");
  if (stuck) lanes.want("stick", "");
  await until(() => handed().length === (stuck ? 5 : 4), "the heavy lane holds its units");
  lanes.state([], switches);
  lanes.want("ready", JSON.stringify(ready));
  await until(() => r.said("fixture.status").length === 1, "the readiness was shown");
  r.advance(READ_MODEL_HEAVY_IDLE_MS);
  r.check();
  await until(() => r.heavyThreads().length === 0, "control: with no read the lane sleeps");
  return { ...r, lanes, handed: () => handed().slice(stuck ? 5 : 4), ended: () => r.rows("read_model.view_lane_idle_ended").slice(1) };
}

test("W1-T20368 criterion 2: other comparisons proceed, unread retries wait an hour, and further ends double the wait up to a day while reads can retry", async (t) => {
  const r = await asleep(t, "ended-comparison", { workstreams: "auto", stuck: "shadow" }, [], true);
  writeFileSync(join(r.options.data.stateDir, "block-workstreams"), "");
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  await until(() => r.said("fixture.blocked").length === 1, "the first comparison is blocked inside its build");
  const end = async (count: number, hours: number): Promise<void> => {
    r.advance(BUILD_LIMIT_MS + 1);
    r.check();
    await until(() => r.heavyThreads().length === 0, "the blocked thread exited");
    assert.equal(r.rows("read_model.view_build_ended").length, count);
    assert.equal(r.rows("read_model.view_build_ended")[count - 1]!.retryInMs, hours * READ_MODEL_COMPARE_EVERY_MS);
  };
  await end(1, 1);
  await until(() => r.ended().length === 1, "the ended build closes its comparison turn");
  assert.equal(r.ended()[0]!.reason, "build time limit");
  r.check();
  await until(() => r.handed().includes("stuck"), "the next view gets its comparison turn after the ended thread leaves");
  r.advance(READ_MODEL_COMPARE_AWAKE_MS);
  r.check();
  await until(() => r.heavyThreads().length === 0, "the other view's turn ended normally");
  r.advance(READ_MODEL_COMPARE_EVERY_MS - READ_MODEL_COMPARE_AWAKE_MS - 1);
  r.check();
  assert.equal(r.said("fixture.blocked").length, 1, "the ended view is not retried one millisecond before its hour");
  r.advance(1);
  r.check();
  await until(() => r.said("fixture.blocked").length === 2, "the unread view is retried an hour after its end");
  await end(2, 2);
  r.lanes.state([], { workstreams: "off", stuck: "off" });
  for (const [index, hours] of [4, 8, 16, 24, 24].entries()) {
    assert.deepEqual(r.lanes.read("/v1/views/workstreams"), { woke: "restarted" }, "a read bypasses the unread holdoff");
    await until(() => r.said("fixture.blocked").length === index + 3, "the read started the held view");
    await end(index + 3, hours);
  }
  assert.deepEqual(r.rows("read_model.view_lane_reclaimed"), [], "none of the ended units is handed to the fast lane");
});

test("W1-T20368 criterion 2: a saved board also waits out the ended unit's holdoff", async (t) => {
  const r = await asleep(t, "ended-saved-board", { workstreams: "off", now: "off" }, []);
  writeFileSync(join(r.options.data.stateDir, "block-now"), "");
  r.lanes.want("old", "");
  await until(() => r.said("fixture.old").length === 1, "other code saved a board that needs rebuilding");
  r.check();
  await until(() => r.said("fixture.blocked").length === 1, "the saved board's rebuild is blocked");
  r.advance(BUILD_LIMIT_MS + 1);
  r.check();
  await until(() => r.heavyThreads().length === 0, "the saved board's build was ended");
  r.check();
  r.advance(READ_MODEL_COMPARE_EVERY_MS - 1);
  r.check();
  assert.equal(r.heavyThreads().length, 0, "the queued saved board cannot bypass the holdoff");
  assert.deepEqual(r.rows("read_model.view_build_ended"), [{ lane: "heavy", view: "now", instance: "core", ms: BUILD_LIMIT_MS + 1, retryInMs: READ_MODEL_COMPARE_EVERY_MS }]);
  r.advance(1);
  r.check();
  await until(() => r.said("fixture.blocked").length === 2, "the saved board remains queued and is retried after its hour");
  r.advance(BUILD_LIMIT_MS + 1);
  r.check();
  await until(() => r.heavyThreads().length === 0, "the second build was ended");
  assert.equal(r.rows("read_model.view_build_ended")[1]!.retryInMs, 2 * READ_MODEL_COMPARE_EVERY_MS);
  r.advance(2 * READ_MODEL_COMPARE_EVERY_MS - 1);
  r.check();
  assert.equal(r.heavyThreads().length, 0, "the second holdoff lasts two hours");
  r.advance(1);
  r.check();
  await until(() => r.said("fixture.blocked").length === 3, "the queued board is retried at the doubled holdoff");
});

test("W1-T20368 criterion 4: a build inside its own limit goes on after its comparison turn and logs its eventual completion", async (t) => {
  const r = await asleep(t, "build-outlives-turn", { workstreams: "auto" }, []);
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  await until(() => r.handed().length === 1, "the comparison turn started and built once");
  r.advance(2 * 60_000);
  r.lanes.want("build", "");
  await until(() => r.said("fixture.want").some((row) => row.view === "build"), "a second build began two minutes into the turn");
  r.advance(BUILD_LIMIT_MS - 1);
  r.check();
  assert.equal(r.heavyThreads().length, 1, "the turn is over ten minutes old but its build is still inside the limit");
  assert.deepEqual(r.ended(), []);
  assert.deepEqual(r.rows("read_model.view_build_ended"), []);
  r.lanes.want("built", "");
  await until(() => r.heavyThreads().length === 0, "the overdue turn ends once its build finishes");
  assert.deepEqual(r.rows("read_model.view_build_long_finished"), [{ lane: "heavy", view: "workstreams", ms: BUILD_LIMIT_MS - 1 }]);
  assert.equal(r.ended()[0]!.reason, "comparison time limit");
});

test("W1-T18498 criterion 1: a sleeping lane wakes once an hour for an unproven view, builds only that view, and gives its memory back once it is compared", async (t) => {
  assert.equal(READ_MODEL_COMPARE_EVERY_MS, 60 * 60_000);
  assert.equal(READ_MODEL_COMPARE_AWAKE_MS, 3 * 60_000);
  const r = await asleep(t, "compare-wakes", { workstreams: "auto", now: "auto", agent: "serve" }, [["workstreams", false], ["now", true]]);
  r.advance(READ_MODEL_COMPARE_EVERY_MS - 1);
  r.check();
  assert.equal(r.heavyThreads().length, 0, "one millisecond short of the hour the lane sleeps on");
  r.advance(1);
  r.check();
  const [woken] = r.heavyThreads();
  assert.ok(woken, "the hour woke it");
  // Offered before the body is built, and once more: the lane is sent one sample, with every request it stands for.
  r.lanes.shadow({ view: "workstreams", key: "", requests: 2 });
  r.lanes.shadow({ view: "workstreams", key: "", requests: 1 });
  await until(() => r.said("fixture.compared").length === 1, "the held sample was compared once the body was built");
  assert.deepEqual(r.said("fixture.compared"), [{ lane: "fast", view: "workstreams", requests: 3 }]);
  assert.deepEqual(r.handed(), ["workstreams"], "the proven and the served views are not built");
  assert.deepEqual(r.rows("read_model.view_lane_restarted"), [{ lane: "heavy", firstPaintMs: 0, units: 4, reason: "comparison" }]);
  assert.equal(r.heavyThreads().length, 1, "control: it is awake until the next watch");

  r.advance(READ_MODEL_SWITCH_RECHECK_MS);
  r.check();
  await until(() => r.ended().length === 1, "the wake ended");
  const { cpuMs, peakHeapBytes, ...row } = r.ended()[0]!;
  assert.deepEqual(row, { lane: "heavy", idleMs: READ_MODEL_HEAVY_IDLE_MS + READ_MODEL_COMPARE_EVERY_MS + READ_MODEL_SWITCH_RECHECK_MS, units: 4, reason: "compared", awakeMs: READ_MODEL_SWITCH_RECHECK_MS, views: ["workstreams"], keys: 1, compared: 1 });
  assert.ok(Number(cpuMs) > 0, "the row carries the thread's CPU time");
  assert.ok(Number(peakHeapBytes) > 32 * 1024 * 1024, `the row carries the heap the thread held (${String(peakHeapBytes)})`);
  await until(() => r.heavyThreads().length === 0, "the thread exited");
  assert.equal(woken.thread.threadId, -1, "its isolate is gone, and its heap with it");
  await assert.rejects(Promise.resolve().then(() => woken.thread.getHeapStatistics()), "an ended thread has no heap left to read");
  assert.equal(r.said("fixture.stopped").filter((said) => said.lane === "heavy").every((said) => said.save === true), true);

  r.advance(READ_MODEL_COMPARE_EVERY_MS - READ_MODEL_SWITCH_RECHECK_MS - 1);
  r.check();
  assert.equal(r.heavyThreads().length, 0, "it sleeps until an hour after its last wake");
  r.advance(1);
  r.check();
  assert.equal(r.heavyThreads().length, 1, "and wakes again then");
});

test("W1-T19900 criterion 1: a turn drops a built key when its unit returns to fast and counts only the keys that stayed", async (t) => {
  const r = await asleep(t, "compare-return-built", { now: "auto" }, []);
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  await until(() => r.handed().length === 2, "both Now units built their keys");
  r.lanes.shadow({ view: "now", key: "instance=core", requests: 1 });
  await until(() => r.said("fixture.compared").length === 1, "the staying key was compared");
  r.lanes.want("return", JSON.stringify(["now", "site"]));
  await until(() => r.rows("read_model.view_lane_moved").some((row) => row.to === "fast"), "site returned to fast");
  r.advance(READ_MODEL_SWITCH_RECHECK_MS);
  r.check();
  await until(() => r.ended().length === 1, "the turn ended without waiting for site's sample");
  assert.equal(r.ended()[0]!.reason, "compared");
  assert.equal(r.ended()[0]!.awakeMs, READ_MODEL_SWITCH_RECHECK_MS);
  assert.equal(r.ended()[0]!.keys, 1);
  assert.equal(r.ended()[0]!.compared, 1);
});

test("W1-T19900 criterion 1: an unbuilt unit returned to fast no longer holds the turn open and its held traffic reaches the next sample", async (t) => {
  const r = await asleep(t, "compare-return-held", { now: "auto" }, []);
  writeFileSync(join(r.options.data.stateDir, "defer-now-site"), "");
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  r.lanes.shadow({ view: "now", key: "instance=site", requests: 2 });
  r.lanes.shadow({ view: "now", key: "instance=site", requests: 3 });
  await until(() => r.handed().length === 2, "core built and site has not posted a body");
  r.lanes.shadow({ view: "now", key: "instance=core", requests: 1 });
  await until(() => r.said("fixture.compared").length === 1, "core was compared");
  r.lanes.want("return", JSON.stringify(["now", "site"]));
  await until(() => r.rows("read_model.view_lane_moved").some((row) => row.to === "fast"), "the unbuilt unit returned to fast");
  r.lanes.shadow({ view: "now", key: "instance=site", requests: 4 });
  await until(() => r.said("fixture.compared").length === 2, "fast received site's next sample");
  assert.deepEqual(r.said("fixture.compared").map((row) => row.requests), [1, 9]);
  r.advance(READ_MODEL_SWITCH_RECHECK_MS);
  r.check();
  await until(() => r.ended().length === 1, "no unbuilt unit remains to hold the turn open");
  assert.equal(r.ended()[0]!.reason, "compared");
  assert.equal(r.ended()[0]!.keys, 1);
  assert.equal(r.ended()[0]!.compared, 1);
});

test("W1-T19900 criterion 2: every staying key is compared before the turn ends early", async (t) => {
  const r = await asleep(t, "compare-return-staying", { now: "auto" }, []);
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  await until(() => r.handed().length === 2, "both units built their keys");
  r.lanes.want("return", JSON.stringify(["now", "site"]));
  await until(() => r.rows("read_model.view_lane_moved").some((row) => row.to === "fast"), "only site returned to fast");
  r.advance(READ_MODEL_SWITCH_RECHECK_MS);
  r.check();
  assert.equal(r.heavyThreads().length, 1, "core's built but uncompared key keeps the turn open");
  assert.deepEqual(r.ended(), []);
  r.lanes.shadow({ view: "now", key: "instance=core", requests: 1 });
  await until(() => r.said("fixture.compared").length === 1, "core's sample was prepared and compared");
  r.advance(READ_MODEL_SWITCH_RECHECK_MS);
  r.check();
  await until(() => r.ended().length === 1, "the turn ends once the staying key is compared");
  assert.equal(r.ended()[0]!.reason, "compared");
  assert.equal(r.ended()[0]!.keys, 1);
  assert.equal(r.ended()[0]!.compared, 1);
});

test("W1-T18498 criterion 1: a wake that compares nothing ends inside three minutes", async (t) => {
  const r = await asleep(t, "compare-limit", { stuck: "shadow", workstreams: "off" }, [], true);
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  await until(() => r.handed().length === 1, "the view with no known readiness is built");
  r.lanes.shadow({ view: "stuck", key: "", requests: 0 });
  r.advance(READ_MODEL_COMPARE_AWAKE_MS - READ_MODEL_SWITCH_RECHECK_MS);
  r.check();
  assert.equal(r.heavyThreads().length, 1, "it may stay to the last watch inside the limit");
  r.advance(READ_MODEL_SWITCH_RECHECK_MS - 1);
  r.check();
  await until(() => r.ended().length === 1, "the wake ended");
  const [row] = r.ended();
  assert.deepEqual([row!.reason, row!.awakeMs, row!.views, row!.keys, row!.compared], ["comparison time limit", READ_MODEL_COMPARE_AWAKE_MS - 1, ["stuck"], 0, 0]);
  await until(() => r.heavyThreads().length === 0, "the thread exited");
});

test("W1-T18498 criterion 1: a wake whose thread dies leaves the lane asleep until the next hour", async (t) => {
  const r = await asleep(t, "compare-dies", { workstreams: "auto" }, []);
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  await until(() => r.handed().length === 1, "the wake built its view");
  const [woken] = r.heavyThreads();
  await (woken!.thread as Worker).terminate();
  await until(() => r.rows("read_model.view_lane_restart_failed").length === 1, "the death was logged");
  assert.deepEqual([r.rows("read_model.views_exited"), r.rows("read_model.view_lane_reclaimed")], [[], []], "the fast lane is not given the units, and no respawn is scheduled");
  r.check();
  assert.equal(r.heavyThreads().length, 0);
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  assert.equal(r.heavyThreads().length, 1, "the next hour tries again");
});

test("W1-T18498 criterion 2: a lane with no unproven sampled view is never woken", async (t) => {
  const r = await asleep(t, "compare-none", { workstreams: "auto", now: "off", agent: "serve", inbox: "auto" }, [["workstreams", true], ["inbox", false]]);
  for (let hour = 0; hour < 3; hour++) {
    r.advance(READ_MODEL_COMPARE_EVERY_MS);
    r.check();
  }
  assert.equal(r.heavyThreads().length, 0, "a proven, an off, a served view and one built in another lane wake nothing");
  r.lanes.state([], { workstreams: "auto", now: "shadow" });
  r.check();
  await until(() => r.handed().length === 2, "control: an unproven view in the lane does");
  assert.deepEqual(r.handed(), ["now@core", "now@site"], "both of its units are built, and nothing else");
});

test("W1-T18498 criterion 2: a comparison wake is no Console read, and a read during one takes the lane over", async (t) => {
  const r = await asleep(t, "compare-read", { workstreams: "auto" }, []);
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  await until(() => r.handed().length === 1, "the wake built its view");
  r.advance(READ_MODEL_SWITCH_RECHECK_MS);
  assert.deepEqual(r.lanes.read("/v1/views/versions"), { woke: "none" }, "the lane is awake already");
  await until(() => r.handed().length === 4, "the read hands it the units it slept on");
  assert.deepEqual(r.handed().slice(1), ["now@core", "now@site", "agent@core"]);
  await until(() => r.rows("read_model.view_lane_restarted").length === 2, "their first paint is logged");
  assert.equal(r.rows("read_model.view_lane_restarted")[1]!.reason, "read during a comparison");
  r.advance(READ_MODEL_HEAVY_IDLE_MS - 1);
  r.check();
  assert.equal(r.heavyThreads().length, 1, "it now has the idle window of a read, past the three minutes");
  r.advance(1);
  r.check();
  assert.deepEqual(r.ended(), [{ lane: "heavy", idleMs: READ_MODEL_HEAVY_IDLE_MS, units: 4 }], "and ends as a read lane does");
});

test("W1-T19830 criterion 1: a view that uses its whole turn takes no time from the next view, which gets its own turn right after", async (t) => {
  const r = await asleep(t, "compare-turns", { stuck: "auto", workstreams: "auto", now: "auto" }, [["now", true]], true);
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  await until(() => r.handed().length === 1, "the first turn built its view");
  assert.deepEqual(r.handed(), ["workstreams"], "one view is handed over, not every unproven one");
  r.advance(READ_MODEL_COMPARE_AWAKE_MS);
  r.check();
  await until(() => r.ended().length === 1, "the first turn reached its limit");
  await until(() => r.heavyThreads().length === 0, "its thread is gone");
  r.check();
  await until(() => r.handed().length === 2, "the next view's turn starts at the next watch, not an hour later");
  assert.deepEqual(r.handed(), ["workstreams", "stuck"]);
  r.advance(READ_MODEL_COMPARE_AWAKE_MS);
  r.check();
  await until(() => r.ended().length === 2, "the second turn had its own three minutes");
  assert.deepEqual(r.ended().map((row) => [row.reason, row.awakeMs, row.views]), [
    ["comparison time limit", READ_MODEL_COMPARE_AWAKE_MS, ["workstreams"]], ["comparison time limit", READ_MODEL_COMPARE_AWAKE_MS, ["stuck"]]]);
});

test("W1-T19830 criterion 2: each view's turn comes once an hour, the longest-waiting view first, and never beside a thread that is still leaving", async (t) => {
  const r = await asleep(t, "compare-turn-order", { stuck: "auto", workstreams: "auto" }, [], true);
  const turn = async (count: number): Promise<void> => {
    r.check();
    await until(() => r.handed().length === count, `turn ${count} built its view`);
    r.advance(READ_MODEL_COMPARE_AWAKE_MS);
    r.check();
    // The thread was asked to stop a moment ago and cannot have exited: this watch must not start the next turn beside it.
    r.check();
    assert.equal(r.said("fixture.started").filter((row) => row.lane === "heavy").length, count + 1, "no thread was started beside the leaving one");
    await until(() => r.heavyThreads().length === 0, "its thread is gone");
  };
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  await turn(1);
  await turn(2);
  r.check();
  assert.equal(r.heavyThreads().length, 0, "both had their turn, so the lane sleeps");
  r.advance(READ_MODEL_COMPARE_EVERY_MS - 2 * READ_MODEL_COMPARE_AWAKE_MS - 1);
  r.check();
  assert.equal(r.heavyThreads().length, 0, "one millisecond short of the first view's hour");
  r.advance(1);
  await turn(3);
  await turn(4);
  assert.deepEqual(r.handed(), ["workstreams", "stuck", "workstreams", "stuck"]);
});

test("W1-T19830 criterion 2: a board that other code saved is rebuilt after a turn, not beside its leaving thread", async (t) => {
  const r = await asleep(t, "rebuild-after-turn", { workstreams: "auto" }, []);
  const started = (): number => r.said("fixture.started").filter((row) => row.lane === "heavy").length;
  r.advance(READ_MODEL_COMPARE_EVERY_MS);
  r.check();
  await until(() => r.handed().length === 1, "the turn built its view");
  r.lanes.want("old", "");
  await until(() => r.said("fixture.old").length === 1, "the old board is queued during the turn");
  r.advance(READ_MODEL_COMPARE_AWAKE_MS);
  r.check();
  assert.equal(r.heavyThreads().length, 1, "the watch that ends the turn starts no rebuild beside its thread");
  r.check();
  assert.equal(r.heavyThreads().length, 1, "nor does the next watch, while that thread is still leaving");
  await until(() => r.heavyThreads().length === 0, "its thread is gone");
  assert.equal(started(), 2, "control: only the first start and the turn ran so far");
  r.check();
  await until(() => r.handed().length === 2, "the queued board is rebuilt now");
  assert.deepEqual(r.handed(), ["workstreams", "now@core"]);
});
