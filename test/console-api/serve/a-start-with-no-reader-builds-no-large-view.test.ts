// W1-T18973: at six starts of serve in a row (2026-12-25) the heavy view lane built every view, 1.0 to 1.4 GiB, and ended ten
// minutes later without one read. A start now leaves it ended until the first read, and the supervisor's own smoke GETs, sent
// at every start, are no read. These run real threads and real sockets; a stand-in module plays each lane's side.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import { systemClock, type Clock } from "#src/lib/clock.js";
import { LEDGER_PROJECTOR_SCHEMA_VERSION } from "#src/lib/ledger-projector.js";
import { createNowView } from "#src/lib/now-view.js";
import { currentReadModelPath } from "#src/lib/read-model-db.js";
import {
  CARRIED_BODY_REASON, READ_MODEL_COMPARE_EVERY_MS, READ_MODEL_HEAVY_IDLE_MS, createReadModelTicker, createReadModelWorker,
  readModelLaneViews, readModelSwitchesPath, threadViews, type ReadModelWorkerMessage,
} from "#src/lib/read-model-worker.js";
import { listenReadiness } from "#src/lib/serve-generation.js";
import { SMOKE_PATHS } from "#src/lib/serve-supervisor.js";
import { buildServeServer, type ServeDeps } from "#src/lib/serve.js";
import { createDemandBook } from "#src/lib/view-demand.js";
import { trackWorkerThreads } from "#src/lib/worker-heaps.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

type TestCtx = Parameters<typeof readModelFixtureDir>[0];

async function until(done: () => boolean, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await sleep(5);
  assert.ok(done(), what);
}

/** The fast lane hands two views over as it starts, as it does with stored costs, and names `old` when asked which boards other
 *  code saved. The heavy lane finishes a build of each view it is handed. */
const lane = (old: string[]): string => `import { parentPort, workerData } from "node:worker_threads";
const alive = setInterval(() => {}, 1000);
const say = (extra) => parentPort.postMessage({ type: "log", step: "fixture", extra: { lane: workerData.lane, ...extra } });
parentPort.on("message", (msg) => {
  if (msg.type === "stop") { clearInterval(alive); return parentPort.close(); }
  if (msg.type === "old_saves") return parentPort.postMessage({ type: "old_saves", units: ${JSON.stringify(old.map((view) => ({ view })))} });
  if (msg.type !== "lane" || workerData.lane !== "heavy") return;
  parentPort.postMessage({ type: "view_unit", view: msg.view, phase: "start" });
  parentPort.postMessage({ type: "body", entry: { view: msg.view, key: "", version: 1, generation: 0, etag: "e", body: { sources: [] } } });
  parentPort.postMessage({ type: "view_unit", view: msg.view, phase: "end" });
  say({ built: msg.view });
});
if (workerData.lane === "fast") {
  for (const view of ["now", "workstreams"]) parentPort.postMessage({ type: "view_lane", view, heavy: true, dueAt: 0, costMs: 9000, restoredCost: true });
  say({ handed: true });
}
`;

/** One start of the two lanes, on a hand-set clock, once the fast lane has handed its views over. */
async function started(t: TestCtx, name: string, old: string[] = []) {
  const dir = readModelFixtureDir(t, name).dir;
  writeFileSync(join(dir, "lane.mjs"), lane(old));
  let ms = Date.parse("2026-12-25T12:00:00.000Z");
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  let watch = (): void => assert.fail("the lane watch is not scheduled");
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const book = trackWorkerThreads();
  const lanes = threadViews({
    data: { stateDir: dir, instances: [], tickMs: 50, holder: name }, workerUrl: pathToFileURL(join(dir, "lane.mjs")), clock,
    every: (run) => ((watch = run), () => undefined),
    log: (step, extra) => void rows.push({ step, extra }),
    relay: (msg) => void (msg.type === "log" && rows.push({ step: msg.step, extra: msg.extra })),
  });
  onReadModelClose(t, async () => {
    lanes.close();
    await Promise.all(book.live().map(({ thread }) => (thread as Worker).terminate()));
    book.stop();
  });
  const said = (step: string) => rows.filter((row) => row.step === step).map((row) => row.extra);
  await until(() => said("fixture").some((row) => row.handed), "the fast lane handed its views over");
  return {
    lanes, said,
    heavyThreads: () => book.live().filter(({ kind }) => kind.endsWith(":spawnHeavyViews")).length,
    built: () => said("fixture").flatMap((row) => (row.built ? [row.built] : [])).sort(),
    pass: (by: number) => { ms += by; watch(); },
  };
}

