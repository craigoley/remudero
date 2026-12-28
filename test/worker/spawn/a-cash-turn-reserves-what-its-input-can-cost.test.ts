import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { CashReservation } from "#src/lib/cash-accounting.js";
import type { Config } from "#src/lib/config.js";
import { fixedClock } from "#src/lib/clock.js";
import { OPENWEIGHT_ALLOWANCE_FILENAME, openWeightReservationUsd, spawnOpenWeightWorker } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const CHAT = "Kimi-K3.1-Pro", RESPONSES = "gpt-6.1-sol", CLAUDE = "claude-haiku-5-5";
type Usage = { input: number; output: number; cached?: number };

/** One provider reply in the deployment's own envelope; without `usage` the reply carries no usage block. */
function envelope(model: string, usage: Usage | undefined, last: boolean): Record<string, unknown> {
  const args = { path: "notes.txt" };
  if (model === CLAUDE) return { id: "msg", model, stop_reason: last ? "end_turn" : "tool_use",
    content: last ? [{ type: "text", text: "DONE" }] : [{ type: "tool_use", id: "call-1", name: "read_file", input: args }],
    ...(usage && { usage: { input_tokens: usage.input - (usage.cached ?? 0), output_tokens: usage.output, cache_read_input_tokens: usage.cached ?? 0 } }) };
  if (model === RESPONSES) return { id: "resp", model, status: "completed",
    output: last ? [{ type: "message", content: [{ type: "output_text", text: "DONE" }] }]
      : [{ type: "function_call", call_id: "call-1", name: "read_file", arguments: JSON.stringify(args) }],
    ...(usage && { usage: { input_tokens: usage.input, output_tokens: usage.output,
      input_tokens_details: { cached_tokens: usage.cached ?? 0, cache_write_tokens: 0 } } }) };
  return { id: "chat", model, choices: [last ? { finish_reason: "stop", message: { content: "DONE" } }
    : { finish_reason: "tool_calls", message: { content: null,
      tool_calls: [{ id: "call-1", type: "function", function: { name: "read_file", arguments: JSON.stringify(args) } }] } }],
    ...(usage && { usage: { prompt_tokens: usage.input, completion_tokens: usage.output, prompt_tokens_details: { cached_tokens: usage.cached ?? 0 } } }) };
}

/** Run one worker whose every turn but the last reads notes.txt; `replies` holds a usage, none, or a whole response per request. */
async function run(t: TestContext, model: string, replies: Array<Usage | undefined | Response>,
  options: { prompt?: string; notes?: string; spentUsd?: number } = {}) {
  const { dir } = ownedFixtureDir(t, "cash-turn-reservation");
  mkdirSync(join(dir, "state"));
  writeFileSync(join(dir, "notes.txt"), options.notes ?? "n".repeat(2_048));
  const path = join(dir, "state", OPENWEIGHT_ALLOWANCE_FILENAME);
  writeFileSync(path, JSON.stringify({ utcDay: "2026-12-28", reservations: options.spentUsd === undefined ? {}
    : { "earlier-work": { reservedUsd: options.spentUsd, settledUsd: options.spentUsd } } }));
  const bodies: string[] = [];
  const result = await spawnOpenWeightWorker({ cwd: dir, workerHome: dir, prompt: options.prompt ?? "p".repeat(20_000), tools: ["Read"],
    maxTurns: replies.length, clock: fixedClock(NOW),
    env: { RMD_OPENWEIGHT_API_KEY: "fixture-not-a-credential", RMD_FOUNDRY_CLAUDE_API_KEY: "fixture-not-a-credential",
      RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://fixture.cognitiveservices.azure.com/anthropic" },
    fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
      const reply = replies[bodies.push(String(init?.body)) - 1];
      return reply instanceof Response ? reply : Response.json(envelope(model, reply, bodies.length === replies.length));
    } }, { root: dir, claudeBin: "/unused", dailyCapUsd: 10,
    workerProviders: { cashEndpoint: "https://fixture.cognitiveservices.azure.com/" } } as Config, { model, effort: "low" });
  const rows = (JSON.parse(readFileSync(path, "utf8")) as { reservations: Record<string, CashReservation> }).reservations;
  const bytes = bodies.map(body => Buffer.byteLength(body, "utf8"));
  return { result, bytes, reserved: Object.entries(rows).filter(([id]) => id !== "earlier-work").map(([, row]) => row.reservedUsd),
    whole: bytes.map(size => openWeightReservationUsd(model, size)) };
}

