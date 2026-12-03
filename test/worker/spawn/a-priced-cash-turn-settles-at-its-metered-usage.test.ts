import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { fixedClock } from "#src/lib/clock.js";
import {
  OPENWEIGHT_ALLOWANCE_FILENAME,
  openWeightCommittedUsd,
  spawnOpenWeightWorker,
  type OpenWeightAllowanceState,
} from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const model = "Kimi-K3.1-Pro";
const env = { RMD_OPENWEIGHT_API_KEY: "fixture-key" };
const endpoint = `https://foundry.example.test/openai/deployments/${model}/chat/completions?api-version=2024-10-21`;
const readInput = {
  finish_reason: "tool_calls", message: { content: null, tool_calls: [{
    id: "read-1", function: { name: "read_file", arguments: '{"path":"input.txt"}' },
  }] },
};

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "cash-metered-usage");
  const config = {
    root: dir,
    dailyCapUsd: 1,
    workerProviders: { cashEndpoint: "https://foundry.example.test/" },
  } as Config;
  const allowancePath = join(dir, "state", OPENWEIGHT_ALLOWANCE_FILENAME);
  return { dir, config, readAllowance(): OpenWeightAllowanceState {
    return JSON.parse(readFileSync(allowancePath, "utf8"));
  } };
}

test("a priced cash turn settles the budget at its metered usage", async (t) => {
  const { dir, config, readAllowance } = fixture(t);
  writeFileSync(join(dir, "input.txt"), "metered fixture");
  const firstCost = (90 * 2.3 + 10 * 0.23 + 10 * 11.5) / 1_000_000;
  const secondCost = (60 * 2.3 + 120 * 0.23 + 20 * 11.5) / 1_000_000;
  let calls = 0;
  const result = await spawnOpenWeightWorker({
    cwd: dir, workerHome: dir, prompt: "Read input.txt", maxTurns: 2, tools: ["Read"], env,
    clock: fixedClock(Date.now()),
    fetchImpl: async (url, init) => {
      assert.equal(String(url), endpoint);
      const reservations = Object.values(readAllowance().reservations);
      if (++calls === 1) {
        assert.equal(reservations[0]?.settledUsd, null, "the turn reserves before it sends");
        return Response.json({
          model,
          usage: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 10 },
          choices: [readInput],
        });
      }
      assert.equal(reservations[0]?.settledUsd, firstCost, "the legacy flat receipt settled before the next turn");
      assert.equal(reservations[1]?.settledUsd, null);
      assert.match(String(init?.body), /metered fixture/, "the next turn follows the executed tool");
      return Response.json({
        model,
        usage: { prompt_tokens: 180, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 120 } },
        choices: [{ finish_reason: "stop", message: { content: "complete" } }],
      });
    },
  }, config, { model, effort: "default" });

  assert.equal(calls, 2);
  assert.equal(result.isError, false, result.stderr);
  const allowance = readAllowance();
  const reservations = Object.values(allowance.reservations);
  assert.deepEqual(reservations.map((row) => row.settledUsd), [firstCost, secondCost]);
  assert.deepEqual(reservations.map((row) => row.heldUsd), [0, 0]);
  assert.equal(openWeightCommittedUsd(allowance), firstCost + secondCost);
  assert.equal(result.costUsd, firstCost + secondCost);
  assert.equal(result.budgetSettledUsd, firstCost + secondCost);
  assert.equal(result.budgetHeldUsd, 0);
  assert.equal(result.usageEstimateUsd, firstCost + secondCost);
  assert.deepEqual(result.tokens, { input: 280, output: 30, cacheRead: 130, cacheCreation: 0 });
});

test("a cash turn with no usage still holds its full reservation", async (t) => {
  const { dir, config, readAllowance } = fixture(t);
  const result = await spawnOpenWeightWorker({
    cwd: dir, workerHome: dir, prompt: "Answer", env, clock: fixedClock(Date.now()),
    fetchImpl: async () => Response.json({
      model, choices: [{ finish_reason: "stop", message: { content: "complete" } }],
    }),
  }, config, { model, effort: "default" });

  assert.equal(result.isError, false, result.stderr);
  const allowance = readAllowance();
  const [reservation] = Object.values(allowance.reservations);
  assert.ok(reservation && reservation.reservedUsd > 0);
  assert.equal(reservation.settledUsd, null);
  assert.equal(reservation.accountingState, "held-unknown");
  assert.equal(reservation.heldUsd, reservation.reservedUsd);
  assert.equal(openWeightCommittedUsd(allowance), reservation.reservedUsd);
  assert.equal(result.budgetHeldUsd, reservation.reservedUsd);
  assert.equal(result.usageEstimateUsd, null);
});
