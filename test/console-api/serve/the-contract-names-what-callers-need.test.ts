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

import { buildServeRoutes, buildServeServer, type ServeDeps } from "#src/lib/serve.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { allowGhRefusals } from "#test/setup/tmp-hygiene.js";
import { declaredBody, operation, resolve, SPEC, violations, type Operation, type Schema } from "#test/helpers/openapi-strict.js";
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

function fields(node: Schema): Schema {
  const schema = resolve(node);
  return Object.assign({}, schema.properties, ...((schema.allOf as Schema[] | undefined) ?? []).map(fields));
}

function requiredFields(node: Schema): string[] {
  const schema = resolve(node);
  return [...new Set([
    ...((schema.required as string[] | undefined) ?? []),
    ...((schema.allOf as Schema[] | undefined) ?? []).flatMap(requiredFields),
  ])].sort();
}

test("W1-T19752 criterion 5: the thread calls of an instance take and answer the fields the contract names", (t) => {
  const mounted = buildServeRoutes(serveDeps(t));
  const detail = "/v1/i/{instance}/inbox/thread";
  for (const [path, method] of [[detail, "GET"], [`${detail}/read`, "POST"], [`${detail}/reply`, "POST"]] as const) {
    assert.ok(mounted.some((route) => route.method === method && route.path === path.replace("{instance}", "site")), path);
    const pathParameters = SPEC.paths[path]!.parameters as unknown as Schema[];
    assert.ok(pathParameters.some((p) => p.in === "path" && p.name === "instance" && p.required === true), path);
  }
  assert.ok(operation(detail, "GET").parameters?.some((p) => p.in === "query" && p.name === "id" && p.required === true));
  const read = `${detail}/read`;
  const reply = `${detail}/reply`;
  for (const [path, payloadField] of [[read, "seq"], [reply, "text"]] as const) {
    const body = (operation(path, "POST") as unknown as { requestBody: {
      required: boolean; content: { "application/json": { schema: Schema } };
    } }).requestBody;
    assert.equal(body.required, true);
    assert.deepEqual(requiredFields(body.content["application/json"].schema), ["instance", "intentId", "repository", "threadId", payloadField].sort());
    const answer = declaredBody(path, "POST", 200);
    const answerFields = requiredFields(answer);
    for (const name of ["instance", "repository", "ok", "receipt", "replayed", ...(payloadField === "text" ? ["delivery", "replyId", "threadId", "audit", "waitingOn", "duplicate"] : [])]) {
      assert.ok(answerFields.includes(name), `${path} answers ${name}`);
    }
    assert.deepEqual(requiredFields(fields(answer).receipt as Schema), ["action", "intentId", "key", "status", "threadId"]);
  }
  const detailAnswer = requiredFields(declaredBody(detail, "GET", 200));
  for (const name of ["repository", "instance", "contract", "threadId", "proposalId", "messages", "details"]) {
    assert.ok(detailAnswer.includes(name), `${detail} answers ${name}`);
  }
});

test("feedback, proposal and census contracts name the fields already carried by the daemon", () => {
  const submit = SPEC.components.schemas.SubmitFeedbackRequest!;
  assert.equal((fields(submit).submissionKey as Schema).type, "string");
  assert.deepEqual(requiredFields(fields(submit).expansion as Schema), ["claim", "evidence", "falsifying_check", "recon"]);
  const proposal = declaredBody("/v1/i/{instance}/inbox/proposal", "GET", 200);
  assert.deepEqual((fields(proposal).contract as Schema).enum, ["read-write", "read-only"]);
  const census = declaredBody("/v1/i/{instance}/inbox/attention-census", "GET", 200);
  assert.deepEqual(requiredFields(fields(census).source as Schema), ["ageMs", "builtAt", "classifiedAt", "state", "verifiedAt"]);
});
