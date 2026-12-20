import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerToolLineage, observeWorkerToolLineage, type WorkerToolReceipt } from "#src/lib/worker-tool-lineage.js";

test("test/worker-tool-lineage-joins.test.ts real IDs join multiple tools and shared message fragments", () => {
  const receipts: WorkerToolReceipt[] = [];
  const observer = createWorkerToolLineage({ provider: "claude", runId: "run-a", sink: r => receipts.push(r) });
  for (const [id, name] of [["a", "Bash"], ["b", "Read"], ["c", "Bash"]]) {
    observeWorkerToolLineage(observer, { type: "assistant", message: { id: "turn-1", content: [{ type: "tool_use", id, name }] } });
  }
  observeWorkerToolLineage(observer, { type: "user", message: { content: [
    { type: "tool_result", tool_use_id: "c", is_error: true },
    { type: "tool_result", tool_use_id: "a" },
    { type: "tool_result", tool_use_id: "b" },
  ] } });
  const results = receipts.filter(r => r.state === "joined");
  assert.deepEqual(results.map(r => [r.tool, r.result]), [["Bash", "error"], ["Bash", "success"], ["Read", "success"]]);
  assert.equal(results[0].callId, receipts[2].callId);
  assert.equal(results[1].callId, receipts[0].callId);
  assert.equal(results[2].callId, receipts[1].callId);
  assert.equal(new Set(receipts.map(r => r.turnId)).size, 1);
});

test("test/worker-tool-lineage-joins.test.ts calls cannot join across runs or turns", () => {
  const a: WorkerToolReceipt[] = [], b: WorkerToolReceipt[] = [];
  const first = createWorkerToolLineage({ provider: "claude", runId: "first", sink: r => a.push(r) });
  const second = createWorkerToolLineage({ provider: "claude", runId: "second", sink: r => b.push(r) });
  const use = { type: "assistant", message: { id: "turn-a", content: [{ type: "tool_use", id: "same", name: "Read" }] } };
  observeWorkerToolLineage(first, use);
  observeWorkerToolLineage(second, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "same" }] } });
  assert.equal(b[0].state, "orphan-result");
  assert.equal(b[0].runId, null);
  observeWorkerToolLineage(second, use);
  assert.notEqual(a[0].runId, b[1].runId);
  observeWorkerToolLineage(first, { ...use, message: { ...use.message, id: "turn-b" } });
  observeWorkerToolLineage(first, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "same" }] } });
  assert.equal(a.at(-1)?.reason, "ambiguous-call-id");
  assert.equal(a.at(-1)?.result, "unknown");
});

test("test/worker-tool-lineage-joins.test.ts codex item IDs and cash call IDs retain observed turn scope", () => {
  for (const provider of ["codex", "cash-chat", "cash-responses", "cash-claude"] as const) {
    const rows: WorkerToolReceipt[] = [];
    const observer = createWorkerToolLineage({ provider, runId: "r", sink: r => rows.push(r) });
    if (provider === "codex") {
      observeWorkerToolLineage(observer, { type: "turn.started" });
      observeWorkerToolLineage(observer, { type: "item.started", item: { id: "item-1", type: "command_execution", status: "in_progress" } });
      observeWorkerToolLineage(observer, { type: "item.completed", item: { id: "item-1", type: "command_execution", status: "completed", exit_code: 0 } });
    } else {
      observeWorkerToolLineage(observer, { type: "tool_use", turnId: "request-1", id: "call-1", name: "read_file" });
      observeWorkerToolLineage(observer, { type: "tool_result", turnId: "request-1", tool_use_id: "call-1", is_error: false });
    }
    assert.equal(rows[1].state, "joined", provider);
    assert.equal(rows[1].result, "success", provider);
    assert.equal(rows[1].callId, rows[0].callId);
    assert.equal(rows[1].turnId, rows[0].turnId);
    assert.equal(rows[1].provider, provider);
  }
});

