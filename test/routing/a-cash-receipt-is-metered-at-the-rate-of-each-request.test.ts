import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reconcileCashInvoice } from "#src/lib/cash-invoice-reconcile.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { openWeightUsageUsd, spawnOpenWeightWorker, type OpenWeightPrice } from "#src/lib/worker-provider.js";
import { workerLedgerFields, type WorkerResult } from "#src/lib/worker.js";

const DAY = "2026-12-05";
const NOW = Date.parse(`${DAY}T10:00:00Z`);
const SHORT = { prompt_tokens: 200_000, completion_tokens: 1_000, prompt_tokens_details: { cached_tokens: 150_000 } };
const LONG = { prompt_tokens: 300_000, completion_tokens: 2_000, prompt_tokens_details: { cached_tokens: 250_000 } };

/** Runs the real cash adapter on `model`, one tool call per usage block but the last. */
async function runOf(model: string, usages: readonly object[], failLast = false) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}long-split-`));
  let sent = 0;
  try {
    return await spawnOpenWeightWorker({
      cwd: root, workerHome: join(root, "home"), prompt: "Look around", tools: ["Glob"], maxTurns: 5,
      env: { RMD_OPENWEIGHT_API_KEY: "test-only-key" }, clock: fixedClock(NOW),
      fetchImpl: async () => {
        const usage = usages[sent++]!;
        const last = sent === usages.length;
        const message = last
          ? { content: failLast ? "cut" : "Nothing here." }
          : { content: null, tool_calls: [{ id: `call-${sent}`, type: "function", function: { name: "glob_files", arguments: '{"pattern":"*.md"}' } }] };
        return new Response(JSON.stringify({ id: `chat-${sent}`, model, usage,
          choices: [{ message, finish_reason: last ? (failLast ? "length" : "stop") : "tool_calls" }] }), { status: 200 });
      },
    }, { root, claudeBin: "/unused", dailyCapUsd: { normal: 50, squeezed: 50 },
      workerProviders: { enabled: ["cash"], cashEndpoint: "https://openai.example.test/" } } as Config, { model, effort: "low" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const PRICES: Record<string, OpenWeightPrice> = { "gpt-6-luna": { unbilledAzureOpenAi429: true, readAt: DAY,
  inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, cacheWriteUsdPerMillion: 2, outputUsdPerMillion: 10,
  longContext: { thresholdInputTokens: 272_000, inputUsdPerMillion: 100, cachedInputUsdPerMillion: 10, cacheWriteUsdPerMillion: 200, outputUsdPerMillion: 1_000 } } };
const EXPORT = `Date,ResourceId,MeterName,CostInUsd\n${DAY},/x/accounts/a,"6-luna ShortCo Inp glbl Tokens",1`;
const meteredOf = (row: Record<string, unknown>) => {
  const control = reconcileCashInvoice({ day: DAY, exportCsv: EXPORT, prices: PRICES,
    receipts: [{ ts: `${DAY}T10:00:00.000Z`, step: "implement.done", provider: "cash", model: "gpt-6-luna", ...row }] });
  const figures = [...control.controls, ...control.verdicts].find((f) => f.deployment === "gpt-6-luna");
  return { band: control.band, usd: figures && Object.fromEntries(figures.meters.map((m) => [m.meter, Number(m.meteredUsd.toFixed(9))])) };
};

test("W1-T20106 criterion 1: a cash run counts apart the tokens of each request above the long-context line, and its ledger row carries them", async () => {
  const mixed = await runOf("gpt-6-luna", [SHORT, LONG, SHORT]);
  assert.equal(mixed.isError, false, mixed.stderr);
  assert.deepEqual(mixed.tokens, { input: 700_000, output: 4_000, cacheRead: 550_000, cacheCreation: 0,
    longContext: { input: 300_000, output: 2_000, cacheRead: 250_000, cacheCreation: 0 } });
  assert.deepEqual(workerLedgerFields(mixed as WorkerResult).tokens, mixed.tokens);

  // Several short requests pass the line together and none alone. The zeros are the observation.
  const short = await runOf("gpt-6-luna", [SHORT, SHORT]);
  assert.equal(short.tokens.input, 400_000);
  assert.deepEqual(short.tokens.longContext, { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });

  // A run that ends in an error keeps the count of the requests it was billed for.
  const failed = await runOf("gpt-6-luna", [SHORT, LONG], true);
  assert.equal(failed.isError, true);
  assert.equal(failed.tokens.longContext?.input, 300_000);

  // A model with no per-request line has nothing to count.
  const flat = await runOf("DeepSeek-V4-Flash", [SHORT, SHORT]);
  assert.equal(Object.hasOwn(flat.tokens, "longContext"), false);
});

test("W1-T20106 criterion 2: the invoice check meters each receipt at the rates of its own requests", async () => {
  const run = await runOf("gpt-6-luna", [SHORT, LONG, SHORT]);
  const { usd } = meteredOf(workerLedgerFields(run as WorkerResult));
  assert.deepEqual(usd, { input: 2 * 0.05 * 1 + 0.05 * 100, "cached input": 2 * 0.15 * 0.1 + 0.25 * 10, output: 2 * 0.001 * 10 + 0.002 * 1_000 });

  const short = await runOf("gpt-6-luna", [SHORT, SHORT]);
  assert.deepEqual(meteredOf(workerLedgerFields(short as WorkerResult)).usd, { input: 0.1, "cached input": 0.03, output: 0.02 });
});

test("W1-T20106 criterion 3: an older receipt of several requests that passes the line only in total sets no noise band", () => {
  const tokens = { input: 700_000, output: 0, cacheRead: 0, cacheCreation: 0 };
  const several = [{ requests: 2 }, { requests: 1 }];
  assert.equal(meteredOf({ tokens, request_efforts: several }).usd, undefined, "its tier is unknown, so it is no control");
  assert.equal(meteredOf({ tokens, num_turns: 3 }).band, null);
  assert.deepEqual(meteredOf({ tokens, request_efforts: [{ requests: 1 }] }).usd, { input: 70 }, "one request has one tier");
  assert.deepEqual(meteredOf({ tokens: { ...tokens, input: 272_000 }, request_efforts: several }).usd, { input: 0.272 }, "no request can pass the line");
});

test("W1-T20106 criterion 4: a paid request is still settled at its own rate", () => {
  assert.equal(openWeightUsageUsd("gpt-6-luna", 272_000, 1_000), 0.0277);
  assert.equal(openWeightUsageUsd("gpt-6-luna", 272_001, 1_000), (272_001 * 0.2 + 1_000 * 0.75) / 1_000_000);
});