test("W1-T18973 criterion 1: a start with no reader does not run the heavy lane", async (t) => {
  const s = await started(t, "start-unread");
  assert.equal(s.said("read_model.view_lane_moved").length, 2, "control: both views were handed to the heavy lane");
  s.pass(READ_MODEL_HEAVY_IDLE_MS);
  assert.equal(s.heavyThreads(), 0, "no heavy thread was started");
  assert.deepEqual(s.said("read_model.view_lane_idle_ended"), [], "so there is none to end");
});

test("W1-T18973 criterion 2: the first read after a start runs the heavy lane with every view it was handed", async (t) => {
  const s = await started(t, "start-first-read");
  assert.deepEqual(s.lanes.read("/v1/views/now"), { woke: "restarted" });
  await until(() => s.built().length === 2, "both views were built");
  assert.deepEqual(s.built(), ["now", "workstreams"]);
  assert.deepEqual(s.said("read_model.view_lane_restarted").map((row) => row.reason), ["first read since the start"]);
  assert.equal(s.heavyThreads(), 1);
  assert.deepEqual(s.lanes.read("/v1/views/now"), { woke: "none" }, "the next read finds it running");
});

test("W1-T18973 criterion 3: with no reader, the first comparison is due ten minutes after the start and builds only the unproven view", async (t) => {
  const s = await started(t, "start-compares");
  s.lanes.state([], { now: "serve", workstreams: "auto" });
  s.pass(READ_MODEL_HEAVY_IDLE_MS - 1);
  assert.equal(s.heavyThreads(), 0, "one millisecond early, nothing runs");
  s.pass(1);
  await until(() => s.said("read_model.view_lane_restarted").length === 1, "the comparison built its view");
  assert.deepEqual(s.said("read_model.view_lane_restarted").map((row) => row.reason), ["comparison"]);
  // The lane logs its restart before the build is heard of, so wait for that too.
  await until(() => s.built().length > 0, "the build was reported");
  assert.deepEqual(s.built(), ["workstreams"]);
  assert.ok(READ_MODEL_HEAVY_IDLE_MS < READ_MODEL_COMPARE_EVERY_MS, "a start does not cost a view the hour it would have waited");
});

test("W1-T18973 criterion 4: the supervisor's smoke GETs over the private socket are no read, and a client's request is", async (t) => {
  const root = readModelFixtureDir(t, "start-smoke").dir;
  const stateDir = join(root, "state"), planPath = join(root, "plan.yaml"), ledgerPath = join(stateDir, "ledger.ndjson"), reads = join(root, "reads.txt");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(ledgerPath, "");
  writeFileSync(planPath, "[]\n");
  writeFileSync(reads, "");
  writeFileSync(join(root, "worker.mjs"), `import { parentPort } from "node:worker_threads";
import { appendFileSync } from "node:fs";
parentPort.on("message", (msg) => { if (msg.type === "read") appendFileSync(${JSON.stringify(reads)}, msg.path + "\\n"); });
`);
  const github = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
  const deps: ServeDeps = {
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath, issues: { close: () => {} }, fleetControlRoot: root, questionsRoot: root, tokens: { read: "r", write: "w" }, consoleSha: "aaaaaaaa",
    resolveCurrentSha: () => "aaaaaaaa", gatewayCheckout: async () => ({ state: "clean" }) as never, githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
    analytics: { readSnapshot: () => new Promise(() => {}) },
    readModel: { workerUrl: pathToFileURL(join(root, "worker.mjs")), stopWaitMs: 50, every: () => () => {} },
  };
  const server = buildServeServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const socketPath = join(root, "gen.sock");
  await listenReadiness(server, socketPath, () => [], "r");
  try {
    for (const path of SMOKE_PATHS) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        get({ socketPath, path }, (res) => res.resume().on("end", () => resolve(res.statusCode))).on("error", reject);
      });
      assert.notEqual(status, 401, `control: ${path} reached its route`);
      assert.notEqual(status, 404, `control: ${path} is a route`);
    }
    // The client's read is sent last and the port keeps order, so once it is seen every earlier note would be too.
    await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/version`, { headers: { authorization: "Bearer r" } });
    await until(() => readFileSync(reads, "utf8") !== "", "the client's request was noted as a read");
    assert.deepEqual(readFileSync(reads, "utf8").trim().split("\n"), ["/v1/version"], "and it is the only one");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("W1-T18973 criterion 5: until the first read the last committed body answers and says it was carried, then it is built again", async (t) => {
  const root = readModelFixtureDir(t, "start-carried").dir;
  const stateDir = join(root, "state"), ledgerDir = join(root, "ledger"), builds = join(root, "builds.txt");
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  mkdirSync(ledgerDir);
  writeFileSync(builds, "");
  appendFileSync(join(ledgerDir, "ledger.ndjson"), `${JSON.stringify({ ts: new Date().toISOString(), step: "boot" })}\n`);
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { slow: "serve" } }));
  writeFileSync(join(root, "views.mjs"), `import { appendFileSync, readFileSync } from "node:fs";
