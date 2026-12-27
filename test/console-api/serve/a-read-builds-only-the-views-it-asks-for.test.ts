// W1-T19222: any Console read handed the heavy view thread every large view, whatever its page shows. After a start on
// 2026-12-26 that thread held 1,354 MB, workstreams among it, with nobody on the Workstreams page.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import type { Clock } from "#src/lib/clock.js";
import { buildOperatorAgentRoutes } from "#src/lib/operator-agent.js";
import { READ_MODEL_COMPARE_EVERY_MS, READ_MODEL_HEAVY_IDLE_MS, READ_MODEL_UNNAMED_VIEW_READS, threadViews } from "#src/lib/read-model-worker.js";
import { trackWorkerThreads } from "#src/lib/worker-heaps.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

type TestCtx = Parameters<typeof readModelFixtureDir>[0];
type Unit = [view: string, instance?: string];
const UNITS: Unit[] = [["now", "core"], ["now", "site"], ["workstreams"], ["agent", "core"]];
const named = (view: unknown, instance: unknown): string => (instance ? `${String(view)}@${String(instance)}` : String(view));

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!done() && Date.now() < deadline) await sleep(5);
  assert.ok(done(), what);
}

/** The fast lane hands over the units it remembers as slow, answers which saved boards are old, and says `echo` back once it has
 *  read everything sent before it. The heavy lane finishes a build of each unit it is handed. */
const lane = (old: Unit[], units: Unit[]): string => `import { parentPort, workerData } from "node:worker_threads";
const alive = setInterval(() => {}, 1000), lane = workerData.lane;
const say = (extra) => parentPort.postMessage({ type: "log", step: "fixture", extra: { lane, ...extra } });
const unit = ([view, instance]) => ({ view, ...(instance ? { instance } : {}) });
const move = (each, rest) => parentPort.postMessage({ type: "view_lane", ...unit(each), heavy: true, dueAt: 0, costMs: 9000, ...rest });
parentPort.on("message", (msg) => {
  if (msg.type === "stop") { clearInterval(alive); return parentPort.close(); }
  if (msg.type === "old_saves") return parentPort.postMessage({ type: "old_saves", units: ${JSON.stringify(old.map(([view, instance]) => ({ view, instance })))} });
  if (msg.type === "want" && lane === "fast" && msg.view === "remembered") return move(["incidents"], { restoredCost: true });
  if (msg.type === "want" && lane === "fast" && msg.view === "unnamed") return move(["operator-agent-rows"], { restoredCost: true });
  if (msg.type === "want" && lane === "fast" && msg.view === "measured") return move(["actions"], {});
  if (msg.type === "read" && msg.path.startsWith("/echo")) return say({ echo: msg.path });
  if (msg.type === "shadow") return say({ compared: msg.request.view, requests: msg.request.requests });
  if (msg.type !== "lane" || lane !== "heavy") return;
  parentPort.postMessage({ type: "view_unit", view: msg.view, phase: "start" });
  parentPort.postMessage({ type: "body", entry: { view: msg.view, key: msg.instance ? "instance=" + msg.instance : "", version: 1, generation: 0, etag: "e", body: { sources: [] } } });
  parentPort.postMessage({ type: "view_unit", view: msg.view, phase: "end" });
  say({ built: msg.view, instance: msg.instance });
});
if (lane === "fast") {
  for (const each of ${JSON.stringify(units)}) move(each, { restoredCost: true });
  say({ started: true });
}
`;

