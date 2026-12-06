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
  const results = [
    ["run_check", true], ["read_file", false], ["run_check", true], ["run_check", false],
    ["run_check", true], ["run_check", "unavailable"],
    ["run_check", true], ["read_file", true], ["run_check", true], ["run_check", true],
  ] as const;
  // All calls are outstanding together. Results arrive in reverse call order.
  for (let i = results.length - 1; i >= 0; i--) {
    observer.observe({ type: "tool_use", turnId: "t", id: String(i), name: results[i][0] });
  }
  for (const [i, [, outcome]] of results.entries()) {
    observer.observe({ type: "tool_result", turnId: "t", tool_use_id: String(i), is_error: outcome });
  }
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.deepEqual(summary.tools, [
    { tool: "run_check", eligibleResults: 7, errors: 6, successes: 1, errorEpisodeLengths: [2, 3] },
    { tool: "read_file", eligibleResults: 2, errors: 1, successes: 1, errorEpisodeLengths: [] },
  ]);
  assert.equal(summary.excluded.unknown, 1);
  assert.deepEqual(summary.incompleteReasons, ["evidence-gap"]);
  assert.equal(observer.finish("interrupted"), undefined);
});

test("tool error episode shadow counts exclusions without inflating the streak", () => {
  const observer = createWorkerToolLineage({ provider: "claude", runId: "r", sink: () => {} });
  const use = (id: string, name = "Bash") => observer.observe({
    type: "assistant", message: { id: "t", content: [{ type: "tool_use", id, name }] },
  });
  const result = (id: string, outcome: boolean, isReplay = false) => observer.observe({
    type: "user", isReplay, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: outcome }] },
  });

  use("first"); result("first", true);
  result("first", true); // exact duplicate breaks continuity without removing the first result
  use("second"); result("second", true);
  use("replay"); result("replay", false, true); // the SDK can replay a result which would otherwise join
  result("orphan", true);
  use("orphan"); result("orphan", true); // a later call cannot turn earlier orphan evidence into a fresh result
  use("conflict"); result("conflict", true);
  use("third"); result("third", true);
  result("conflict", false); // invalidate the earlier result at its original position
  use("ambiguous"); use("ambiguous", "Read"); result("ambiguous", true);
  use("unclassified", "private-plugin"); result("unclassified", true);
  use("fourth"); result("fourth", true);

  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(summary.eligibleResults, 4);
  assert.equal(summary.successes, 0);
  assert.deepEqual(summary.tools[0]?.errorEpisodeLengths, []);
  assert.deepEqual(summary.excluded, {
    unknown: 0, duplicate: 1, orphan: 1, replay: 2, ambiguous: 4, unsupported: 1,
    interrupted: 0, unfinished: 1, capacity: 0,
  });
});

test("tool error episode shadow preserves healthy repeated checks", () => {
  const observer = createWorkerToolLineage({ provider: "codex", runId: "r", sink: () => {} });
  observer.observe({ type: "turn.started" });
  for (let i = 0; i < 32; i++) {
    const item = { type: "command_execution", id: `check-${i}`, command: "npm run --silent check" };
    observer.observe({ type: "item.started", item });
    observer.observe({ type: "item.completed", item: { ...item, status: "completed", exit_code: 0 } });
  }
  observer.observe({ type: "turn.completed" });
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(summary.completeness, "complete");
  assert.equal(summary.successes, 32);
  assert.deepEqual(summary.tools, [
    { tool: "command_execution", eligibleResults: 32, errors: 0, successes: 32, errorEpisodeLengths: [] },
  ]);
});
