/**
 * W1-T15539 — the LIVE repetition identity canonicalises a file tool's worktree path, so one file read as absolute and as
 * repo-relative is one repeated call, while two outside files never merge. The ledgered signature keeps its bytes.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { hashToolCall } from "#src/lib/flight-signals.js";
import { canonicalToolInput, toolStepSignature } from "#src/lib/tool-step-signature.js";
import { collectWorkerResult, toolCallFingerprint, type WorkerStreamEvent } from "#src/lib/worker.js";

const WT = resolve("/work/run-W1-T15539-wt");

function streamOf(inputs: Record<string, unknown>[]): AsyncIterable<unknown> {
  return (async function* (): AsyncGenerator<unknown> {
    let n = 0;
    for (const input of inputs) {
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${n++}`, name: "Read", input }] } };
    }
    yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1,
      permission_denials: [] };
  })();
}

async function liveFingerprints(inputs: Record<string, unknown>[], cwd: string | undefined): Promise<(string | undefined)[]> {
  const events: WorkerStreamEvent[] = [];
  await collectWorkerResult(streamOf(inputs), { childEnvKeys: [], ...(cwd === undefined ? {} : { cwd }),
    streamObserver: (event) => { events.push(event); } });
  return events.filter((event) => event.kind === "tool-executing").map((event) => event.toolFingerprint);
}

test("W1-T15539 criterion 1: canonicalToolInput maps a worktree file to its repo-relative path and keeps an outside path absolute", () => {
  assert.deepEqual(canonicalToolInput("Read", { file_path: join(WT, "src", "a.ts"), limit: 5 }, WT), { file_path: "src/a.ts", limit: 5 });
  assert.deepEqual(canonicalToolInput("Read", { file_path: "src/./a.ts" }, WT), { file_path: "src/a.ts" });
  assert.deepEqual(canonicalToolInput("Read", { file_path: "/etc/hosts" }, WT), { file_path: "/etc/hosts" });
  assert.deepEqual(canonicalToolInput("Read", { file_path: "../outside/b.ts" }, WT), { file_path: resolve(WT, "..", "outside", "b.ts") });
  assert.notDeepEqual(canonicalToolInput("Read", { file_path: "/etc/hosts" }, WT), canonicalToolInput("Read", { file_path: "/etc/passwd" }, WT),
    "two outside files never merge");
  const notAFile = { command: "ls" };
  assert.equal(canonicalToolInput("Bash", notAFile, WT), notAFile, "a non-file tool is returned as given");
  const input = { file_path: join(WT, "a.ts") };
  assert.equal(canonicalToolInput("Read", input, undefined), input, "no worktree, no rewrite");
  assert.deepEqual(input, { file_path: join(WT, "a.ts") }, "the caller's input is never mutated");
});

test("W1-T15539 criterion 3: a Read of an absolute worktree path and of its repo-relative path share one live fingerprint", async () => {
  const absolute = { file_path: join(WT, "src", "a.ts") };
  const relative = { file_path: "src/a.ts" };
  assert.equal(toolCallFingerprint("Read", absolute, WT), toolCallFingerprint("Read", relative, WT));
  assert.notEqual(toolCallFingerprint("Read", absolute), toolCallFingerprint("Read", relative), "without a cwd the spellings differ");
  const [a, b] = await liveFingerprints([absolute, relative], WT);
  assert.equal(a, b, "the production collector, given the spawn cwd, emits one fingerprint");
  const outside = await liveFingerprints([{ file_path: "/etc/hosts" }, { file_path: "/etc/passwd" }], WT);
  assert.notEqual(outside[0], outside[1], "two outside files never merge");
});

test("W1-T15539 criterion 4: a Read through a ../ path and by its absolute path share one live fingerprint", async () => {
  const abs = resolve(WT, "..", "sibling", "c.ts");
  const through = { file_path: "../sibling/c.ts" };
  assert.equal(toolCallFingerprint("Read", through, WT), toolCallFingerprint("Read", { file_path: abs }, WT));
  const [a, b] = await liveFingerprints([through, { file_path: abs }], WT);
  assert.equal(a, b);
});

test("W1-T15539 criterion 5: the ledgered toolStepSignature and hashToolCall bytes are unchanged for a worktree Read", () => {
  const input = { file_path: join(WT, "src", "a.ts") };
  assert.equal(toolStepSignature("Read", input, WT), "Read:src/a.ts");
  assert.equal(toolStepSignature("Read", { file_path: "/etc/hosts" }, WT), "Read:<outside>");
  const expected = createHash("sha256").update(`Read\0{"file_path":${JSON.stringify(input.file_path)}}`).digest("hex");
  assert.equal(hashToolCall({ name: "Read", input }), expected, "hashToolCall keys on the raw input");
  const live = toolCallFingerprint("Bash", { command: "ls" }, WT);
  assert.match(live, /^[0-9a-f]{16}$/);
  assert.equal(toolCallFingerprint("Bash", { command: "ls" }, WT), live, "the same call repeats its fingerprint in this process");
  assert.notEqual(live, hashToolCall({ name: "Bash", input: { command: "ls" } }).slice(0, 16), "the live fingerprint is keyed to the process");
});
