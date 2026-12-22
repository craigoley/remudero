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
  const observer = createWorkerToolLineage({ provider: "cash-chat", runId: "r", sink: () => {} });
  let id = 0;
  function result(is_error: unknown, name = "read_file", turnId = "t") {
    const call = String(++id);
    observer.observe({ type: "tool_use", id: call, turnId, name });
    observer.observe({ type: "tool_result", tool_use_id: call, turnId, is_error });
  }
  result(true);
  result(false, "write_file");
  result(true);
  result(false);
  result(true);
  result("unknown");
  result(true);
  result(true, "read_file", "next-turn");
  observer.observe({ type: "tool_use", id: "lost", turnId: "next-turn", name: "read_file" });
  result(true, "read_file", "next-turn");

  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.deepEqual(summary.tools, [
    { tool: "read_file", eligibleResults: 7, successes: 1, errors: 6, episodes: 1, longestEpisode: 2 },
    { tool: "write_file", eligibleResults: 1, successes: 1, errors: 0, episodes: 0, longestEpisode: 0 },
  ]);
  assert.equal(summary.excluded.unknown, 1);
  assert.equal(summary.excluded.unfinished, 1);
  assert.equal(summary.complete, false);
});

test("tool error episode shadow counts exclusions without inflating the streak", () => {
  const observer = createWorkerToolLineage({ provider: "claude", runId: "r", sink: () => {} });
  function use(id: string, name = "Read", turn = "t") {
    observer.observe({ type: "assistant", message: { id: turn, content: [{ type: "tool_use", id, name }] } });
  }
  function fail(id: string) {
    observer.observe({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true }] } });
  }
  use("first");
  fail("first");
  use("first");
  fail("first");
  use("second");
  fail("second");
  fail("orphan");
  use("ambiguous");
  use("ambiguous", "Bash");
  fail("ambiguous");
  use("contradicted-later");
  fail("contradicted-later");
  use("contradicted-later", "Bash");
  use("unsupported", "unclassified-tool");
  fail("unsupported");
  use("");
  use("last");
  fail("last");

  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.deepEqual(summary.excluded, {
    unknown: 0, duplicateUse: 1, duplicateResult: 1, orphan: 1, ambiguous: 4,
    unsupported: 2, capacity: 0, unfinished: 1, interrupted: 0,
  });
  assert.deepEqual(summary.tools, [
    { tool: "Read", eligibleResults: 3, successes: 0, errors: 3, episodes: 0, longestEpisode: 0 },
  ]);
  assert.equal(summary.complete, false);
});

test("the shadow excludes a replay of a Codex turn envelope and its completed item", () => {
  const rows: WorkerToolReceipt[] = [];
  const observer = createWorkerToolLineage({ provider: "codex", runId: "r", sink: row => rows.push(row) });
  function failedItem(id: string) {
    const item = { id, type: "command_execution" };
    observer.observe({ type: "item.started", item });
    observer.observe({ type: "item.completed", item: { ...item, status: "failed" } });
  }
  observer.observe({ type: "thread.started", thread_id: "t" });
  observer.observe({ type: "turn.started" });
  failedItem("a");
  observer.observe({ type: "turn.completed" });
  observer.observe({ type: "turn.started" });
  failedItem("a");
  failedItem("b");
  observer.observe({ type: "item.completed", item: { id: "c", type: "dynamic_tool_call" } });
  observer.observe({ type: "item.started", item: { id: "d", type: "command_execution" } });
  observer.observe({ type: "turn.failed" });
  observer.observe({ type: "item.completed", item: { id: "d", type: "command_execution", status: "failed" } });
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(rows.filter(row => row.state === "joined").length, 4);
  assert.deepEqual(summary.excluded, {
    unknown: 1, duplicateUse: 1, duplicateResult: 1, orphan: 0, ambiguous: 0,
    unsupported: 1, capacity: 0, unfinished: 0, interrupted: 1,
  });
  assert.deepEqual(summary.tools, [
    { tool: "command_execution", eligibleResults: 2, successes: 0, errors: 2, episodes: 0, longestEpisode: 0 },
  ]);
});

test("tool error episode shadow preserves healthy repeated checks", () => {
  const observer = createWorkerToolLineage({ provider: "codex", runId: "r", sink: () => {} });
  for (let turn = 0; turn < 2; turn++) {
    observer.observe({ type: "turn.started" });
    for (let i = 0; i < 30; i++) {
      const item = { id: `${turn}-${i}`, type: "command_execution", command: "npm test" };
      observer.observe({ type: "item.started", item });
      observer.observe({ type: "item.completed", item: { ...item, status: "completed", exit_code: 0 } });
    }
    observer.observe({ type: "turn.completed" });
  }
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(summary.complete, true);
  assert.deepEqual(summary.tools, [
    { tool: "command_execution", eligibleResults: 60, successes: 60, errors: 0, episodes: 0, longestEpisode: 0 },
  ]);
});
