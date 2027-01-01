import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse, type Server } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { persistedInboxPath } from "#src/lib/fleet-lane.js";
import { fleetRuntimeHealthPath } from "#src/lib/fleet-runtime-health.js";
import { refreshInboxClassification } from "#src/lib/inbox-view.js";
import { buildServeServer, type ServeDeps } from "#src/lib/serve.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const readToken = "portal-summary-read";
const headers = { authorization: `Bearer ${readToken}` };

async function summary(t: TestContext, server: Server, requestHeaders: IncomingMessage["headers"] = headers, method = "GET") {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = "/portal/v1/summary";
  req.headers = requestHeaders;
  const res = new ServerResponse(req);
  const writeHead = t.mock.method(res, "writeHead");
  const body = await new Promise<string>(resolve => {
    t.mock.method(res, "end", (chunk: unknown) => {
      res.emit("finish");
      resolve(String(chunk ?? ""));
      return res;
    });
    server.emit("request", req, res);
  });
  const responseHeaders = writeHead.mock.calls[0]?.arguments[1];
  const cacheControl = typeof responseHeaders === "object" && !Array.isArray(responseHeaders)
    ? responseHeaders["cache-control"] : undefined;
  return { status: res.statusCode, cacheControl, body };
}

async function fixture(t: TestContext, host: "healthy" | "drift" = "healthy") {
  const root = makeTempDir("portal-summary");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const ledgerPath = writeLedger([], { dir: stateDir }).path;
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const github = fakeGitHub();
  const panelGraph = {
    root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github,
    inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true,
    ratify: { approve: () => undefined, reframe: () => undefined },
  } satisfies ServeDeps["panelGraph"];
  const inboxAt = Date.now() - 1000;
  const fleetAsOf = fixedClock(inboxAt - 1000).iso();
  const fleetPath = fleetRuntimeHealthPath(root);
  writeFileSync(fleetPath, JSON.stringify({
    version: 1, host: "fixture-host", container: "fixture-daemon", observed_at: fleetAsOf,
    status: host, checked: 2, drift: host === "healthy" ? [] : [{ destination: "/service/state", reason: "missing" }],
  }));
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({
    proposals: [{ id: "ruling:portal-fixture", summary: "A decision for the operator", evidenceAnchors: [] }],
  }));
  const inbox = await refreshInboxClassification({ ...panelGraph, inboxRoot: root }, {}, fixedClock(inboxAt));
  const server = buildServeServer({
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github },
    panelGraph, ledgerPath, issues: { close: () => undefined },
    fleetControlRoot: root, questionsRoot: root,
    tokens: { read: readToken, write: "portal-summary-write" },
  });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return {
    server,
    fleetPath, fleetAsOf, inboxPath: persistedInboxPath(stateDir), inboxAsOf: inbox.generatedAt,
  };
}

test("W1-T4211: the summary route returns the versioned payload", async t => {
  const f = await fixture(t);
  const response = await summary(t, f.server);
  assert.equal(response.status, 200);
  assert.equal(response.cacheControl, "no-store");
  assert.deepEqual(JSON.parse(response.body), {
    version: 1,
    fleet: { state: "verified", asOf: f.fleetAsOf, data: { totalHosts: 1, healthyHosts: 1, degradedHosts: 0 } },
    inbox: { state: "verified", asOf: f.inboxAsOf, data: { decisionCount: 1 } },
  });
  const denied = await summary(t, f.server, {});
  assert.equal(denied.status, 401);
  const post = await summary(t, f.server, headers, "POST");
  assert.equal(post.status, 404);
});

test("W1-T4211: an unreadable source is reported as unavailable in the summary", async t => {
  const f = await fixture(t, "drift");
  rmSync(f.inboxPath);
  mkdirSync(f.inboxPath);
  const response = await summary(t, f.server);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {
    version: 1,
    fleet: { state: "verified", asOf: f.fleetAsOf, data: { totalHosts: 1, healthyHosts: 0, degradedHosts: 1 } },
    inbox: { state: "unavailable" },
  });
  rmSync(f.fleetPath);
  mkdirSync(f.fleetPath);
  const bothUnreadable = await summary(t, f.server);
  assert.equal(bothUnreadable.status, 200);
  assert.deepEqual(JSON.parse(bothUnreadable.body), {
    version: 1, fleet: { state: "unavailable" }, inbox: { state: "unavailable" },
  });
});