/** The two lanes just after a start, on a hand-set clock, with every unit handed over and nobody reading yet. */
async function started(t: TestCtx, name: string, old: Unit[] = [], units: Unit[] = UNITS) {
  const dir = readModelFixtureDir(t, name).dir;
  writeFileSync(join(dir, "lane.mjs"), lane(old, units));
  let ms = Date.parse("2026-12-26T12:00:00.000Z"), echoes = 0;
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  let watch = (): void => assert.fail("the lane watch is not scheduled");
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const book = trackWorkerThreads();
  const lanes = threadViews({
    data: { stateDir: dir, instances: [{ name: "core", ledgerDir: dir }, { name: "site", ledgerDir: dir }], tickMs: 50, holder: name },
    workerUrl: pathToFileURL(join(dir, "lane.mjs")), clock,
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
  await until(() => said("fixture").some((row) => row.started), "the fast lane handed its units over");
  const threads = () => book.live().filter(({ kind }) => kind.endsWith(":spawnHeavyViews")).length;
  return {
    lanes, said, threads,
    built: () => said("fixture").flatMap((row) => (row.built ? [named(row.built, row.instance)] : [])),
    pass: (by: number) => { ms += by; watch(); },
    /** Waits until each running lane has worked through all it was sent. */
    settled: async () => {
      const path = `/echo/${echoes++}`, lanesUp = 1 + threads();
      lanes.read(path);
      await until(() => said("fixture").filter((row) => row.echo === path).length === lanesUp, "the lanes answered");
    },
  };
}

test("W1-T19222 criterion 1: a read that wakes the heavy lane hands it only the views that read needs, and the wake row names how many", async (t) => {
  const s = await started(t, "asks-one");
  assert.deepEqual(s.lanes.read("/v1/i/site/views/now"), { woke: "restarted" });
  await s.settled();
  assert.deepEqual(s.built(), ["now@site"], "one project's page needs that project's board alone");
  assert.deepEqual(s.said("read_model.view_lane_restarted"), [{ lane: "heavy", firstPaintMs: 0, units: 4, handed: 1, reason: "first read since the start" }]);

  // The badge is built from every project's board, so its own page needs them all.
  const badge = await started(t, "asks-badge");
  badge.lanes.read("/v1/views/nav-badge");
  await badge.settled();
  assert.deepEqual(badge.built(), ["now@core", "now@site"]);

  // A view with no unit per project is needed whole, whichever project's page shows it.
  const whole = await started(t, "asks-whole");
  whole.lanes.want("workstreams", "instance=site");
  await whole.settled();
  assert.deepEqual(whole.built(), ["workstreams"]);
});

test("W1-T19222 criterion 2: a later read of another large view hands that view to the running lane at once", async (t) => {
  const s = await started(t, "asks-later");
  s.lanes.read("/v1/views/now?instance=core");
  await s.settled();
  assert.deepEqual(s.lanes.read("/v1/views/workstreams"), { woke: "none" }, "the lane runs already");
  s.lanes.read("/v1/views/now?instance=core");
  await s.settled();
  assert.deepEqual(s.built(), ["now@core", "workstreams"], "each is handed over once");

  // The fast lane finds two more units too slow. One it was building is handed on; one it only remembers waits for its reader.
  s.lanes.want("measured", "");
  s.lanes.want("remembered", "");
  await until(() => s.said("read_model.view_lane_moved").length === UNITS.length + 2, "both moves were heard");
  await s.settled();
  assert.deepEqual(s.built().slice(2), ["actions"]);
  s.lanes.read("/v1/views/incidents");
  await s.settled();
  assert.deepEqual(s.built().slice(3), ["incidents"]);

  s.pass(READ_MODEL_HEAVY_IDLE_MS);
  await until(() => s.threads() === 0, "control: with no read the lane ends");
  assert.deepEqual(s.lanes.read("/v1/views/now?instance=core"), { woke: "restarted" });
  await s.settled();
  assert.deepEqual(s.built().slice(4), ["now@core"], "an idle end forgets what the reads before it asked for");
});

test("W1-T19222 criterion 3: a read of a path that needs no large view leaves the heavy lane asleep", async (t) => {
  const s = await started(t, "asks-none");
  for (const path of ["/v1/version", "/v1/views/repositories", "/v1/views/versions?views=repositories"]) {
    assert.deepEqual(s.lanes.read(path), { woke: "none" }, path);
  }
  await s.settled();
  assert.deepEqual([s.threads(), s.built()], [0, []]);
  assert.deepEqual(s.lanes.read("/v1/views/versions"), { woke: "restarted" }, "control: a poll that names no views reads every one");
  await s.settled();
  assert.deepEqual(s.built(), ["now@core", "now@site", "workstreams", "agent@core"]);
});

test("W1-T19222: a view that a route reads without naming it is built for that route's reads alone", async (t) => {
  const units: Unit[] = [...UNITS, ["operator-agent-rows"], ["instances"], ["host"]];
  const s = await started(t, "asks-unnamed", [], units);
  const wakesNothing = ["/v1/operator-agent/ask", "/v1/operator-agent/proposals/x", "/v1/operator-agentless/x", "/v1/registry/x",
    "/v1/i/site/registry", "/v1/i/site/operator-agent/emergency/status"];
  for (const path of wakesNothing) assert.deepEqual(s.lanes.read(path), { woke: "none" }, path);
  s.lanes.read("/v1/views/now?instance=core");
  await s.settled();
  assert.deepEqual(s.built(), ["now@core"], "another page's read hands over none of them");
  assert.equal(s.said("read_model.view_lane_restarted")[0]!.handed, 1);
  for (const [path, view] of [["/v1/operator-agent/emergency/status", "operator-agent-rows"], ["/v1/i/core/registry?fresh=1", "instances"], ["/v1/views/host", "host"]] as const) {
    s.lanes.read(path);
    await s.settled();
    assert.equal(s.built().at(-1), view, path);
  }
  assert.equal(s.built().length, 4);

  const alone = await started(t, "asks-unnamed-first", [], units);
  assert.deepEqual(alone.lanes.read("/v1/operator-agent/proposals"), { woke: "restarted" }, "its own read starts an ended lane");
  await alone.settled();
  assert.deepEqual(alone.built(), ["operator-agent-rows"]);

  // The fast lane hands the view over while the heavy lane runs for its route, or for another page.
  for (const [name, path, want] of [["for-it", "/v1/operator-agent/proposals", ["workstreams", "operator-agent-rows"]], ["for-another", "/v1/views/now?instance=core", ["workstreams", "now@core"]]] as const) {
    const after = await started(t, `asks-unnamed-${name}`);
    after.lanes.read("/v1/views/workstreams");
    after.lanes.read(path);
    after.lanes.want("unnamed", "");
    await until(() => after.said("read_model.view_lane_moved").length === UNITS.length + 1, "the move was heard");
    await after.settled();
    assert.deepEqual(after.built(), want, name);
  }
});

test("W1-T19222: the operator agent reads that wake its view are the reads that answer from it", async (t) => {
  const dir = readModelFixtureDir(t, "asks-operator-agent").dir;
  let asked = 0;
  const panelRows = { read: () => { asked++; return Promise.resolve({ reason: "warming", sources: [] }); }, noteWrite: () => undefined };
  const routes = buildOperatorAgentRoutes({ ledgerPath: join(dir, "ledger.ndjson"), panelRows } as never);
  const answering: string[] = [];
  for (const route of routes.filter(({ scope }) => scope === "read")) {
    asked = 0;
    const response = { setHeader: () => response, writeHead: () => response, end: () => response };
    // A route that does not ask for the rows works on without a real request, and how that ends says nothing here.
    try { await route.handler({ url: route.path, headers: {} } as never, response as never, {} as never); } catch (error) { void error; }
    if (asked > 0) answering.push(route.path);
  }
  assert.deepEqual(answering.sort(), [...READ_MODEL_UNNAMED_VIEW_READS["operator-agent-rows"]!].sort());
});

test("W1-T19222 criterion 4: a view that is still being compared gets its hourly comparison while the lane runs for other views", async (t) => {
  const s = await started(t, "asks-compares");
  s.lanes.state([], { now: "serve", agent: "serve", workstreams: "auto" });
  s.lanes.read("/v1/views/now?instance=core");
  await s.settled();
  // Its samples wait while nothing builds it, and the next one compared brings their requests.
  s.lanes.shadow({ view: "workstreams", key: "", requests: 2, legacy: { data: {}, asOfMs: 0 } } as never);
  for (let min = 0; min < READ_MODEL_COMPARE_EVERY_MS; min += READ_MODEL_HEAVY_IDLE_MS / 2) {
    s.lanes.read("/v1/views/now?instance=core");
    s.pass(READ_MODEL_HEAVY_IDLE_MS / 2);
  }
  await s.settled();
  assert.equal(s.said("read_model.view_lane_idle_ended").length, 0, "control: the reads kept the lane running");
  assert.deepEqual(s.built(), ["now@core", "workstreams"], "the hour handed it over, and only it");
  s.lanes.shadow({ view: "workstreams", key: "", requests: 1, legacy: { data: {}, asOfMs: 0 } } as never);
  await s.settled();
  assert.deepEqual(s.said("fixture").filter((row) => row.compared), [{ lane: "fast", compared: "workstreams", requests: 3 }]);
});

test("W1-T19222 criterion 5: a board that other code saved, and that no read asked for, is rebuilt once at its due time", async (t) => {
  const s = await started(t, "asks-old", [["now", "core"], ["now", "site"]]);
  s.pass(READ_MODEL_HEAVY_IDLE_MS / 2);
  s.lanes.read("/v1/views/now?instance=core");
  await s.settled();
  s.pass(READ_MODEL_HEAVY_IDLE_MS / 2 - 1);
  await s.settled();
  s.pass(0);
  assert.deepEqual(s.built(), ["now@core"], "not while the old generation may still run");
  for (let i = 0; i < 3; i++) {
    s.pass(i === 0 ? 1 : 0);
    await s.settled();
  }
  assert.deepEqual(s.built(), ["now@core", "now@site"], "the board the read had not asked for, and not the one it had");
});
