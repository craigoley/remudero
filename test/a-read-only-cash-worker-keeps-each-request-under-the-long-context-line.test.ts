import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Config } from "#src/lib/config.js";
import { fixedClock } from "#src/lib/clock.js";
import { CASH_TRIM_NOTE, CASH_TRIM_TARGET_SHARE, CASH_TRIM_TRIGGER_SHARE, elideOldToolResults,
  type CashTrimMessage } from "#src/lib/cash-context-trim.js";
import { openWeightPriceFor, spawnOpenWeightWorker } from "#src/lib/worker-provider.js";

const MODEL = "claude-haiku-5-5";
const LINE = 100_000;

function result(id: string, chars: number): Record<string, unknown> {
  return { type: "tool_result", tool_use_id: id, content: JSON.stringify({ content: "x".repeat(chars) }) };
}
function conversation(): CashTrimMessage[] {
  return [
    { role: "user", content: "ground the draft" },
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "read_file", input: { path: "A" } }] },
    { role: "user", content: [result("a", 60_000)] },
    { role: "assistant", content: [{ type: "tool_use", id: "b", name: "read_file", input: { path: "B" } }] },
    { role: "user", content: [result("b", 60_000)] },
    { role: "assistant", content: [{ type: "tool_use", id: "c", name: "read_file", input: { path: "C" } }] },
    { role: "user", content: [result("c", 60_000)] },
    { role: "assistant", content: [{ type: "tool_use", id: "d", name: "read_file", input: { path: "D" } }] },
    { role: "user", content: [result("d", 3_000)] },
  ];
}
const contentOf = (messages: CashTrimMessage[], at: number): string =>
  String((messages[at]!.content as Array<{ content: string }>)[0]!.content);

test("the trim line is Foundry Haiku's own long-context line", () => {
  assert.equal(openWeightPriceFor(MODEL).longContext?.thresholdInputTokens, LINE);
  assert.ok(CASH_TRIM_TARGET_SHARE < CASH_TRIM_TRIGGER_SHARE && CASH_TRIM_TRIGGER_SHARE < 1);
});

test("a request estimated under the trigger keeps every tool result", () => {
  const messages = conversation();
  const outcome = elideOldToolResults({ messages, lastInputTokens: 60_000, lastOutputTokens: 500, lineTokens: LINE });
  assert.equal(outcome.elided, 0);
  assert.deepEqual(messages, conversation());
});

test("a request estimated past the trigger elides the oldest tool output first, stops at the target, and never the newest", () => {
  const messages = conversation();
  const outcome = elideOldToolResults({ messages, lastInputTokens: 88_000, lastOutputTokens: 500, lineTokens: LINE });
  assert.ok(outcome.estimatedTokens > LINE * CASH_TRIM_TRIGGER_SHARE, "control: the estimate crosses the trigger");
  assert.equal(outcome.elided, 2, "two 20K-token results bring the estimate under the target");
  assert.equal(contentOf(messages, 2), CASH_TRIM_NOTE, "the oldest result goes first");
  assert.equal(contentOf(messages, 4), CASH_TRIM_NOTE);
  assert.notEqual(contentOf(messages, 6), CASH_TRIM_NOTE, "a later old result stays once the estimate is under the target");
  assert.equal(contentOf(messages, 8), JSON.stringify({ content: "x".repeat(3_000) }), "the newest result is never elided");
  assert.deepEqual(messages[1], conversation()[1], "the model's own calls stay");
  assert.equal(messages[0]!.content, "ground the draft", "the prompt stays");
});

test("a far larger request elides every old result it needs, and an elided one is not counted again", () => {
  const messages = conversation();
  const first = elideOldToolResults({ messages, lastInputTokens: 130_000, lastOutputTokens: 500, lineTokens: LINE });
  assert.equal(first.elided, 3);
  for (const at of [2, 4, 6]) assert.equal(contentOf(messages, at), CASH_TRIM_NOTE);
  assert.notEqual(contentOf(messages, 8), CASH_TRIM_NOTE, "even then the newest result stays");
  const again = elideOldToolResults({ messages, lastInputTokens: 130_000, lastOutputTokens: 500, lineTokens: LINE });
  assert.equal(again.elided, 0, "a note is never replaced by itself");
});

