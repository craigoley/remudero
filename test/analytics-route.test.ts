import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import type { ServerResponse } from "node:http";
import {
  ANALYTICS_COLLECTION_STARTED_AT,
  ANALYTICS_SCOPE_NOTE,
  buildAnalyticsRoute,
  createAnalyticsSnapshotCache,
  deriveAnalyticsSnapshot,
  deriveAnalyticsSnapshotFromCheckpointedLedger,
  deriveAnalyticsSnapshotFromLedger,
  deriveAnalyticsSnapshotFromStream,
  writeAnalyticsCheckpoint,
  type AnalyticsSnapshot,
} from "#src/lib/analytics-route.js";
import { fiveLedgerBackedHistoricalSeries, generateFiveLedgerBackedHistoricalSeries } from "#src/lib/analytics-timeseries.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { clockFromIsoFn, fixedClock } from "#src/lib/clock.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { selectCodexModel } from "#src/lib/worker-provider.js";
import { terminalVerdictFields } from "#src/run-task.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function tmpStateDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeGzArchive(stateDir: string, name: string, lines: string[]): void {
  writeFileSync(join(stateDir, name), gzipSync(Buffer.from(lines.join("\n") + "\n", "utf8")));
}

function writePlainArchive(stateDir: string, name: string, lines: string[]): void {
  writeFileSync(join(stateDir, name), lines.join("\n") + "\n");
}

function writeLive(stateDir: string, lines: string[]): void {
  writeFileSync(join(stateDir, "ledger.ndjson"), lines.join("\n") + "\n");
}

test("W1-T4081 follow-up historical evidence remains distinct from active candidates", () => {
  const models = ["gpt-5.6-luna", "gpt-5.6-terra"];
  const ts = "2026-09-18T12:00:00.000Z";
  const snapshot = deriveAnalyticsSnapshot(models.flatMap((model, index) => {
    const id = `assignment-${index}`;
    return [
      { step: "worker.assignment", ts, run_id: id,
        worker_assignment: { version: 1, id, selected: { provider: "codex", model, effort: "low" } } },
      { step: "verdict", ts, run_id: id, selection_assignment_id: id, served_model: model, success: true },
    ];
  }), "2026-09-18T12:05:00.000Z");
  assert.deepEqual(snapshot.routingTelemetry.buckets.map((bucket) => [
    bucket.assignedModel, bucket.assignments, bucket.terminalResults, bucket.successes,
  ]).sort(), models.map((model) => [model, 1, 1, 1]));

  const { capabilities } = loadMounts(mountsPath(REPO_ROOT));
  assert.ok(capabilities);
  const visible = models.map(id => ({ id, supportedReasoningEfforts: [{ reasoningEffort: "low" }] }));
  const limits = { rateLimitsByLimitId: { codex: { limitId: "codex", primary: { usedPercent: 20, windowDurationMins: 300 } } } };
  const config = { root: REPO_ROOT, claudeBin: "/unused" };
  for (const requested of ["haiku", "sonnet", "opus"]) {
    const selected = selectCodexModel(visible, limits, config, requested, "low", capabilities);
    assert.equal(selected.model, undefined, requested);
    assert.equal(selected.readable, false, requested);
    assert.deepEqual(selected.modelDecision?.options.map((option) => [option.id, option.reason]).sort(),
      models.map((model) => [model, "unmapped"]), requested);
  }
});

test("historical analytics: five ledger-backed top-level series preserve explicit gap points", () => {
  const series = fiveLedgerBackedHistoricalSeries();
  assert.deepEqual(generateFiveLedgerBackedHistoricalSeries(), series);
  assert.equal(series.length, 5);
  assert.deepEqual(series.map((entry) => entry.id), ["ledger-1", "ledger-2", "ledger-3", "ledger-4", "ledger-5"]);
  assert.ok(series.every((entry) => entry.points.length === 5));
  assert.ok(series.every((entry) => entry.points.every((point) => point.value === null && point.gap === true)));
  assert.deepEqual(series[0]?.points.map((point) => point.note), [
    "pre-collection",
    "explicit-gap",
    "partial-gap",
    "unreadable",
    "not-collected",
  ]);
});

test("W1-T3762 criterion 1: the terminal verdict receipt carries the assignment join key and worker outcome instead of treating task verdict as model success", () => {
  const receipt = terminalVerdictFields({
    model: "gpt-5.6-luna",
    servedModel: "gpt-5.6-luna",
    selectionAssignmentId: "assignment-1",
    tokens: { input: 100, output: 25, cacheRead: 0, cacheCreation: 0 },
    workerDurationMs: 1500,
    costUsd: 0,
    isError: false,
  } as WorkerResult);

  assert.deepEqual(receipt, {
    model: "gpt-5.6-luna",
    served_model: "gpt-5.6-luna",
    selection_assignment_id: "assignment-1",
    tokens: { input: 100, output: 25, cacheRead: 0, cacheCreation: 0 },
    worker_duration_ms: 1500,
    total_cost_usd: 0,
    spend_role: "restated",
    success: true,
  });
});

test("W1-T3762: terminal receipt keeps the existing clean post-envelope success rule while rejecting API errors and usage refusals", () => {
  const base = {
    model: "gpt-5.6-luna",
    servedModel: "gpt-5.6-luna",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    costUsd: 0,
    isError: true,
    subtype: "success",
  } as WorkerResult;

  assert.equal(
    terminalVerdictFields({ ...base, apiError: false }).success,
    true,
    "the existing verdict classifier treats a post-envelope non-API iterator error as clean success",
  );
  assert.equal(
    terminalVerdictFields({ ...base, apiError: true }).success,
    false,
    "an API error remains an unsuccessful worker call despite its success envelope",
  );
  assert.equal(
    terminalVerdictFields({ ...base, apiError: false, usageRefusal: { matched: "usage limit" } }).success,
    false,
    "a usage refusal outranks the envelope subtype",
  );
});

// ── falsifier (v), direction 1: the rotation union must equal the single-file aggregate ───────