// The two top-level titles are the task's proof names, verbatim: the proofs and the assertion gate find these tests by them.
//
// OBSERVED by the build round in the retained ledger, not re-measured since: 17,736 cash attempts, 2026-11-03 to 2026-12-28.
// Reserved but not spent: $688-$797 on later turns, $285-$394 on first turns. The ledger has per-attempt totals, hence ranges.
// Reserved/settled, one-turn vs multi-turn attempts: gpt-6-luna 2.13 vs 7.11, claude-haiku-5-5 1.65 vs 3.83,
// claude-sonnet-5-5 7.24 vs 14.08, gpt-6.1-terra 7.90 vs 2.89, gpt-oss-120b 5.70 vs 5.09, gpt-5-nano 3.28 vs 2.73,
// gpt-5.6-luna 8.57 vs 8.71, claude-opus-5-5 none vs 2.83.
// Refusals since 2026-09-15: 98 of about 1,600 were on later turns; this bound admits about 46 of them, at most 69.
// NOT OBSERVED: the shared allowance file, whose per-request rows would split first from later turns exactly.
test("W1-T10385: a later cash turn reserves from reported usage plus appended bytes", async t => {
  await t.test("a second turn that appends 2 KB to a 3 MB body fits the $10 cap", async child => {
    const first = { input: 750_000, output: 40 };
    const { result, bytes, reserved, whole } = await run(child, CHAT, [first, { input: 751_000, output: 5 }],
      { prompt: "p".repeat(3_000_000), spentUsd: 2.5 });
    assert.equal(result.isError, false, result.stderr);
    const appended = bytes[1]! - bytes[0]!;
    assert.ok(bytes[0]! > 3_000_000 && appended > 2_048 && appended < 3_000, `appended ${appended} bytes`);
    assert.equal(reserved[0], whole[0], "the first turn has no predecessor");
    assert.equal(reserved[1], openWeightReservationUsd(CHAT, first.input + first.output + appended));
    assert.ok(reserved[1]! <= whole[1]!);
    const settledUsd = (first.input * 2.3 + first.output * 11.5) / 1_000_000;
    assert.ok(2.5 + settledUsd + whole[1]! > 10, "the whole-body price would have been refused");
  });
  for (const model of [CHAT, RESPONSES, CLAUDE]) await t.test(`${model} counts cached input and measures each turn from the one before`, async child => {
    const usage = [{ input: 5_000, output: 40, cached: 1_000 }, { input: 5_600, output: 30, cached: 5_000 }, { input: 6_200, output: 5 }];
    const { result, bytes, reserved, whole } = await run(child, model, usage);
    assert.equal(result.isError, false, result.stderr);
    assert.deepEqual(reserved, [whole[0], ...[1, 2].map(turn => openWeightReservationUsd(model,
      usage[turn - 1]!.input + usage[turn - 1]!.output + bytes[turn]! - bytes[turn - 1]!))]);
    assert.ok(reserved.every((amount, turn) => amount! <= whole[turn]!));
    assert.ok(reserved[2]! < whole[2]!);
  });
  await t.test("the new bound is never larger than today's, whatever the first turn reported", async child => {
    // The body is a little over 20 KB, so these counts sit below it, around it and above it.
    for (const input of [1, 5_000, 20_000, 40_000]) {
      const { bytes, reserved, whole } = await run(child, CHAT, [{ input, output: 40 }, { input: 100, output: 5 }]);
      const measured = openWeightReservationUsd(CHAT, input + 40 + bytes[1]! - bytes[0]!);
      assert.deepEqual(reserved, [whole[0], Math.min(whole[1]!, measured)], `first turn reported ${input} input tokens`);
    }
  });
});

test("W1-T10385: without a reported predecessor the turn keeps the whole-body reservation", async t => {
  const usage = { input: 5_000, output: 40 };
  for (const model of [CHAT, RESPONSES, CLAUDE]) await t.test(`${model} without predecessor usage`, async child => {
    // The third turn is the control: its predecessor reported usage, so it alone is tightened.
    const { result, reserved, whole } = await run(child, model, [undefined, usage, usage]);
    assert.equal(result.isError, false, result.stderr);
    assert.deepEqual(reserved.slice(0, 2), whole.slice(0, 2));
    assert.ok(reserved.every((amount, turn) => amount! <= whole[turn]!));
    assert.ok(reserved[2]! < whole[2]!);
  });
  await t.test("a zero input count measures nothing", async child => {
    const { reserved, whole } = await run(child, CHAT, [{ input: 0, output: 0 }, usage]);
    assert.deepEqual(reserved, whole);
  });
  await t.test("a retry after a refused request has no measured predecessor", async child => {
    const throttled = new Response(null, { status: 429, headers: { "retry-after-ms": "1" } });
    const { result, reserved, whole } = await run(child, CHAT, [usage, throttled, usage]);
    assert.equal(result.isError, false, result.stderr);
    assert.ok(reserved[1]! < whole[1]!);
    assert.equal(reserved[2], whole[2]);
  });
  await t.test("a trimmed history is not an append", async child => {
    // Past 85% of Haiku's 100K line, the third turn's body elides the first tool result.
    const { result, bytes, reserved, whole } = await run(child, CLAUDE,
      [{ input: 50_000, output: 40 }, { input: 90_000, output: 40 }, { input: 50_000, output: 5 }],
      { prompt: "p".repeat(200_000), notes: "n".repeat(20_000) });
    assert.equal(result.isError, false, result.stderr);
    assert.ok(bytes[2]! - bytes[1]! < 2_000, "the older result was elided as the newest was appended");
    assert.ok(reserved[1]! < whole[1]!);
    assert.equal(reserved[2], whole[2]);
  });
  await t.test("usage above the body's byte count never raises the bound", async child => {
    const usage = { input: 5_000, output: 40 };
    const { reserved, whole } = await run(child, CHAT, [{ input: 900_000, output: 40 }, usage]);
    assert.deepEqual(reserved, whole);
    assert.ok(reserved.every((amount, turn) => amount! <= whole[turn]!));
  });
});
