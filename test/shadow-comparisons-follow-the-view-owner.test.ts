import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Clock } from "#src/lib/clock.js";
import { createReadModelTicker, createReadModelWorker, READ_MODEL_COMPARE_EVERY_MS, READ_MODEL_HEAVY_IDLE_MS, READ_MODEL_SWITCH_RECHECK_MS, threadViews, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { shadowReadiness, viewShadowPath, withViewShadow } from "#src/lib/view-shadow.js";
import { readShadowCounters, saveShadowCounter, shadowCounterPath } from "#src/lib/view-shadow-store.js";
import { trackWorkerThreads } from "#src/lib/worker-heaps.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

async function until(done: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) await sleep(5);
  assert.ok(done(), "real worker lanes produced the expected receipt");
}

function fixture(t: TestContext) {
  const dir = readModelFixtureDir(t, "shadow-owner").dir;
  const worker = join(dir, "worker.mjs");
  writeFileSync(worker, `import { parentPort, workerData } from "node:worker_threads";
const lane = workerData.lane;
parentPort.on("message", (msg) => {
  if (msg.type === "shadow") parentPort.postMessage({ type: "log", step: "fixture.shadow", extra: { lane, view: msg.request.view, key: msg.request.key, requests: msg.request.requests, preparedBy: msg.request.paired?.legacy.data.lane, legacyOrigin: msg.request.legacy?.data.origin } });
  if (msg.type === "shadow-prepare") {
    const body = { view: msg.request.view, version: 1, generatedAt: new Date().toISOString(), asOf: null, stale: false, sources: [], data: { lane } };
    parentPort.postMessage({ type: "shadow_prepared", request: { ...msg.request, paired: { body, legacy: { data: { lane }, asOfMs: Date.now() } } } });
  }
  if (msg.type === "lane") parentPort.postMessage({ type: "log", step: "fixture.ready", extra: { lane, view: msg.view, instance: msg.instance, heavy: msg.heavy } });
  if (msg.type === "stop") return parentPort.close();
  // A paint: this lane built the key, so its body is fresh. It comes with the state, which is no read.
  if (msg.type === "state" && lane === "heavy") for (const { view, key } of msg.instances) {
    parentPort.postMessage({ type: "body", entry: { view, key, version: 1, generation: 1, etag: "e", body: { view, version: 1, generatedAt: new Date().toISOString(), asOf: null, stale: false, sources: [], data: { lane } } } });
  }
  if (msg.type !== "want") return;
  if (msg.view === "move" && lane === "fast") {
    parentPort.postMessage({ type: "view_lane", view: "agent", heavy: true, dueAt: 0, costMs: 2000 });
    parentPort.postMessage({ type: "view_lane", view: "now", instance: "core", heavy: true, dueAt: 0, costMs: 2000 });
  }
  if (msg.view === "return-agent" && lane === "heavy") parentPort.postMessage({ type: "view_lane", view: "agent", heavy: false, dueAt: 0, costMs: 1 });
  if (msg.view === "die" && lane === "heavy") process.exit(3);
});
`);
  const book = trackWorkerThreads();
  const events: ReadModelWorkerMessage[] = [];
  const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
  let ms = Date.parse("2026-12-24T09:00:00.000Z");
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  let watch: (() => void) | undefined;
  const lanes = threadViews({
    clock, every: (run) => { watch = run; return () => void (watch = undefined); },
    data: { stateDir: dir, instances: [], tickMs: 50, holder: "fixture" },
    workerUrl: pathToFileURL(worker), relay: (message) => void events.push(message),
    log: (step, extra) => void logs.push({ step, extra: extra ?? {} }),
  });
  onReadModelClose(t, async () => {
    lanes.close();
    await book.stop();
  });
  const rows = (step: string) => events.flatMap((message) => message.type === "log" && message.step === step ? [message.extra] : []);
  const ready = () => rows("fixture.ready").filter((row) => row.lane === "heavy" && row.heavy === true).length === 2;
  /** The heavy lane builds one key, and the lane manager has seen its body. */
  const paint = async (view: string, key: string) => {
    const painted = () => events.filter((message) => message.type === "body" && message.entry.view === view && message.entry.key === key).length;
    const before = painted();
    lanes.state([{ view, key }] as never);
    await until(() => painted() > before);
  };
  const watchAfter = (by: number) => {
    ms += by;
    assert.ok(watch, "the lane watch is scheduled");
    watch();
  };
  /** Ten minutes with no read: the watch ends the heavy lane. */
  const sleepLane = () => {
    watchAfter(READ_MODEL_HEAVY_IDLE_MS);
    assert.equal(logs.at(-1)?.step, "read_model.view_lane_idle_ended", "control: the heavy lane ended");
  };
  return { lanes, logs, rows, ready, paint, sleepLane, watchAfter };
}

