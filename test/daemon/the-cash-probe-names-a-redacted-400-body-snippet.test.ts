import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { recordWorkerProvidersAtStart } from "#src/cli/commands/daemon.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { resolveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import { readLedgerLines } from "#src/lib/status.js";
import { FOUNDRY_CLAUDE_API_KEY_ENV, FOUNDRY_CLAUDE_ENDPOINT_ENV, FOUNDRY_CLAUDE_PRICES } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { setProcessEnv } from "#test/helpers/process-env.js";

type Reply = { status: number; body: string };
const DEPLOYMENT = "cash-fixture-arm";
const FOUNDRY_DEPLOYMENT = Object.keys(FOUNDRY_CLAUDE_PRICES)[0];
const KEY = "fixture-cash-credential-value";
const ENDPOINT = "https://fixture.openai.azure.com";
const REJECTED = badRequest({ error: { code: "UnrelatedBadRequest", message: "quota tier does not match" } });
const ABSENT: Reply = { status: 404, body: JSON.stringify({ error: { code: "DeploymentNotFound" } }) };
const CHECK = `cash deployment ${DEPLOYMENT}: Error: deployment check returned HTTP 400`;

function badRequest(body: unknown): Reply {
  return { status: 400, body: JSON.stringify(body) };
}

async function startupRow(
  t: TestContext, replies: Record<string, Reply>, opts: { foundry?: boolean; control?: Reply } = {},
) {
  const { dir: root } = ownedFixtureDir(t, "cash-probe-body");
  const config: Config = { root, claudeBin: "/bin/true", workerProviders: {
    enabled: ["cash"],
    cashDeploymentEndpoints: opts.foundry ? {} : Object.fromEntries(Object.keys(replies)
      .map((name) => [name, { endpoint: ENDPOINT, keyEnv: "RMD_CASH_BODY_KEY" }])),
  } };
  setProcessEnv(t, {
    RMD_CASH_BODY_KEY: KEY,
    [FOUNDRY_CLAUDE_ENDPOINT_ENV]: opts.foundry ? "https://fixture.foundry.example/anthropic" : undefined,
    [FOUNDRY_CLAUDE_API_KEY_ENV]: opts.foundry ? KEY : undefined,
  });
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const foundry = input.pathname === "/anthropic/v1/messages";
    assert.equal(new Headers(init.headers).get(foundry ? "x-api-key" : "api-key"), KEY);
    const name = foundry ? (JSON.parse(String(init.body)) as { model: string }).model
      : decodeURIComponent(input.pathname.split("/")[3]);
    const reply = name.startsWith("rmd-absent-") ? opts.control ?? ABSENT : replies[name] ?? ABSENT;
    return new Response(reply.body, { status: reply.status });
  });
  const path = ledgerPathFor(config);
  mkdirSync(dirname(path));
  const at = new Date().toISOString();
  await recordWorkerProvidersAtStart({
    config, policy: resolveProviderRoutingPolicy(root, config), at,
    log: (step, extra) => appendLedger(path, { ts: at, run_id: "start", task_id: "DAEMON", step, ...extra }),
    raise: () => assert.fail("a first start must not raise a provider-loss page"),
  });
  const row = readLedgerLines(path).find((entry) => entry.step === "daemon.worker_providers");
  assert.ok(row);
  return row;
}

test("W1-T19250 criterion 1: an unreadable 400 names its redacted body snippet in cash_read_error", async (t) => {
  const row = await startupRow(t, { [DEPLOYMENT]: REJECTED });
  assert.equal(row.cash_read_error, `${CHECK} (UnrelatedBadRequest) | body: ${REJECTED.body}`);
});

test("W1-T19250 criterion 2: a key echoed in a 400 body is redacted before it reaches cash_read_error", async (t) => {
  const reply = badRequest({ error: { message: `rejected request signed by ${KEY}`, api_key: "another-fixture-key" } });
  const row = await startupRow(t, { [DEPLOYMENT]: reply });
  assert.equal(row.cash_read_error,
    `${CHECK} (unknown error) | body: {"error":{"message":"rejected request signed by <redacted>","api_key":"<redacted>"}}`);
});

test("W1-T19250 criterion 3: a non-JSON 400 body names its text and no JSON parser message", async (t) => {
  const row = await startupRow(t, {
    [DEPLOYMENT]: { status: 400, body: `gateway rejected the request signed by ${KEY}` },
  });
  assert.equal(row.cash_read_error, `${CHECK} (unknown error) | body: gateway rejected the request signed by <redacted>`);
});

test("W1-T19250 criterion 4: a long 400 body is redacted before it is cut to 300 characters", async (t) => {
  const start = `${"x".repeat(280)} api_key=`;
  const row = await startupRow(t, {
    [DEPLOYMENT]: { status: 400, body: `${start}straddles-the-limit detailed gateway reply` },
  });
  const snippet = `${start}<redacted> `;
  assert.equal(snippet.length, 300);
  assert.equal(row.cash_read_error, `${CHECK} (unknown error) | body: ${snippet}`);
});