test("streamed analytics: rows split across the live file and TWO rotation archives aggregate identically to one file", async () => {
  const split = tmpStateDir("rmd-analytics-split-");
  const single = tmpStateDir("rmd-analytics-single-");
  try {
    writeGzArchive(split, "ledger.2026-07-01T00-00-00-000Z.ndjson.gz", [
      '{"ts":"2026-07-01T00:00:00.000Z","task_id":"W1-T1","run_id":"R1","step":"run.start"}',
    ]);
    writePlainArchive(split, "ledger.2026-07-02T00-00-00-000Z.ndjson", [
      '{"ts":"2026-07-02T00:00:00.000Z","task_id":"W1-T2","run_id":"R2","step":"run.start"}',
    ]);
    writeLive(split, ['{"ts":"2026-08-01T00:00:00.000Z","task_id":"W1-T3","run_id":"R3","step":"run.start"}']);

    writeLive(single, [
      '{"ts":"2026-07-01T00:00:00.000Z","task_id":"W1-T1","run_id":"R1","step":"run.start"}',
      '{"ts":"2026-07-02T00:00:00.000Z","task_id":"W1-T2","run_id":"R2","step":"run.start"}',
      '{"ts":"2026-08-01T00:00:00.000Z","task_id":"W1-T3","run_id":"R3","step":"run.start"}',
    ]);

    const clock = fixedClock(Date.parse("2026-08-01T01:00:00.000Z"));
    const splitSnapshot = await deriveAnalyticsSnapshotFromLedger(split, clock);
    const singleSnapshot = await deriveAnalyticsSnapshotFromLedger(single, clock);
    assert.equal(splitSnapshot.noTerminalTaskCount, 3, "one run.start from each of gzip, plain, and live is reached");
    assert.deepEqual(splitSnapshot, singleSnapshot, "the union reaches every row the equivalent single-file corpus reaches");
  } finally {
    rmSync(split, { recursive: true, force: true });
    rmSync(single, { recursive: true, force: true });
  }
});

// ── falsifier (v), direction 2: dedupe is on the FULL LINE, never ts+task_id ───────────────────

