import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
// @ts-expect-error The compatibility checker is an executable .mjs script without declarations.
import { contractLosses } from "#scripts/contract-compat-check.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { SPEC } from "#test/helpers/openapi-strict.js";

function publishedCall() {
  const path = {
    parameters: [{ in: "query", name: "page", schema: { type: "integer" } }],
    get: { responses: { "200": { description: "Readable" } } },
    post: {
      parameters: [{ in: "query", name: "mode", schema: { type: "string", enum: ["safe", "fast"] } }],
      requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Request" } } } },
      responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Answer" } } } } },
    },
  };
  const schemas = {
    Request: {
      type: "object",
      properties: {
        label: { type: "string" },
        options: { type: "array", items: { type: "object", properties: { enabled: { type: "boolean" } } } },
      },
    },
    Answer: {
      type: "object",
      required: ["result"],
      properties: { result: { type: "string", enum: ["saved"] }, details: { type: "string" } },
    },
  };
  const spec = { paths: { "/v1/example": path }, components: { schemas }, "x-instance-calls": ["POST /v1/example"] };
  return { spec, path, schemas };
}

test("W1-T19752 criterion 1: each way a contract can take something from a caller is named", () => {
  const before = publishedCall();
  const after = publishedCall();
  const changes = {
    ...after.spec,
    paths: { "/v1/example": { post: {
      ...after.path.post,
      parameters: [{ ...after.path.post.parameters[0]!, required: true, schema: { type: "string", enum: ["safe"] } }],
      requestBody: { ...after.path.post.requestBody, required: true },
      security: [{ bearerWrite: [] }],
    } } },
    "x-instance-calls": [],
    components: { schemas: {
      Request: {
        ...after.schemas.Request,
        properties: { options: { type: "array", items: { ...after.schemas.Request.properties.options.items, required: ["enabled"] } } },
      },
      Answer: { type: "object", properties: { result: { type: "string", enum: ["queued"] } } },
    } },
  };
  const losses = contractLosses(before.spec, changes);
  assert.deepEqual(new Set(losses), new Set([
    "POST /v1/i/{instance}/example: removed instance call",
    "GET /v1/example: removed operation",
    "POST /v1/example: parameter query page: removed",
    'POST /v1/example: parameter query mode: lost accepted value "fast"',
    "POST /v1/example: parameter query mode: newly required",
    "POST /v1/example: request body: newly required",
    "POST /v1/example: request body application/json.options[].enabled: newly required",
    "POST /v1/example: request body application/json.label: removed request field",
    "POST /v1/example: security: no longer accepts an unauthenticated call",
    'POST /v1/example: answer 200 application/json.result: lost answer value "saved"',
    "POST /v1/example: answer 200 application/json.result: answer field no longer required",
    "POST /v1/example: answer 200 application/json.details: removed answer field",
  ]));
  assert.deepEqual(contractLosses(before.spec, { ...changes, paths: {} }), [
    "POST /v1/i/{instance}/example: removed instance call",
    "GET /v1/example: removed operation",
    "POST /v1/example: removed operation",
  ]);
});

test("W1-T19752 criterion 2: a contract that only adds passes", () => {
  const before = publishedCall();
  const after = publishedCall();
  after.path.post.parameters[0]!.schema.enum.push("later");
  after.path.post.parameters.push({ name: "format", in: "query", schema: { type: "string", enum: ["json"] } });
  after.schemas.Answer.properties.result.enum.push("queued");
  const additions = {
    ...after.spec,
    paths: { ...after.spec.paths, "/v1/new": { get: after.path.get } },
    components: { schemas: {
      Request: { ...after.schemas.Request, properties: { ...after.schemas.Request.properties, note: { type: "string" } } },
      Answer: { ...after.schemas.Answer, properties: { ...after.schemas.Answer.properties, extra: { type: "string" } } },
    } },
  };
  assert.deepEqual(contractLosses(before.spec, additions), []);
  assert.deepEqual(contractLosses(before.spec, {
    ...additions,
    components: { schemas: { ...additions.components.schemas, Answer: { oneOf: [
      additions.components.schemas.Answer, { type: "object", properties: { queued: { type: "boolean" } } },
    ] } } },
  }), []);
});

