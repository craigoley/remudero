import assert from "node:assert/strict";
import test from "node:test";
import { workerContinuation, workerExecutionForProvider } from "#src/lib/worker.js";

test("a Codex writer continuation with a session id is named codex-writer-fresh-only and has no resume id", () => {
  const handoff = workerContinuation({ provider: "codex", text: "The edits are saved.", blocks: [] },
    "Repair the failed pre-open check.", "/fixture");
  const prompt = "Recheck the saved edits.";
  const execution = workerExecutionForProvider({
    prompt,
    resumeSessionId: "writer-session",
    continuation: handoff,
    tools: ["Read", "Edit"],
  }, "codex");

  assert.equal(execution.resumeSessionId, undefined);
  assert.equal(execution.prompt, `${handoff.contextPrompt}\n\nPending action:\n${prompt}`);
  assert.deepEqual(execution.receipt, { mode: "fresh-handoff", reason: "codex-writer-fresh-only", from: "codex", to: "codex" });
});
