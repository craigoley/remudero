import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createWorkerToolLineage, observeWorkerToolLineage, type WorkerToolReceipt, WORKER_TOOL_LINEAGE_MAX_CALLS } from "#src/lib/worker-tool-lineage.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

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

test("tool error episode shadow stays bounded private and cannot stop or retry a worker", async t => {
  const secret = "tool-shadow-token /private/shadow-path private-prompt";
  const use = (id: string, turnId: string) => ({ type: "tool_use", turnId, id, name: "read_file", input: secret });
  const result = (id: string, turnId: string) => ({ type: "tool_result", turnId, tool_use_id: id, is_error: true, content: secret });
  const observer = createWorkerToolLineage({ provider: "cash-chat", runId: secret, taskId: secret, sink: () => {} });
  for (let i = 0; i < WORKER_TOOL_LINEAGE_MAX_CALLS; i++) {
    const call = `${secret}-call-${i}`;
    const turn = `${secret}-turn-${Math.floor(i / 2)}`;
    observer.observe(use(call, turn));
    observer.observe(result(call, turn));
  }
  observer.observe(use(secret, secret));
  observer.observe(result(secret, secret));
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.deepEqual(summary.incompleteReasons, ["evidence-gap", "capacity-exceeded"]);
  assert.equal(summary.excluded.capacity, 1);
  assert.equal(summary.eligibleResults, WORKER_TOOL_LINEAGE_MAX_CALLS);
  assert.equal(summary.tools[0]?.errorEpisodeLengths.length, WORKER_TOOL_LINEAGE_MAX_CALLS / 2);
  assert.ok(summary.tools[0]?.errorEpisodeLengths.every(length => length === 2));
  const serialized = JSON.stringify(summary);
  assert.ok(serialized.length < 4096);
  for (const sentinel of secret.split(" ")) assert.ok(!serialized.includes(sentinel));
  assert.match(summary.runId!, /^[a-f0-9]{64}$/);
  assert.deepEqual([summary.authority, summary.admission, summary.taskOutcome], ["observation-only", "unknown", "unknown"]);

  const root = ownedFixtureDir(t, "worker-tool-lineage-shadow").dir;
  const ledger = join(root, "state", "ledger.ndjson");
  mkdirSync(ledger, { recursive: true });
  const blocked = createWorkerToolLineage({ provider: "cash-chat", root, runId: secret });
  blocked.observe(use(secret, secret));
  blocked.observe(result(secret, secret));
  assert.deepEqual(blocked.finish("stream-ended")?.incompleteReasons, ["delivery-failed"]);
  assert.equal(blocked.delivery.state, "failed");

  const recovered = createWorkerToolLineage({ provider: "cash-chat", root, runId: secret });
  recovered.observe(use(secret, secret));
  rmdirSync(ledger);
  recovered.observe(result(secret, secret));
  const recoveredSummary = recovered.finish("stream-ended");
  const rows = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.step), ["worker.tool_lineage", "worker.tool_lineage_shadow"]);
  assert.deepEqual(rows[1].tool_lineage_shadow, recoveredSummary);
  assert.equal(recoveredSummary?.completeness, "incomplete");
  assert.deepEqual(recoveredSummary.incompleteReasons, ["delivery-failed"]);

  let writes = 0;
  const pending = createWorkerToolLineage({ provider: "cash-chat", runId: secret, sink: () => {
    writes++;
    return writes === 1 ? Promise.resolve() : new Promise(() => {});
  } });
  pending.observe(use(secret, secret));
  pending.observe(result(secret, secret));
  await Promise.resolve();
  assert.deepEqual(pending.finish("stream-ended")?.incompleteReasons, ["delivery-pending"]);
  assert.equal(writes, 2);
});

test("tool error episode shadow bounds unmatched identities and rejects results after exhaustion", () => {
  const observer = createWorkerToolLineage({ provider: "cash-chat", runId: "r", sink: () => {} });
  for (let i = 0; i <= WORKER_TOOL_LINEAGE_MAX_CALLS; i++) {
    observer.observe({ type: "tool_result", turnId: "t", tool_use_id: `orphan-${i}`, is_error: true });
  }
  observer.observe({ type: "tool_use", turnId: "t", id: "late", name: "read_file" });
  observer.observe({ type: "tool_result", turnId: "t", tool_use_id: "late", is_error: true });
  const summary = observer.finish("stream-ended");
  assert.equal(summary?.eligibleResults, 0);
  assert.equal(summary.excluded.orphan, WORKER_TOOL_LINEAGE_MAX_CALLS + 1);
  assert.equal(summary.excluded.capacity, 2);
  assert.deepEqual(summary.incompleteReasons, ["evidence-gap", "capacity-exceeded"]);
});
