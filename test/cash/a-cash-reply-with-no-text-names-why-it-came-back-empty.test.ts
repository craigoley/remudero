/**
 * 2026-12-16: gpt-oss-120b answered 26 of 100 drafts with nothing, and no record held why. A finished cash reply with no
 * text and no tool call now carries its cause, and the draft account files the miss under `empty-<cause>`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config-schema.js";
import { draftContractMissShape } from "#src/lib/inbox.js";
import { OPENWEIGHT_EMPTY_REPLY_NUDGE, openWeightEmptyReply, spawnOpenWeightWorker } from "#src/lib/worker-provider.js";

async function reply(message: Record<string, unknown>, usage: Record<string, unknown> = { prompt_tokens: 30_000, completion_tokens: 412 },
  later: Record<string, unknown>[] = [], maxTurns?: number, bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = []) {
  const replies = [message, ...later];
  const root = mkdtempSync(join(tmpdir(), "rmd-empty-reply-"));
  try {
    return await spawnOpenWeightWorker(
      {
        cwd: root,
        workerHome: join(root, "worker-home"),
        prompt: "draft",
        env: { RMD_OPENWEIGHT_API_KEY: "test-only-daemon-secret" },
        ...(maxTurns === undefined ? {} : { maxTurns }),
        fetchImpl: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          const next = replies[Math.min(bodies.length, replies.length) - 1];
          return new Response(JSON.stringify({ id: "empty", usage, choices: [{ message: next, finish_reason: "stop" }] }),
            { status: 200, headers: { "content-type": "application/json" } });
        },
      },
      { claudeBin: "/unused/claude", root, dailyCapUsd: 5, workerProviders: { enabled: ["openweight"], openweightEndpoint: "https://example.test/" } } as Config,
      { model: "gpt-5-nano", effort: "low" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const LEAKED_CALL = "Need the task. <|start|>assistant to=functions.read_file<|message|>{\"path\":\"plan/tasks.yaml\"}";

test("a reply whose tool call stayed in the reasoning is named tool-in-reasoning, with its finish reason and tokens", async () => {
  const result = await reply({ content: null, reasoning_content: LEAKED_CALL },
    { prompt_tokens: 30_000, completion_tokens: 412, completion_tokens_details: { reasoning_tokens: 398 } });
  assert.equal(result.isError, false);
  assert.equal(result.text, "");
  assert.deepEqual(result.openWeightEmptyReply, { cause: "tool-in-reasoning", finishReason: "stop", turn: 1, completionTokens: 412,
    reasoningTokens: 398, reasoningChars: LEAKED_CALL.length });
  assert.equal(draftContractMissShape(result.text, result), "empty-tool-in-reasoning");
});

test("a reply that only reasoned is reasoning-only, and one with nothing at all is no-output", async () => {
  const reasoned = await reply({ content: "", reasoning: "The proposal depends on W1-T1." });
  assert.equal(reasoned.openWeightEmptyReply?.cause, "reasoning-only");
  assert.equal(draftContractMissShape(reasoned.text, reasoned), "empty-reasoning-only");
  const silent = await reply({ content: null });
  assert.equal(silent.openWeightEmptyReply?.cause, "no-output");
  assert.equal(silent.openWeightEmptyReply?.reasoningTokens, null, "an absent counter stays unknown, not zero");
  assert.equal(draftContractMissShape(silent.text, silent), "empty-no-output");
});

test("a reply with text carries no empty-reply evidence", async () => {
  const answered = await reply({ content: "=== FRAGMENT START ===" });
  assert.equal(answered.openWeightEmptyReply, undefined);
  assert.equal(openWeightEmptyReply({ content: "  done  " }, "stop", undefined, 1, 3), undefined);
});

test("a reasoning-only reply with turns left is asked once for its answer, and the answer it then gives is kept", async () => {
  const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const result = await reply({ content: "", reasoning: "Need to emit the fragment." }, undefined,
    [{ content: "=== FRAGMENT START ===" }], 400, bodies);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1]!.messages.at(-1), { role: "user", content: OPENWEIGHT_EMPTY_REPLY_NUDGE });
  assert.equal(result.text, "=== FRAGMENT START ===");
  assert.equal(result.openWeightEmptyReply, undefined);
});

test("a second empty reply after the follow-up is recorded as afterNudge, and no third request is sent", async () => {
  const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const result = await reply({ content: null, reasoning: "Still thinking." }, undefined, [], 400, bodies);
  assert.equal(bodies.length, 2);
  assert.equal(result.openWeightEmptyReply?.cause, "reasoning-only");
  assert.equal(result.openWeightEmptyReply?.turn, 2);
  assert.equal(result.openWeightEmptyReply?.afterNudge, true);
  assert.equal(draftContractMissShape(result.text, result), "empty-reasoning-only");
});

test("a no-output reply, or one with no turn left, gets no follow-up", async () => {
  const silent: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  assert.equal((await reply({ content: null }, undefined, [], 400, silent)).openWeightEmptyReply?.cause, "no-output");
  assert.equal(silent.length, 1);
  const lastTurn: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const result = await reply({ content: "", reasoning: "x" }, undefined, [], 1, lastTurn);
  assert.equal(lastTurn.length, 1);
  assert.equal(result.openWeightEmptyReply?.afterNudge, undefined);
});