test("shadow owner: heavy legacy inputs return to one fast comparator", async (t) => {
  const f = fixture(t);
  f.lanes.want("move", "");
  await until(f.ready);
  await f.paint("agent", "instance=core&part=proposals");
  const requests = [
    { view: "agent", key: "instance=core&part=history", requests: 1 },
    { view: "agent", key: "instance=console&part=proposals", requests: 2 },
    { view: "now", key: "instance=core", requests: 3 },
    { view: "now", key: "instance=site", requests: 4 },
    { view: "nav-badge", key: "", requests: 5 },
    { view: "agent", key: "instance=core&part=proposals", requests: 6, legacy: { data: { origin: "server" }, asOfMs: Date.now() } },
  ];
  for (const request of requests) f.lanes.shadow(request);
  await until(() => f.rows("fixture.shadow").length === requests.length);
  for (const [index, request] of requests.entries()) {
    const receipts = f.rows("fixture.shadow").filter((row) => row.requests === request.requests);
    assert.deepEqual(receipts, [{ lane: "fast", view: request.view, key: request.key, requests: request.requests, preparedBy: index < 3 ? "heavy" : undefined, legacyOrigin: index === 5 ? "server" : undefined }], "only the owning worker prepares legacy; all comparisons use one fast writer, and server-provided legacy is unchanged");
  }
});

test("shadow owner: hand-back and worker death keep single comparator", async (t) => {
  const f = fixture(t);
  f.lanes.want("move", "");
  await until(f.ready);
  const agent = { view: "agent", key: "instance=site&part=settings", requests: 1 };
  f.lanes.shadow(agent);
  await until(() => f.rows("fixture.shadow").length === 1);
  assert.deepEqual(f.rows("fixture.shadow"), [{ lane: "fast", ...agent, preparedBy: "heavy", legacyOrigin: undefined }]);

  f.lanes.want("return-agent", "");
  await until(() => f.logs.some((row) => row.step === "read_model.view_lane_moved" && row.extra.view === "agent" && row.extra.to === "fast"));
  f.lanes.shadow({ ...agent, requests: 2 });
  await until(() => f.rows("fixture.shadow").length === 2);
  assert.deepEqual(f.rows("fixture.shadow")[1], { lane: "fast", ...agent, requests: 2, preparedBy: undefined, legacyOrigin: undefined });

  f.lanes.want("die", "");
  await until(() => f.logs.some((row) => row.step === "read_model.view_lane_reclaimed" && row.extra.reason === "respawn"));
  const reclaimed = { view: "now", key: "instance=core", requests: 3 };
  f.lanes.shadow(reclaimed);
  await until(() => f.rows("fixture.shadow").length === 3);
  assert.deepEqual(f.rows("fixture.shadow")[2], { lane: "fast", ...reclaimed, preparedBy: undefined, legacyOrigin: undefined });
});

const HOST = { view: "agent", key: "instance=core&part=host" };
const served = (requests: number) => ({ ...HOST, requests, legacy: { data: { origin: "server" }, asOfMs: Date.now() } });
/** A sample of a view the fast lane builds, sent last: once it is compared, every earlier sample was handled. */
const FAST = { view: "nav-badge", key: "", requests: 0 };

test("W1-T18641 criterion 1: a sample with its own legacy side is compared by neither lane while the heavy lane sleeps", async (t) => {
  const f = fixture(t);
  f.lanes.want("move", "");
  await until(f.ready);
  await f.paint(HOST.view, HOST.key);
  f.lanes.shadow(served(1));
  await until(() => f.rows("fixture.shadow").length === 1);
  assert.equal(f.rows("fixture.shadow")[0]!.legacyOrigin, "server", "control: with a fresh body the sample is compared");

  f.sleepLane();
  for (const requests of [2, 3]) f.lanes.shadow(served(requests));
  f.lanes.shadow(FAST);
  await until(() => f.rows("fixture.shadow").some((row) => row.view === FAST.view));
  assert.deepEqual(f.rows("fixture.shadow").map((row) => row.view), [HOST.view, FAST.view], "the old body is neither a match nor a difference");
});

