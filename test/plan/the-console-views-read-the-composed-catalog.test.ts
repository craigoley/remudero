import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { computeFeedbackProjectionSync, startConsoleProjectionWorker, type FeedbackProjectionInput } from "#src/lib/console-projection-worker.js";
import { captureFeedback } from "#src/lib/feedback.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { buildDrainPreviewRoute, buildFeedbackInboxRoute, buildOperatorActivityRoute, buildPlanViewRoute, buildTraceRoute, classifyAllProposalsMemo, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { reloadServePlan, serveBoardCatalogs } from "#src/lib/serve-plan-reload.js";
import type { Route } from "#src/lib/service.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const PUBLIC = "W1-T990001", OPS = "W1-T990002", FEEDBACK = "fb-catalog";
const REPOSITORY = "fixture-private/ops";
const record = (id: string, extra = "") => `- id: ${id}\n  title: ${id} title\n  repo: remudero\n  type: implement\n  depends_on: []\n${extra}`;

function catalogApi(text: string): OpsCatalogApi {
  const sha = (value: string) => createHash("sha1").update(value).digest("hex");
  const commit = sha(text), tree = sha(commit + "tree"), plan = sha(commit + "plan");
  const blob = sha(`blob ${Buffer.byteLength(text)}\0${text}`);
  return async path => {
    const base = `repos/${REPOSITORY}`;
    if (path === base) return { id: 42, full_name: REPOSITORY, default_branch: "main" };
    if (path === `${base}/git/ref/heads/main`) return { object: { type: "commit", sha: commit } };
    if (path === `${base}/git/commits/${commit}`) return { sha: commit, tree: { sha: tree } };
    if (path === `${base}/git/trees/${tree}`) return { sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] };
    if (path === `${base}/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] };
    assert.equal(path, `${base}/git/blobs/${blob}`);
    return { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") };
  };
}

function fixture(t: TestContext, merged = false) {
  const root = mkdtempSync(join(tmpdir(), "rmd-console-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state"), planPath = join(root, "plan", "tasks.yaml");
  mkdirSync(state);
  mkdirSync(join(root, "plan"));
  writeFileSync(planPath, record(PUBLIC));
  writeFileSync(join(state, "ledger.ndjson"), "");
  const board = { plan: mergePlanBlobs([{ label: "public.yaml", text: record(PUBLIC) }]), ledgerPath: join(state, "ledger.ndjson") };
  captureFeedback(root, { raw: "catalog feedback", origin: "cli", id: FEEDBACK });
  const deps: PanelGraphDeps = {
    root, planPath, ledgerPath: board.ledgerPath, inboxRoot: state,
    inboxMainSha: () => "b".repeat(40),
    github: { prView: () => null },
    statusGithub: fakeGitHub({
      findMergedByTrailer: id => merged && id === OPS ? { number: 7, url: "https://github.com/o/r/pull/7", state: "MERGED" } : null,
      findMergedByHeadBranch: () => [], listMergedHeadBranches: () => [], listOpenHeadBranches: () => [],
    }),
    ratify: { approve() {}, reframe() {} },
  };
  const reload = async (api: OpsCatalogApi) => {
    writeFileSync(join(state, "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: [] }));
    assert.equal(await reloadServePlan(board, root, "a".repeat(40), {
      read: async () => ({ plan: board.plan, quarantined: [] }), opsCatalogApi: api, clock: fixedClock(0),
    }), true);
  };
  return { board, deps, reload };
}

async function body(route: Route, url: string) {
  let status = 0, raw = "";
  const response = { writeHead: (value: number) => void (status = value), end: (value: string) => void (raw = value) } as unknown as ServerResponse;
  await route.handler({ url, headers: {} } as IncomingMessage, response, { params: {} });
  return { status, data: JSON.parse(raw) };
}

test("W1-T14835 criterion 2: ops-filed feedback reaches inline, worker and worker-fallback discharge reads", async t => {
  const f = fixture(t, true);
  await f.reload(catalogApi(record(OPS, `  origin: feedback#${FEEDBACK}\n`)));
  assert.equal(serveBoardCatalogs(f.board)?.outcome, "ok");
  const worker = startConsoleProjectionWorker();
  t.after(() => worker.stop());
  for (const mode of ["inline", "worker", "fallback"] as const) {
    let observed: FeedbackProjectionInput | undefined;
    const deps = mode === "inline" ? f.deps : { ...f.deps, projectFeedback: async (input: FeedbackProjectionInput) => {
      observed = input;
      return mode === "worker" ? worker.feedback(input) : { ok: false as const, reason: "fixture worker unavailable" };
    } };
    const result = await body(buildFeedbackInboxRoute(deps, () => f.board.plan), "/v1/feedback");
    assert.equal(result.status, 200, mode);
    assert.equal(result.data.entries.find((entry: { id: string }) => entry.id === FEEDBACK)?.discharged, true, mode);
    if (observed) {
      assert.deepEqual(observed.taskOrigins, [[OPS, `feedback#${FEEDBACK}`]]);
      const projected = computeFeedbackProjectionSync(observed);
      assert.ok(projected.ok);
      assert.deepEqual(projected.filedTasks, [[FEEDBACK, [OPS]]]);
    }
  }
});