test("W1-T19752 criterion 3: the change that made template_id required is refused until it is named as retired", () => {
  const path = "/v1/incidents/events";
  const call = `POST ${path}`;
  const after = { paths: { [path]: SPEC.paths[path] }, components: SPEC.components };
  const before = structuredClone(after);
  // Reverse the request change in #20179, retaining today's unrelated contract.
  const request = before.components.schemas.IncidentEventRequest!;
  assert.ok((request.required as string[]).includes("template_id"));
  request.required = (request.required as string[]).filter((name) => name !== "template_id");
  delete (request.properties as Record<string, unknown>).template_id;
  const loss = "request body application/json.template_id: newly required";
  assert.deepEqual(contractLosses(before, after), [`${call}: ${loss}`]);
  assert.throws(() => contractLosses(before, { ...after, "x-retired": { [call]: { [loss]: " " } } }), /must name each retired loss with a reason/);
  assert.deepEqual(contractLosses(before, { ...after, "x-retired": { [call]: { [loss]: "Catalog identity is required for incident grouping." } } }), []);
});

test("W1-T19752 criterion 4: the check reads the contract at the merge base and refuses one it cannot read", (t) => {
  const repo = gitRepo({ scope: t });
  const path = "openapi/daemon.yaml";
  const write = (paths: object) => writeFileSync(join(repo.dir, path), JSON.stringify({ openapi: "3.1.0", paths }));
  const commit = (message: string) => {
    repo.git("add", path);
    repo.git("commit", "--quiet", "-m", message);
    return repo.git("rev-parse", "HEAD");
  };
  const eventPath = join(repo.dir, "event.json");
  const run = (event?: string, gateBase?: string) => spawnSync(process.execPath, [
    join(REPO_ROOT, "scripts/contract-compat-check.mjs"),
  ], {
    cwd: repo.dir,
    encoding: "utf8",
    env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventPath, GATE_BASE: gateBase },
  });
  const noContract = repo.git("rev-parse", "HEAD");
  mkdirSync(join(repo.dir, "openapi"));
  const published = { "/v1/published": { get: { responses: { "200": { description: "OK" } } } } };
  write(published);
  const fork = commit("publish a call");
  repo.git("branch", "feature");
  write({ ...published, "/v1/base-only": published["/v1/published"] });
  const base = commit("main adds a call after the fork");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.git("switch", "--quiet", "feature");
  write({ ...published, "/v1/feature-only": published["/v1/published"] });
  const head = commit("feature adds a different call");
  const local = run();
  assert.equal(local.status, 0, local.stderr);
  assert.match(local.stdout, new RegExp(`OK against ${fork}`));

  // GitHub checks out a synthetic merge whose first parent is main. Keep a
  // candidate with only the branch's additions so a base-tip comparison fails.
  repo.git("switch", "--quiet", "main");
  repo.git("merge", "--quiet", "-s", "ours", "--no-ff", "feature", "-m", "synthetic merge");
  write({ ...published, "/v1/feature-only": published["/v1/published"] });
  writeFileSync(eventPath, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }));
  const pr = run("pull_request");
  assert.equal(pr.status, 0, pr.stderr);
  assert.match(pr.stdout, new RegExp(`OK against ${fork}`));
  const group = run("merge_group", base);
  assert.equal(group.status, 1);
  assert.match(group.stderr, /GET \/v1\/base-only: removed operation/);

  write({});
  const removed = run("pull_request");
  assert.equal(removed.status, 1);
  assert.match(removed.stderr, /GET \/v1\/published: removed operation/);

  repo.git("update-ref", "refs/remotes/origin/main", noContract);
  const unreadable = run();
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stderr, new RegExp(`cannot verify ${noContract}:openapi/daemon.yaml`));
  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  const noBase = run();
  assert.equal(noBase.status, 1);
  assert.match(noBase.stderr, /cannot verify the merge base/);
});
