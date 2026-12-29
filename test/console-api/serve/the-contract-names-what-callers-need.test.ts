/**
 * The Console, in another repository, checks its calls against openapi/daemon.yaml. Each test here compares one thing the
 * contract tells it with core's real route table: which calls every instance answers, which query names a read looks up,
 * and which analytics versions are served.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { mountInstanceInboxRoutes } from "#src/lib/instance-inbox-contract.js";
import { inboxThreadId } from "#src/lib/inbox-thread.js";
import { sendJson } from "#src/lib/panel-actions.js";
import { createService, type Route } from "#src/lib/service.js";
import { buildServeRoutes, buildServeServer, type ServeDeps } from "#src/lib/serve.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { allowGhRefusals } from "#test/setup/tmp-hygiene.js";
import { declaredBody, resolve, SPEC, violations, type Operation, type Schema } from "#test/helpers/openapi-strict.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

allowGhRefusals("the served table answers with no GitHub: only which query names each handler looks up is read, never its answer");

const INSTANCE_PREFIX = "/v1/i/site";

function serveDeps(t: TestContext): ServeDeps {
  const { dir: root } = ownedFixtureDir(t, "contract-callers");
  const instance = join(root, "instances", "site");
  for (const dir of [join(root, "state"), join(root, "plan"), join(instance, "state"), join(instance, "repos", "remudero-site", "plan")]) mkdirSync(dir, { recursive: true });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const planPath = join(root, "plan", "tasks.yaml");
  const registryPath = join(root, "daemon-instances.yaml");
  for (const path of [ledgerPath, join(instance, "state", "ledger.ndjson")]) writeFileSync(path, "");
  for (const path of [planPath, join(instance, "repos", "remudero-site", "plan", "tasks.yaml")]) writeFileSync(path, "[]\n");
  writeFileSync(registryPath, "instances:\n  site:\n    repo: remudero-site\n    github_repo: craigoley/remudero-site\n");
  const github = fakeGitHub();
  return {
    board: { plan: { version: 1, tasks: [], byId: new Map() }, ledgerPath, github },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath, issues: { close: () => {} }, fleetControlRoot: root, questionsRoot: root, tokens: { read: "read", write: "write" }, log: () => {},
    githubAppRefresh: { start: () => ({ armed: false }) }, daemonHealth: { exec: () => "{}" }, instances: { registryPath, stateBase: join(root, "instances") },
  } as unknown as ServeDeps;
}

async function served(t: TestContext): Promise<(path: string) => Promise<Response>> {
  const server = buildServeServer(serveDeps(t));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (path) => fetch(base + path, { headers: { authorization: "Bearer read" }, signal: AbortSignal.timeout(20_000) });
}

test("x-instance-calls is exactly what core mounts for a registered instance", (t) => {
  const mounted = buildServeRoutes(serveDeps(t)).filter((route) => route.path.startsWith(`${INSTANCE_PREFIX}/`))
    .map((route) => `${route.method} ${route.path.replace("/i/site", "")}`);
  assert.ok(mounted.length > 20, `the registered instance is mounted, saw ${mounted.length} routes`);
  assert.deepEqual([...((SPEC as unknown as Record<string, string[]>)["x-instance-calls"] ?? [])].sort(), mounted.sort());
});

/** Names every caller may not send: the read token, and the fields action-results refuses by name. */
const NEVER_SENT = new Set(["token", "daemonUrl", "credential", "measurement", "observedState", "providerOutput"]);

test("every query name a read looks up is declared", async (t) => {
  const get = await served(t);
  const looked = new Set<string>();
  for (const method of ["get", "has"] as const) {
    const real = URLSearchParams.prototype[method];
    t.mock.method(URLSearchParams.prototype, method, function (this: URLSearchParams, name: string) {
      looked.add(name);
      return (real as (name: string) => unknown).call(this, name);
    });
  }
  const undeclared: string[] = [];
  let answered = 0;
  for (const [path, item] of Object.entries(SPEC.paths)) {
    const operation = item.get as Operation | undefined;
    if (operation === undefined || path.includes("{") || !Object.keys(resolve(operation.responses["200"] ?? {}).content ?? {}).includes("application/json")) continue;
    const parameters = [...((item.parameters as unknown as Schema[]) ?? []), ...(operation.parameters ?? [])].map(resolve).filter((p) => p.in === "query");
    const names = new Set(parameters.map((p) => String(p.name)));
    const sample = new URLSearchParams(parameters.map((p) => {
      const schema = p.schema as Schema;
      return [String(p.name), String((schema.enum as unknown[] | undefined)?.[0] ?? (schema.type === "integer" ? 1 : "2026-12-01T00:00:00.000Z"))];
    }));
    looked.clear();
    for (const query of names.size === 0 ? [""] : ["", `?${sample}`]) await (await get(path + query)).arrayBuffer();
    answered += 1;
    for (const name of looked) if (!names.has(name) && !NEVER_SENT.has(name)) undeclared.push(`${path}?${name}`);
  }
  assert.ok(answered > 60, `the reads were called, saw ${answered}`);
  assert.deepEqual(undeclared, [], "declare each of these names on its route in openapi/daemon.yaml: a caller cannot know it otherwise");
});

