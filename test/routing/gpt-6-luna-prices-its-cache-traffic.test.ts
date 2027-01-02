import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { OPENWEIGHT_PRICES, openWeightReservationUsd, openWeightUsageUsd, spawnOpenWeightWorker } from "#src/lib/worker-provider.js";

const LUNA = "gpt-6-luna";
const near = (actual: number, expected: number): void => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);

/** What the real cash adapter settles one Luna request at. */
async function settledFor(usage: object, prompt = "Say hello"): Promise<number | undefined> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}luna-cache-`));
  try {
    const result = await spawnOpenWeightWorker({
      cwd: root, workerHome: join(root, "home"), prompt, env: { RMD_OPENWEIGHT_API_KEY: "test-only-key" },
      clock: fixedClock(Date.parse("2026-12-30T12:00:00Z")),
      fetchImpl: async () => new Response(JSON.stringify({ id: "chat-1", model: LUNA, usage,
        choices: [{ message: { content: "Hello." }, finish_reason: "stop" }] }), { status: 200 }),
    }, { root, claudeBin: "/unused", dailyCapUsd: { normal: 10, squeezed: 10 },
      workerProviders: { enabled: ["cash"], cashEndpoint: "https://openai.example.test/" } } as Config, { model: LUNA, effort: "low" });
    assert.equal(result.isError, false, result.stderr);
    return result.costUsd;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("W1-T14518 criterion 1: gpt-6-luna's price row and its long-context row each carry a cached-input and a cache-write rate", () => {
  const row = OPENWEIGHT_PRICES[LUNA]!;
  assert.deepEqual([row.cachedInputUsdPerMillion, row.cacheWriteUsdPerMillion], [0.01, 0.125]);
  assert.deepEqual([row.longContext?.cachedInputUsdPerMillion, row.longContext?.cacheWriteUsdPerMillion], [0.02, 0.25]);
  assert.ok(row.readAt >= "2026-11-23");
});

test("W1-T14518 criterion 2: a gpt-6-luna receipt prices its cache reads and writes at the rates of its own tier", async () => {
  near(openWeightUsageUsd(LUNA, 300_000, 0, 200_000, 60_000), (40_000 * 0.2 + 200_000 * 0.02 + 60_000 * 0.25) / 1_000_000);
  near(openWeightUsageUsd(LUNA, 200_000, 0, 150_000, 30_000), (20_000 * 0.1 + 150_000 * 0.01 + 30_000 * 0.125) / 1_000_000);
  // Through the adapter: the receipt Azure sends is settled at the cached rate.
  near((await settledFor({ prompt_tokens: 900, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 800 } }, "x".repeat(2_000)))!,
    (100 * 0.1 + 800 * 0.01 + 10 * 0.5) / 1_000_000);
});

function assertFlatCachePricingAndReservations(): void {
  const flat = "gpt-oss-120b";
  assert.equal(OPENWEIGHT_PRICES[flat]!.cachedInputUsdPerMillion, undefined);
  assert.equal(OPENWEIGHT_PRICES[flat]!.cacheWriteUsdPerMillion, undefined);
  assert.equal(openWeightUsageUsd(flat, 1_000_000, 0, 600_000, 300_000), 0.15);
  assert.equal(openWeightReservationUsd(flat, 100_000), (100_000 * 0.15 + 8_000 * 0.6) / 1_000_000);
  assert.equal(openWeightReservationUsd(LUNA, 100_000), (100_000 * 0.1 + 8_000 * 0.5) / 1_000_000);
  assert.equal(openWeightReservationUsd(LUNA, 272_001), (272_001 * 0.2 + 8_000 * 0.75) / 1_000_000);
}

test("W1-T14518 criterion 3: a model row with no cache rates prices cache traffic at its input rate, and no reservation moves", assertFlatCachePricingAndReservations);

test("W1-T20249 criterion 1: the gpt-6-luna row is dated by the Retail Prices API reading", () => {
  assert.equal(OPENWEIGHT_PRICES[LUNA]!.readAt, "2026-12-31");
});

test("W1-T20249 criterion 2: the LongCo cache rates equal the two captured Retail Prices API rows", () => {
  // Read 2026-12-31 from https://prices.azure.com/api/retail/prices with
  // $filter=contains(meterName,'6-luna') and armRegionName eq 'eastus', currencyCode='USD'.
  const cachedInput = { meterName: "6-luna LongCo Cd Inp Std Gl 1M Tokens", unitOfMeasure: "1M", unitPrice: 0.02 };
  const cacheWrite = { meterName: "6-luna LongCo Cd Wr Std Gl 1M Tokens", unitOfMeasure: "1M", unitPrice: 0.25 };
  const longContext = OPENWEIGHT_PRICES[LUNA]!.longContext!;
  assert.equal(longContext.cachedInputUsdPerMillion, cachedInput.unitPrice, cachedInput.meterName);
  assert.equal(longContext.cacheWriteUsdPerMillion, cacheWrite.unitPrice, cacheWrite.meterName);
});

test("W1-T20249 criterion 3: a gpt-6-luna receipt settles cached and written tokens at its own tier's cache rates", async () => {
  near((await settledFor({ prompt_tokens: 900, completion_tokens: 10,
    prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 200 } }, "x".repeat(2_000)))!,
    (100 * 0.1 + 600 * 0.01 + 200 * 0.125 + 10 * 0.5) / 1_000_000);
  near((await settledFor({ prompt_tokens: 300_000, completion_tokens: 10,
    prompt_tokens_details: { cached_tokens: 200_000, cache_write_tokens: 60_000 } }, "x".repeat(300_000)))!,
    (40_000 * 0.2 + 200_000 * 0.02 + 60_000 * 0.25 + 10 * 0.75) / 1_000_000);
});

test("W1-T20249 criterion 4: a price row with no cache rates prices cache traffic at its input rate", assertFlatCachePricingAndReservations);

test("W1-T20249 criterion 5: the ShortCo cache pair of gpt-6-luna is unchanged", () => {
  const row = OPENWEIGHT_PRICES[LUNA]!;
  assert.deepEqual([row.cachedInputUsdPerMillion, row.cacheWriteUsdPerMillion], [0.01, 0.125]);
});
