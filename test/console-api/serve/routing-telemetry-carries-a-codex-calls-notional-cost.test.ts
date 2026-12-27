import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  deriveAnalyticsSnapshot,
  deriveAnalyticsSnapshotFromCheckpointedLedger,
  readAnalyticsCheckpoint,
  writeAnalyticsCheckpoint,
} from "#src/lib/analytics-route.js";
import { fixedClock } from "#src/lib/clock.js";

const ts = "2026-09-18T12:00:00.000Z";
const now = "2026-09-18T12:05:00.000Z";

function assignment(id: string, provider: string) {
  return {
    ts, step: "worker.assignment", run_id: id,
    worker_assignment: { id, selected: { provider, model: provider } },
  };
}

function terminal(id: string, provider: string, cost: number, notional?: number) {
  return {
    ts, step: "verdict", run_id: id, selection_assignment_id: id,
    provider, model: provider, total_cost_usd: cost,
    ...(notional === undefined ? {} : { notional_cost_usd: notional }),
  };
}

test("W1-T14572 criterion 1: notional price is recorded next to billed routing spend", () => {
  const codex = terminal("a", "codex", 0, 1.25);
  const claude = terminal("b", "claude", 0.5);
  const snapshot = deriveAnalyticsSnapshot([
    assignment("a", "codex"), { ...codex, step: "implement.done" }, codex,
    assignment("b", "claude"), { ...claude, step: "implement.done" }, claude,
  ], now);

  const codexBucket = snapshot.routingTelemetry.buckets.find(({ provider }) => provider === "codex");
  assert.equal(codexBucket?.totalCostUsd, 0);
  assert.equal(codexBucket?.notionalCostUsd, 1.25);
  const [day] = snapshot.routingTelemetry.daily;
  assert.equal(day?.totalCostUsd, 0.5);
  assert.equal(day?.notionalCostUsd, 1.75);
  assert.equal(snapshot.consoleV1.metrics.find(({ key }) => key === "cost.modeled.usd")?.value, 0.5);
});

test("W1-T14572 criterion 2: absent Codex prices stay unmeasured and actual Claude prices are used", () => {
  const { routingTelemetry } = deriveAnalyticsSnapshot([
    assignment("a", "codex"), terminal("a", "codex", 0),
    assignment("b", "codex"), terminal("b", "codex", 0, 0),
    assignment("c", "claude"), terminal("c", "claude", 0.5),
  ], now);

  const codex = routingTelemetry.buckets.find(({ provider }) => provider === "codex");
  const claude = routingTelemetry.buckets.find(({ provider }) => provider === "claude");
  assert.equal(codex?.notionalCostUsd, 0);
  assert.equal(codex?.unpricedNotionalRows, 1, "an observed zero is a price");
  assert.equal(codex?.unpricedCostRows, 0);
  assert.equal(claude?.notionalCostUsd, 0.5);
  assert.equal(routingTelemetry.daily[0]?.unpricedNotionalRows, 1);
});

test("routing notional totals and pending receipts survive a checkpoint round trip", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-routing-notional-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, "ledger.ndjson");
  const clock = fixedClock(Date.parse(now));
  const lines = [assignment("a", "codex"), terminal("a", "codex", 0, 1.25), terminal("b", "codex", 0, 2)];
  writeFileSync(ledger, lines.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const first = await deriveAnalyticsSnapshotFromCheckpointedLedger(root, clock);
  writeAnalyticsCheckpoint(root, first.checkpoint);
  const stored = readAnalyticsCheckpoint(root);
  assert.equal(stored?.state.routingTelemetry.pendingTerminalsByAssignmentId[0]?.[1].notionalCostUsd, 2);

  appendFileSync(ledger, JSON.stringify(assignment("b", "codex")) + "\n");
  const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(root, clock, undefined, stored);
  assert.equal(resumed.scan?.mode, "resume");
  const [bucket] = resumed.snapshot.routingTelemetry.buckets;
  assert.equal(bucket?.notionalCostUsd, 3.25);
  assert.equal(bucket?.unpricedNotionalRows, 0);
  assert.equal(resumed.snapshot.routingTelemetry.daily[0]?.notionalCostUsd, 3.25);

  assert.ok(stored);
  const routing = stored.state.routingTelemetry;
  for (const [, receipt] of [...routing.terminalsByAssignmentId, ...routing.pendingTerminalsByAssignmentId]) {
    delete receipt.notionalCostUsd;
  }
  for (const aggregate of [...routing.buckets, ...routing.days]) {
    delete aggregate.notionalCostUsd;
    delete aggregate.unpricedNotionalRows;
  }
  for (const aggregate of [...stored.snapshot.routingTelemetry.buckets, ...stored.snapshot.routingTelemetry.daily]) {
    delete aggregate.notionalCostUsd;
    delete aggregate.unpricedNotionalRows;
  }
  writeAnalyticsCheckpoint(root, stored);
  const legacyStored = readAnalyticsCheckpoint(root);
  assert.equal(legacyStored?.snapshot.routingTelemetry.buckets[0]?.unpricedNotionalRows, 1);
  assert.equal(legacyStored?.snapshot.routingTelemetry.daily[0]?.unpricedNotionalRows, 1);
  const legacy = await deriveAnalyticsSnapshotFromCheckpointedLedger(root, clock, undefined, legacyStored);
  assert.equal(legacy.scan?.mode, "resume");
  const [legacyBucket] = legacy.snapshot.routingTelemetry.buckets;
  assert.equal(legacyBucket?.notionalCostUsd, 0);
  assert.equal(legacyBucket?.unpricedNotionalRows, 2, "both the joined and pending legacy terminal are unknown");
  assert.equal(legacy.snapshot.routingTelemetry.daily[0]?.unpricedNotionalRows, 2);
});