test("test/worker-tool-lineage-joins.test.ts separate spawns in one run never share pending calls", () => {
  const rows: WorkerToolReceipt[] = [];
  const options = { provider: "claude", runId: "same-run", sink: (r: WorkerToolReceipt) => rows.push(r) };
  const first = createWorkerToolLineage(options), second = createWorkerToolLineage(options);
  observeWorkerToolLineage(first, { type: "assistant", message: { id: "t", content: [{ type: "tool_use", id: "a", name: "Read" }] } });
  observeWorkerToolLineage(second, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a" }] } });
  assert.equal(rows[1].state, "orphan-result");
  assert.notEqual(rows[0].streamId, rows[1].streamId);
  first.finish("stream-ended");
  assert.equal(rows[2].state, "unfinished");
});

test("test/worker-tool-lineage-joins.test.ts an ID reused in explicit provider turns joins only that turn", () => {
  const rows: WorkerToolReceipt[] = [];
  const observer = createWorkerToolLineage({ provider: "cash-chat", runId: "r", sink: r => rows.push(r) });
  for (const turnId of ["first", "second"]) {
    observeWorkerToolLineage(observer, { type: "tool_use", id: "same-call", turnId, name: "read_file" });
  }
  for (const turnId of ["second", "first"]) {
    observeWorkerToolLineage(observer, { type: "tool_result", tool_use_id: "same-call", turnId, is_error: false });
  }
  assert.equal(rows[2].state, "joined");
  assert.equal(rows[3].state, "joined");
  assert.equal(rows[2].turnId, rows[1].turnId);
  assert.equal(rows[3].turnId, rows[0].turnId);
  assert.notEqual(rows[2].turnId, rows[3].turnId);
});

test("test/worker-tool-lineage-joins.test.ts tool error episode shadow requires continuous unique joined error evidence", () => {
  const options = { provider: "cash-chat", runId: "same-run", sink: () => {} };
  const first = createWorkerToolLineage(options);
  const restarted = createWorkerToolLineage(options);
  const otherProvider = createWorkerToolLineage({ ...options, provider: "cash-responses" });
  const otherRun = createWorkerToolLineage({ ...options, runId: "other-run" });
  const call = (observer: typeof first, id: string, name: string, is_error: unknown, turnId = "t") => {
    observer.observe({ type: "tool_use", turnId, id, name });
    observer.observe({ type: "tool_result", turnId, tool_use_id: id, is_error });
  };
  call(first, "a", "run_check", true);
  call(restarted, "a", "run_check", true);
  call(otherProvider, "a", "run_check", true);
  call(otherRun, "a", "run_check", true);
  call(first, "b", "read_file", false);
  call(first, "c", "run_check", true);
  call(first, "d", "run_check", true);
  call(first, "e", "run_check", false);
  call(first, "f", "run_check", true);
  call(first, "gap", "read_file", "unknown-outcome");
  call(first, "g", "run_check", true);
  first.observe({ type: "tool_use", turnId: "t", id: "unfinished", name: "read_file" });
  call(first, "h", "run_check", true);
  call(first, "a", "run_check", true, "next-turn");
  call(first, "i", "run_check", true, "next-turn");
  const summary = first.finish("stream-ended");
  assert.ok(summary);
  assert.equal(summary.eligibleResults, 10);
  assert.equal(summary.excluded.unknown, 1);
  assert.equal(summary.excluded.unfinished, 1);
  assert.deepEqual(summary.byTool, [
    { tool: "run_check", successes: 1, errors: 8, episodes: 2, episodeErrors: 5, longestEpisode: 3 },
    { tool: "read_file", successes: 1, errors: 0, episodes: 0, episodeErrors: 0, longestEpisode: 0 },
  ]);
  for (const observer of [restarted, otherProvider, otherRun]) {
    const isolated = observer.finish("stream-ended");
    assert.ok(isolated);
    assert.notEqual(isolated.streamId, summary.streamId);
    assert.equal(isolated.eligibleResults, 1);
    assert.deepEqual(isolated.byTool, [
      { tool: "run_check", successes: 0, errors: 1, episodes: 0, episodeErrors: 0, longestEpisode: 0 },
    ]);
  }
});

test("test/worker-tool-lineage-joins.test.ts codex replays and results outside an observed turn are excluded from shadow evidence", () => {
  const observer = createWorkerToolLineage({ provider: "codex", runId: "r", sink: () => {} });
  const item = { type: "command_execution", id: "item_0" };
  const failed = { ...item, status: "failed", exit_code: 1 };
  observer.observe({ type: "turn.started" });
  observer.observe({ type: "item.started", item });
  observer.observe({ type: "item.completed", item: failed });
  observer.observe({ type: "turn.completed" });
  observer.observe({ type: "turn.started" });
  observer.observe({ type: "item.started", item });
  observer.observe({ type: "item.completed", item: failed });
  observer.observe({ type: "item.started", item: { ...item, id: "item_1" } });
  observer.observe({ type: "item.started", item: { ...item, id: "item_2" } });
  observer.observe({ type: "item.completed", item: { ...failed, id: "item_2", type: "file_change" } });
  observer.observe({ type: "item.started", item: { ...item, id: "item_3" } });
  observer.observe({ type: "thread.started", thread_id: "restarted-thread" });
  observer.observe({ type: "item.completed", item: { ...failed, id: "item_3" } });
  observer.observe({ type: "turn.completed" });
  observer.observe({ type: "item.completed", item: { ...failed, id: "item_1" } });
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(summary.eligibleResults, 1);
  assert.equal(summary.excluded.replays, 2);
  assert.equal(summary.excluded.ambiguous, 1);
  assert.equal(summary.excluded.unknown, 2);
  assert.equal(summary.completeness, "incomplete");
});

test("test/worker-tool-lineage-joins.test.ts delayed Claude results cannot start an episode after a turn boundary", () => {
  const rows: WorkerToolReceipt[] = [];
  const observer = createWorkerToolLineage({ provider: "claude", runId: "r", sink: row => rows.push(row) });
  observer.observe({ type: "assistant", message: { id: "first", content: ["a", "b", "c"].map(id => ({
    type: "tool_use", id, name: "WebFetch",
  })) } });
  const result = (id: string) => observer.observe({ type: "user", message: { content: [
    { type: "tool_result", tool_use_id: id, is_error: true },
  ] } });
  result("a");
  observer.observe({ type: "assistant", message: { id: "next", content: [{ type: "text", text: "the next turn" }] } });
  result("b");
  result("c");
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(rows.filter(row => row.state === "joined" && row.result === "error").length, 3);
  assert.equal(summary.eligibleResults, 1);
  assert.equal(summary.excluded.unknown, 2);
  assert.deepEqual(summary.byTool, [
    { tool: "WebFetch", successes: 0, errors: 1, episodes: 0, episodeErrors: 0, longestEpisode: 0 },
  ]);
});