test("streamed analytics: distinct same-ts rows survive while a byte-identical archive replay collapses", async () => {
  const dir = tmpStateDir("rmd-analytics-dedupe-");
  try {
    // Two rows that are genuinely DIFFERENT events (different `step`) but share the SAME ts and
    // the SAME pseudo task_id — the rejected key this task's rationale names ("ts+task_id
    // collapsed simultaneous DAEMON rows") would wrongly treat these as ONE row.
    const status = '{"ts":"2026-08-01T00:00:00.000Z","task_id":"CLI","run_id":"CLI-1","step":"cli.invoked","verb":"status"}';
    writeLive(dir, [
      status,
      '{"ts":"2026-08-01T00:00:00.000Z","task_id":"CLI","run_id":"CLI-2","step":"cli.invoked","verb":"sweep"}',
      '{"ts":"2026-08-01T00:00:05.000Z","task_id":"CLI","run_id":"CLI-3","step":"cli.invoked","verb":"doctor"}',
    ]);

    // And a genuine BYTE-IDENTICAL repeat (the real union-overlap case: the same physical line
    // observed once in an archive and once in the live file) must still collapse to one, not grow
    // the count to four.
    writeGzArchive(dir, "ledger.2026-07-01T00-00-00-000Z.ndjson.gz", [
      status,
    ]);
    const snapshot = await deriveAnalyticsSnapshotFromLedger(dir, fixedClock(Date.parse("2026-08-01T01:00:00.000Z")));
    assert.deepEqual(
      snapshot.invocationsByVerb,
      { status: 1, sweep: 1, doctor: 1 },
      "same-ts distinct invocations survive and the byte-identical status replay counts once",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("streamed analytics: a state dir with ZERO rotations is not a refusal", async () => {
  const dir = tmpStateDir("rmd-analytics-fresh-instance-");
  try {
    writeLive(dir, ['{"ts":"2026-08-14T00:00:00.000Z","task_id":"CLI","run_id":"CLI-1","step":"cli.invoked","verb":"status"}']);
    const snapshot = await deriveAnalyticsSnapshotFromLedger(dir, fixedClock(Date.parse("2026-08-14T01:00:00.000Z")));
    assert.deepEqual(snapshot.invocationsByVerb, { status: 1 }, "a fresh instance's live row is still measured");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unit test: operator-agent memory refresh includes rotated and live ledger rows", async () => {
  const dir = tmpStateDir("rmd-analytics-agent-memory-");
  try {
    const proposal = {
      proposalId: "operator-agent:repo:scale:queue-pressure",
      repo: "owner/repo",
      proposalText: "Increase the worker pool for owner/repo.",
      confidence: 0.96,
      reasoning: "The queue and p50 latency crossed the conservative threshold together.",
      category: "scale",
      status: "pending",
      createdAt: "2026-08-01T00:00:00.000Z",
      expiresAt: "2026-09-01T00:00:00.000Z",
      evidence: [{ label: "Queued tasks", value: "8", source: "run-ledger", observedAt: "2026-08-01T00:00:00.000Z", freshness: "verified" }],
    };
    writeGzArchive(dir, "ledger.2026-08-01T00-00-00-000Z.ndjson.gz", [JSON.stringify({
      step: "panel.operator_agent_proposal",
      proposal,
    })]);
    writeLive(dir, [JSON.stringify({
      step: "panel.operator_agent_settings",
      settings: { enabled: false, confidenceThreshold: 0.95 },
      updatedAt: "2026-08-14T00:00:00.000Z",
    })]);

    const snapshot = await deriveAnalyticsSnapshotFromLedger(dir, fixedClock(Date.parse("2026-08-14T01:00:00.000Z")));
    assert.equal(snapshot.operatorAgentMemory.state, "ready");
    assert.deepEqual(snapshot.operatorAgentMemory.rows.map((row) => row.step), [
      "panel.operator_agent_proposal",
      "panel.operator_agent_settings",
    ]);
    assert.equal(Object.keys(snapshot).includes("operatorAgentMemory"), false, "memory is process-owned, not a second analytics wire field");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unit test: legacy analytics snapshots receive an empty ready memory read model before freezing", async () => {
  const observed = deriveAnalyticsSnapshot([], "2026-08-14T01:00:00.000Z");
  // Checkpoints written before W1-T4001 have no process-owned memory property. Recreate that
  // wire shape by spreading the non-enumerable field away, then let the cache compatibility path
  // attach the empty ready read model before publication.
  const legacy = { ...observed, operatorAgentMemory: undefined } as unknown as AnalyticsSnapshot;
  const cache = createAnalyticsSnapshotCache({
    stateDir: "/unused",
    readSnapshot: async () => legacy,
    schedule: () => ({ unref() {}, cancel() {} }),
  });

  await cache.refresh();
  const published = cache.current();
  assert.equal(published.operatorAgentMemory.state, "ready");
  assert.deepEqual(published.operatorAgentMemory.rows, []);
  assert.equal(Object.prototype.propertyIsEnumerable.call(published, "operatorAgentMemory"), false);
});

test("streamed analytics: a corrupt archive is skipped, best-effort, never a crash", async () => {
  const dir = tmpStateDir("rmd-analytics-corrupt-");
  try {
    writeFileSync(join(dir, "ledger.2026-07-01T00-00-00-000Z.ndjson.gz"), "not actually gzip");
    writeLive(dir, ['{"ts":"2026-08-01T00:00:00.000Z","task_id":"CLI","run_id":"CLI-1","step":"cli.invoked","verb":"status"}']);
    const snapshot = await deriveAnalyticsSnapshotFromLedger(dir, fixedClock(Date.parse("2026-08-01T01:00:00.000Z")));
    assert.deepEqual(snapshot.invocationsByVerb, { status: 1 }, "the live row still reads even though the corrupt archive could not be opened");
    assert.equal(snapshot.benchmarkEvidence.reason, "ledger-source-unreadable", "quality cannot claim a complete corpus from a partial archive read");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── deriveAnalyticsSnapshot: the four operator questions ────────────────────────────────────

test("deriveAnalyticsSnapshot: question 1 — invocation counts per verb, from cli.invoked rows only", () => {
  const snap = deriveAnalyticsSnapshot(
    [
      { step: "cli.invoked", verb: "status" },
      { step: "cli.invoked", verb: "status" },
      { step: "cli.invoked", verb: "sweep" },
      { step: "run.start", task_id: "W1-T1" }, // a different step — must not pollute the counts
    ],
    "2026-08-14T00:00:00.000Z",
  );
  assert.deepEqual(snap.invocationsByVerb, { status: 2, sweep: 1 });
  assert.equal(snap.invocationsUnmeasuredBefore, undefined, "the signal IS present here, so no unmeasured marker");
});

test("deriveAnalyticsSnapshot: invocationsUnmeasuredBefore renders, never a false zero, when no cli.invoked row exists anywhere", () => {
  const snap = deriveAnalyticsSnapshot([{ step: "run.start", task_id: "W1-T1" }], "2026-08-14T00:00:00.000Z");
  assert.deepEqual(snap.invocationsByVerb, {}, "empty, not fabricated");
  assert.equal(snap.invocationsUnmeasuredBefore, ANALYTICS_COLLECTION_STARTED_AT, "an empty {} alone would misread as zero calls");
});

test("deriveAnalyticsSnapshot: question 2 — worker rows grouped by lane and model, cost summed off total_cost_usd (never the cost_usd typo)", () => {
  const snap = deriveAnalyticsSnapshot(
    [
      { step: "implement.done", lane: "run-task", model: "sonnet", total_cost_usd: 1.5, cost_usd: 999 },
      { step: "implement.done", lane: "run-task", model: "sonnet", total_cost_usd: 0.5 },
      { step: "implement.done", lane: "triage", model: "opus", total_cost_usd: 2 },
      { step: "run.start", task_id: "W1-T1" }, // no `model` field at all — not a worker row
    ],
    "2026-08-14T00:00:00.000Z",
  );
  const runTaskSonnet = snap.workersByLaneModel.find((b) => b.lane === "run-task" && b.model === "sonnet");
  assert.ok(runTaskSonnet, "run-task/sonnet bucket must exist");
  assert.equal(runTaskSonnet?.count, 2);
  assert.equal(runTaskSonnet?.totalCostUsd, 2, "1.5 + 0.5 off total_cost_usd — the bogus cost_usd field must never be read");
  const triageOpus = snap.workersByLaneModel.find((b) => b.lane === "triage" && b.model === "opus");
  assert.equal(triageOpus?.count, 1);
  assert.equal(snap.workersByLaneModel.length, 2, "the non-worker run.start row must not create a third bucket");
});

test("deriveAnalyticsSnapshot: a pre-W1-T477 worker row with no lane field groups under 'unknown', not dropped", () => {
  const snap = deriveAnalyticsSnapshot(
    [{ step: "verdict", model: "sonnet", total_cost_usd: 1 }],
    "2026-08-14T00:00:00.000Z",
  );
  assert.equal(snap.workersByLaneModel.length, 1);
  assert.equal(snap.workersByLaneModel[0].lane, "unknown");
});

test("W1-T3762 criterion 1: routing telemetry joins the immutable assignment to its terminal receipt without copying a configured model into served-model evidence", () => {
  const snap = deriveAnalyticsSnapshot(
    [
      { step: "run.start", run_id: "R1", type: "implement" },
      {
        step: "worker.assignment",
        run_id: "R1",
        worker_assignment: {
          version: 1,
          id: "assignment-1",
          selected: { provider: "codex", model: "gpt-5.6-luna", effort: "high" },
          routing: { mode: "multi-provider", selectionPath: "auction" },
        },
      },
      {
        step: "implement.done",
        run_id: "R1",
        selection_assignment_id: "assignment-1",
        served_model: "gpt-5.6-luna",
        tokens: { input: 900 },
      },
      {
        step: "verdict",
        run_id: "R1",
        selection_assignment_id: "assignment-1",
        verdict: "merged",
        success: true,
        served_model: "gpt-5.6-luna",
        worker_duration_ms: 1500,
        total_cost_usd: 0,
        tokens: { input: 100, output: 25, cacheRead: 0, cacheCreation: 0 },
        ts: "2026-09-18T12:00:00.000Z",
      },
    ],
    "2026-09-18T12:05:00.000Z",
  );

  assert.equal(snap.routingTelemetry.assignmentsObserved, 1);
  assert.equal(snap.routingTelemetry.evidenceState, "observed");
  assert.equal(snap.routingTelemetry.terminalResultsObserved, 1);
  assert.equal(snap.routingTelemetry.assignmentsWithoutTerminalResult, 0);
  assert.deepEqual(snap.routingTelemetry.buckets, [
    {
      provider: "codex",
      assignedModel: "gpt-5.6-luna",
      taskType: "implement",
      routingRule: "multi-provider:auction",
      assignments: 1,
      terminalResults: 1,
      successes: 1,
      failures: 0,
      totalTokens: 125,
      totalDurationMs: 1500,
      totalCostUsd: 0,
      unpricedCostRows: 0,
      notionalCostUsd: 0,
      unpricedNotionalRows: 1,
      fallbackReasons: [],
    },
  ]);
  assert.deepEqual(snap.routingTelemetry.daily, [{ day: "2026-09-18", terminalResults: 1, totalTokens: 125, totalCostUsd: 0, unpricedCostRows: 0, notionalCostUsd: 0, unpricedNotionalRows: 1 }]);
});

test("W1-T3762 criterion 2: routing telemetry names incomplete joins instead of inventing a success, a cost, or a provider receipt", () => {
  const snap = deriveAnalyticsSnapshot(
    [
      {
        step: "worker.assignment",
        run_id: "R2",
        worker_assignment: {
          version: 1,
          id: "assignment-2",
          selected: { provider: "codex", model: "gpt-5.6-luna", effort: "medium" },
          routing: { mode: "multi-provider", preferenceBypass: { provider: "codex", reason: "higher headroom" } },
        },
      },
      {
        step: "verdict",
        selection_assignment_id: "missing-assignment",
        success: true,
        total_cost_usd: 99,
      },
    ],
    "2026-09-18T12:05:00.000Z",
  );

  assert.equal(snap.routingTelemetry.assignmentsObserved, 1);
  assert.equal(snap.routingTelemetry.evidenceState, "observed");
  assert.equal(snap.routingTelemetry.terminalResultsObserved, 0);
  assert.equal(snap.routingTelemetry.terminalResultsWithoutAssignment, 1);
  assert.equal(snap.routingTelemetry.assignmentsWithoutTerminalResult, 1);
  const bucket = snap.routingTelemetry.buckets[0];
  assert.deepEqual(bucket?.fallbackReasons, []);
  assert.equal(bucket?.terminalResults, 0, "an assignment without a receipt is not reported as a completed call");
});

test("W1-T3762: routing fallbacks are counted and a populated telemetry snapshot is frozen before cache publication", async () => {
  const populated = deriveAnalyticsSnapshot(
    [
      { step: "panel.manual_approved", task_id: "W1-T-cache", task_class: "chore", origin: "operator" },
      { step: "run.start", run_id: "R3", type: "implement" },
      {
        step: "worker.assignment",
        run_id: "R3",
        worker_assignment: {
          version: 1,
          id: "assignment-3",
          selected: { provider: "codex", model: "gpt-5.6-luna", effort: "medium" },
          routing: {
            mode: "multi-provider",
            selectionPath: "auction",
            preferenceBypass: { provider: "codex", reason: "higher headroom" },
          },
        },
      },
      {
        step: "verdict",
        run_id: "R3",
        selection_assignment_id: "assignment-3",
        success: false,
        served_model: "gpt-5.6-terra",
        ts: "2026-09-18T12:00:00.000Z",
      },
    ],
    "2026-09-18T12:05:00.000Z",
  );
  assert.deepEqual(populated.routingTelemetry.buckets[0]?.fallbackReasons, [
    { reason: "provider-preference-bypass", count: 1 },
    { reason: "provider-served-different-model", count: 1 },
  ]);

  const cache = createAnalyticsSnapshotCache({
    stateDir: "/unused",
    readSnapshot: async () => populated,
    schedule: () => ({ unref() {}, cancel() {} }),
  });
  await cache.refresh();
  const published = cache.current();
  const bucket = published.routingTelemetry.buckets[0]!;
  assert.ok(Object.isFrozen(bucket.fallbackReasons[0]), "fallback rows are immutable after publication");
  assert.ok(Object.isFrozen(bucket.fallbackReasons), "fallback list is immutable after publication");
  assert.ok(Object.isFrozen(bucket), "routing bucket is immutable after publication");
  const decisionClass = published.consoleV1.operatorAgent.decisions.classes[0]!;
  assert.ok(Object.isFrozen(decisionClass.taskIds), "operator decision task ids are immutable after publication");
  assert.ok(Object.isFrozen(decisionClass.actorIds), "operator decision actor ids are immutable after publication");
  assert.ok(Object.isFrozen(decisionClass), "operator decision classes are immutable after publication");
});

test("deriveAnalyticsSnapshot: question 3 — run.start-to-verdict join per run_id, no-terminal counted explicitly, never dropped", () => {
  const snap = deriveAnalyticsSnapshot(
    [
      { step: "run.start", run_id: "R1", task_id: "W1-T1", ts: "2026-08-14T00:00:00.000Z" },
      { step: "verdict", run_id: "R1", task_id: "W1-T1", ts: "2026-08-14T00:05:00.000Z" },
      { step: "run.start", run_id: "R2", task_id: "W1-T2", ts: "2026-08-14T01:00:00.000Z" },
      // R2 never gets a verdict line — a gate-side merge / no-terminal run, per the rationale.
      { step: "retro.start", run_id: "RETRO-1", task_id: "RETRO", ts: "2026-08-14T02:00:00.000Z" },
      { step: "verdict", run_id: "RETRO-1", task_id: "RETRO", ts: "2026-08-14T02:05:00.000Z" },
    ],
    "2026-08-14T03:00:00.000Z",
  );
  assert.equal(snap.taskDurationsMs.length, 1, "only R1 has BOTH a run.start and a verdict line");
  assert.equal(snap.taskDurationsMs[0].runId, "R1");
  assert.equal(snap.taskDurationsMs[0].durationMs, 5 * 60 * 1000);
  assert.equal(snap.noTerminalTaskCount, 1, "R2 is counted, never silently dropped");
  // RETRO-1's verdict has no run.start (retro self-ledgers "retro.start", a different step) — its
  // verdict is correctly excluded from this join rather than miscounted.
});

test("deriveAnalyticsSnapshot: question 4 — worker duration grouped by lane, unmeasured-before when the signal is absent", () => {
  const measured = deriveAnalyticsSnapshot(
    [
      { step: "verdict", lane: "run-task", worker_duration_ms: 1000 },
      { step: "verdict", lane: "run-task", worker_duration_ms: 3000 },
      { step: "verdict", lane: "triage", worker_duration_ms: 2000 },
    ],
    "2026-08-14T00:00:00.000Z",
  );
  const runTask = measured.workerDurationsByLane.find((b) => b.lane === "run-task");
  assert.equal(runTask?.count, 2);
  assert.equal(runTask?.totalDurationMs, 4000);
  assert.equal(runTask?.avgDurationMs, 2000);
  assert.equal(measured.workerDurationsUnmeasuredBefore, undefined);

  const unmeasured = deriveAnalyticsSnapshot([{ step: "verdict", lane: "run-task", model: "sonnet" }], "2026-08-14T00:00:00.000Z");
  assert.deepEqual(unmeasured.workerDurationsByLane, []);
  assert.equal(unmeasured.workerDurationsUnmeasuredBefore, ANALYTICS_COLLECTION_STARTED_AT);
});

test("deriveAnalyticsSnapshot: the scope note and asOf always ride the payload", () => {
  const snap = deriveAnalyticsSnapshot([], "2026-08-14T00:00:00.000Z");
  assert.equal(snap.measures, ANALYTICS_SCOPE_NOTE);
  assert.equal(snap.asOf, "2026-08-14T00:00:00.000Z");
});

test("deriveAnalyticsSnapshotFromLedger streams a replaying rotation union to the identical snapshot", async () => {
  const dir = tmpStateDir("rmd-analytics-stream-");
  const now = "2026-08-14T03:00:00.000Z";
  try {
    const invoked = '{"ts":"2026-08-14T00:00:00.000Z","task_id":"CLI","run_id":"CLI-1","step":"cli.invoked","verb":"status"}';
    const started = '{"ts":"2026-08-14T00:01:00.000Z","task_id":"W1-T1","run_id":"R1","step":"run.start"}';
    const stepUp = '{"ts":"2026-08-14T00:01:30.000Z","task_id":"W1-T1","run_id":"R1","step":"implement.step_up","to":"opus"}';
    const assignment = '{"ts":"2026-08-14T00:01:45.000Z","task_id":"W1-T1","run_id":"R1","step":"worker.assignment","worker_assignment":{"id":"assignment-checkpoint","selected":{"provider":"claude","model":"claude-sonnet-4"},"routing":{"capabilityPreference":{"capability":"frontier","provider":"claude"}}}}';
    const verdict = '{"ts":"2026-08-14T00:03:00.000Z","task_id":"W1-T1","run_id":"R1","step":"verdict","lane":"run-task","model":"sonnet","total_cost_usd":1.5,"worker_duration_ms":2000}';
    writeGzArchive(dir, "ledger.2026-08-14T00-05-00-000Z.ndjson.gz", [invoked, started, stepUp, assignment, verdict]);
    writeLive(dir, [invoked, verdict]);

    const materialized = readLedgerUnionRecordsSync(dir, { dedupe: true }).rows;
    const expected = deriveAnalyticsSnapshot(materialized, now);
    const actual = await deriveAnalyticsSnapshotFromLedger(dir, fixedClock(Date.parse(now)));

    assert.deepEqual(actual, expected, "streaming changes retention, not any of the four analytics answers");

    const first = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, fixedClock(Date.parse(now)));
    assert.equal(first.snapshot.benchmarkEvidence.assignments, 1);
    writeAnalyticsCheckpoint(dir, first.checkpoint);
    const resumedLine = '{"ts":"2026-08-14T00:04:00.000Z","task_id":"W1-T2","run_id":"R2","step":"run.start"}';
    writeLive(dir, [invoked, verdict, resumedLine]);
    const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(
      dir,
      fixedClock(Date.parse("2026-08-14T03:01:00.000Z")),
      undefined,
      first.checkpoint,
    );
    const fullAfterResume = await deriveAnalyticsSnapshotFromLedger(dir, fixedClock(Date.parse("2026-08-14T03:01:00.000Z")));
    assert.deepEqual(resumed.snapshot, fullAfterResume, "the checkpointed replay remains identical after a live-tail append");
    assert.deepEqual(resumed.snapshot.benchmarkEvidence, fullAfterResume.benchmarkEvidence, "quality counters also resume without losing the archived assignment");

    const legacy = JSON.parse(JSON.stringify(first.checkpoint)) as typeof first.checkpoint;
    delete legacy.state.routingTelemetry.benchmarkVersion;
    delete legacy.state.routingTelemetry.benchmarkCounters;
    const rebuilt = await deriveAnalyticsSnapshotFromCheckpointedLedger(
      dir, fixedClock(Date.parse("2026-08-14T03:01:00.000Z")), undefined, legacy,
    );
    assert.equal(rebuilt.snapshot.benchmarkEvidence.assignments, 1, "an old checkpoint must replay the archived assignment once for honest coverage");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runAnalyticsHeapChild(retainCorpus: boolean, inheritCoverage = false) {
  const script = `
    import assert from "node:assert/strict";
    import { deriveAnalyticsSnapshotFromStream } from "./src/lib/analytics-route.js";
    import { fixedClock } from "./src/lib/clock.js";
    if (!${inheritCoverage}) {
      assert.equal(process.env.NODE_V8_COVERAGE, undefined, "heap test child must start without NODE_V8_COVERAGE");
    }
    async function* rows() {
      const retained = [];
      for (let i = 0; i < 20000; i += 1) {
        const row = { step: "irrelevant", payload: Buffer.alloc(8192, i % 251).toString("hex") + i };
        if (${retainCorpus}) retained.push(row);
        yield row;
      }
      yield { step: "cli.invoked", verb: "status" };
    }
    const snapshot = await deriveAnalyticsSnapshotFromStream(rows(), fixedClock(Date.parse("2026-08-14T03:00:00.000Z")));
    if (snapshot.invocationsByVerb.status !== 1) process.exit(2);
  `;
  return spawnSync(
    process.execPath,
    ["--max-old-space-size=192", "--import", "tsx", "--input-type=module", "--eval", script],
    // Node reinjects the parent's coverage variable if the child env omits the key.
    { cwd: process.cwd(), encoding: "utf8", timeout: 30_000,
      env: { ...process.env, NODE_V8_COVERAGE: inheritCoverage ? process.env.NODE_V8_COVERAGE : undefined } },
  );
}

test("W1-T13376 criterion 1: deriveAnalyticsSnapshotFromStream does not retain a response-irrelevant corpus", () => {
  const run = runAnalyticsHeapChild(false);
  assert.ifError(run.error);
  assert.equal(
    run.status,
    0,
    `a 313 MiB logical input must fit a 192 MiB heap when it is folded rather than retained\n${run.stderr}`,
  );
});

test("W1-T13057 pins the cause of the intermittent failure", (t) => {
  const coverageDir = tmpStateDir("rmd-analytics-heap-coverage-");
  t.after(() => rmSync(coverageDir, { recursive: true, force: true }));
  setProcessEnv(t, { NODE_V8_COVERAGE: coverageDir });

  const run = runAnalyticsHeapChild(false);
  assert.ifError(run.error);
  assert.equal(run.status, 0, `the heap-bound fold must complete with parent coverage configured\n${run.stderr}`);
});

test("W1-T14560 pins the cause of the intermittent failure", (t) => {
  const coverageDir = tmpStateDir("rmd-analytics-heap-order-");
  t.after(() => rmSync(coverageDir, { recursive: true, force: true }));
  setProcessEnv(t, { NODE_V8_COVERAGE: coverageDir });

  const inherited = runAnalyticsHeapChild(false, true);
  assert.ifError(inherited.error);
  assert.notEqual(inherited.status, 0);
  assert.match(inherited.stderr, /JavaScript heap out of memory/,
    "coverage enabled before spawning must reproduce heap exhaustion even without retaining rows");

  const isolated = runAnalyticsHeapChild(false);
  assert.ifError(isolated.error);
  assert.equal(isolated.status, 0,
    `the same fold must fit the unchanged heap cap after excluding inherited coverage\n${isolated.stderr}`);
  assert.equal(process.env.NODE_V8_COVERAGE, coverageDir, "the parent remains under coverage");
});

test("W1-T13376 criterion 2: retaining the same corpus exceeds the heap cap", () => {
  const run = runAnalyticsHeapChild(true);
  assert.ifError(run.error);
  assert.match(run.stderr, /JavaScript heap out of memory/, "retaining the corpus must exhaust the 192 MiB heap");
});

test("deriveAnalyticsSnapshotFromStream stamps asOf after the stream has been consumed", async () => {
  let phase = "before";
  async function* rows(): AsyncGenerator<Record<string, unknown>> {
    yield { step: "cli.invoked", verb: "status" };
    phase = "after";
  }

  const snapshot = await deriveAnalyticsSnapshotFromStream(rows(), clockFromIsoFn(() => phase));

  assert.equal(snapshot.asOf, "after", "streaming preserves the old route's post-read asOf boundary");
});

test("W1-T3794 criterion 2: the four operator signal families are composed under one versioned console-v1 response without changing routing policy", () => {
  const snapshot = deriveAnalyticsSnapshot(
    [
      { step: "review.posted", task_id: "W1-T1", proof_exec: ["executed_pass", "executed_fail"] },
      { step: "panel.manual_approved", task_id: "W1-T1", task_class: "chore", origin: "operator" },
      { step: "automerge.armed", task_id: "W1-T2", task_class: "chore" },
      {
        step: "capacity.snapshot",
        repo: "repo-x",
        configured_capacity: 2,
        admitted_lanes: 2,
        active_workers: 2,
        queued_work: 3,
        window_start: "2026-08-14T00:00:00.000Z",
        window_end: "2026-08-14T00:05:00.000Z",
      },
      { step: "run.start", run_id: "route-1", type: "chore", ts: "2026-08-14T00:00:00.000Z" },
      {
        step: "worker.assignment",
        run_id: "route-1",
        worker_assignment: {
          id: "assignment-1",
          selected: { provider: "codex", model: "gpt-5.6-luna" },
          routing: { mode: "default" },
        },
      },
      {
        step: "verdict",
        selection_assignment_id: "assignment-1",
        success: true,
        model: "gpt-5.6-luna",
        tokens: { input: 10, output: 5, cacheRead: 0, cacheCreation: 0 },
        total_cost_usd: 0.01,
        ts: "2026-08-14T00:00:01.000Z",
        run_id: "route-1",
      },
    ],
    "2026-08-14T00:10:00.000Z",
  );

  assert.equal(snapshot.consoleV1.operatorAgent.version, "operator-agent-v1");
  assert.equal(snapshot.consoleV1.operatorAgent.proof.status, "measured");
  assert.equal(snapshot.consoleV1.operatorAgent.outcomes.status, "not-collected");
  assert.equal(snapshot.consoleV1.operatorAgent.decisions.status, "measured");
  assert.equal(snapshot.consoleV1.operatorAgent.capacity.status, "measured");
  assert.equal(snapshot.consoleV1.operatorAgent.capacity.measurements[0]?.recommendation, "scale-up");
  assert.equal(snapshot.routingTelemetry.version, "routing-v1");
  assert.equal(snapshot.routingTelemetry.assignmentsObserved, 1);
});

test("W1-T3794 criterion 3: unavailable, unmeasurable, and below-floor sources remain explicit and never become healthy zeros", () => {
  const snapshot = deriveAnalyticsSnapshot(
    [
      { step: "review.posted", task_id: "W1-T3" },
      { step: "panel.manual_approved", task_id: "W1-T4", task_class: "feature" },
      { step: "capacity.snapshot", repo: "repo-y", queued_work: 4 },
    ],
    "2026-08-14T00:10:00.000Z",
    {
      operatorAgentOutcomes: {
        signal: "task-outcomes",
        status: "measured",
        policy: { windowDays: 14, overlapRuleDescription: "fixture" },
        minPopulationFloor: 5,
        classes: [
          {
            verdictClass: "full-pass",
            total: 2,
            revertedCount: 0,
            followupFixedCount: 0,
            revertRate: null,
            followupFixRate: null,
            lanes: "review",
            rateRefusedReason: "below-population-floor",
            taskIds: ["W1-T3", "W1-T4"],
          },
        ],
        unmeasurable: [],
        unmeasurableByCause: {
          "no-head-sha": 0,
          "no-review-posted": 0,
          "merge-sha-unrecoverable": 0,
          "git-history-unavailable": 0,
        },
        armsSeen: 2,
        armsClassified: 2,
      },
    },
  );

  const agent = snapshot.consoleV1.operatorAgent;
  assert.equal(agent.proof.status, "not-collected");
  assert.equal(agent.proof.denominator, null);
  assert.equal(agent.proof.unmeasurable[0]?.cause, "missing-proof-exec");
  assert.equal(agent.outcomes.classes[0]?.revertRate, null);
  assert.equal(agent.outcomes.classes[0]?.rateRefusedReason, "below-population-floor");
  assert.equal(agent.decisions.status, "not-collected");
  assert.equal(agent.decisions.unmeasurable[0]?.cause, "missing-actor");
  assert.equal(agent.capacity.status, "not-collected");
  assert.ok(agent.capacity.unavailable[0]?.missing.includes("missing-configured-capacity"));
});

// ── the route itself ─────────────────────────────────────────────────────────────────────────

test("GET /v1/analytics is read-scoped and answers 200 from its process-owned snapshot", async () => {
  const expected = deriveAnalyticsSnapshot(
    [{ step: "cli.invoked", verb: "status" }, { step: "cli.invoked", verb: "sweep" }],
    "2026-08-14T00:00:00.000Z",
  );
  const route = buildAnalyticsRoute({ currentSnapshot: () => expected });
    assert.equal(route.method, "GET");
    assert.equal(route.path, "/v1/analytics");
    assert.equal(route.scope, "read", "read-scoped: the console's own aggregate, no write surface");

    let status = 0;
    let body = "";
    const res = {
      writeHead(code: number) {
        status = code;
      },
      end(chunk: string) {
        body = chunk;
      },
    } as unknown as ServerResponse;
    await route.handler({} as never, res, { params: {} });

    assert.equal(status, 200);
    const parsed = JSON.parse(body) as AnalyticsSnapshot;
    assert.deepEqual(parsed, expected, "the route returns the already-derived process value without a reader capability");
});

test("analytics route serves benchmark quality beside routing telemetry", async () => {
  const snapshot = deriveAnalyticsSnapshot([
    { step: "run.start", run_id: "private-run", task_class: "src", risk: "low", type: "implement" },
    {
      step: "worker.assignment", run_id: "private-run",
      worker_assignment: {
        id: "private-assignment",
        requested: { model: "model-a" },
        selected: { provider: "codex", model: "model-a", effort: "medium", accountLabel: "private-account" },
        routing: { mode: "multi-provider" },
      },
    },
    { step: "implement.done", selection_assignment_id: "private-assignment", model: "model-a", total_cost_usd: 999 },
    {
      step: "verdict", selection_assignment_id: "private-assignment", model: "model-a", success: true,
      served_model: "model-a", billing_mode: "api", total_cost_usd: 0.25, worker_duration_ms: 120,
      tokens: { input: 20, output: 5, cacheRead: 0, cacheCreation: 0 },
    },
  ], "2026-09-25T20:00:00.000Z");
  const route = buildAnalyticsRoute({ currentSnapshot: () => snapshot });
  let status = 0;
  let body = "";
  const res = {
    writeHead(code: number) { status = code; },
    end(chunk: string) { body = chunk; },
  } as unknown as ServerResponse;
  await route.handler({ url: "/v1/analytics?projectionVersion=benchmark-quality-v1" } as never, res, { params: {} });
  assert.equal(route.scope, "read");
  assert.equal(status, 200);
  const quality = JSON.parse(body) as AnalyticsSnapshot["benchmarkEvidence"];
  assert.equal(quality.version, "benchmark-quality-v1");
  assert.equal(quality.joinedTerminalOutcomes, 1);
  assert.equal(quality.accounting.apiRequestCostUsd, 0.25);
  assert.equal(quality.coverage.taskClass.observed, 1);
  assert.equal(quality.coverage.risk.observed, 1);
  assert.doesNotMatch(body, /private-run|private-assignment|private-account|999/);
  assert.equal(snapshot.routingTelemetry.buckets[0]?.totalCostUsd, 0.25, "routing-v1 still observes only the terminal");
  assert.doesNotMatch(JSON.stringify(snapshot), /benchmarkEvidence/, "the full payload stays byte-slim");
});

test("benchmark quality joins terminal evidence exactly once across archived and live replay", async () => {
  const dir = tmpStateDir("benchmark-quality-union-");
  try {
    const assignment = JSON.stringify({
      step: "worker.assignment", run_id: "private-run", ts: "2026-09-25T19:00:00.000Z",
      worker_assignment: { id: "a", requested: { model: "model-a" }, selected: { provider: "codex", model: "model-a", effort: "medium" }, routing: { mode: "multi-provider" } },
    });
    const terminal = JSON.stringify({
      step: "verdict", run_id: "private-run", selection_assignment_id: "a", model: "model-a", success: true,
      served_model: "model-a", tokens: { input: 2, output: 1 }, billing_mode: "api",
      total_cost_usd: 0.01, worker_duration_ms: 100, ts: "2026-09-25T19:01:00.000Z",
    });
    writeGzArchive(dir, "ledger.2026-09-25T19-00-00-000Z.ndjson.gz", [assignment]);
    writePlainArchive(dir, "ledger.2026-09-25T19-01-00-000Z.ndjson", [assignment]);
    writeLive(dir, [
      JSON.stringify({ step: "implement.done", selection_assignment_id: "a", model: "model-a", total_cost_usd: 99 }),
      terminal,
      JSON.stringify({ ...JSON.parse(terminal), total_cost_usd: 900, ts: "2026-09-25T19:02:00.000Z" }),
    ]);
    const { snapshot } = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, fixedClock(Date.parse("2026-09-25T20:00:00.000Z")));
    assert.equal(snapshot.benchmarkEvidence.assignments, 1);
    assert.equal(snapshot.benchmarkEvidence.sourceRows.assignments, 1, "byte-identical archive replay was removed by the existing union");
    assert.equal(snapshot.benchmarkEvidence.joinedTerminalOutcomes, 1);
    assert.equal(snapshot.benchmarkEvidence.duplicates.terminalRows, 1);
    assert.equal(snapshot.benchmarkEvidence.accounting.apiRequestCostUsd, 0.01, "neither an intermediate row nor a second verdict can overwrite the first terminal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("benchmark quality reports an unreadable archive as unavailable, not an empty healthy cohort", async () => {
  const dir = tmpStateDir("benchmark-quality-corrupt-");
  try {
    writeFileSync(join(dir, "ledger.2026-09-25T19-00-00-000Z.ndjson.gz"), "not gzip");
    writeLive(dir, [JSON.stringify({ step: "worker.assignment", worker_assignment: { id: "a", selected: { provider: "codex", model: "model-a" }, routing: { mode: "claude-only" } } })]);
    const { snapshot } = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, fixedClock(Date.parse("2026-09-25T20:00:00.000Z")));
    assert.equal(snapshot.benchmarkEvidence.state, "unavailable");
    assert.equal(snapshot.benchmarkEvidence.reason, "ledger-source-unreadable");
    assert.equal(snapshot.routingTelemetry.assignmentsObserved, 1, "existing routing telemetry stays best effort");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("benchmark quality refuses a malformed archived ledger source", async () => {
  const dir = tmpStateDir("benchmark-quality-malformed-");
  try {
    const assignment = JSON.stringify({ ts: "2026-09-25T19:00:00.000Z", step: "worker.assignment",
      worker_assignment: { id: "a", selected: { provider: "codex", model: "model-a" }, routing: { mode: "multi-provider" } } });
    writeGzArchive(dir, "ledger.2026-09-25T19-01-00-000Z.ndjson.gz", [assignment, "{broken", "[]"]);
    writePlainArchive(dir, "ledger.2026-09-25T19-02-00-000Z.ndjson", ["{broken"]);
    writeLive(dir, [JSON.stringify({ ts: "2026-09-25T19:02:00.000Z", step: "daemon.tick" })]);
    const snapshot = await deriveAnalyticsSnapshotFromLedger(dir, fixedClock(Date.parse("2026-09-25T20:00:00.000Z")));
    assert.equal(snapshot.benchmarkEvidence.state, "unavailable");
    assert.equal(snapshot.benchmarkEvidence.reason, "ledger-source-malformed");
    assert.deepEqual(snapshot.benchmarkEvidence.sourceQuality, {
      malformedRows: 3, malformedSources: 2, byForm: { gzip: 2, plain: 1, live: 0 }, liveTornTailRows: 0,
    });
    assert.equal(snapshot.routingTelemetry.assignmentsObserved, 1, "operational telemetry still reads valid rows");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("benchmark quality refuses an unreadable live source beside a readable archive", async () => {
  const dir = tmpStateDir("benchmark-quality-live-unreadable-");
  try {
    const assignment = JSON.stringify({ ts: "2026-09-25T19:00:00.000Z", step: "worker.assignment",
      worker_assignment: { id: "a", selected: { provider: "codex", model: "model-a" }, routing: { mode: "multi-provider" } } });
    writeGzArchive(dir, "ledger.2026-09-25T19-01-00-000Z.ndjson.gz", [assignment]);
    const livePath = join(dir, "ledger.ndjson");
    mkdirSync(livePath);
    const clock = fixedClock(Date.parse("2026-09-25T20:00:00.000Z"));
    const direct = await deriveAnalyticsSnapshotFromLedger(dir, clock);
    assert.equal(direct.benchmarkEvidence.reason, "ledger-live-unreadable");
    assert.equal(direct.routingTelemetry.assignmentsObserved, 1, "archive rows remain available to operational readers");
    const checkpointed = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock);
    assert.equal(checkpointed.snapshot.benchmarkEvidence.reason, "ledger-live-unreadable");
    rmSync(livePath, { recursive: true });
    writeLive(dir, [JSON.stringify({ ts: "2026-09-25T19:02:00.000Z", step: "daemon.tick" })]);
    const repaired = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, checkpointed.checkpoint);
    assert.equal(repaired.snapshot.benchmarkEvidence.state, "observed");
    assert.equal(repaired.snapshot.benchmarkEvidence.assignments, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analytics checkpoint remembers malformed archive evidence across resume", async () => {
  const dir = tmpStateDir("benchmark-quality-malformed-checkpoint-");
  try {
    const archive = "ledger.2026-09-25T19-01-00-000Z.ndjson.gz";
    const assignment = JSON.stringify({ ts: "2026-09-25T19:00:00.000Z", step: "worker.assignment",
      worker_assignment: { id: "a", selected: { provider: "codex", model: "model-a" }, routing: { mode: "multi-provider" } } });
    writeGzArchive(dir, archive, [assignment, "{broken"]);
    writeLive(dir, [JSON.stringify({ ts: "2026-09-25T19:02:00.000Z", step: "daemon.tick" })]);
    const clock = fixedClock(Date.parse("2026-09-25T20:00:00.000Z"));
    const first = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock);
    assert.equal(first.snapshot.benchmarkEvidence.reason, "ledger-source-malformed");
    appendFileSync(join(dir, "ledger.ndjson"), `${JSON.stringify({ ts: "2026-09-25T19:03:00.000Z", step: "daemon.tick" })}\n`);
    const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, first.checkpoint);
    assert.equal(resumed.snapshot.benchmarkEvidence.reason, "ledger-source-malformed");
    assert.equal(resumed.snapshot.benchmarkEvidence.sourceQuality?.malformedRows, 1);
    const legacy = JSON.parse(JSON.stringify(first.checkpoint)) as typeof first.checkpoint;
    delete legacy.state.routingTelemetry.malformedSources;
    const migrated = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, legacy);
    assert.equal(migrated.snapshot.benchmarkEvidence.reason, "ledger-source-malformed",
      "a pre-audit checkpoint must force a full source scan, not silently inherit a healthy claim");
    const corrupt = JSON.parse(JSON.stringify(first.checkpoint)) as typeof first.checkpoint;
    delete (corrupt.state as Partial<typeof corrupt.state>).routingTelemetry;
    const rebuilt = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, corrupt);
    assert.equal(rebuilt.snapshot.benchmarkEvidence.reason, "ledger-source-malformed",
      "a structurally incomplete checkpoint must fall back to the full union, not throw or claim healthy data");
    writeGzArchive(dir, archive, [assignment]);
    const repaired = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, resumed.checkpoint);
    assert.equal(repaired.snapshot.benchmarkEvidence.state, "observed", "a changed archive forces a full re-audit");
    assert.equal(repaired.snapshot.benchmarkEvidence.sourceQuality, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analytics checkpoint resumes a completed live torn tail without inventing a source repair", async () => {
  const dir = tmpStateDir("benchmark-quality-live-tail-");
  try {
    const complete = `${JSON.stringify({ ts: "2026-09-25T19:00:00.000Z", step: "daemon.tick" })}\n`;
    writeFileSync(join(dir, "ledger.ndjson"), complete + '{"ts":"2026-09-25T19:01:00.000Z","step":"worker.assignment","worker_assignment":');
    const clock = fixedClock(Date.parse("2026-09-25T20:00:00.000Z"));
    const first = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock);
    assert.equal(first.snapshot.benchmarkEvidence.reason, "ledger-live-torn-tail");
    assert.equal(first.checkpoint.source.liveOffset, Buffer.byteLength(complete));
    appendFileSync(join(dir, "ledger.ndjson"), '{"id":"a","selected":{"provider":"codex","model":"model-a"}}}\n');
    const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, first.checkpoint);
    assert.equal(resumed.snapshot.benchmarkEvidence.state, "observed");
    assert.equal(resumed.snapshot.benchmarkEvidence.assignments, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analytics checkpoint re-audits a malformed live row when it rotates", async () => {
  const dir = tmpStateDir("benchmark-quality-live-rotation-");
  try {
    const assignment = JSON.stringify({ ts: "2026-09-25T19:00:00.000Z", step: "worker.assignment",
      worker_assignment: { id: "a", selected: { provider: "codex", model: "model-a" }, routing: { mode: "multi-provider" } } });
    writeLive(dir, ["{broken", assignment]);
    const clock = fixedClock(Date.parse("2026-09-25T20:00:00.000Z"));
    const first = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock);
    assert.deepEqual(first.snapshot.benchmarkEvidence.sourceQuality?.byForm, { gzip: 0, plain: 0, live: 1 });
    writeGzArchive(dir, "ledger.2026-09-25T19-01-00-000Z.ndjson.gz", ["{broken", assignment]);
    writeLive(dir, [JSON.stringify({ ts: "2026-09-25T19:02:00.000Z", step: "daemon.tick" })]);
    const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, first.checkpoint);
    assert.equal(resumed.snapshot.benchmarkEvidence.reason, "ledger-source-malformed");
    assert.deepEqual(resumed.snapshot.benchmarkEvidence.sourceQuality?.byForm, { gzip: 1, plain: 0, live: 0 },
      "one physical bad row cannot remain charged to both old live and new archive sources");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("benchmark quality direct ledger read reports a missing source, not a healthy empty cohort", async () => {
  const dir = tmpStateDir("benchmark-quality-missing-");
  try {
    const snapshot = await deriveAnalyticsSnapshotFromLedger(dir, fixedClock(Date.parse("2026-09-25T20:00:00.000Z")));
    assert.equal(snapshot.benchmarkEvidence.state, "unavailable");
    assert.equal(snapshot.benchmarkEvidence.reason, "ledger-source-missing");
    assert.equal(snapshot.benchmarkEvidence.assignments, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
