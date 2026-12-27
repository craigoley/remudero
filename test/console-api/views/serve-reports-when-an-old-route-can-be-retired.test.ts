import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { buildServeServer } from "#src/lib/serve.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { createRetirementReadTracker, createRouteReadRollup, ROUTE_READS_FILE, ROUTE_READS_STEP } from "#src/lib/route-read-rollup.js";
import { startViewRetirementGate, VIEW_RETIREMENTS, VIEW_RETIREMENT_GATE_STEP, type ViewRetirementReport } from "#src/lib/view-retirement-gate.js";
import { buildReadModelViewRoutes, type ViewBodyEntry } from "#src/lib/views.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const views = [...new Set(VIEW_RETIREMENTS.flatMap((r) => [...r.views]))];

function rig(t: TestContext, opts: { unreadView?: string; modeView?: string; days?: number; oldPath?: string; caller?: "console" | "fleet" } = {}) {
  const fixture = readModelFixtureDir(t, "view-retirement-gate");
  let now = Math.floor(Date.now() / DAY) * DAY - 10 * DAY;
  const clock = clockFromMillisFn(() => now);
  const ledger = writeLedger(views.map((view) => ({ ts: clock.iso(), step: "read_model.switch", target: view, mode: "serve", previous: "shadow" })), { dir: fixture.dir });
  const routeReads = createRouteReadRollup({ stateDir: fixture.dir, clock, write: (row) => appendLedger(ledger.path, { ts: clock.iso(), run_id: "serve", task_id: "SERVE", step: ROUTE_READS_STEP, ...row }) });
  fixture.onClose(routeReads.start());
  for (let hour = 0; hour < (opts.days ?? 8) * 24; hour++) {
    for (const view of views) if (view !== opts.unreadView) routeReads.count(`/v1/views/${view}`, "console");
    now += HOUR;
    routeReads.tick();
  }
  if (opts.oldPath) routeReads.count(opts.oldPath, opts.caller ?? "console");
  if (opts.modeView) ledger.append([{ ts: clock.iso(), step: "view.auto_demoted", view: opts.modeView, reason: "real_diff" }]);
  let mode = "serve";
  const start = (every?: (fn: () => void, ms: number) => () => void) => {
    const gate = startViewRetirementGate({ ledgerPath: ledger.path, routeReadsDir: fixture.dir, routeReads, clock, modeOf: () => mode, every });
    fixture.onClose(gate.stop);
    return gate;
  };
  const reports = (): ViewRetirementReport[] => readLedgerUnionRecordsSync(fixture.dir, { step: VIEW_RETIREMENT_GATE_STEP }).rows as unknown as ViewRetirementReport[];
  return { ...fixture, ledger, routeReads, clock, reports, start, mode: (value: string) => { mode = value; },
    advance: (ms: number) => { now += ms; routeReads.tick(); },
    read: (path: string, caller: "console" | "fleet" = "console") => routeReads.count(path, caller) };
}

test("W1-T18500 criterion 1: all three conditions are required for every replacement and old route", async (t) => {
  const healthy = rig(t, { oldPath: "/v1/repos", caller: "fleet" });
  await healthy.start().ready;
  assert.deepEqual(healthy.reports().map((r) => [r.retirement_task, r.answer, r.missing]), VIEW_RETIREMENTS.map((r) => [r.task, "met", []]));

  for (const view of views) {
    const unread = rig(t, { unreadView: view });
    await unread.start().ready;
    for (const retirement of VIEW_RETIREMENTS.filter((r) => (r.views as readonly string[]).includes(view))) {
      assert.equal(unread.reports().find((r) => r.retirement_task === retirement.task)?.answer, "not_met", `missing Console read of ${view}`);
    }
    const demoted = rig(t, { modeView: view });
    await demoted.start().ready;
    for (const retirement of VIEW_RETIREMENTS.filter((r) => (r.views as readonly string[]).includes(view))) {
      assert.equal(demoted.reports().find((r) => r.retirement_task === retirement.task)?.answer, "not_met", `demotion of ${view}`);
    }
  }
  for (const retirement of VIEW_RETIREMENTS) {
    for (const path of retirement.paths) {
      const actual = path.endsWith("*") ? path.slice(0, -1) + "proposals" : path;
      const used = rig(t, { oldPath: actual });
      await used.start().ready;
      assert.equal(used.reports().find((r) => r.retirement_task === retirement.task)?.answer, "not_met", actual);
    }
  }
  const promoted = rig(t);
  promoted.ledger.append([{ ts: promoted.clock.iso(), step: "view.auto_promoted", view: "repositories", reason: "ready" }]);
  await promoted.start().ready;
  assert.equal(promoted.reports().find((r) => r.retirement_task === "W1-T5063")?.answer, "not_met", "an effective promotion starts a new serving streak");
});

