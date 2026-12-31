import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { spawnOpenWeightWorker } from "#src/lib/worker-provider.js";

type Call = { id: string; name: string; input: Record<string, unknown> };
type ToolResult = { tool_use_id: string; is_error?: boolean; content: string };

/** A paid Claude worker whose first reply makes `calls` and whose second reply is its verdict. */
async function reviewThatCalls(tools: string[], calls: Call[]) {
  const root = mkdtempSync(join(tmpdir(), "rmd-failed-read-"));
  const heard: ToolResult[][] = [];
  try {
    writeFileSync(join(root, "present.txt"), "the reviewed line\n");
    const result = await spawnOpenWeightWorker({
      cwd: root, workerHome: join(root, "home"), prompt: "Review the change", tools, maxTurns: 3, cashSqueezed: true,
      env: { RMD_FOUNDRY_CLAUDE_API_KEY: "test-only-key", RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.test/anthropic" },
      clock: fixedClock(Date.parse("2026-12-29T04:00:00Z")),
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        const { messages } = JSON.parse(String(init?.body)) as { messages: Array<{ content: unknown }> };
        const first = messages.length === 1;
        if (!first) heard.push(messages.at(-1)!.content as ToolResult[]);
        return new Response(JSON.stringify({
          id: `msg-${messages.length}`, model: "claude-sonnet-5-5", stop_reason: first ? "tool_use" : "end_turn",
          content: first ? calls.map((call) => ({ type: "tool_use", ...call })) : [{ type: "text", text: "REVIEW_VERDICT 1 PASS" }],
          usage: { input_tokens: 50, output_tokens: 20 },
        }), { status: 200 });
      },
    }, { root, dailyCapUsd: 25, claudeBin: "/unused" } as Config, { model: "claude-sonnet-5-5", effort: "medium" });
    return { result, heard };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("W1-T19824: a paid Claude reviewer that asks for a file it may not open still gives its verdict", async () => {
  const { result, heard } = await reviewThatCalls(["Read", "Grep", "Glob"], [
    { id: "outside", name: "read_file", input: { path: "../outside.txt" } },
    { id: "missing", name: "read_file", input: { path: "missing.txt" } },
    { id: "search", name: "grep_files", input: { query: "line", path: "../elsewhere" } },
    { id: "list", name: "glob_files", input: { pattern: ".txt", path: "../elsewhere" } },
    { id: "present", name: "read_file", input: { path: "present.txt" } },
  ]);
  assert.equal(result.isError, false, result.stderr);
  assert.equal(result.text, "REVIEW_VERDICT 1 PASS");
  assert.equal(heard.length, 1);
  const byId = new Map(heard[0]!.map((row) => [row.tool_use_id, row]));
  assert.equal(byId.size, 5, "each call gets an answer");
  for (const [id, reason] of [["outside", /escapes the worker cwd/], ["missing", /ENOENT/], ["search", /escapes the worker cwd/],
    ["list", /escapes the worker cwd/]] as const) {
    assert.equal(byId.get(id)?.is_error, true, `${id} is marked as an error`);
    assert.match(byId.get(id)!.content, reason);
  }
  assert.equal(byId.get("present")?.is_error, undefined);
  assert.match(byId.get("present")!.content, /the reviewed line/);
});

test("W1-T19824: a paid Claude worker whose write, edit or check fails still ends without a further turn", async () => {
  for (const [tool, call] of [
    ["Write", { id: "w", name: "write_file", input: { path: "../outside.txt", content: "x" } }],
    ["Edit", { id: "e", name: "edit_file", input: { path: "present.txt", old_string: "not there", new_string: "x" } }],
    ["RunCheck", { id: "c", name: "run_check", input: { check: "no_such_check" } }],
  ] as const) {
    const { result, heard } = await reviewThatCalls([tool], [call]);
    assert.equal(result.isError, true, tool);
    assert.match(result.stderr, new RegExp(`tool ${call.name} failed`));
    assert.equal(heard.length, 0, `${tool}: no further turn is bought`);
  }
});
