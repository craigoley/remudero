import assert from "node:assert/strict";
import fs, { readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { collectWorkerResult } from "#src/lib/worker.js";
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
  const root = ownedFixtureDir(t, "tool-lineage-shadow").dir;
  const secret = "shadow-private";
  let pulls = 0;
  async function* stream() {
    for (let i = 0; i < 2; i++) {
      pulls++;
      const id = `${secret}-call-${i}`;
      yield { type: "assistant", message: { id: `${secret}-turn`, content: [
        { type: "text", text: `${secret}-prompt` },
        { type: "tool_use", id, name: "Read", input: { path: `/${secret}-path`, argument: `${secret}-argument` } },
      ] } };
      yield { type: "user", message: { content: [
        { type: "tool_result", tool_use_id: id, is_error: true, content: `${secret}-output` },
      ] } };
    }
    yield { type: "result", subtype: "success", result: "done", is_error: false };
  }
  const result = await collectWorkerResult(stream(), { childEnvKeys: [], root, runId: secret, taskId: secret });
  assert.equal(result.text, "done");
  assert.equal(result.isError, false);
  assert.equal(pulls, 2);
  const row = JSON.parse(readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").at(-1)!);
  assert.equal(row.step, "worker.tool_lineage_shadow");
  assert.ok(!JSON.stringify(row).includes(secret));
  const shadow = row.tool_lineage_shadow;
  assert.deepEqual(Object.keys(shadow).sort(), [
    "admission", "completeness", "eligibleResults", "excluded", "incompleteReasons",
    "provider", "runId", "streamId", "taskOutcome", "tools", "version", "window",
  ]);
  assert.equal(shadow.admission, "unknown");
  assert.equal(shadow.taskOutcome, "unknown");
  assert.deepEqual(shadow.tools, [{ tool: "Read", successes: 0, episodeLengths: [2] }]);
  assert.match(shadow.runId, /^[a-f0-9]{64}$/);
  assert.match(row.task_id, /^[a-f0-9]{64}$/);

  const observer = createWorkerToolLineage({ provider: "cash-chat", runId: "r", sink: () => {} });
  for (let i = 0; i <= WORKER_TOOL_LINEAGE_MAX_CALLS; i++) {
    const id = `call-${i}`;
    observer.observe({ type: "tool_use", id, turnId: "t", name: "read_file" });
    if (i % 2 === 0) observer.observe(null);
    observer.observe({ type: "tool_result", tool_use_id: id, turnId: "t", is_error: true });
  }
  const capped = observer.finish("stream-ended");
  assert.equal(capped?.completeness, "incomplete");
  assert.deepEqual(capped?.incompleteReasons, ["evidence-gap", "capacity-exceeded"]);
  assert.equal(capped?.excluded.capacityExceeded, 1);
  assert.equal(capped?.excluded.orphanResults, 1);
  assert.equal(capped?.eligibleResults, WORKER_TOOL_LINEAGE_MAX_CALLS);
  assert.equal(capped?.tools[0].episodeLengths.length, WORKER_TOOL_LINEAGE_MAX_CALLS / 2);
  assert.ok(JSON.stringify(capped).length < 5_000);
});

test("tool error episode shadow reports prior and closure delivery failures", t => {
  const root = ownedFixtureDir(t, "tool-lineage-delivery").dir;
  const state = join(root, "state");
  writeFileSync(state, "blocks the ledger directory");
  const observer = createWorkerToolLineage({ provider: "cash-chat", root, runId: "r" });
  observer.observe({ type: "tool_use", id: "a", turnId: "t", name: "read_file" });
  renameSync(state, join(root, "blocker"));
  observer.observe({ type: "tool_result", tool_use_id: "a", turnId: "t", is_error: false });
  const recovered = observer.finish("stream-ended");
  assert.equal(recovered?.completeness, "incomplete");
  assert.deepEqual(recovered?.incompleteReasons, ["delivery"]);
  const rows = readFileSync(join(state, "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => r.step), ["worker.tool_lineage", "worker.tool_lineage_shadow"]);
  assert.deepEqual(rows.at(-1).tool_lineage_shadow, recovered);

  const empty = createWorkerToolLineage({ provider: "cash-chat", root: state, runId: "r" });
  writeFileSync(join(state, "state"), "blocks even a closure without prior events");
  const blocked = empty.finish("stream-ended");
  assert.equal(blocked?.completeness, "incomplete");
  assert.deepEqual(blocked?.incompleteReasons, ["delivery"]);
  assert.equal(empty.delivery.state, "failed");
});

test("tool error episode shadow records an incomplete window after a short ledger write", t => {
  const root = ownedFixtureDir(t, "tool-lineage-short-write").dir;
  const observer = createWorkerToolLineage({ provider: "cash-chat", root, runId: "r" });
  const write = t.mock.method(fs, "writeSync", () => 0);
  syncBuiltinESMExports();
  try {
    observer.observe({ type: "tool_use", id: "a", turnId: "t", name: "read_file" });
  } finally {
    write.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(observer.delivery, { state: "failed", reason: "short-write" });
  observer.observe({ type: "tool_result", tool_use_id: "a", turnId: "t", is_error: true });
  assert.deepEqual(observer.finish("stream-ended")?.incompleteReasons, ["delivery"]);
  const row = JSON.parse(readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").at(-1)!);
  assert.equal(row.step, "worker.tool_lineage_shadow");
  assert.equal(row.tool_lineage_shadow.completeness, "incomplete");
});

test("tool error episode shadow closes without waiting on undelivered receipts", async () => {
  const pending = new Promise<void>(() => {});
  let writes = 0;
  const observer = createWorkerToolLineage({
    provider: "cash-chat", runId: "r", sink: () => ++writes === 1 ? pending : Promise.resolve(),
  });
  observer.observe({ type: "tool_use", id: "a", turnId: "t", name: "read_file" });
  observer.observe({ type: "tool_result", tool_use_id: "a", turnId: "t", is_error: false });
  await Promise.resolve();
  assert.equal(observer.delivery.state, "pending");
  assert.deepEqual(observer.finish("stream-ended")?.incompleteReasons, ["delivery"]);
});

test("tool error episode shadow marks Claude EOF without a result envelope incomplete", async t => {
  const root = ownedFixtureDir(t, "tool-lineage-missing-envelope").dir;
  async function* stream() {
    yield { type: "assistant", message: { id: "t", content: [{ type: "tool_use", id: "a", name: "Read" }] } };
    yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: false }] } };
  }
  const result = await collectWorkerResult(stream(), { childEnvKeys: [], root, runId: "r" });
  assert.equal(result.outputRetention?.text.state, "absent");
  const row = JSON.parse(readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").at(-1)!);
  assert.equal(row.step, "worker.tool_lineage_shadow");
  assert.equal(row.tool_lineage_shadow.eligibleResults, 1);
  assert.deepEqual(row.tool_lineage_shadow.incompleteReasons, ["evidence-gap"]);
});