test("W1-T18500 criterion 1: Console batch reads reach the same per-view lastAt evidence", async (t) => {
  const h = rig(t, { unreadView: "repositories" });
  const tracker = createRetirementReadTracker(h.routeReads);
  const body: ViewBodyEntry["body"] = { view: "repositories", version: 1, generatedAt: h.clock.iso(), asOf: h.clock.iso(), stale: false,
    sources: [{ name: "ledger", asOf: h.clock.iso(), state: "fresh" }], data: {} };
  const entry: ViewBodyEntry = { view: "repositories", key: "", generation: 1, version: 1, etag: 'W/"repositories.1.batch"', body };
  const routes = buildReadModelViewRoutes({ legacy: [], readModelViews: ["repositories"], onAnswer: tracker.onAnswer,
    readModel: { switches: () => ({ views: { repositories: "serve" } }), body: () => entry, judge: (sources) => [...sources] } }).map(tracker.wrap).map(h.routeReads.wrap);
  const request = async (method: string, url: string, headers: Record<string, string>) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ reads: [{ view: "repositories" }] }))]), { method, url, headers });
    const result = { status: 0, body: "" };
    const res = { writeHead: (status: number) => { result.status = status; }, end: (body: string) => { result.body = body; }, once: () => {} };
    const route = routes.find((r) => r.path === url && r.method === method)!;
    await route.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse, {} as never);
    return result;
  };
  const fleet = await request("POST", "/v1/views/batch", {});
  assert.equal(fleet.status, 200);
  assert.equal(JSON.parse(fleet.body).answers[0].status, 200);
  const gate = h.start();
  await gate.ready;
  assert.equal(h.reports().find((r) => r.retirement_task === "W1-T5063")?.answer, "not_met");
  const consoleRead = await request("POST", "/v1/views/batch", { "cf-ray": "console-edge" });
  assert.equal(consoleRead.status, 200);
  assert.deepEqual(JSON.parse(consoleRead.body).answers[0].body, body);
  await gate.tick();
  assert.equal(h.reports().at(-1)?.answer, "met");
  assert.deepEqual(h.routeReads.summary().routes.find((r) => r.path === "/v1/views/repositories")?.console, { reads: 1, lastAt: h.clock.iso() });
  const single = await request("GET", "/v1/views/repositories", { "cf-ray": "console-edge" });
  assert.equal(single.status, 200);
  assert.deepEqual(JSON.parse(single.body), body);
  assert.equal(h.routeReads.summary().routes.find((r) => r.path === "/v1/views/repositories")?.console?.reads, 2, "GET is counted once");
});

test("W1-T18500 criterion 2: each missing condition names its view or route and last sighting", async (t) => {
  const h = rig(t, { modeView: "repositories", oldPath: "/v1/i/luna/repos/summary" });
  h.advance(1);
  h.read("/v1/views/repositories", "fleet");
  h.mode("shadow");
  await h.start().ready;
  const r = h.reports().find((row) => row.retirement_task === "W1-T5063")!;
  assert.equal(r.answer, "not_met");
  assert.deepEqual(r.missing.map((m) => [m.condition, m.subject, m.lastSeenAt]), [
    ["served_seven_days", "repositories", new Date(h.clock.now() - 1).toISOString()],
    ["console_read_old_route", "/v1/i/luna/repos/summary", new Date(h.clock.now() - 1).toISOString()],
  ]);
  const stale = rig(t, { unreadView: "repositories" });
  stale.read("/v1/views/repositories");
  stale.advance(8 * DAY);
  await stale.start().ready;
  const missingRead = stale.reports().find((row) => row.retirement_task === "W1-T5063")!.missing.find((m) => m.condition === "console_read_view");
  assert.equal(missingRead?.subject, "repositories");
  assert.equal(missingRead.lastSeenAt, new Date(stale.clock.now() - 8 * DAY).toISOString());
});