test("W1-T18641 criterion 2: the next sample after the lane rebuilt the view is compared, and brings the requests of those that were not", async (t) => {
  const f = fixture(t);
  f.lanes.want("move", "");
  await until(f.ready);
  await f.paint(HOST.view, HOST.key);
  f.sleepLane();
  f.lanes.shadow(served(2));
  f.lanes.read(`/v1/views/${HOST.view}`);
  f.lanes.shadow(served(3));
  f.lanes.shadow(FAST);
  await until(() => f.rows("fixture.shadow").some((row) => row.view === FAST.view));
  assert.deepEqual(f.rows("fixture.shadow").map((row) => row.view), [FAST.view], "a restarted lane that has not built the view yet still has only the old body");

  await f.paint(HOST.view, HOST.key);
  f.lanes.shadow(served(4));
  f.lanes.shadow(served(1));
  await until(() => f.rows("fixture.shadow").length === 3);
  assert.deepEqual(f.rows("fixture.shadow").slice(1), [9, 1].map((requests) => ({ lane: "fast", ...HOST, requests, preparedBy: undefined, legacyOrigin: "server" })), "2 and 3 come with the next sample, once");
});

test("W1-T18641 criterion 2: in a comparison wake, the sample is compared once the view is built, and then the lane sleeps again", async (t) => {
  const f = fixture(t);
  f.lanes.want("move", "");
  await until(f.ready);
  f.sleepLane();
  f.lanes.state([], { [HOST.view]: "auto" });
  f.watchAfter(READ_MODEL_COMPARE_EVERY_MS);
  f.lanes.shadow(served(1));
  await f.paint(HOST.view, HOST.key);
  f.lanes.shadow(served(1));
  await until(() => f.rows("fixture.shadow").length === 1);
  assert.deepEqual(f.rows("fixture.shadow"), [{ lane: "fast", ...HOST, requests: 2, preparedBy: undefined, legacyOrigin: "server" }]);
  f.watchAfter(READ_MODEL_SWITCH_RECHECK_MS);
  await until(() => f.logs.filter((row) => row.step === "read_model.view_lane_idle_ended").length === 2);
  assert.equal(f.logs.at(-1)?.extra.reason, "compared", "the sample that was compared ends the wake, not the one that was not");
});

test("W1-T18641 criterion 3: a view the fast lane builds is still compared while the heavy lane sleeps", async (t) => {
  const f = fixture(t);
  f.lanes.want("move", "");
  await until(f.ready);
  f.sleepLane();
  f.lanes.shadow({ ...FAST, requests: 7, legacy: { data: { origin: "server" }, asOfMs: Date.now() } });
  await until(() => f.rows("fixture.shadow").length === 1);
  assert.deepEqual(f.rows("fixture.shadow"), [{ lane: "fast", view: FAST.view, key: "", requests: 7, preparedBy: undefined, legacyOrigin: "server" }]);
});

