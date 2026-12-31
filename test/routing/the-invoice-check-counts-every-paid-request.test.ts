import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cashEndpointIdentity } from "#src/lib/cash-accounting.js";
import { reconcileCashInvoice } from "#src/lib/cash-invoice-reconcile.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { cashDayTotals, OPENWEIGHT_ALLOWANCE_FILENAME, openWeightUsageUsd, readCashDayTotals, reserveOpenWeightBudget, sendCashRequest,
  settleOpenWeightBudget, spawnOpenWeightWorker, type CashRequestTokens, type OpenWeightAllowanceState, type OpenWeightPrice } from "#src/lib/worker-provider.js";

const LUNA = "gpt-6-luna";
const DAY = "2026-12-05";
const NEXT = "2026-12-06";
const NOW = Date.parse(`${DAY}T10:00:00Z`);
const ENDPOINT = "https://openai.example.test/openai/v1/chat/completions";
const SHORT: CashRequestTokens = { input: 200_000, output: 1_000, cacheRead: 150_000, cacheCreation: 0 };
const LONG: CashRequestTokens = { input: 300_000, output: 2_000, cacheRead: 250_000, cacheCreation: 0 };
const NONE: CashRequestTokens = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

function fixture(t: TestContext): { config: Config; path: string; state: () => OpenWeightAllowanceState } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}cash-day-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "state", OPENWEIGHT_ALLOWANCE_FILENAME);
  mkdirSync(join(root, "state"), { recursive: true });
  return { path, state: () => JSON.parse(readFileSync(path, "utf8")) as OpenWeightAllowanceState,
    config: { root, claudeBin: "/unused", dailyCapUsd: { normal: 50, squeezed: 50 },
      workerProviders: { enabled: ["cash"], cashEndpoint: "https://openai.example.test/" } } as Config };
}

/** One request, reserved on `day` and settled for `tokens`; with no tokens it is only reserved. */
function pay(config: Config, requestId: string, tokens?: CashRequestTokens, opts: { day?: string; endpoint?: string; report?: boolean } = {}) {
  const atIso = `${opts.day ?? DAY}T10:00:00.000Z`;
  const identity = { requestId, attemptId: "run", provider: "cash" as const, deployment: LUNA, endpoint: cashEndpointIdentity(opts.endpoint ?? ENDPOINT) };
  reserveOpenWeightBudget(config, { requestId, identity, deployment: LUNA, requestBodyBytes: 400_000, atIso });
  if (tokens) return settleOpenWeightBudget(config, { requestId, identity, atIso, ...(opts.report === false ? {} : { tokens }),
    actualUsd: openWeightUsageUsd(LUNA, tokens.input, tokens.output, tokens.cacheRead) });
}

test("W1-T20107 criterion 1: each settled paid request joins its deployment's total for the day, and the total outlives the next day's reset", async (t) => {
  const { config, path, state } = fixture(t);
  assert.equal(await readCashDayTotals(config, DAY), undefined, "no allowance file yet");
  pay(config, "a", SHORT);
  const settled = pay(config, "b", LONG);
  const again = settleOpenWeightBudget(config, { requestId: "b", identity: settled!.identity!, atIso: `${DAY}T10:00:00.000Z`, actualUsd: 0.01, tokens: LONG });
  assert.deepEqual(again, settled, "a second settlement changes nothing");
  pay(config, "elsewhere", SHORT, { endpoint: "https://api.anthropic.com/v1/messages/batches" });
  const whole = { [LUNA]: { requests: 2, unmetered: 0, held: 0, tokens: { input: 500_000, output: 3_000, cacheRead: 400_000, cacheCreation: 0, longContext: LONG } } };
  assert.deepEqual(await readCashDayTotals(config, DAY), whole, "no later request has reset the day yet");
  assert.equal(await readCashDayTotals(config, "2026-12-04"), undefined, "a day with no request has no total");

  pay(config, "c", SHORT, { day: NEXT });
  assert.deepEqual(Object.keys(state().reservations), ["c"], "the day's reset still empties the reservations");
  assert.deepEqual(await readCashDayTotals(config, DAY), whole);
  pay(config, "d", SHORT, { day: "2026-12-07" });
  assert.deepEqual([await readCashDayTotals(config, DAY), (await readCashDayTotals(config, NEXT))?.[LUNA]?.requests], [whole, 1]);

  // An unreadable day is dropped, and the readable ones stay. A day past the window goes too.
  const kept = state();
  writeFileSync(path, JSON.stringify({ ...kept, cashDaily: { ...kept.cashDaily, "2026-12-04": { [LUNA]: { requests: "many" } }, "2026-11-01": whole } }));
  assert.equal(await readCashDayTotals(config, "2026-12-04"), undefined);
  pay(config, "e", SHORT, { day: "2026-12-07" });
  assert.deepEqual(Object.keys(state().cashDaily!).sort(), [DAY, NEXT]);
  writeFileSync(path, JSON.stringify({ ...kept, cashDaily: [] }));
  assert.equal(await readCashDayTotals(config, DAY), undefined);
  rmSync(path);
  mkdirSync(path);
  await assert.rejects(readCashDayTotals(config, DAY), { code: "EISDIR" }, "a file that cannot be read is not an empty day");
});