test("W1-T19250 criterion 5: an unreadable Foundry Claude 400 names its redacted body snippet", async (t) => {
  const reply = badRequest({ error: { type: "invalid_request_error", message: `region mismatch for ${KEY}` } });
  const row = await startupRow(t, { [FOUNDRY_DEPLOYMENT]: reply }, { foundry: true });
  assert.equal(row.cash_read_error,
    `Foundry Claude deployment ${FOUNDRY_DEPLOYMENT}: Error: Foundry deployment check returned HTTP 400 (invalid_request_error) | body: {"error":{"type":"invalid_request_error","message":"region mismatch for <redacted>"}}`);
  assert.deepEqual(row.cash_unreadable_deployments, [FOUNDRY_DEPLOYMENT]);
});

test("W1-T19250 criterion 6: a validation 400 that names messages still reads its deployment reachable", async (t) => {
  const row = await startupRow(t, {
    [DEPLOYMENT]: REJECTED, "healthy-arm": badRequest({ error: { message: "messages must not be empty" } }),
  });
  assert.deepEqual(row.cash_deployments, ["healthy-arm"]);
  assert.deepEqual(row.cash_unreadable_deployments, [DEPLOYMENT]);
  assert.equal(row.cash_read_error, `${CHECK} (UnrelatedBadRequest) | body: ${REJECTED.body}`);
});

test("W1-T19250 criterion 7: an unrecognised 400 still reads unreadable, never absent", async (t) => {
  const reply = badRequest({});
  const row = await startupRow(t, { [DEPLOYMENT]: reply });
  assert.equal(row.cash_read, "unreadable");
  assert.deepEqual(row.cash_unreadable_deployments, [DEPLOYMENT]);
  assert.deepEqual(row.cash_deployments, []);
  assert.deepEqual(row.cash_confirmed_absent_deployments, []);
  assert.equal(row.cash_read_error, `${CHECK} (unknown error) | body: {}`);
});

test("W1-T19250 criterion 8: an unreadable reason keeps its deployment check prefix", async (t) => {
  await t.test("an unreadable deployment", async (t) => {
    const row = await startupRow(t, { [DEPLOYMENT]: REJECTED });
    assert.match(String(row.cash_read_error),
      /^cash deployment cash-fixture-arm: Error: deployment check returned HTTP 400 \(UnrelatedBadRequest\) \| body: /);
  });
  await t.test("an ambiguous OpenAI account control", async (t) => {
    const row = await startupRow(t, { [DEPLOYMENT]: ABSENT }, { control: REJECTED });
    assert.equal(row.cash_read_error,
      `cash deployment ${DEPLOYMENT}: Error: account cannot distinguish an absent deployment from request validation | body: ${REJECTED.body}`);
  });
  await t.test("an unreadable deployment under a limited OpenAI account control", async (t) => {
    const row = await startupRow(t, { [DEPLOYMENT]: REJECTED }, { control: { status: 429, body: "" } });
    assert.equal(row.cash_read_error,
      `cash deployment ${DEPLOYMENT}: Error: account cannot distinguish an absent deployment from request validation | body: ${REJECTED.body}`);
  });
  await t.test("an ambiguous Foundry account control", async (t) => {
    const row = await startupRow(t, {}, { foundry: true, control: { status: 400, body: "gateway rejected control" } });
    const names = Object.keys(FOUNDRY_CLAUDE_PRICES).sort();
    assert.deepEqual(row.cash_unreadable_deployments, names);
    assert.equal(row.cash_read_error, names.map((name) =>
      `Foundry Claude deployment ${name}: Error: Foundry account cannot distinguish an absent deployment from request validation | body: gateway rejected control`).join("; "));
  });
});

test("W1-T19250 criterion 9: the probe's API key never appears in cash_read_error", async (t) => {
  const reply = badRequest({ error: { code: KEY } });
  const row = await startupRow(t, { [DEPLOYMENT]: reply });
  assert.equal(row.cash_read_error, `${CHECK} (<redacted>) | body: {"error":{"code":"<redacted>"}}`);
});

test("W1-T19250 criterion 10: a DeploymentNotFound 404 still confirms its deployment absent", async (t) => {
  await t.test("absence by itself leaves no unreadable diagnostic", async (t) => {
    const row = await startupRow(t, { [DEPLOYMENT]: ABSENT });
    assert.equal(row.cash_read, "readable");
    assert.deepEqual(row.cash_confirmed_absent_deployments, [DEPLOYMENT]);
    assert.deepEqual(row.cash_unreadable_deployments, []);
    assert.equal(row.cash_read_error, undefined);
  });
  await t.test("absence beside an unreadable 400", async (t) => {
    const row = await startupRow(t, { [DEPLOYMENT]: REJECTED, "absent-arm": ABSENT });
    assert.deepEqual(row.cash_confirmed_absent_deployments, ["absent-arm"]);
    assert.deepEqual(row.cash_unreadable_deployments, [DEPLOYMENT]);
    assert.equal(row.cash_read_error, `${CHECK} (UnrelatedBadRequest) | body: ${REJECTED.body}`);
  });
});
