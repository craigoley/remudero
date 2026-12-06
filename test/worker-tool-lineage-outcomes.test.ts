import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerToolLineage, observeWorkerToolLineage, type WorkerToolReceipt } from "#src/lib/worker-tool-lineage.js";

test("test/worker-tool-lineage-outcomes.test.ts observations never claim admission or verified completion and duplicates are distinct", () => {
  const rows: WorkerToolReceipt[] = [];
  const observer = createWorkerToolLineage({ provider: "claude", runId: "r", sink: r => rows.push(r) });
  const use = { type: "assistant", message: { id: "t", content: [{ type: "tool_use", id: "a", name: "Bash" }] } };
  const result = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a" }] } };
  observeWorkerToolLineage(observer, use);
  observeWorkerToolLineage(observer, use);
  observeWorkerToolLineage(observer, result);
  observeWorkerToolLineage(observer, result);
  observer.finish("stream-ended");
  assert.deepEqual(rows.map(r => r.state), ["attempt", "duplicate", "joined", "duplicate"]);
  assert.deepEqual(rows.map(r => r.result), ["unknown", "unknown", "success", "unknown"]);
  assert.ok(rows.every(r => r.admission === "unknown" && r.taskOutcome === "unknown"));
  assert.equal(rows.filter(r => r.result === "success").length, 1);
});

test("test/worker-tool-lineage-outcomes.test.ts provider errors and malformed outcome flags cannot become success", () => {
  const rows: WorkerToolReceipt[] = [];
  const observer = createWorkerToolLineage({ provider: "claude", runId: "r", sink: r => rows.push(r) });
  for (const [id, is_error] of [["error", true], ["malformed", "false"]]) {
    observeWorkerToolLineage(observer, { type: "assistant", message: { id: "t", content: [{ type: "tool_use", id, name: "Read" }] } });
    observeWorkerToolLineage(observer, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error }] } });
  }
  assert.equal(rows[1].result, "error");
  assert.equal(rows[3].result, "unknown");
  assert.equal(rows[3].reason, "malformed-outcome");
});

test("test/worker-tool-lineage-outcomes.test.ts codex reports executor failure separately from unknown status", () => {
  for (const [metadata, expected] of [
    [{ status: "completed", exit_code: 2 }, "error"],
    [{ status: "failed" }, "error"],
    [{ status: "completed", exit_code: 0 }, "success"],
    [{ status: "completed" }, "unknown"],
    [{ status: "in_progress", exit_code: 0 }, "unknown"],
  ] as const) {
    const rows: WorkerToolReceipt[] = [];
    const observer = createWorkerToolLineage({ provider: "codex", runId: "r", sink: r => rows.push(r) });
    observeWorkerToolLineage(observer, { type: "turn.started" });
    observeWorkerToolLineage(observer, { type: "item.started", item: { id: "a", type: "command_execution" } });
    observeWorkerToolLineage(observer, { type: "item.completed", item: { id: "a", type: "command_execution", ...metadata } });
    assert.equal(rows[1].result, expected);
    assert.equal(rows[1].admission, "unknown");
    assert.equal(rows[1].taskOutcome, "unknown");
  }
});

test("test/worker-tool-lineage-outcomes.test.ts a contradictory tool identity prevents a success claim", () => {
  const rows: WorkerToolReceipt[] = [];
  const observer = createWorkerToolLineage({ provider: "cash-chat", runId: "r", sink: r => rows.push(r) });
  for (const name of ["read_file", "write_file"]) {
    observeWorkerToolLineage(observer, { type: "tool_use", turnId: "t", id: "a", name });
  }
  observeWorkerToolLineage(observer, { type: "tool_result", turnId: "t", tool_use_id: "a", is_error: false });
  assert.equal(rows[1].reason, "ambiguous-call-id");
  assert.equal(rows[2].reason, "ambiguous-call-id");
  assert.equal(rows[2].result, "unknown");
});

test("tool error episode shadow requires continuous unique joined error evidence", () => {
  const observer = createWorkerToolLineage({ provider: "codex", runId: "r" });
  const observe = (raw: unknown) => observeWorkerToolLineage(observer, raw);
  const command = (id: string, exit_code: number | undefined) => {
    observe({ type: "item.started", item: { id, type: "command_execution" } });
    observe({ type: "item.completed", item: { id, type: "command_execution", status: "completed", exit_code } });
  };
  observe({ type: "turn.started" });
  command("error-1", 1);
  observe({ type: "item.started", item: { id: "search", type: "web_search" } });
  observe({ type: "item.completed", item: { id: "search", type: "web_search", status: "completed" } });
  command("error-2", 1);
  command("success", 0);
  command("error-3", 1);
  command("unknown", undefined);
  command("error-4", 1);
  observe({ type: "turn.completed" });
  observe({ type: "turn.started" });
  command("error-5", 1);
  observe({ type: "item.started", item: { id: "late", type: "command_execution" } });
  observe({ type: "turn.completed" });
  observe({ type: "item.completed", item: { id: "late", type: "command_execution", status: "failed" } });
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.deepEqual(summary.byTool.command_execution, { successes: 1, errors: 5, errorEpisodes: 4, longestErrorEpisode: 2 });
  assert.deepEqual(summary.byTool.web_search, { successes: 1, errors: 0, errorEpisodes: 0, longestErrorEpisode: 0 });
  assert.equal(summary.eligibleResults, 7);
  assert.equal(summary.excluded.unknown, 2);
  assert.equal(summary.window.completeness, "incomplete");
});

test("tool error episode shadow preserves healthy repeated checks", () => {
  const rows: WorkerToolReceipt[] = [];
  const observer = createWorkerToolLineage({ provider: "claude", runId: "r", sink: row => rows.push(row) });
  for (let id = 0; id < 24; id++) {
    observeWorkerToolLineage(observer, { type: "assistant", message: { id: `turn-${Math.floor(id / 3)}`, content: [
      { type: "tool_use", id: String(id), name: "Bash", input: { command: "npm run check" } },
    ] } });
    observeWorkerToolLineage(observer, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: String(id) }] } });
  }
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(rows.length, 48);
  assert.equal(summary.eligibleResults, 24);
  assert.deepEqual(summary.byTool, { Bash: { successes: 24, errors: 0, errorEpisodes: 0, longestErrorEpisode: 0 } });
  assert.equal(summary.window.completeness, "complete");
});