test("each analytics version the contract names is served, and any other is refused", async (t) => {
  const get = await served(t);
  const parameter = resolve((SPEC.paths["/v1/analytics"]!.get!.parameters ?? []).find((p) => p.name === "projectionVersion")!);
  const versions = (parameter.schema as Schema).enum as string[];
  for (const used of ["console-v1", "console-signals-v1", "usage-v2", "goals-v1", "routing-daily-v1"]) assert.ok(versions.includes(used), `the Console reads ${used}`);
  assert.equal(parameter.required ?? false, false, "the route answers without a version");
  assert.equal((await get("/v1/analytics")).status, 200);
  for (const name of versions) {
    const answer = await get(`/v1/analytics?projectionVersion=${name}`);
    assert.equal(answer.status, 200, name);
    const body = await answer.json() as Record<string, unknown>;
    assert.deepEqual(violations(body, declaredBody("/v1/analytics", "get", 200)), [], name);
  }
  assert.equal((await get("/v1/analytics?projectionVersion=never-v9")).status, 409);
});

/** The fields at the top of a declared body, through its `allOf` parts. */
function fields(node: Schema): { all: Set<string>; required: string[] } {
  const schema = resolve(node);
  const parts = ((schema.allOf ?? []) as Schema[]).map(fields);
  return {
    all: new Set([...Object.keys(schema.properties ?? {}), ...parts.flatMap((part) => [...part.all])]),
    required: [...((schema.required ?? []) as string[]), ...parts.flatMap((part) => part.required)],
  };
}

test("the thread calls of an instance take and answer the fields the contract names", async (t) => {
  const { dir } = ownedFixtureDir(t, "contract-inbox");
  writeFileSync(join(dir, "inbox-proposals.json"), "[]\n");
  const threadId = inboxThreadId("W1-T1");
  const calls = [["get", "inbox/thread"], ["post", "inbox/thread/reply"], ["post", "inbox/thread/read"]] as const;
  // Each source answers the fields its own core route declares; the instance's envelope around them is the production one.
  const routes: Route[] = calls.map(([method, name]) => ({
    method: method === "get" ? "GET" : "POST", path: `/v1/${name}`, scope: method === "get" ? "read" : "write", ...(method === "post" ? { tier: "low" as const } : {}),
    handler: (_req, res) => sendJson(res, 200, { ...Object.fromEntries(fields(declaredBody(`/v1/${name}`, method, 200)).required.map((key) => [key, true])), threadId }),
  }));
  const server = createService({ tokens: { read: "read", write: "write" }, routes: mountInstanceInboxRoutes({ instance: "site", repository: "craigoley/remudero-site", stateDir: dir, routes }) });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/i/site/`;
  const sample: Record<string, unknown> = { repository: "craigoley/remudero-site", instance: "site", threadId, text: "yes", seq: 0 };
  for (const [method, name] of calls) {
    const path = `/v1/i/{instance}/${name}`;
    const send = (body?: Record<string, unknown>) => fetch(`${base}${name}?id=${encodeURIComponent(threadId)}`, {
      method: method.toUpperCase(), headers: { authorization: `Bearer ${method === "get" ? "read" : "write"}` }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const request = (SPEC.paths[path]![method]! as unknown as { requestBody?: Schema }).requestBody;
    const takes = request ? fields((resolve(request).content as Record<string, { schema: Schema }>)["application/json"]!.schema) : undefined;
    const full = takes && Object.fromEntries(takes.required.map((key) => [key, key === "intentId" ? `intent-${name.replaceAll("/", "-")}` : sample[key]]));
    for (const key of takes?.required ?? []) assert.ok((await send({ ...full, [key]: undefined })).status >= 400, `${name} is refused without ${key}`);
    const answer = await send(full);
    const body = await answer.json() as Record<string, unknown>;
    assert.equal(answer.status, 200, `${name}: ${JSON.stringify(body)}`);
    const declared = fields(declaredBody(path, method, 200));
    assert.deepEqual(Object.keys(body).filter((key) => key !== "threadId" && !declared.all.has(key)), [], `${name} answers only declared fields`);
    assert.deepEqual(declared.required.filter((key) => !(key in body)), [], `${name} answers every required field`);
  }
});
