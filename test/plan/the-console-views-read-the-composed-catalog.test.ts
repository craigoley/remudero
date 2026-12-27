import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { serialize } from "node:v8";
import { fixedClock, systemClock } from "#src/lib/clock.js";
import { computeFeedbackProjectionSync } from "#src/lib/console-projection-worker.js";
import { feedbackLegacyView, materializeFeedbackView } from "#src/lib/feedback-view.js";
import { buildFeedbackInboxRoute, buildPlanViewRoute, buildTraceRoute, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { mergePlanBlobs, type Plan } from "#src/lib/plan.js";
import { planDestinationRepository } from "#src/lib/plan-destination.js";
import { createSlowLaneCatalog, runSlowLaneWorker, type SlowLaneMessage } from "#src/lib/read-model-slow-lane.js";
import { readModelLaneViews, type ReadModelInstanceState, type ReadModelViewFactory } from "#src/lib/read-model-worker.js";
import { buildRepoDashboardRoutes, computeRepoTelemetrySync } from "#src/lib/repo-dashboard-route.js";
import { adoptBoardCatalogs, BOARD_CATALOG_WIRE_VERSION, createWorkerBoardCatalogClient, type BoardCatalogClient, type BoardCatalogReply } from "#src/lib/serve-plan-reload.js";
import { buildServeRoutes, type ServeDeps } from "#src/lib/serve.js";
import { computeTaskCard } from "#src/lib/task-card.js";
import { taskViewKey } from "#src/lib/task-view.js";
import { threadPlan } from "#src/lib/thread-plan.js";
import { createDemandBook, TASK_VIEW_NAME } from "#src/lib/view-demand.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const clock = fixedClock(Date.parse("2026-12-20T12:00:00Z"));
const record = (id: string, origin = "") => `- id: ${id}\n  title: ${id} title\n  repo: o/r\n  type: implement\n  depends_on: []\n  status: queued\n${origin ? `  origin: ${origin}\n` : ""}`;
const ops = () => mergePlanBlobs([{ label: "ops.yaml", text: record("OPS-T1", "feedback#fb-ops") }]);
const empty = () => mergePlanBlobs([{ label: "ops.yaml", text: "[]" }]);

function fixture(t: TestContext) {
  t.mock.method(systemClock, "now", clock.now);
  t.mock.method(systemClock, "date", clock.date);
  t.mock.method(systemClock, "iso", clock.iso);
  const root = readModelFixtureDir(t, "composed-console").dir;
  const state = join(root, "state"), planPath = join(root, "plan", "tasks.yaml");
  mkdirSync(state);
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  writeFileSync(planPath, record("PUBLIC-T1"));
  const ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  writeFileSync(join(state, "plan-destination.json"), JSON.stringify({ repository: "private/ops", kinds: [] }));
  writeFileSync(join(root, "plan", "feedback", "fb-ops.yaml"), "id: fb-ops\nts: '2026-12-20T00:00:00Z'\nraw: a request\nattachments: []\norigin: cli\nstatus: captured\nproposal_pr: null\n");
  const plan = threadPlan(planPath);
  const board = { plan, ledgerPath };
  const github = fakeGitHub();
  const deps: PanelGraphDeps = { root, inboxRoot: root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: {} as never };
  const instance = { name: "core", repo: "o/r", ledgerDir: state, planPath };
  const projected: ReadModelInstanceState = { instance: "core", generation: 1, lease: "held", failures: 0, newestTs: clock.iso() };
  const ctx = { now: clock.now(), instances: [{ state: projected }] };
  const demand = createDemandBook({ clock });
  demand.want(TASK_VIEW_NAME, taskViewKey("core", "OPS-T1"));
  demand.want(TASK_VIEW_NAME, taskViewKey("core", "PUBLIC-T1"));
  const views = (catalogs?: BoardCatalogClient) => readModelLaneViews({ instances: [instance] }, clock, () => {}, demand, catalogs);
  const materialize = (name: string, catalogs?: BoardCatalogClient, id = "OPS-T1") => {
    const factory = views(catalogs).find(v => v.name === name) as ReadModelViewFactory;
    return factory.create().materialize(ctx).find(entry => name !== "task" || entry.key === taskViewKey("core", id))!.data;
  };
  const telemetry = () => computeRepoTelemetrySync({ kind: "remudero-repo-telemetry", repos: [{ owner: "o", repo: "r" }], ledgerPath, planPath, nowMs: clock.now(), own: 0, members: true });
  const feedback = () => materializeFeedbackView({ root, planPath, stateRoot: root, ledgerPath }, github, clock);
  const adopt = (privatePlan: Plan) => adoptBoardCatalogs(board, context(plan, state, privatePlan));
  return { root, state, planPath, ledgerPath, plan, board, github, deps, ctx, demand, instance, materialize, telemetry, feedback, adopt };
}

async function body(route: ReturnType<typeof buildTraceRoute>, url: string): Promise<{ status: number; data: any }> {
  let status = 0, json = "";
  await route.handler({ url } as never, { writeHead: (code: number) => { status = code; }, end: (text: string) => { json = text; } } as never, { params: {} });
  return { status, data: JSON.parse(json) };
}

function packet(root: string, plan?: Plan, sequence = 1): BoardCatalogReply {
  const bytes = serialize({ observedAt: clock.iso(), ...(plan ? { plan } : { reason: "snapshot-unreadable" }) });
  const buffer = new SharedArrayBuffer(bytes.length);
  Buffer.from(buffer).set(bytes);
  return { type: "ops_catalog_snapshot", version: 1, root, sequence, buffer,
    selection: createHash("sha256").update(JSON.stringify(planDestinationRepository(root))).digest("hex"),
    sha256: createHash("sha256").update(bytes).digest("hex") };
}

function context(plan: Plan, root: string, privatePlan?: Plan) {
  const client = createWorkerBoardCatalogClient(true, () => {}, clock);
  client.current(plan, root);
  client.accept(packet(root, privatePlan));
  return client.current(plan, root)!;
}

test("W1-T14835 criterion 1: the console task, workstreams and repository views include ops-only tasks", async t => {
  const f = fixture(t);
  f.adopt(ops());
  const task = f.materialize("task") as { found: boolean; task?: { title: string } };
  assert.equal(task.found, true);
  assert.equal(task.task?.title, "OPS-T1 title");
  assert.match(JSON.stringify(f.materialize("workstreams")), /OPS-T1/);
  const telemetry = f.telemetry();
  assert.equal(telemetry.ok, true);
  if (!telemetry.ok) throw new Error(telemetry.reason);
  assert.equal(telemetry.telemetry[0]!.queuedtasks, 2);
  assert.ok(telemetry.telemetry[0]!.shadow?.counts["health.queuedtasks"].includes("OPS-T1"));
  const trace = await body(buildTraceRoute(f.deps, () => f.plan), "/v1/trace?id=OPS-T1");
  assert.equal(trace.status, 200);
  assert.match(trace.data.rendered, /OPS-T1 title/);
  const plan = await body(buildPlanViewRoute(f.deps, () => f.plan), "/v1/plan/view");
  assert.match(JSON.stringify(plan.data.frontier), /OPS-T1/);
  assert.equal(computeTaskCard({ ...f.board, github: f.github, readLedger: () => [] }, "OPS-T1"), undefined);
});

test("W1-T14835 criterion 2: ops-filed feedback resolves its filed task in the inbox and materialized view", async t => {
  const f = fixture(t);
  f.adopt(ops());
  f.github.findMergedByTrailer = id => id === "OPS-T1" ? { number: 7, state: "MERGED", url: "https://github.com/o/r/pull/7" } : null;
  const projection = computeFeedbackProjectionSync({ root: f.root, planPath: f.planPath, ledgerPath: f.ledgerPath });
  assert.ok(projection.ok);
  assert.deepEqual(projection.filedTasks, [["fb-ops", ["OPS-T1"]]]);
  assert.equal(f.feedback()[0]!.data.entries[0]!.discharged, true);
  const inbox = await body(buildFeedbackInboxRoute(f.deps, () => f.plan), "/v1/feedback");
  assert.equal(inbox.data.entries[0].discharged, true);
  const legacy = feedbackLegacyView(f.deps, undefined, clock).compute(new URLSearchParams());
  assert.ok(!("error" in legacy));
  assert.equal(legacy.data.entries[0]!.discharged, true);
});

test("W1-T14835 criterion 3: empty and unreadable ops snapshots preserve every public view", async t => {
  const f = fixture(t);
  const render = async () => ({ task: f.materialize("task"), publicTask: f.materialize("task", undefined, "PUBLIC-T1"), workstreams: f.materialize("workstreams"), telemetry: f.telemetry(), feedback: f.feedback(),
    trace: await body(buildTraceRoute(f.deps, () => f.plan), "/v1/trace?id=PUBLIC-T1"),
    plan: await body(buildPlanViewRoute(f.deps, () => f.plan), "/v1/plan/view"),
    inbox: await body(buildFeedbackInboxRoute(f.deps, () => f.plan), "/v1/feedback") });
  t.mock.method(Date, "now", clock.now);
  const before = await render();
  assert.equal(createHash("sha256").update(JSON.stringify(before)).digest("hex"), "5a14a5de54035007e6c6bb092e9b0ceadf8ad66714494be063c6428e4bd06ec5", "public output must match base commit 5cb0eaed36");
  f.adopt(empty());
  assert.deepEqual(await render(), before);
  f.adopt(ops());
  assert.equal((f.materialize("task") as { found: boolean }).found, true);
  adoptBoardCatalogs(f.board, context(f.plan, f.state));
  assert.deepEqual(await render(), before);
});

test("the production view factories receive catalog replies and rebuild Workstreams on a catalog-only change", t => {
  const f = fixture(t);
  const requests: unknown[] = [];
  const client = createWorkerBoardCatalogClient(true, request => requests.push(request), clock);
  client.current(f.plan, f.state);
  assert.equal(requests.length, 1);
  client.accept(packet(f.state, ops()));
  assert.equal((f.materialize("task", client) as { found: boolean }).found, true);
  assert.match(JSON.stringify(f.materialize("workstreams", client)), /OPS-T1/);
  const demand = createDemandBook({ clock });
  const factory = readModelLaneViews({ instances: [f.instance] }, clock, () => {}, demand, client).find(v => v.name === "workstreams") as ReadModelViewFactory;
  const view = factory.create();
  assert.match(JSON.stringify(view.materialize(f.ctx)), /OPS-T1/);
  client.accept(packet(f.state, empty(), 2));
  view.prepare?.(f.ctx, () => true);
  assert.doesNotMatch(JSON.stringify(view.materialize({ ...f.ctx, now: clock.now() + 10_000 })), /OPS-T1/);
});

test("feedback's slow-lane catalog and the repository telemetry request carry runtime catalog tasks", async t => {
  const f = fixture(t);
  f.github.findMergedByTrailer = id => id === "OPS-T1" ? { number: 7, state: "MERGED", url: "https://github.com/o/r/pull/7" } : null;
  const catalog = createSlowLaneCatalog(true, () => {}, clock);
  catalog.referentPlan(f.plan, f.state);
  catalog.accept(packet(f.state, ops()));
  const feedback = materializeFeedbackView({ root: f.root, planPath: f.planPath, stateRoot: f.root }, f.github, clock, plan => catalog.referentPlan(plan, f.state) ?? plan);
  assert.equal(feedback[0]!.data.entries[0]!.discharged, true);
  const combined = context(f.plan, f.state, ops()).plan!;
  const routes = buildRepoDashboardRoutes({ root: f.root, instanceRepository: { owner: "o", repo: "r" }, ledgerPath: f.ledgerPath,
    planPath: f.planPath, readPlanSnapshot: () => combined, clock });
  const dashboard = await body(routes[0]!, "/v1/repos");
  assert.equal(dashboard.status, 200);
  assert.match(JSON.stringify(dashboard.data), /"queuedtasks":2/);
});


test("the slow lane feedback unit consumes its parent's catalog reply", { timeout: 30_000 }, async t => {
  const f = fixture(t);
  f.github.findMergedByTrailer = id => id === "OPS-T1" ? { number: 7, state: "MERGED", url: "https://github.com/o/r/pull/7" } : null;
  let receive: (message: any) => void = () => {};
  const messages: SlowLaneMessage[] = [];
  let finish: () => void = () => {};
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const lane = runSlowLaneWorker({
    on: (_event, handler) => { receive = handler; },
    postMessage: value => {
      if ((value as { type: string }).type === "ops_catalog_read") {
        queueMicrotask(() => receive(packet(f.state, ops())));
      } else {
        const message = value as SlowLaneMessage;
        messages.push(message);
        if (message.type === "unit" && message.unit === "feedback") finish();
      }
    },
  }, { catalogBridgeVersion: BOARD_CATALOG_WIRE_VERSION,
    inbox: { root: f.root, planPath: f.planPath, ledgerPath: f.ledgerPath, inboxRoot: f.root, repository: "o/r" } },
  { clock, schedule: () => () => {}, inbox: { statusGithub: f.github, inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true } });
  t.after(() => lane.stop());
  receive({ type: "lease", held: true, instances: ["core"] });
  await finished;
  const built = messages.find(message => message.type === "bodies" && message.view === "feedback");
  assert.ok(built?.type === "bodies", JSON.stringify(messages.filter(message => message.type === "log")));
  assert.equal((built.bodies[0]!.data as { entries: Array<{ discharged?: boolean }> }).entries[0]!.discharged, true);
});


test("serve supplies its board catalog to the repository worker and panel readers", async t => {
  const f = fixture(t);
  f.adopt(ops());
  mkdirSync(join(f.root, ".remudero"));
  const registryPath = join(f.root, ".remudero", "daemon-instances.yaml");
  writeFileSync(registryPath, "instances:\n  core:\n    repo: r\n    github_repo: o/r\n    project: r\n");
  const deps: ServeDeps = {
    board: { ...f.board, github: f.github }, panelGraph: f.deps,
    ledgerPath: f.ledgerPath, fleetControlRoot: f.root, questionsRoot: f.root,
    issues: { close: () => {} }, tokens: { read: "r", write: "w" },
    consoleSha: "aaaaaaaa", resolveCurrentSha: () => "aaaaaaaa",
    gatewayCheckout: async () => ({ state: "clean" }) as never,
    githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
    instances: { stateBase: join(f.root, "instances"), registryPath },
    assistantRepository: "o/r",
  };
  const routes = buildServeRoutes(deps);
  const read = (path: string, url = path) => {
    const route = routes.find(candidate => candidate.method === "GET" && candidate.path === path);
    assert.ok(route, path);
    return body(route, url);
  };
  const dashboard = await read("/v1/repos");
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.data.repos[0].health.queuedtasks, 2);
  assert.match(JSON.stringify((await read("/v1/plan/view")).data.frontier), /OPS-T1/);
  assert.match((await read("/v1/trace", "/v1/trace?id=OPS-T1")).data.rendered, /OPS-T1 title/);
  f.github.findMergedByTrailer = id => id === "OPS-T1" ? { number: 7, state: "MERGED", url: "https://github.com/o/r/pull/7" } : null;
  assert.equal((await read("/v1/feedback")).data.entries[0].discharged, true);
});