test("W1-T20107 criterion 2: a run that fails after paid requests leaves them in the day's total", async (t) => {
  const { config } = fixture(t);
  let sent = 0;
  const failed = await spawnOpenWeightWorker({
    cwd: config.root, workerHome: join(config.root, "home"), prompt: "Look around", tools: ["Glob"], maxTurns: 5,
    env: { RMD_OPENWEIGHT_API_KEY: "test-only-key" }, clock: fixedClock(NOW),
    fetchImpl: async () => {
      if (++sent > 1) throw new Error("connection lost");
      return new Response(JSON.stringify({ id: "chat-1", model: LUNA,
        usage: { prompt_tokens: 900, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 800 } },
        choices: [{ message: { content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "glob_files", arguments: '{"pattern":"*.md"}' } }] },
          finish_reason: "tool_calls" }] }), { status: 200 });
    },
  }, config, { model: LUNA, effort: "low" });
  assert.equal(failed.isError, true);
  const total = (await readCashDayTotals(config, DAY))?.[LUNA];
  assert.deepEqual(total && [total.requests, total.held, total.tokens.input, total.tokens.cacheRead], [1, 1, 900, 800]);

  // A request sent outside a worker counts too, in both token shapes. One whose counts cannot be read leaves the total short.
  const before = total!.tokens;
  for (const usage of [{ input_tokens: 40, output_tokens: 2, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 } },
    { prompt_tokens: 30, completion_tokens: 1 }, { prompt_tokens: "many" }]) {
    const outcome = await sendCashRequest(config, { deployment: LUNA, path: "openai/v1/responses", body: JSON.stringify({ input: "x".repeat(2_000) }),
      source: "probe", outputTokenCeiling: 100, env: { RMD_OPENWEIGHT_API_KEY: "test-only-key" }, clock: fixedClock(NOW), usageUsd: () => 0.000001,
      fetchImpl: async () => new Response(JSON.stringify({ model: LUNA, usage }), { status: 200 }) });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
  }
  const after = (await readCashDayTotals(config, DAY))![LUNA]!;
  assert.deepEqual([after.requests, after.unmetered, after.tokens.input - before.input, after.tokens.output - before.output,
    after.tokens.cacheRead - before.cacheRead, after.tokens.cacheCreation - before.cacheCreation], [3, 1, 70, 3, 10, 5]);
});

const PRICES: Record<string, OpenWeightPrice> = { [LUNA]: { unbilledAzureOpenAi429: true, readAt: DAY, inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1,
  outputUsdPerMillion: 10, longContext: { thresholdInputTokens: 272_000, inputUsdPerMillion: 100, cachedInputUsdPerMillion: 10, outputUsdPerMillion: 1_000 } } };

test("W1-T20107 criterion 3: the invoice check meters a day from the totals only when they cover the whole day", (t) => {
  const { config, state } = fixture(t);
  const figures = () => {
    const [control] = reconcileCashInvoice({ day: DAY, prices: PRICES, paid: cashDayTotals(state().reservations),
      exportCsv: `Date,ResourceId,MeterName,CostInUsd\n${DAY},/x/accounts/a,"6-luna ShortCo Inp glbl Tokens",1`,
      receipts: [{ ts: `${DAY}T10:00:00.000Z`, step: "implement.done", provider: "cash", model: LUNA, tokens: { ...NONE, input: 7_000 } }] }).controls;
    return control && { receipts: control.receipts, held: control.heldRequests,
      usd: Object.fromEntries(control.meters.map((m) => [m.meter, Number(m.meteredUsd.toFixed(9))])) };
  };
  pay(config, "open");
  assert.deepEqual(figures(), { receipts: 1, held: undefined, usd: { input: 0.007 } }, "nothing settled, so the receipts stand");
  pay(config, "a", SHORT);
  pay(config, "b", LONG);
  assert.deepEqual(figures(), { receipts: 2, held: 1, usd: { input: 0.05 + 5, "cached input": 0.015 + 2.5, output: 0.01 + 2 } });
  pay(config, "older-code", SHORT, { report: false });
  assert.deepEqual(figures(), { receipts: 1, held: undefined, usd: { input: 0.007 } }, "one request has no tokens, so the total is short");
});

test("W1-T20107 criterion 4: a reservation, a settlement and the daily cap come out as before", (t) => {
  const { config, state } = fixture(t);
  pay(config, "a", SHORT);
  const usd = openWeightUsageUsd(LUNA, SHORT.input, SHORT.output, SHORT.cacheRead);
  const row = state().reservations.a!;
  assert.deepEqual([row.settledUsd, row.usageEstimateUsd, row.heldUsd, row.accountingState], [usd, usd, 0, "usage-rated"]);
  const capped = { ...config, dailyCapUsd: { normal: 0.05, squeezed: 0.05 } } as Config;
  assert.throws(() => pay(capped, "b", SHORT), /allowance/i, "the settled dollars still count against the cap");
});