test("shadow owner: captured inputs stay paired and failed preparation grants no readiness", (t) => {
  const dir = readModelFixtureDir(t, "shadow-pair").dir;
  mkdirSync(join(dir, "read-model"));
  writeFileSync(join(dir, "read-model", "switches.json"), JSON.stringify({ projector: "on", views: { paired: "shadow" } }));
  writeFileSync(join(dir, "ledger.ndjson"), JSON.stringify({ ts: new Date().toISOString(), step: "run.start", task_id: "W1-T1", run_id: "fixture" }) + "\n");
  let value = 1;
  let fail = false;
  const events: ReadModelWorkerMessage[] = [];
  const ticker = createReadModelTicker({
    stateDir: dir, instances: [{ name: "core", ledgerDir: dir }], holder: "pair-fixture", oracle: "off",
    views: [{ name: "paired", version: 1, materialize: () => [{ key: "instance=core", data: { value }, sources: [] }], legacy: (_key, now, data) => {
      if (fail) throw Error("fixture preparation failed");
      return { data, asOfMs: now };
    } }], post: (message) => void events.push(message),
  });
  onReadModelClose(t, () => { ticker.release(); });
  ticker.start();
  ticker.tick();
  const request = { view: "paired", key: "instance=core", requests: 1 };
  const prepared = ticker.prepareShadow(request);
  assert.ok(prepared?.paired);
  assert.deepEqual(prepared.paired.body.data, { value: 1 });
  assert.equal(existsSync(viewShadowPath(dir)), false, "preparation never opens a second comparator store");
  value = 2;
  ticker.buildNow("paired");
  assert.equal(ticker.shadow(prepared), true, "compare the captured body, not the peer's newer body");
  const persisted = () => readShadowCounters(viewShadowPath(dir), true)!.states;
  const bytes = JSON.stringify(persisted());
  const state = persisted().paired!;
  assert.equal(state.samples, 1);
  assert.equal(state.diffs.real, 0);
  assert.equal(shadowReadiness("paired", state, Date.now()).ready, false, "one matching sample never waives the sustained readiness guard");
  assert.equal(ticker.prepareShadow({ ...request, key: "instance=missing" }), undefined);
  fail = true;
  assert.equal(ticker.prepareShadow(request), undefined);
  assert.ok(events.some((message) => message.type === "log" && message.step === "view.shadow_failed"));
  assert.equal(JSON.stringify(persisted()), bytes, "missing and failed preparation cannot manufacture a sample");
});

function nativeShadowDir(t: TestContext): string {
  const dir = readModelFixtureDir(t, "shadow-native-owner").dir;
  mkdirSync(join(dir, "read-model"));
  writeFileSync(join(dir, "read-model", "switches.json"), JSON.stringify({ projector: "on", views: { "paired-worker": "auto" } }));
  writeFileSync(join(dir, "ledger.ndjson"), JSON.stringify({ ts: new Date().toISOString(), step: "run.start", task_id: "W1-T1", run_id: "fixture" }) + "\n");
  return dir;
}

/** Looks at the counter store only when its file changed, or once a second. The worker's writer does not wait for a lock when it
 *  connects, so a test that opens the store every 5 ms can lock out the one write it waits for (#24610, #24629). */
function countersWhenWritten(dir: string): () => ReturnType<typeof readShadowCounters> {
  const path = viewShadowPath(dir);
  const written = () => statSync(shadowCounterPath(path)).mtimeMs;
  let seen = written();
  let looked = Date.now();
  let last: ReturnType<typeof readShadowCounters>;
  return () => {
    const now = written();
    if (now === seen && Date.now() - looked < 1_000) return last;
    seen = now;
    looked = Date.now();
    return last = readShadowCounters(path, true);
  };
}

function initializeNativeShadowCounters(dir: string): void {
  // The heavy lane reads readiness on every cold pass. Finish creating the store before any worker can read it.
  saveShadowCounter(viewShadowPath(dir), {}, "paired-worker", {
    requests: 0, firstRequestMs: null, samples: 0, diffs: { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 },
    streakSamples: 0, streakSinceMs: null, lastRealMs: null, streakKeys: [],
  });
}

