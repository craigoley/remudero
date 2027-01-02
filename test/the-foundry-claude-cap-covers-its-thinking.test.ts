import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Config } from "#src/lib/config.js";
import { fixedClock } from "#src/lib/clock.js";
import {
  OPENWEIGHT_ALLOWANCE_FILENAME,
  openWeightReservationUsd,
  spawnOpenWeightWorker,
  type OpenWeightAllowanceState,
} from "#src/lib/worker-provider.js";

const env = {
  RMD_FOUNDRY_CLAUDE_API_KEY: "test-only-key",
  RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.test/anthropic",
};

/** One squeezed Foundry turn against a fake that truncates, as the API does, when the reply exceeds max_tokens. */
async function turn(model: string, outputTokens: number) {
  const root = mkdtempSync(join(tmpdir(), "rmd-foundry-cap-"));
  const config = {
    root, claudeBin: "/unused", dailyCapUsd: { normal: 10, squeezed: 25 },
    workerProviders: { enabled: ["cash"], cashEndpoint: "https://openai.example.test/" },
  } as Config;
  let maxTokens = 0;
  try {
    const result = await spawnOpenWeightWorker({
      cwd: root, workerHome: join(root, "home"), prompt: "work", cashSqueezed: true,
      env, clock: fixedClock(Date.parse("2026-09-24T12:00:00Z")),
      fetchImpl: async (_url, init) => {
        maxTokens = (JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens;
        return new Response(JSON.stringify({
          id: "msg-long", stop_reason: outputTokens > maxTokens ? "max_tokens" : "end_turn",
          content: [{ type: "text", text: "A long answer." }],
          usage: { input_tokens: 100, output_tokens: Math.min(outputTokens, maxTokens) },
        }), { status: 200 });
      },
    }, config, { model, effort: "high" });
    const state = JSON.parse(readFileSync(join(root, "state", OPENWEIGHT_ALLOWANCE_FILENAME), "utf8")) as OpenWeightAllowanceState;
    return { result, maxTokens, rows: Object.values(state.reservations) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("W1-T5451: a foundry claude turn of nine thousand output tokens succeeds", async () => {
  for (const model of ["claude-opus-5-5", "claude-sonnet-5-5"]) {
    const { result, maxTokens } = await turn(model, 9_000);
    assert.equal(result.isError, false, result.stderr);
    assert.equal(maxTokens, 32_000);
  }
});

test("W1-T5451: the budget reservation covers the new output cap", async () => {
  for (const [model, outputUsdPerMillion] of [["claude-opus-5-5", 20], ["claude-sonnet-5-5", 10]] as const) {
    const { result, rows } = await turn(model, 32_000);
    assert.equal(result.isError, false, result.stderr);
    assert.equal(rows.length, 1);
    assert.ok(rows[0]!.reservedUsd >= 32_000 * outputUsdPerMillion / 1_000_000);
    assert.equal(rows[0]!.settledUsd, result.costUsd);
    assert.equal(openWeightReservationUsd(model, 0), 32_000 * outputUsdPerMillion / 1_000_000);
  }
});

test("a truncated Foundry turn names the cap it was sent with, and Haiku keeps the smaller one", async () => {
  const opus = await turn("claude-opus-5-5", 32_001);
  assert.equal(opus.result.isError, true);
  assert.match(opus.result.stderr, /against max_tokens=32000\)/);
  const haiku = await turn("claude-haiku-5-5", 9_000);
  assert.equal(haiku.maxTokens, 8_000);
  assert.match(haiku.result.stderr, /against max_tokens=8000\)/);
});
