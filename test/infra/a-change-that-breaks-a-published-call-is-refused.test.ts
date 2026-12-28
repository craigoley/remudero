/**
 * Core's own suites prove that openapi/daemon.yaml says what core serves, so a change that takes something from a caller in
 * both is green here and breaks the caller in another repository. scripts/contract-compat-check.mjs compares the contract
 * with the one the change started from; each test here drives it with two contracts or with a real git history.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";

import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Json = Record<string, unknown>;
const { contractLosses, unexplainedLosses, contractBase, runContractCompatCheck } = (await import(
  pathToFileURL(join(REPO_ROOT, "scripts", "contract-compat-check.mjs")).href)) as {
  contractLosses: (base: unknown, head: unknown) => string[];
  unexplainedLosses: (base: unknown, head: unknown) => string[];
  contractBase: (env: Record<string, string>) => string;
  runContractCompatCheck: (options: { base: string; root: string; log: (line: string) => void }) => number;
};

const json = (schema: Json): Json => ({ content: { "application/json": { schema } } });
const object = (properties: Json, required: string[] = [], extra: Json = {}): Json => ({ type: "object", properties, required, ...extra });
const text = { type: "string" };

/** One read with a parameter and a referenced answer, one write with a body, and one call every instance serves. */
function contract(): Record<string, never> {
  return {
    "x-instance-calls": ["GET /v1/things"],
    paths: {
      "/v1/things": {
        parameters: [{ $ref: "#/components/parameters/Repository" }],
        get: {
          parameters: [{ name: "shape", in: "query", schema: { type: "string", enum: ["list", "full"] } }],
          responses: { 200: { $ref: "#/components/responses/Things" }, 404: { description: "absent" } },
        },
        post: {
          requestBody: json(object({ kind: { type: "string", enum: ["a", "b"] }, note: text }, ["kind"], { additionalProperties: false })),
          responses: { 201: { description: "made", ...json(object({ ok: { const: true } }, ["ok"])) } },
        },
      },
    },
    components: {
      parameters: { Repository: { name: "repository", in: "query", schema: text } },
      responses: { Things: { description: "ok", ...json({ $ref: "#/components/schemas/Things" }) } },
      schemas: {
        Things: { allOf: [object({ items: { type: "array", items: { $ref: "#/components/schemas/Thing" } } }, ["items"]), object({ page: text })] },
        Thing: object({ id: text, parent: { $ref: "#/components/schemas/Thing" }, title: text }, ["id"]),
      },
    },
  } as unknown as Record<string, never>;
}

/** The contract with one edit, as the head of a change. */
function edited(edit: (draft: { get: Json; post: Json; path: Json; schemas: Record<string, Json>; root: Json }) => void): unknown {
  const root = contract() as unknown as { paths: Record<string, Json>; components: { schemas: Record<string, Json> } } & Json;
  const path = root.paths["/v1/things"]!;
  edit({ root, path, get: path.get as Json, post: path.post as Json, schemas: root.components.schemas });
  return root;
}
const bodyOf = (post: Json): Json => (((post.requestBody as Json).content as Json)["application/json"] as { schema: Json }).schema;

test("each way a contract can take something from a caller is named", () => {
  const cases: Array<[string, unknown]> = [
    ["GET /v1/things: removed", edited(({ path }) => { delete path.get; })],
    ["GET /v1/things: no longer served for every instance", edited(({ root }) => { root["x-instance-calls"] = []; })],
    ["GET /v1/things: query shape is gone", edited(({ get }) => { get.parameters = []; })],
    ["GET /v1/things: query repository is newly required", edited(({ get }) => {
      get.parameters = [...(get.parameters as Json[]), { name: "repository", in: "query", required: true, schema: text }];
    })],
    ["GET /v1/things: query shape no longer accepts \"full\"", edited(({ get }) => { get.parameters = [{ name: "shape", in: "query", schema: { const: "list" } }]; })],
    ["GET /v1/things: header X-Nonce is newly required", edited(({ get }) => {
      get.parameters = [...(get.parameters as Json[]), { name: "X-Nonce", in: "header", required: true, schema: text }];
    })],
    ["GET /v1/things: answer 200 is gone", edited(({ get }) => { get.responses = { 204: { description: "none" } }; })],
    ["GET /v1/things: answer 200 is no longer JSON", edited(({ get }) => { get.responses = { 200: { content: { "text/html": {} } } }; })],
    ["GET /v1/things: answer 200: items[].title is gone", edited(({ schemas }) => { delete (schemas.Thing!.properties as Json).title; })],
    ["GET /v1/things: answer 200: items[].id is no longer always sent", edited(({ schemas }) => { schemas.Thing!.required = []; })],
    ["GET /v1/things: answer 200: page is gone", edited(({ schemas }) => { (schemas.Things!.allOf as Json[]).pop(); })],
    ["POST /v1/things: a body is newly required", edited(({ post }) => { (post.requestBody as Json).required = true; })],
    ["POST /v1/things: body: note is gone", edited(({ post }) => { delete (bodyOf(post).properties as Json).note; })],
    ["POST /v1/things: body: note is newly required", edited(({ post }) => { bodyOf(post).required = ["kind", "note"]; })],
    ["POST /v1/things: body: kind no longer accepts \"b\"", edited(({ post }) => { (bodyOf(post).properties as Json).kind = { enum: ["a"] }; })],
  ];
  for (const [loss, head] of cases) assert.deepEqual(contractLosses(contract(), head), [loss]);
});

