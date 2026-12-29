import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadPlan, mergePlanBlobs } from "#src/lib/plan.js";
import { buildReadyServeServer, type ServeDeps } from "#src/lib/serve.js";
import { reloadServePlan, serveBoardCatalogs } from "#src/lib/serve-plan-reload.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { withGhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const repository = "fixture-private/startup-ops";
const record = (id: string) => `- id: ${id}\n  title: ${id} title\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n`;

function catalogRoutes(): GhShimRoute[] {
  const text = record("OPS-T1"), bytes = Buffer.from(text);
  const commit = "a".repeat(40), root = "b".repeat(40), plan = "c".repeat(40);
  const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const prefix = `repos/${repository}`;
  const responses: Array<[string, unknown]> = [
    [prefix, { id: 19330, full_name: repository, default_branch: "main" }],
    [`${prefix}/git/ref/heads/main`, { object: { type: "commit", sha: commit } }],
    [`${prefix}/git/commits/${commit}`, { sha: commit, tree: { sha: root } }],
    [`${prefix}/git/trees/${root}`, { sha: root, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] }],
    [`${prefix}/git/trees/${plan}`, { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] }],
    [`${prefix}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: bytes.length, content: bytes.toString("base64") }],
  ];
  return responses.sort(([a], [b]) => b.length - a.length).map(([path, body]) => ({ when: `api ${path}`, stdout: JSON.stringify(body) }));
}

function fixture(t: TestContext, destination: string) {
  const owned = readModelFixtureDir(t, "composed-catalog-startup"), root = owned.dir;
  const state = join(root, "state"), planPath = join(root, "plan", "tasks.yaml");
  mkdirSync(state);
  mkdirSync(join(root, "plan"));
  writeFileSync(planPath, record("PUBLIC-T1"));
  const ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  writeFileSync(join(state, "plan-destination.json"), JSON.stringify({ repository: destination, kinds: [] }));
  const github = fakeGitHub();
  const deps: ServeDeps = {
    board: { plan: loadPlan(planPath), ledgerPath, github },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve() {}, reframe() {} } },
    ledgerPath, fleetControlRoot: root, questionsRoot: root,
    issues: { close() {} }, tokens: { read: "startup-read", write: "startup-write" },
    consoleSha: "aaaaaaaa", resolveCurrentSha: () => "aaaaaaaa",
    gatewayCheckout: async () => ({ state: "clean" }) as never,
    githubAppRefresh: { start: () => ({ armed: false }) },
  };
  return { deps, root, owned };
}

async function start(t: TestContext, destination = repository) {
  const f = fixture(t, destination);
  const server = await buildReadyServeServer(f.deps);
  f.owned.onClose(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const get = async (path: string) => {
    const req = new IncomingMessage(new Socket());
    req.method = "GET";
    req.url = path;
    req.headers = { authorization: "Bearer startup-read" };
    const res = new ServerResponse(req);
    const body = await new Promise<string>(resolve => {
      t.mock.method(res, "end", (chunk: unknown) => {
        res.emit("finish");
        resolve(String(chunk ?? ""));
        return res;
      });
      server.emit("request", req, res);
    });
    assert.equal(res.statusCode, 200, body);
    return JSON.parse(body);
  };
  return { ...f, get };
}

test("W1-T19330 criterion 1: the first read after startup observes the composed catalog", async t => {
  await withGhShim(catalogRoutes(), async shim => {
    const f = await start(t);
    const panel = await f.get("/v1/plan/view");
    assert.match(JSON.stringify(panel.frontier), /OPS-T1/);
    assert.match(JSON.stringify(panel.frontier), /PUBLIC-T1/);
    const catalog = serveBoardCatalogs(f.deps.board);
    assert.equal(catalog?.outcome, "ok");
    assert.equal(catalog.taskCount, 1);
    assert.ok(shim.calls().some(call => call.includes(`/git/commits/${"a".repeat(40)}`)), "startup reads the selected catalog through the default transport");
  });
});

test("an unreadable startup catalog keeps the public plan serving", async t => {
  const destination = `${repository}-unreadable`;
  await withGhShim([{ when: `api repos/${destination}`, stderr: "catalog unavailable", exit: 1 }], async () => {
    const f = await start(t, destination);
    const catalog = serveBoardCatalogs(f.deps.board);
    assert.equal(catalog?.outcome, "unreadable");
    assert.equal(catalog.plan, f.deps.board.plan);
    const panel = JSON.stringify((await f.get("/v1/plan/view")).frontier);
    assert.match(panel, /PUBLIC-T1/);
    assert.doesNotMatch(panel, /OPS-T1/);
  });
});

test("W1-T19330 criterion 2: a later reload replaces the active plan", async t => {
  await withGhShim(catalogRoutes(), async () => {
    const f = await start(t), board = f.deps.board;
    assert.equal(serveBoardCatalogs(board)?.plan?.byId.has("OPS-T1"), true, "boot adopted the catalog on the active holder");
    const before = board.plan;
    const replacement = mergePlanBlobs([{ label: "next:plan/tasks.yaml", text: record("PUBLIC-T2") }]);
    const reads: string[] = [];
    assert.equal(await reloadServePlan(board, f.root, "next", { read: async (_root, ref) => {
      reads.push(ref);
      return { plan: replacement, quarantined: [] };
    } }), true);
    assert.deepEqual(reads, ["next"]);
    assert.notEqual(board.plan, before);
    assert.equal(board.plan, replacement);
    const panel = JSON.stringify((await f.get("/v1/plan/view")).frontier);
    assert.match(panel, /PUBLIC-T2/);
    assert.match(panel, /OPS-T1/);
    assert.doesNotMatch(panel, /PUBLIC-T1/);
    assert.equal(serveBoardCatalogs(board)?.publicPlan, replacement);
  });
});
