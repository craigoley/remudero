import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { fixedClock } from "#src/lib/clock.js";
import { rankBakeoff, renderBakeoff, runInboxBakeoff } from "#src/lib/inbox-bakeoff.js";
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

test("a bake-off reports metered cash separately from unresolved holds", async (t) => {
  const { dir, config, readAllowance } = fixture(t);
  writeFileSync(join(dir, "input.txt"), "metered fixture");
  const now = fixedClock(Date.now());
  const candidate = { id: "cash-kimi", label: "Kimi cash", model, billing: "cash", tools: true } as const;
  const args = { cwd: dir, workerHome: dir, tools: ["Read"], maxTurns: 2, env, clock: now };
  const meteredUsd = (1800 * 2.3 + 400 * 11.5) / 1_000_000;
  let calls = 0;
  let logged: Record<string, unknown> | undefined;
  const rows = await runInboxBakeoff({
    proposals: [{ id: "P1", summary: "fixture", evidenceAnchors: [] }],
    planText: "- id: W1-T1\n", candidates: [candidate], clock: now,
    log: (step, extra) => { if (step === "inbox.bakeoff") logged = extra; },
    spawnFor: () => async (_proposal, prompt) => spawnOpenWeightWorker({
      ...args, prompt,
      fetchImpl: async (url) => {
        assert.equal(String(url), endpoint);
        if (++calls === 1) return Response.json({
          model, choices: [readInput], usage: { prompt_tokens: 1800, completion_tokens: 400 },
        });
        return new Response(null, { status: 429, headers: { "x-ratelimit-limit-tokens": "1" } });
      },
    }, config, { model, effort: "default" }),
  });

  assert.equal(calls, 2);
  const allowance = readAllowance();
  const [rated, held] = Object.values(allowance.reservations);
  assert.equal(rated?.settledUsd, meteredUsd);
  assert.ok(held && held.reservedUsd > 0);
  assert.equal(held.settledUsd, null);
  assert.match(held.heldReason ?? "", /HTTP 429 capacity_shortfall/);
  assert.equal(openWeightCommittedUsd(allowance), meteredUsd + held.reservedUsd);

  const [row] = rows;
  assert.ok(row);
  assert.ok(Math.abs(row.cashUsd - meteredUsd) < 1e-12, "the report's cash cost represents usage-rated dollars");
  assert.equal(row.cashHeldUsd, held.reservedUsd);
  assert.equal(row.cleanPerDollar, null);
  assert.deepEqual(rankBakeoff(rows).cash, []);
  assert.ok(Math.abs(Number(logged?.cashUsd) - meteredUsd) < 1e-12);
  assert.equal(logged?.cashHeldUsd, held.reservedUsd);
  assert.ok(renderBakeoff(rows).includes(`| — | Kimi cash |`));
  assert.ok(renderBakeoff(rows).includes(`$${meteredUsd.toFixed(3)} metered + $${held.reservedUsd.toFixed(3)} held`));

  config.dailyCapUsd = openWeightCommittedUsd(allowance);
  const next = await spawnOpenWeightWorker({
    ...args, prompt: "Another arm",
    fetchImpl: async () => { calls++; throw new Error("the held allowance should refuse before transport"); },
  }, config, { model, effort: "default" });
  assert.equal(next.budgetRefused, true);
  assert.equal(calls, 2);
  assert.deepEqual(readAllowance(), allowance);
});
