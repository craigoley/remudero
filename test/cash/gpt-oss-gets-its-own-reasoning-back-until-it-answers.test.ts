/**
 * 2026-12-17: after PR 22614 asked an empty gpt-oss reply once for its answer, 2 of 6 drafts still came back empty
 * after that ask. OpenAI's gpt-oss guide says the model needs its own reasoning back on every sampling step until it
 * answers, and the cash chat loop dropped it. The loop now sends it back, and stops for that deployment the first
 * time the endpoint refuses the request that carried it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

import type { Config } from "#src/lib/config-schema.js";
import {
  OPENWEIGHT_EMPTY_REPLY_NUDGE, openWeightReasoningField, resetOpenWeightReasoningRefusals, spawnOpenWeightWorker, stripOpenWeightReasoning,
} from "#src/lib/worker-provider.js";

type Sent = { messages: Array<Record<string, unknown>> };
type Answer = { status?: number; message?: Record<string, unknown> };

const READ_CALL = { tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: '{"path":"PLAN.md"}' } }] };

async function run(answers: Answer[], sent: Sent[]) {
  const root = mkdtempSync(join(tmpdir(), "rmd-oss-reasoning-"));
  writeFileSync(join(root, "PLAN.md"), "plan\n");
  try {
    return await spawnOpenWeightWorker(
      {
        cwd: root,
        workerHome: join(root, "worker-home"),
        prompt: "draft",
        tools: ["Read"],
        maxTurns: 400,
        env: { RMD_OPENWEIGHT_API_KEY: "test-only-daemon-secret" },
        fetchImpl: async (_url, init) => {
          sent.push(JSON.parse(String(init?.body)) as Sent);
          const answer = answers[Math.min(sent.length, answers.length) - 1]!;
          if (answer.status === 400) {
            return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "Unrecognized request argument" } }),
              { status: 400, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ id: "oss", usage: { prompt_tokens: 100, completion_tokens: 10 },
            choices: [{ message: answer.message, finish_reason: answer.message?.tool_calls ? "tool_calls" : "stop" }] }),
          { status: 200, headers: { "content-type": "application/json" } });
        },
      },
      { claudeBin: "/unused/claude", root, dailyCapUsd: 5, workerProviders: { enabled: ["openweight"], openweightEndpoint: "https://example.test/" } } as Config,
      { model: "gpt-oss-120b", effort: "low" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const assistants = (body: Sent | undefined) => (body?.messages ?? []).filter(message => message.role === "assistant");

beforeEach(() => resetOpenWeightReasoningRefusals());

test("the reasoning behind a tool call goes back with that call, under the field it came in", async () => {
  const sent: Sent[] = [];
  const result = await run([{ message: { ...READ_CALL, content: null, reasoning: "Need the plan first." } },
    { message: { content: "=== FRAGMENT START ===" } }], sent);
  assert.equal(result.text, "=== FRAGMENT START ===");
  assert.equal(assistants(sent[1])[0]?.reasoning, "Need the plan first.");
  const vllm: Sent[] = [];
  await run([{ message: { ...READ_CALL, content: null, reasoning_content: "Read it." } }, { message: { content: "done" } }], vllm);
  assert.equal(assistants(vllm[1])[0]?.reasoning_content, "Read it.");
  assert.equal(assistants(vllm[1])[0]?.reasoning, undefined);
});

test("an empty reply's reasoning goes back ahead of the follow-up ask", async () => {
  const sent: Sent[] = [];
  const result = await run([{ message: { content: "", reasoning: "The fragment needs W1-T1." } },
    { message: { content: "=== FRAGMENT START ===" } }], sent);
  assert.equal(result.text, "=== FRAGMENT START ===");
  assert.deepEqual(sent[1]!.messages.slice(-2), [
    { role: "assistant", content: "", reasoning: "The fragment needs W1-T1." },
    { role: "user", content: OPENWEIGHT_EMPTY_REPLY_NUDGE },
  ]);
});

test("a refused request that carried reasoning is sent once more without it, and that deployment stops sending it", async () => {
  const sent: Sent[] = [];
  const result = await run([{ message: { ...READ_CALL, content: null, reasoning: "Need the plan." } }, { status: 400 },
    { message: { content: "answered" } }], sent);
  assert.equal(result.isError, false);
  assert.equal(result.text, "answered");
  assert.equal(sent.length, 3);
  assert.ok(result.budgetHeldUsd > 0, "the refused request's reservation stays in the run's held cash");
  assert.ok(result.costUsd >= result.budgetHeldUsd, "and in its cost");
  assert.equal(assistants(sent[1])[0]?.reasoning, "Need the plan.");
  assert.equal(assistants(sent[2])[0]?.reasoning, undefined, "the retry carries no reasoning");
  assert.deepEqual(assistants(sent[2])[0]?.tool_calls, READ_CALL.tool_calls, "the tool call itself is kept");
  const later: Sent[] = [];
  await run([{ message: { ...READ_CALL, content: null, reasoning: "Again." } }, { message: { content: "done" } }], later);
  assert.equal(assistants(later[1])[0]?.reasoning, undefined, "a refused deployment is not asked again");
});

test("a refused request that carried no reasoning fails as before, with no retry", async () => {
  const sent: Sent[] = [];
  const result = await run([{ message: { ...READ_CALL, content: null } }, { status: 400 }], sent);
  assert.equal(result.isError, true);
  assert.match(result.stderr, /HTTP 400/);
  assert.equal(sent.length, 2);
});

test("stripping removes reasoning fields and the empty assistant turns that only carried reasoning", () => {
  const messages: Array<Record<string, unknown>> = [
    { role: "user", content: "draft" },
    { role: "assistant", content: null, tool_calls: [], reasoning: "a" },
    { role: "assistant", content: "", reasoning_content: "b" },
    { role: "user", content: OPENWEIGHT_EMPTY_REPLY_NUDGE },
  ];
  assert.equal(stripOpenWeightReasoning(messages), true);
  assert.deepEqual(messages, [
    { role: "user", content: "draft" },
    { role: "assistant", content: null, tool_calls: [] },
    { role: "user", content: OPENWEIGHT_EMPTY_REPLY_NUDGE },
  ]);
  assert.equal(stripOpenWeightReasoning(messages), false);
  assert.deepEqual(openWeightReasoningField({ reasoning: "  " }), {});
});