test("panel trace and plan views resolve an ops-only task from the installed board catalog", async t => {
  const f = fixture(t);
  await f.reload(catalogApi(record(OPS, `  origin: feedback#${FEEDBACK}\n`)));
  const read = () => f.board.plan;
  const forward = await body(buildTraceRoute(f.deps, read), `/v1/trace?id=${FEEDBACK}`);
  assert.equal(forward.status, 200);
  assert.deepEqual(forward.data.chain.tasks.map((task: { id: string }) => task.id), [OPS]);
  const reverse = await body(buildTraceRoute(f.deps, read), `/v1/trace?id=${OPS}`);
  assert.equal(reverse.status, 200);
  assert.equal(reverse.data.chain.direction, "reverse");
  assert.equal(reverse.data.chain.feedback.id, FEEDBACK);
  const plan = await body(buildPlanViewRoute(f.deps, read), "/v1/plan/view");
  assert.equal(plan.status, 200);
  assert.deepEqual(plan.data.frontier.map((task: { id: string }) => task.id).sort(), [PUBLIC, OPS]);
  assert.deepEqual(f.board.plan.tasks.map(task => task.id), [PUBLIC]);
});

test("panel operator workstreams, drain preview and inbox use the installed board catalog", async t => {
  const f = fixture(t);
  const read = () => f.board.plan;
  const before = classifyAllProposalsMemo(f.deps, read);
  assert.equal(before.plan.byId.has(OPS), false);
  await f.reload(catalogApi(record(OPS)));
  const activity = await body(buildOperatorActivityRoute(f.deps, read), "/v1/operator-activity");
  assert.equal(activity.status, 200);
  assert.ok(activity.data.items.some((item: { kind: string; taskId?: string }) => item.kind === "workstream" && item.taskId === OPS));
  const drain = await body(buildDrainPreviewRoute(f.deps, read), "/v1/drain/preview");
  assert.equal(drain.status, 200);
  assert.ok(drain.data.cards.some((card: { id: string }) => card.id === OPS));
  const after = classifyAllProposalsMemo(f.deps, read);
  assert.equal(after.plan.byId.get(OPS)?.title, `${OPS} title`);
  assert.notEqual(after, before, "installing a catalog invalidates the public-only inbox result");
  await f.reload(async () => { throw Error("fixture catalog unavailable"); });
  assert.equal(classifyAllProposalsMemo(f.deps, read).plan.byId.has(OPS), false);
});

test("W1-T14835 criterion 3: panel output is unchanged for empty or unreadable ops catalogs", async t => {
  const observedAt = Date.now();
  t.mock.method(Date, "now", () => observedAt);
  const f = fixture(t);
  const read = () => f.board.plan;
  const readAll = async () => [
    await body(buildFeedbackInboxRoute(f.deps, read), "/v1/feedback"),
    await body(buildTraceRoute(f.deps, read), `/v1/trace?id=${PUBLIC}`),
    await body(buildTraceRoute(f.deps, read), `/v1/trace?id=${FEEDBACK}`),
    await body(buildPlanViewRoute(f.deps, read), "/v1/plan/view"),
    await body(buildDrainPreviewRoute(f.deps, read), "/v1/drain/preview"),
    await body(buildOperatorActivityRoute(f.deps, read), "/v1/operator-activity"),
    classifyAllProposalsMemo(f.deps, read),
  ];
  const baseline = await readAll();
  assert.ok(baseline.slice(0, -1).every(result => "status" in result && result.status === 200));
  await f.reload(catalogApi("[]\n"));
  assert.equal(serveBoardCatalogs(f.board)?.outcome, "ok");
  assert.deepEqual(await readAll(), baseline);
  await f.reload(async () => { throw Error("fixture catalog unavailable"); });
  assert.equal(serveBoardCatalogs(f.board)?.outcome, "unreadable");
  assert.deepEqual(await readAll(), baseline);
});