test("a contract that only adds passes", () => {
  const head = edited(({ root, get, post, schemas }) => {
    root["x-instance-calls"] = ["GET /v1/things", "POST /v1/things"];
    (root.paths as Json)["/v1/new"] = { get: { parameters: [{ name: "id", in: "query", required: true }], responses: {} } };
    get.parameters = [{ name: "shape", in: "query", schema: { type: "string", enum: ["list", "full", "tiny"] } }, { name: "limit", in: "query" }];
    schemas.Thing = object({ id: text, parent: { $ref: "#/components/schemas/Thing" }, title: text, more: text }, ["id", "more"]);
    bodyOf(post).properties = { ...(bodyOf(post).properties as Json), extra: text };
  });
  assert.deepEqual(contractLosses(contract(), head), []);
  assert.deepEqual(contractLosses(contract(), contract()), []);
  const free = edited(({ post }) => { delete (bodyOf(post).properties as Json).note; bodyOf(post).additionalProperties = true; });
  assert.deepEqual(contractLosses(contract(), free), [], "a body that takes any field still takes the one it no longer names");
  const choice = edited(({ schemas }) => { schemas.Things = { oneOf: [{ $ref: "#/components/schemas/Thing" }] }; });
  assert.deepEqual(contractLosses(contract(), choice), [], "an answer that became a set of alternatives is left to the reader");
});

test("the change that made template_id required is refused until it is named as retired", () => {
  const report = (required: string[]): Json => ({
    paths: { "/v1/incidents/events": { post: { requestBody: { required: true, ...json(object({ source: text, template_id: text }, required)) }, responses: {} } } },
  });
  const loss = "POST /v1/incidents/events: body: template_id is newly required";
  const [before, after] = [report(["source"]), report(["source", "template_id"])];
  assert.deepEqual(unexplainedLosses(before, after), [loss]);
  assert.deepEqual(unexplainedLosses(before, { ...after, "x-retired": { [loss]: " " } }), [loss], "a retirement needs a reason");
  assert.deepEqual(unexplainedLosses(before, { ...after, "x-retired": { [loss]: "every sender names one now" } }), []);
});

test("the check reads the contract at the merge base and refuses one it cannot read", (t: TestContext) => {
  assert.equal(contractBase({ GATE_BASE: "abc", GITHUB_EVENT_NAME: "merge_group" }), "abc");
  assert.equal(contractBase({ GITHUB_EVENT_NAME: "pull_request" }), "HEAD^1");
  assert.equal(contractBase({}), "origin/main");
  const repo = gitRepo({ scope: t, kind: "contract-compat" });
  const root = repo.dir;
  const commitAll = (message: string): void => { repo.git("add", "-A"); repo.git("commit", "--quiet", "-m", message); };
  mkdirSync(join(root, "openapi"), { recursive: true });
  const write = (value: unknown): void => writeFileSync(join(root, "openapi", "daemon.yaml"), stringify(value));
  const check = (base: string): { code: number; said: string } => {
    const lines: string[] = [];
    return { code: runContractCompatCheck({ base, root, log: (line) => lines.push(line) }), said: lines.join("\n") };
  };
  write(contract());
  commitAll("base");
  repo.git("branch", "fork");
  assert.match(check("fork").said, /is unchanged/);

  write(edited(({ get }) => { get.summary = "words only"; }));
  assert.deepEqual([check("fork").code, /every call of the base contract still works/.test(check("fork").said)], [0, true]);

  write(edited(({ path }) => { delete path.post; }));
  const refused = check("fork");
  assert.equal(refused.code, 1);
  assert.match(refused.said, / {2}- POST \/v1\/things: removed\n[\s\S]*x-retired/);

  // The base moved on after this change left it: what the base added since is not something this change took away.
  write(contract());
  repo.git("checkout", "--quiet", "fork");
  write(edited(({ root: head }) => { (head.paths as Json)["/v1/later"] = { get: { responses: {} } }; }));
  commitAll("the base moves on");
  repo.git("checkout", "--quiet", "main");
  write(edited(({ get }) => { get.summary = "words only"; }));
  assert.equal(check("fork").code, 0);

  const unread = check("no-such-ref");
  assert.equal(unread.code, 1);
  assert.match(unread.said, /REFUSED, the contract on no-such-ref cannot be read/);
});