const env = { RMD_FOUNDRY_CLAUDE_API_KEY: "test-only-key", RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.test/anthropic" };

async function threeReads(tools: string[], turnInput: number): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "rmd-trim-"));
  try {
    for (const name of ["A.md", "B.md"]) writeFileSync(join(root, name), `${name} ${"y".repeat(20_000)}\n`);
    const requests: Array<{ messages: CashTrimMessage[] }> = [];
    const reply = (over: Record<string, unknown>) => new Response(JSON.stringify({ id: "haiku-trim", model: MODEL,
      usage: { input_tokens: 2_000, cache_read_input_tokens: turnInput - 2_000, output_tokens: 300 }, ...over }), { status: 200 });
    const result = await spawnOpenWeightWorker({ cwd: root, workerHome: join(root, "home"), prompt: "ground the draft",
      tools, maxTurns: 3, env, clock: fixedClock(Date.parse("2026-12-11T12:00:00Z")),
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        requests.push(JSON.parse(String(init?.body)) as { messages: CashTrimMessage[] });
        const read = (id: string, path: string) => reply({ stop_reason: "tool_use",
          content: [{ type: "tool_use", id, name: "read_file", input: { path } }] });
        if (requests.length === 1) return read("a", "A.md");
        if (requests.length === 2) return read("b", "B.md");
        return reply({ stop_reason: "end_turn", content: [{ type: "text", text: "grounded" }] });
      },
    }, { root, dailyCapUsd: 25, claudeBin: "/unused" } as Config, { model: MODEL, effort: "low" });
    assert.equal(result.isError, false, result.stderr);
    assert.equal(requests.length, 3);
    return JSON.stringify(requests[2]!.messages);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("a read-only Haiku worker near the line sends its third turn with the first read elided", async () => {
  const third = await threeReads(["Read", "Grep", "Glob"], 95_000);
  assert.match(third, /B\.md y/, "the newest read is sent whole");
  assert.doesNotMatch(third, /A\.md y/, "the first read is gone");
  assert.ok(third.includes(JSON.stringify(CASH_TRIM_NOTE).slice(1, -1)), "and the note stands in its place");
});

test("controls: far under the line, or a worker that can write, sends every read whole", async () => {
  assert.match(await threeReads(["Read", "Grep", "Glob"], 20_000), /A\.md y/, "far under the line nothing is elided");
  assert.match(await threeReads(["Read", "Write", "Edit"], 95_000), /A\.md y/, "a writer keeps what it read");
  assert.match(await threeReads(["Read", "Edit"], 95_000), /A\.md y/, "an Edit-only worker, like retro, keeps what it read");
});

async function sentRead(model: string, text: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "rmd-result-bound-"));
  try {
    writeFileSync(join(root, "input.txt"), text);
    let turns = 0;
    let sent = "";
    const foundry = model === MODEL;
    const responses = model === "gpt-6.1-sol";
    const outcome = await spawnOpenWeightWorker({ cwd: root, workerHome: join(root, "home"), prompt: "read input.txt",
      tools: ["Read", "Write"], maxTurns: 2, env: { ...env, RMD_OPENWEIGHT_API_KEY: "test-only-key" },
      clock: fixedClock(Date.parse("2026-12-29T12:00:00Z")),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const first = ++turns === 1;
        if (!first) {
          const row = responses ? body.input.find((item: { type: string }) => item.type === "function_call_output")
            : foundry ? body.messages.at(-1).content[0] : body.messages.at(-1);
          assert.equal(responses ? row.call_id : foundry ? row.tool_use_id : row.tool_call_id, "read-id");
          sent = responses ? row.output : row.content;
        }
        const call = { id: "read-id", type: "function", function: { name: "read_file", arguments: '{"path":"input.txt"}' } };
        const payload = foundry ? { model, stop_reason: first ? "tool_use" : "end_turn", content: first
          ? [{ type: "tool_use", id: "read-id", name: "read_file", input: { path: "input.txt" } }]
          : [{ type: "text", text: "done" }] }
          : responses ? { model, status: "completed", output: first
            ? [{ type: "function_call", call_id: "read-id", name: "read_file", arguments: call.function.arguments }]
            : [{ type: "message", content: [{ type: "output_text", text: "done" }] }] }
          : { model, choices: [{ message: first ? { tool_calls: [call] } : { content: "done" } }] };
        return new Response(JSON.stringify(payload), { status: 200 });
      },
    }, { root, dailyCapUsd: 25, claudeBin: "/unused", workerProviders: {
      enabled: ["openweight"], openweightEndpoint: "https://example.test/",
    } } as Config, { model, effort: "low" });
    assert.equal(outcome.isError, false, outcome.stderr);
    assert.equal(turns, 2);
    return sent;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("W1-T19826 criterion 1: an oversized cash tool result is byte bounded and marked", async () => {
  for (const model of [MODEL, "gpt-oss-120b", "gpt-6.1-sol"]) {
    for (const text of ["x".repeat(90_000), "ab€😀".repeat(10_000)]) {
      const serialized = JSON.stringify({ content: text });
      assert.ok(Buffer.byteLength(serialized, "utf8") > 64 * 1024);
      const sent = await sentRead(model, text);
      assert.ok(Buffer.byteLength(sent, "utf8") <= 64 * 1024, model);
      assert.match(sent, /\[tool result truncated at 64 KiB\]$/);
      assert.ok(serialized.startsWith(sent.slice(0, sent.indexOf("\n[tool result"))));
      assert.ok(!sent.includes("\ufffd"), "UTF-8 characters stay whole");
    }
  }
});

test("W1-T19826 criterion 2: a tool result under the byte limit is sent unchanged", async () => {
  for (const model of [MODEL, "gpt-oss-120b", "gpt-6.1-sol"]) {
    for (const text of ["small €😀\n", "x".repeat(64 * 1024 - Buffer.byteLength(JSON.stringify({ content: "" })))]) {
      assert.equal(await sentRead(model, text), JSON.stringify({ content: text }), model);
    }
  }
});