test("W1-T18500 criterion 3: unreadable, missing, malformed or short evidence stays unknown", async (t) => {
  for (const failure of ["short", "route-missing", "route-malformed", "route-array", "route-invalid-lastAt", "ledger-missing", "archive-unreadable", "ledger-malformed", "mode-short", "coverage-gap", "cold-window", "cold-unreadable"] as const) {
    const h = rig(t, { days: failure === "short" ? 6 : 8 });
    const file = join(h.dir, ROUTE_READS_FILE);
    if (failure === "cold-window" || failure === "cold-unreadable") {
      mkdirSync(join(h.dir, "ledger-cold"));
      writeFileSync(join(h.dir, "ledger-cold", "index.ndjson"), failure === "cold-unreadable" ? "broken\n" :
        JSON.stringify({ archive: "ledger.2026-01-01.ndjson.gz", last_ts: h.clock.iso() }) + "\n");
    }
    if (failure === "route-missing") renameSync(file, file + ".saved");
    if (failure === "route-malformed") writeFileSync(file, "{broken");
    if (failure === "route-array" || failure === "route-invalid-lastAt") {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (failure === "route-array") saved.routes = [];
      else saved.routes["/v1/repos"] = { console: { reads: 1, lastAt: "damaged timestamp" } };
      writeFileSync(file, JSON.stringify(saved));
    }
    if (failure === "ledger-missing") renameSync(h.ledger.path, h.ledger.path + ".saved");
    if (failure === "archive-unreadable") mkdirSync(join(h.dir, "ledger.2026-01-01T00-00-00-000Z.ndjson.gz"));
    if (failure === "ledger-malformed") writeFileSync(h.ledger.path, readFileSync(h.ledger.path, "utf8") + "broken\n");
    if (failure === "mode-short" || failure === "coverage-gap") {
      const rows = readFileSync(h.ledger.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const kept = rows.filter((row) => failure === "mode-short" ? row.step !== "read_model.switch" : row.window_start !== new Date(h.clock.now() - 3 * DAY).toISOString());
      if (failure === "mode-short") kept.push({ ts: h.clock.iso(), step: "read_model.switch", target: "repositories", mode: "serve" });
      writeFileSync(h.ledger.path, kept.map((row) => JSON.stringify(row)).join("\n") + "\n");
    }
    await h.start().ready;
    const reports = h.reports();
    assert.equal(reports.length, 4, failure);
    assert.ok(reports.every((r) => r.answer === "unknown"), failure);
    assert.ok(reports.every((r) => r.missing.length > 0), failure);
  }
});

test("W1-T18500 criterion 3: a rejected ledger read reports unknown with the failure reason", async (t) => {
  const h = rig(t);
  const healthy = h.start();
  await healthy.ready;
  assert.deepEqual(h.reports().map((r) => r.answer), VIEW_RETIREMENTS.map(() => "met"));
  healthy.stop();
  const gate = startViewRetirementGate({ ledgerPath: h.ledger.path, routeReadsDir: h.dir,
    routeReads: h.routeReads, clock: h.clock, modeOf: () => "serve",
    readLedger: async () => { throw new Error("retirement ledger read rejected"); } });
  h.onClose(gate.stop);
  await gate.ready;
  assert.deepEqual(h.reports().slice(VIEW_RETIREMENTS.length).map((r) => ({
    task: r.retirement_task, answer: r.answer, sources: r.missing.filter((m) => m.condition === "source"),
  })), VIEW_RETIREMENTS.map((r) => ({ task: r.task, answer: "unknown", sources: [{
    condition: "source", subject: "ledger", lastSeenAt: null,
    reason: "ledger read failed: Error: retirement ledger read rejected",
  }] })));
});

test("W1-T18500 criterion 4: report daily and on changed answers, including after restart", async (t) => {
  const h = rig(t);
  let scheduled: (() => void) | undefined, cancelled = 0;
  const every = (fn: () => void, ms: number) => { assert.equal(ms, HOUR); scheduled = fn; return () => { cancelled++; }; };
  const gate = h.start(every);
  await gate.ready;
  assert.equal(h.reports().length, 4);
  await Promise.all([gate.tick(), gate.tick()]);
  h.read("/v1/views/repositories");
  await gate.tick();
  assert.equal(h.reports().length, 4, "a newer positive-control timestamp is the same answer");
  h.read("/v1/repos");
  await gate.tick();
  assert.deepEqual(h.reports().slice(4).map((r) => [r.retirement_task, r.answer]), [["W1-T5061", "not_met"], ["W1-T5063", "not_met"]]);
  await gate.tick();
  assert.equal(h.reports().length, 6);
  gate.stop();
  assert.equal(cancelled, 1, "closing Serve cancels the scheduled report");
  const restarted = h.start(every);
  await restarted.ready;
  assert.equal(h.reports().length, 6, "a same-day restart reads the persisted reports");
  h.advance(DAY);
  scheduled!();
  await restarted.tick();
  assert.equal(h.reports().length, 10, "the next day writes all four answers again");
  restarted.stop();
  h.advance(DAY);
  await restarted.tick();
  assert.equal(h.reports().length, 10, "closing Serve ends the report");
});

test("a listening serve records each retirement through its own log and writes nothing else to the ledger", async (t) => {
  const { dir: root, onClose } = readModelFixtureDir(t, "view-retirement-serve");
  const ledgerPath = join(root, "state", "ledger.ndjson"), planPath = join(root, "plan", "tasks.yaml");
  for (const folder of ["state", "plan"]) mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(ledgerPath, "");
  writeFileSync(planPath, "[]\n");
  const reported: Record<string, unknown>[] = [];
  const server = buildServeServer({
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github: fakeGitHub() },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: fakeGitHub(), ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath, issues: { close: () => {} }, fleetControlRoot: root, questionsRoot: root,
    tokens: { read: "read", write: "write" }, pollMs: 50,
    log: (step, extra) => { if (step === VIEW_RETIREMENT_GATE_STEP) reported.push(extra ?? {}); },
  });
  onClose(() => { server.close(); });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  for (let waited = 0; reported.length < VIEW_RETIREMENTS.length && waited < 10_000; waited += 20) await delay(20);
  assert.deepEqual(reported.map((row) => [row.retirement_task, row.answer]), VIEW_RETIREMENTS.map((r) => [r.task, "unknown"]));
  assert.equal(readFileSync(ledgerPath, "utf8"), "");
});