test("shadow owner: native heavy worker accrues parity for unchanged values without promoting", async (t) => {
  const dir = nativeShadowDir(t);
  initializeNativeShadowCounters(dir);
  const modulePath = join(dir, "views.mjs");
  const marks = join(dir, "marks.ndjson");
  writeFileSync(modulePath, `import { appendFileSync } from "node:fs";
import { workerData } from "node:worker_threads";
const mark = (stage, owned) => appendFileSync(${JSON.stringify(marks)}, JSON.stringify({ stage, owned, lane: workerData.lane }) + "\\n");
const owned = new WeakSet();
export default [{ name: "paired-worker", version: 1, materialize: () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
  const data = { value: 1 };
  owned.add(data);
  mark("build", true);
  return [{ key: "", data, sources: [] }];
}, legacy: (_key, now, data) => {
  mark("legacy", owned.has(data));
  return owned.has(data) ? { data, asOfMs: now } : undefined;
} }];
`);
  const book = trackWorkerThreads();
  const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const timers = new Map<number, () => void>();
  const worker = createReadModelWorker({
    stateDir: dir, instances: [{ name: "core", ledgerDir: dir }], viewsModule: pathToFileURL(modulePath).href,
    log: (step, extra) => void logs.push({ step, extra: extra ?? {} }),
    every: (run, ms) => { timers.set(ms, run); return () => void timers.delete(ms); },
  });
  let sent = 0;
  onReadModelClose(t, async () => {
    t.diagnostic(JSON.stringify(logs.filter((row) => row.extra.view === "paired-worker" || /failed|exited/.test(row.step)).slice(-15)));
    t.diagnostic(JSON.stringify({ sent, switches: worker.switches(), body: worker.body("paired-worker")?.body.data, marks: existsSync(marks) ? readFileSync(marks, "utf8").trim().split("\n").slice(-15) : [] }));
    worker.stop(); await book.stop();
  });
  worker.start();
  worker.noteViewRead?.("/v1/views/paired-worker"); // W1-T18973: a start waits for a reader before it runs the heavy lane.
  // Native threads load the application under the flake screen's CPU contention before building.
  await until(() => logs.some((row) => row.step === "read_model.view_lane_moved" && row.extra.view === "paired-worker" && row.extra.to === "heavy"), 60_000);
  await until(() => existsSync(marks) && readFileSync(marks, "utf8").includes('"lane":"heavy"'), 60_000);
  // Attach the real sampler once the heavy reader exists: an earlier cold sample is held for its minute.
  withViewShadow({ shadow: (request) => { sent++; worker.shadow(request); }, driveShadow: (sample) => worker.driveShadow(sample) }, { readModel: worker, legacy: [] });
  const drive = timers.get(READ_MODEL_SWITCH_RECHECK_MS);
  assert.ok(drive, "the real handle registered its shadow driver");
  const counters = countersWhenWritten(dir);
  drive();
  await until(() => (counters()?.states["paired-worker"]?.samples ?? 0) > 0, 60_000);
  const committed = readShadowCounters(viewShadowPath(dir), true)?.states["paired-worker"];
  assert.ok(committed, "the awaited committed counter is readable");
  assert.equal(sent, 1, "one driver offer produces one comparison without a request");
  assert.equal(committed.samples, 1);
  assert.equal(committed.requests, 0);
  assert.equal(committed.diffs.real, 0);
  assert.equal(shadowReadiness("paired-worker", committed, Date.now()).ready, false);
  assert.equal(worker.autoMode?.("paired-worker"), "shadow");
  assert.deepEqual(worker.body("paired-worker")?.body.data, { value: 1 });
  assert.equal(logs.some((row) => row.step === "view.auto_promoted"), false, "actual default workers preserve the sustained readiness gate");
});

test("W1-T12296 pins the cause of the intermittent failure", (t) => {
  const dir = nativeShadowDir(t);
  const holder = "shadow-initialization";
  const instances = [{ name: "core", ledgerDir: dir }];
  const bodies: ReadModelWorkerMessage[] = [];
  const heavy = createReadModelTicker({
    stateDir: dir, instances, holder, viewsOnly: true, lane: "heavy", oracle: "off",
    views: [{ name: "paired-worker", version: 1, materialize: () => [{ key: "", data: { value: 1 }, sources: [] }] }],
    post: (message) => { if (message.type === "body") bodies.push(message); },
  });
  const projector = createReadModelTicker({
    stateDir: dir, instances, holder, oracle: "off", views: [],
    post: (message) => { if (message.type === "state") heavy.observe(message.instances); },
  });
  onReadModelClose(t, () => { projector.release(); });
  onReadModelClose(t, () => { heavy.release(); });
  projector.start();
  heavy.start();
  heavy.lane({ view: "paired-worker", heavy: true, dueAt: 0 });

  // Force the tick into the window between SQLite creating the file and committing its schema.
  const path = viewShadowPath(dir);
  writeFileSync(shadowCounterPath(path), "");
  assert.throws(() => heavy.tick(), /no such table: meta/);
  assert.equal(bodies.length, 0);

  initializeNativeShadowCounters(dir);
  heavy.tick();
  assert.equal(bodies.length, 1, "a committed store lets the heavy lane build before any comparison");
  assert.equal(readShadowCounters(path, true)?.states["paired-worker"]?.samples, 0);
});