import { workerData } from "node:worker_threads";
export default [{ name: "slow", version: 1, materialize: () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
  appendFileSync(${JSON.stringify(builds)}, workerData.lane + "\\n");
  return [{ key: "", data: { build: readFileSync(${JSON.stringify(builds)}, "utf8").trim().split("\\n").length }, sources: [] }];
} }];
`);
  const built = (): string[] => readFileSync(builds, "utf8").trim().split("\n").filter(Boolean);
  const generation = () => {
    const rows: Array<{ step: string; reason?: unknown }> = [];
    const worker = createReadModelWorker({
      stateDir, instances: [{ name: "core", ledgerDir }], viewsModule: pathToFileURL(join(root, "views.mjs")).href,
      log: (step, extra) => void rows.push({ step, reason: extra?.reason }), every: () => () => undefined,
    });
    onReadModelClose(t, () => void worker.stop());
    worker.start();
    return { worker, saw: (step: string) => rows.some((row) => row.step === step), rows };
  };
  const first = generation();
  first.worker.noteViewRead?.("/v1/views/slow");
  await until(() => (first.worker.body("slow")?.body.data as { build?: number } | undefined)?.build === 2, "the first generation's heavy lane built the view", 60_000);
  first.worker.stop();

  const second = generation();
  await until(() => second.saw("read_model.view_lane_moved"), "the second start handed the view over", 60_000);
  const before = built().length, carried = second.worker.body("slow");
  assert.ok(carried, "the last committed body answers");
  const sources = second.worker.judge(carried.body.sources, Date.now(), { view: "slow", key: "" });
  assert.deepEqual(sources.map(({ state, phase, reason }) => ({ state, phase, reason })), [{ state: "stale", phase: "warming", reason: CARRIED_BODY_REASON }]);
  second.worker.noteViewRead?.("/v1/views/slow");
  await until(() => built().length > before, "the first read built it again", 60_000);
  assert.equal(built().at(-1), "heavy", "on the heavy lane");
  await until(() => second.worker.body("slow") !== carried, "and the new body took its place", 60_000);
});

test("W1-T18973 criterion 6: a board that other code saved is rebuilt once, ten minutes after the start, and its thread ends", async (t) => {
  const s = await started(t, "start-rebuilds", ["now"]);
  s.lanes.state([], { now: "serve", workstreams: "serve" });
  s.pass(READ_MODEL_HEAVY_IDLE_MS - 1);
  await sleep(50);
  s.pass(0);
  assert.equal(s.heavyThreads(), 0, "not while the old generation may still run");
  const wokeFor = () => s.said("read_model.view_lane_restarted").map((row) => row.reason);
  for (let i = 0; i < 400 && wokeFor().length === 0; i++) {
    s.pass(i === 0 ? 1 : 0);
    await sleep(10);
  }
  assert.deepEqual(wokeFor(), ["board saved by other code"]);
  await until(() => s.built().length === 1, "the board was built");
  s.pass(0);
  await until(() => s.heavyThreads() === 0, "its thread ended, so its memory is gone");
  assert.deepEqual(s.built(), ["now"], "no other view was built");
  await until(() => s.said("read_model.view_lane_idle_ended").length === 1, "the end was logged");
  assert.equal(s.said("read_model.view_lane_idle_ended")[0]!.reason, "rebuilt");
  s.pass(READ_MODEL_HEAVY_IDLE_MS);
  await sleep(50);
  s.pass(0);
  assert.equal(s.heavyThreads(), 0, "it is rebuilt once, not every ten minutes");
});

test("W1-T18973 criterion 7: a saved board counts as old only when other code saved it", (t) => {
  const root = readModelFixtureDir(t, "start-old-save").dir;
  const stateDir = join(root, "state"), ledgerDir = join(root, "ledger");
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  mkdirSync(ledgerDir);
  appendFileSync(join(ledgerDir, "ledger.ndjson"), `${JSON.stringify({ ts: new Date().toISOString(), step: "run.start", task_id: "W1-T1", run_id: "r1" })}\n`);
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { now: "serve" } }));
  const instances = [{ name: "core", ledgerDir }], logs: string[] = [];
  const log = (step: string) => void logs.push(step);
  const real = readModelLaneViews({ instances, stateDir }, systemClock, log, createDemandBook({ clock: systemClock })).find((view) => view.name === "now");
  assert.ok(real && "create" in real && real.savedIsOld, "control: the view that serve runs can say it");
  const github = { prByRef: () => null, findMergedByTrailer: () => null, findMergedByHeadBranch: () => [], listMergedHeadBranches: () => [], listOpenHeadBranches: () => [], headRefName: () => undefined, prBody: () => undefined };
  const views = [{ ...real, create: () => createNowView({
    instances, clock: systemClock, log, readPlan: () => ({ tasks: [], byId: new Map() }), planBehind: () => ({ commits: 0 }), listGrilling: () => [],
    github: () => ({ github, generation: "g", source: { asOf: null, state: "fresh" } }), hostProbe: { rateLimit: () => 5_000, diskFree: () => 1_000_000, readLive: () => [] },
  }) }];
  const posted: ReadModelWorkerMessage[] = [];
  const ticker = (own: Partial<Parameters<typeof createReadModelTicker>[0]>) => {
    const made = createReadModelTicker({ stateDir, instances, clock: systemClock, holder: "old-save", views, oracle: "off", post: (msg) => void posted.push(msg), ...own });
    onReadModelClose(t, () => void made.release());
    return made;
  };
  const projector = ticker({ views: [] });
  projector.start();
  projector.tick();
  const state = posted.findLast((msg) => msg.type === "state");
  assert.ok(state?.type === "state");
  const fast = ticker({ viewsOnly: true, lane: "fast" }), heavy = ticker({ viewsOnly: true, lane: "heavy" });
  for (const each of [fast, heavy]) {
    each.observe(state.instances);
    each.lane({ view: "now", instance: "core", heavy: true, dueAt: 0 });
    each.tick();
  }
  assert.deepEqual(fast.oldSaves(), [], "nothing is saved yet, so nothing is old");
  for (let i = 0; i < 50 && !logs.includes("read_model.board_saved"); i++) {
    heavy.tick();
    heavy.saveViews();
  }
  assert.ok(logs.includes("read_model.board_saved"), "control: the heavy lane saved core's board");
  assert.deepEqual(fast.oldSaves(), [], "the running code saved it");
  const path = currentReadModelPath(stateDir, "core", LEDGER_PROJECTOR_SCHEMA_VERSION);
  const db = new DatabaseSync(path);
  assert.equal(db.prepare("UPDATE board_resume SET code = 'other'").run().changes, 1);
  db.close();
  assert.deepEqual(fast.oldSaves(), [{ view: "now", instance: "core" }]);
});
