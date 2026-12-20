import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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

test("test/worker-tool-lineage-redaction.test.ts tool error episode shadow stays bounded private and cannot stop or retry a worker", () => {
  const argument = "PRIVATE_ARGUMENT_DO_NOT_LOG";
  const output = "PRIVATE_OUTPUT_DO_NOT_LOG";
  const identifier = "PRIVATE_IDENTIFIER_DO_NOT_LOG";
  const cwd = "/PRIVATE_CWD_DO_NOT_LOG";
  const prose = "PRIVATE_PROSE_DO_NOT_LOG";
  const root = mkdtempSync(join(tmpdir(), "rmd-lineage-shadow-"));
  const observer = createWorkerToolLineage({ provider: "claude", root, runId: identifier, taskId: identifier,
    reviewer: { cwd, recordedProofCommands: [] } });
  observer.observe({ type: "assistant", message: { id: identifier, content: [
    { type: "text", text: prose },
    { type: "tool_use", id: identifier, name: "Bash", input: { command: `echo ${argument}`, path: cwd } },
  ] } });
  observer.observe({ type: "user", message: { content: [
    { type: "tool_result", tool_use_id: identifier, is_error: true, content: output },
  ] } });
  const summary = observer.finish("stream-ended");
  assert.ok(summary);
  assert.equal(observer.finish("interrupted"), undefined);
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.step), ["worker.tool_lineage", "worker.tool_lineage", "worker.tool_lineage_shadow"]);
  assert.equal(rows[0].tool_lineage.cwd, cwd);
  assert.deepEqual(rows[2].tool_lineage_shadow, summary);
  const closure = JSON.stringify(rows[2]);
  assert.ok(closure.length < 1500);
  for (const secret of [argument, output, identifier, cwd, prose]) assert.ok(!closure.includes(secret), secret);
  assert.equal(summary.authority, "observation-only");
  assert.equal(summary.admission, "unknown");
  assert.equal(summary.taskOutcome, "unknown");
  assert.equal(summary.eligibleResults, 1);
  assert.deepEqual(Object.keys(summary).sort(), [
    "admission", "authority", "byTool", "completeness", "eligibleResults", "excluded", "lineageDelivery",
    "provider", "runId", "streamId", "taskOutcome", "version", "window",
  ]);

  const busy = createWorkerToolLineage({ provider: "cash-chat", runId: "r", sink: () => {} });
  for (let i = 0; i <= WORKER_TOOL_LINEAGE_MAX_CALLS; i++) {
    busy.observe({ type: "tool_use", turnId: "t", id: String(i), name: "run_check" });
    if (i > 0) busy.observe({ type: "tool_result", turnId: "t", tool_use_id: String(i), is_error: true });
  }
  busy.observe({ type: "tool_result", turnId: "t", tool_use_id: "0", is_error: true });
  const capped = busy.finish("interrupted");
  assert.ok(capped);
  assert.equal(capped.eligibleResults, WORKER_TOOL_LINEAGE_MAX_CALLS - 1);
  assert.equal(capped.byTool[0].longestEpisode, WORKER_TOOL_LINEAGE_MAX_CALLS - 1);
  assert.equal(capped.completeness, "incomplete");
  assert.equal(capped.excluded.capacity, 1);
  assert.equal(capped.excluded.orphanResults, 1);
  assert.equal(capped.excluded.unknown, 1);
  assert.equal(capped.excluded.interrupted, 1);
  assert.ok(JSON.stringify(capped).length < 1500);
});

test("test/worker-tool-lineage-redaction.test.ts shadow closure reports failed or pending delivery as unknown", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-lineage-recovered-"));
  const blocked = join(root, "state");
  writeFileSync(blocked, "blocks the ledger directory");
  const recovering = createWorkerToolLineage({ provider: "cash-chat", runId: "r", root });
  const use = { type: "tool_use", turnId: "t", id: "c", name: "read_file" };
  recovering.observe(use);
  unlinkSync(blocked);
  recovering.observe({ type: "tool_result", turnId: "t", tool_use_id: "c", is_error: false });
  const recovered = recovering.finish("stream-ended");
  assert.ok(recovered);
  assert.equal(recovered.completeness, "incomplete");
  assert.equal(recovered.lineageDelivery, "unknown");
  const rows = readFileSync(join(blocked, "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.step), ["worker.tool_lineage", "worker.tool_lineage_shadow"]);
  assert.deepEqual(rows[1].tool_lineage_shadow, recovered);

  const closureBlocked = createWorkerToolLineage({ provider: "cash-chat", runId: "r", root: join(root, "state", "ledger.ndjson") });
  const failedClosure = closureBlocked.finish("stream-ended");
  assert.ok(failedClosure);
  assert.equal(failedClosure.completeness, "incomplete");
  assert.equal(failedClosure.lineageDelivery, "unknown");
  assert.equal(closureBlocked.delivery.state, "failed");

  let settle!: () => void;
  const pending = new Promise<void>(resolve => { settle = resolve; });
  const asynchronous = createWorkerToolLineage({ provider: "cash-chat", runId: "r",
    sink: (row: WorkerToolReceipt) => row.state === "attempt" ? pending : Promise.resolve() });
  asynchronous.observe(use);
  asynchronous.observe({ type: "tool_result", turnId: "t", tool_use_id: "c", is_error: false });
  await Promise.resolve();
  const unsettled = asynchronous.finish("stream-ended");
  assert.ok(unsettled);
  assert.equal(unsettled.completeness, "incomplete");
  assert.equal(unsettled.lineageDelivery, "unknown");
  settle();
  await pending;
});
