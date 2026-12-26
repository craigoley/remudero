import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CashReservation } from "#src/lib/cash-accounting.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { DEFAULT_CASH_KEY_ENV } from "#src/lib/config-schema.js";
import {
  OPENWEIGHT_ABSENT_TTL_MS, OPENWEIGHT_ALLOWANCE_FILENAME, clearOpenWeightAbsence, openWeightDeploymentReady,
  sendCashRequest, spawnOpenWeightWorker,
} from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T19027: Azure answers 410 Gone for a retired deployment. It serves nothing, so it costs nothing.
const DEPLOYMENT = "gpt-5-nano";
const KEY = "fixture-cash-key";

function fixture(t: TestContext) {
  clearOpenWeightAbsence();
  t.after(() => clearOpenWeightAbsence());
  const { dir } = ownedFixtureDir(t, "cash-retired-deployment");
  const config = { claudeBin: "/unused", root: dir, dailyCapUsd: 25,
    workerProviders: { cashEndpoint: "https://cash.example.test/" } } as Config;
  let nowMs = Date.now(), calls = 0;
  const clock = { now: () => nowMs, iso: () => new Date(nowMs).toISOString() };
  return {
    dir, config, now: () => nowMs, calls: () => calls,
    advance: (ms: number) => { nowMs += ms; },
    rows: () => Object.values(JSON.parse(readFileSync(join(dir, "state", OPENWEIGHT_ALLOWANCE_FILENAME), "utf8"))
      .reservations) as CashReservation[],
    send: async (status: number) => {
      const outcome = await sendCashRequest(config, { deployment: DEPLOYMENT, path: "openai/v1/responses",
        body: JSON.stringify({ model: DEPLOYMENT, input: "one input" }), source: "fixture", outputTokenCeiling: 16,
        env: { [DEFAULT_CASH_KEY_ENV]: KEY }, clock,
        fetchImpl: async () => { calls++; return new Response("{}", { status }); } });
      if (outcome.ok) assert.fail(`a ${status} answer is a failure`);
      return outcome;
    },
  };
}

function assertUnbilled(row: CashReservation, status: number): void {
  assert.ok(row.reservedUsd > 0, "the request was reserved before it was sent");
  assert.equal(row.settledUsd, 0);
  assert.equal(row.heldUsd, 0);
  assert.equal(row.accountingState, "known-unbilled");
  assert.match(row.settledReason ?? "", new RegExp(`HTTP ${status}`));
}

test("a retired deployment that answers 410 Gone settles at zero and reads as absent", async (t) => {
  for (const status of [410, 404]) await t.test(`one cash request answered ${status}`, async (child) => {
    const f = fixture(child);
    const outcome = await f.send(status);
    assert.equal(outcome.reason, "deployment-absent");
    assert.equal(outcome.status, status, "the outcome keeps the status the endpoint answered");
    assert.match(outcome.detail, new RegExp(`HTTP ${status}`));
    assert.ok(outcome.reservedUsd > 0);
    assert.equal(outcome.settledUsd, 0);
    assert.equal(outcome.heldUsd, 0);
    assert.equal(f.rows().length, 1);
    assertUnbilled(f.rows()[0]!, status);
  });
  // Chat, Responses and Foundry Claude: each worker adapter names the deployment its caller marks absent.
  for (const model of ["gpt-oss-120b", "gpt-6.1-sol", "claude-haiku-5-5"]) await t.test(`a ${model} worker answered 410`, async (child) => {
    const f = fixture(child);
    let calls = 0;
    const result = await spawnOpenWeightWorker({ cwd: f.dir, workerHome: f.dir, prompt: "one input", tools: [], maxTurns: 2,
      clock: fixedClock(f.now()), env: { [DEFAULT_CASH_KEY_ENV]: KEY, RMD_FOUNDRY_CLAUDE_API_KEY: KEY,
        RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://fixture.invalid/anthropic" },
      fetchImpl: async () => { calls++; return new Response("{}", { status: 410 }); },
    }, f.config, { model, effort: "low" });
    assert.equal(calls, 1);
    assert.equal(result.isError, true);
    assert.equal(result.openWeightDeploymentAbsent, model);
    assert.match(result.stderr, /HTTP 410/);
    assert.equal(result.budgetSettledUsd, 0);
    assert.equal(result.budgetHeldUsd, 0);
    assert.equal(f.rows().length, 1);
    assertUnbilled(f.rows()[0]!, 410);
  });
});

test("after one 410 Gone the deployment leaves selection until the absence window ends", async (t) => {
  const f = fixture(t);
  assert.equal(openWeightDeploymentReady(DEPLOYMENT, f.now()), true, "control: ready before the 410");
  await f.send(410);
  assert.equal(openWeightDeploymentReady(DEPLOYMENT, f.now()), false);

  f.advance(OPENWEIGHT_ABSENT_TTL_MS - 1);
  const inside = await f.send(410);
  assert.equal(f.calls(), 1, "a second request inside the window sends nothing");
  assert.equal(inside.reason, "deployment-absent");
  assert.equal(inside.reservedUsd, 0);
  assert.equal(f.rows().length, 1);

  f.advance(1);
  assert.equal(openWeightDeploymentReady(DEPLOYMENT, f.now()), true);
  const after = await f.send(410);
  assert.equal(f.calls(), 2, "one request asks again when the window ends");
  assert.equal(after.settledUsd, 0);
  assert.equal(openWeightDeploymentReady(DEPLOYMENT, f.now()), false);
});

test("a 400, a 403 and a 500 still charge the reservation and leave the deployment ready", async (t) => {
  for (const status of [400, 403, 500]) await t.test(`answered ${status}`, async (child) => {
    const f = fixture(child);
    const outcome = await f.send(status);
    assert.equal(outcome.reason, "http");
    assert.equal(outcome.status, status);
    assert.ok(outcome.reservedUsd > 0);
    assert.equal(outcome.settledUsd, outcome.reservedUsd);
    assert.equal(outcome.heldUsd, outcome.reservedUsd);
    const [row] = f.rows();
    assert.equal(row!.settledUsd, null);
    assert.equal(row!.accountingState, "held-unknown");
    assert.equal(row!.heldUsd, row!.reservedUsd);
    assert.equal(openWeightDeploymentReady(DEPLOYMENT, f.now()), true);
    await f.send(status);
    assert.equal(f.calls(), 2, "the next request is still sent");
  });
});
