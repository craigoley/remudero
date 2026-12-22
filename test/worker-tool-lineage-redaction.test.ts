import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorkerToolLineage, observeWorkerToolLineage, type WorkerToolReceipt, WORKER_TOOL_LINEAGE_MAX_CALLS } from "#src/lib/worker-tool-lineage.js";

test("test/worker-tool-lineage-redaction.test.ts identifiers are encoded and only bounded metadata reaches the sink", () => {
  const rows: WorkerToolReceipt[] = [];
  const secret = "credential /private/filename echo secret";
  const observer = createWorkerToolLineage({ provider: "claude", runId: secret, taskId: secret, sink: r => rows.push(r) });
  observeWorkerToolLineage(observer, { type: "assistant", message: { id: secret, content: [{
    type: "tool_use", id: secret, name: secret, input: { command: secret, path: secret }, text: secret,
  }] } });
  observeWorkerToolLineage(observer, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: secret, content: secret }] } });
  assert.equal(rows[1].state, "joined");
  assert.equal(rows[0].tool, "other");
  assert.ok(rows.every(r => JSON.stringify(r).length < 1000));
  assert.ok(!JSON.stringify(rows).includes(secret));
  assert.match(rows[1].callId!, /^[a-f0-9]{64}$/);
  assert.match(rows[1].turnId!, /^[a-f0-9]{64}$/);
  observeWorkerToolLineage(observer, { type: "assistant", message: { id: "t", content: [{ type: "tool_use", id: "x".repeat(4097), name: "Read" }] } });
  assert.equal(rows.at(-1)?.reason, "missing-call-id");
});

test("test/worker-tool-lineage-redaction.test.ts capacity exhaustion reports unknown without evicting joins", () => {
  const rows: WorkerToolReceipt[] = [];
  const observer = createWorkerToolLineage({ provider: "cash-chat", runId: "r", sink: r => rows.push(r) });
  for (let i = 0; i <= WORKER_TOOL_LINEAGE_MAX_CALLS; i++) {
    observeWorkerToolLineage(observer, { type: "tool_use", id: "reused-id", turnId: String(i), name: "read_file" });
  }
  assert.equal(rows.at(-1)?.reason, "capacity-exceeded");
  observeWorkerToolLineage(observer, { type: "tool_result", tool_use_id: "reused-id", turnId: "0", is_error: false });
  assert.equal(rows.at(-1)?.state, "joined");
  assert.equal(rows.at(-1)?.callId, rows[0].callId);
});

test("tool error episode shadow stays bounded private and cannot stop or retry a worker", () => {
  const secret = "unique-sensitive-argument";
  const output = "unique-sensitive-tool-output";
  const cwd = "/private/reviewer-checkout";
  const observer = createWorkerToolLineage({
    provider: "claude", runId: secret, taskId: secret,
    reviewer: { cwd, recordedProofCommands: [] },
    sink: () => {},
  });
  for (let i = 0; i <= WORKER_TOOL_LINEAGE_MAX_CALLS; i++) {
    const id = `${secret}-${i}`;
    observer.observe({ type: "assistant", message: { id: secret, content: [
      { type: "tool_use", id, name: "Bash", input: { command: secret } },
    ] } });
    observer.observe({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: id, content: output, is_error: true },
    ] } });
  }
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  const serialized = JSON.stringify(summary);
  assert.ok(serialized.length < 1000);
  for (const sentinel of [secret, output, cwd]) assert.ok(!serialized.includes(sentinel), sentinel);
  assert.match(summary.runId!, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(summary).sort(),
    ["admission", "closure", "complete", "delivery", "excluded", "provider", "runId", "streamId", "taskOutcome", "tools", "version", "window"]);
  assert.equal(summary.admission, "unknown");
  assert.equal(summary.taskOutcome, "unknown");
  assert.equal(summary.complete, false);
  assert.equal(summary.excluded.capacity, 1);
  assert.equal(summary.excluded.orphan, 1);
  assert.deepEqual(summary.tools, [{
    tool: "Bash", eligibleResults: WORKER_TOOL_LINEAGE_MAX_CALLS, successes: 0, errors: WORKER_TOOL_LINEAGE_MAX_CALLS,
    episodes: 1, longestEpisode: WORKER_TOOL_LINEAGE_MAX_CALLS,
  }]);
  assert.equal(observer.finish("interrupted"), undefined);
});

test("shadow closure reports failed delivery when the default ledger recovers or remains blocked", () => {
  for (const recover of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "rmd-tool-shadow-delivery-"));
    const state = join(root, "state");
    writeFileSync(state, "blocks ledger creation");
    const observer = createWorkerToolLineage({ provider: "cash-chat", runId: "r", root });
    observer.observe({ type: "tool_use", turnId: "t", id: "a", name: "read_file" });
    if (recover) renameSync(state, join(root, "blocker"));
    observer.observe({ type: "tool_result", turnId: "t", tool_use_id: "a", is_error: false });
    const summary = observer.finish("stream-ended");
    assert.ok(summary);
    assert.equal(summary.complete, false);
    assert.equal(summary.delivery, "failed");
    assert.equal(observer.delivery.state, "failed");
    assert.equal(observer.finish("stream-ended"), undefined);
    if (recover) {
      const rows = readFileSync(join(state, "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(rows.length, 2);
      assert.deepEqual(rows[1].tool_lineage_shadow, summary);
    }
  }
});

test("shadow closure distinguishes pending delivery from a complete observation", () => {
  const observer = createWorkerToolLineage({
    provider: "cash-chat", runId: "r", sink: () => new Promise(() => {}),
  });
  observer.observe({ type: "tool_use", turnId: "t", id: "a", name: "read_file" });
  observer.observe({ type: "tool_result", turnId: "t", tool_use_id: "a", is_error: false });
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(summary.complete, false);
  assert.equal(summary.delivery, "pending");
  assert.equal(summary.tools[0].successes, 1);
});

test("the default ledger records one closure even when no tools ran", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-tool-shadow-empty-"));
  const observer = createWorkerToolLineage({ provider: "claude", runId: "r", root });
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(summary.complete, true);
  assert.deepEqual(summary.tools, []);
  assert.equal(observer.finish("stream-ended"), undefined);
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].tool_lineage_shadow, summary);
});
