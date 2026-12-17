// W1-T17269 — INVARIANT every-unpicked-task-is-named: once per UTC day the daemon writes a dispatch.frontier_summary
// row naming every eligible task its pick left (rank, wait, priority) and one row per filter reason naming every id
// it declined, with no id cap; and the rows change nothing about the pick.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
// The daemon and the live analytics cache import each other; the cache loads first (see ops-catalog-shadow-revision).
import "#src/lib/live-analytics-snapshot-cache.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import * as dispatchValue from "#src/lib/dispatch-value.js";
import type { DispatchValueContext } from "#src/lib/dispatch-value.js";
import {
  DISPATCH_FRONTIER_SUMMARY_STEP, indexFrontierSummaryDays, observeDispatchFrontier, UNPICKED_REASON,
} from "#src/lib/dispatch-frontier-summary.js";
import { IDLE_REASON_ID_CAP, runnableCandidates, tallyDispatchFilters } from "#src/lib/drain.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { assertLintClean } from "#src/lib/task-linter.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-17T12:00:00Z");
const TODAY = "2026-12-17";

function task(id: string, overrides: Partial<Task> = {}): Task {
  const value: Task = {
    id, title: id, repo: "remudero", type: "implement", verify: "auto", risk: "high",
    band_meaning: "span", status: "queued", attempts: 0, origin: "architect",
    files: [`src/${id}.ts`], priority: 1, depends_on: [],
    acceptance: [{ claim: "an unpicked task is named", proof: "unit test: W1-T17269 criterion 1" }],
    ...overrides,
  };
  assertLintClean(value);
  return value;
}

/** A measured context whose order is fixed by score, with each task's filing age set apart from it. */
function contextFor(tasks: Task[], scores: number[], ageMsById: Record<string, number>): DispatchValueContext {
  const historyId = "W1-T6000";
  const built = dispatchValue.buildDispatchValueContext(tasks, [
    { step: "run.start", task_id: historyId, run_id: "history", task_class: "src", ts: new Date(NOW - 4 * HOUR).toISOString() },
    { step: "verdict", task_id: historyId, run_id: "history", verdict: "merged", cost_usd: 2, ts: new Date(NOW - 3 * HOUR).toISOString() },
  ], new Set(tasks.map(t => t.id)), NOW, true, "seed", {
    planTreeSha: "fixed-tree",
    filedAtByTaskId: new Map([[historyId, NOW - 6 * HOUR], ...tasks.map(t => [t.id, NOW] as const)]),
  });
  assert.equal(built.kind, "ready");
  const context = built.context;
  return {
    ...context,
    costOfDelayByTaskId: new Map(tasks.map((t, i) => [t.id, scores[i]])),
    stridePassByTaskId: new Map(tasks.map((t, i) => [t.id, 1 / scores[i]])),
    costOfDelayInputsByTaskId: new Map(tasks.map(t => [t.id,
      { ...context.costOfDelayInputsByTaskId!.get(t.id)!, filing_age_ms: ageMsById[t.id] ?? 0 }])),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const okResult = (id: string): RunResult => ({ taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 });
type Row = { step: string; extra?: Record<string, unknown> };

function harness(tasks: Task[], context: DispatchValueContext, lanes: number, extra: Partial<DaemonDeps> = {}) {
  const rows: Row[] = [];
  const started: string[] = [];
  const release = new Map(tasks.map(t => [t.id, deferred<RunResult>()]));
  const ready = deferred<void>();
  let stopped = false;
  const plan: Plan = { tasks, byId: new Map(tasks.map(t => [t.id, t])) };
  const run = runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(NOW),
    readLedgerLines: () => [],
    refreshMerged: () => () => false,
    log: (step, payload) => { rows.push({ step, extra: payload }); },
    buildDispatchValueContext: () => context,
    runOne: async id => {
      started.push(id);
      if (started.length === lanes) ready.resolve();
      return release.get(id)!.promise;
    },
    sleep: async () => { await drainMicrotasks(); },
    checkStop: () => stopped ? "fixture complete" : undefined,
    ...extra,
  }, { laneCount: lanes, max: tasks.length });
  return {
    plan, rows, started, ready: ready.promise,
    summaries: () => rows.filter(r => r.step === DISPATCH_FRONTIER_SUMMARY_STEP).map(r => r.extra),
    finish: async () => {
      stopped = true;
      for (const [id, held] of release) held.resolve(okResult(id));
      return run;
    },
  };
}

// Three lanes, four eligible tasks, and one task whose dependency (the fourth) is unmerged.
const FIVE = () => [task("W1-T9001"), task("W1-T9002"), task("W1-T9003"), task("W1-T9004", { priority: 0.05 }),
  task("W1-T9005", { depends_on: ["W1-T9004"] })];
const SCORES = [5, 4, 3, 2, 1];
const AGES = { "W1-T9004": 19 * HOUR };

test("W1-T17269 criterion 1: the tick names the eligible task it left unpicked and the filtered task with its reason", async () => {
  const tasks = FIVE();
  const h = harness(tasks, contextFor(tasks, SCORES, AGES), 3);
  let rows: Record<string, unknown>[] = [];
  try {
    await h.ready;
    assert.deepEqual(h.started, ["W1-T9001", "W1-T9002", "W1-T9003"]);
    rows = h.summaries() as Record<string, unknown>[];
  } finally { await h.finish(); }
  const unpicked = rows.find(r => r.reason === UNPICKED_REASON);
  assert.ok(unpicked, "one eligible-unpicked row");
  assert.equal(unpicked.count, 1);
  assert.equal(unpicked.eligible_count, 4);
  const [entry] = unpicked.unpicked as Record<string, unknown>[];
  assert.deepEqual([entry.id, entry.rank, entry.priority, entry.wait_ms], ["W1-T9004", 4, 0.05, 19 * HOUR]);
  assert.deepEqual(rows.find(r => r.reason === "unmet-deps"), { reason: "unmet-deps", count: 1, eligible_count: 4, ids: ["W1-T9005"] });
  assert.equal(rows.filter(r => r.reason === UNPICKED_REASON).length, 1, "split by reason, never by task");

  // A second process the same day writes none: it reads today's rows back from the ledger.
  const ledger = rows.map(r => JSON.stringify({ ts: new Date(NOW - HOUR).toISOString(), step: DISPATCH_FRONTIER_SUMMARY_STEP, ...r }));
  const again = harness(tasks, contextFor(tasks, SCORES, AGES), 3, { readLedgerLines: () => ledger });
  try {
    await again.ready;
    assert.deepEqual(again.summaries(), []);
  } finally { await again.finish(); }
});

test("W1-T17269 criterion 1: an idle tick whose every task is filtered names them all, past the idle row's cap", async () => {
  const tasks = Array.from({ length: 12 }, (_, i) => task(`W1-T95${String(i).padStart(2, "0")}`, { verify: "human" }));
  const rows: Row[] = [];
  let sleeps = 0;
  await runDaemon({ tasks, byId: new Map(tasks.map(t => [t.id, t])) }, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(NOW),
    readLedgerLines: () => [],
    refreshMerged: () => () => false,
    log: (step, payload) => { rows.push({ step, extra: payload }); },
    runOne: async id => { throw new Error(`nothing should start: ${id}`); },
    sleep: async () => { sleeps++; await drainMicrotasks(); },
    checkStop: () => sleeps >= 2 ? "fixture complete" : undefined,
  }, { laneCount: 2, max: tasks.length });
  const idle = rows.find(r => r.step === "daemon.idle_reasons")?.extra?.["verify-not-auto"] as { ids: string[] } | undefined;
  assert.equal(idle?.ids.length, IDLE_REASON_ID_CAP, "the idle row still caps");
  const summaries = rows.filter(r => r.step === DISPATCH_FRONTIER_SUMMARY_STEP).map(r => r.extra);
  assert.deepEqual(summaries, [{ reason: "verify-not-auto", count: 12, eligible_count: 0, ids: tasks.map(t => t.id) }],
    "one row, every id, and no empty unpicked row");
});

test("W1-T17269 criterion 1: every id is named with no cap, a sub-1 task past its tier wait is flagged, and the day rolls over", () => {
  const eligible = Array.from({ length: 30 }, (_, i) => task(`W1-T91${String(i).padStart(2, "0")}`, { priority: i === 29 ? 0.02 : 1 }));
  eligible.push(task("W1-T9200", { priority: undefined }));
  const filtered = { "verify-not-auto": Array.from({ length: 25 }, (_, i) => `W1-T93${String(i).padStart(2, "0")}`), retired: [] };
  const readySinceById = new Map([["W1-T9129", NOW - 2 * DAY], ["W1-T9128", NOW - 3 * DAY], ["W1-T9200", NOW + HOUR]]);
  const context = { costOfDelayTierWaits: [
    { priority: 0.02, wait_ms: DAY, events: 4, censored: 0, source: "measured" },
    { priority: 1, wait_ms: DAY, events: 9, censored: 0, source: "measured" },
  ] } as unknown as Pick<DispatchValueContext, "costOfDelayTierWaits">;
  const input = { eligible, picked: eligible.slice(0, 3), filtered, readySinceById, context, nowMs: NOW, lastRowDayByReason: new Map() };
  const rows = observeDispatchFrontier(input);
  assert.deepEqual(rows.map(r => [r.reason, r.count]), [[UNPICKED_REASON, 28], ["verify-not-auto", 25]], "an empty reason writes no row");
  assert.ok(28 > IDLE_REASON_ID_CAP && rows[1].ids!.length === 25, "no 8-id cap");
  const byId = new Map(rows[0].unpicked!.map(e => [e.id, e]));
  assert.deepEqual(byId.get("W1-T9129"), { id: "W1-T9129", rank: 30, priority: 0.02, wait_ms: 2 * DAY, tier_wait_ms: DAY, past_tier_wait: true });
  assert.equal(byId.get("W1-T9128")!.past_tier_wait, false, "priority 1 is not a sub-1 task");
  assert.deepEqual(byId.get("W1-T9200"), { id: "W1-T9200", rank: 31, priority: null, wait_ms: 0, tier_wait_ms: null, past_tier_wait: false });
  assert.deepEqual(byId.get("W1-T9110"), { id: "W1-T9110", rank: 11, priority: 1, wait_ms: null, tier_wait_ms: DAY, past_tier_wait: false });
  assert.equal(observeDispatchFrontier({ ...input, context: undefined })[0].unpicked![27].tier_wait_ms, null, "no context, no tier wait");

  const days = indexFrontierSummaryDays([
    "{torn", JSON.stringify({ ts: "not a time", step: DISPATCH_FRONTIER_SUMMARY_STEP, reason: "retired" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), step: "dispatch.pick_scored", reason: "blocked" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), step: DISPATCH_FRONTIER_SUMMARY_STEP }),
    ...rows.map(r => JSON.stringify({ ts: new Date(NOW).toISOString(), step: DISPATCH_FRONTIER_SUMMARY_STEP, ...r })),
    JSON.stringify({ ts: new Date(NOW - DAY).toISOString(), step: DISPATCH_FRONTIER_SUMMARY_STEP, reason: UNPICKED_REASON }),
  ]);
  assert.deepEqual([...days], [[UNPICKED_REASON, TODAY], ["verify-not-auto", TODAY]]);
  assert.deepEqual(observeDispatchFrontier({ ...input, nowMs: NOW + HOUR, lastRowDayByReason: days }), [], "same day: nothing");
  assert.equal(observeDispatchFrontier({ ...input, nowMs: NOW + DAY, lastRowDayByReason: days }).length, 2, "next day: both again");
  const none = observeDispatchFrontier({ ...input, picked: eligible, filtered: {} });
  assert.deepEqual(none, [], "a tick that leaves nothing unpicked writes no row and so claims no day");
});

test("W1-T17269 criterion 1: the filter tally hands every declined id to the summary while the idle row keeps its cap", () => {
  const tally = tallyDispatchFilters();
  for (let i = 0; i < 12; i++) tally.onFiltered(task(`W1-T94${String(i).padStart(2, "0")}`), "unmet-deps");
  assert.equal(tally.all()["unmet-deps"].length, 12);
  assert.equal(tally.snapshot()["unmet-deps"].ids.length, IDLE_REASON_ID_CAP);
  tally.all()["unmet-deps"].pop();
  assert.equal(tally.all()["unmet-deps"].length, 12, "a copy: the caller cannot change the tally");
});

test("W1-T17269 criterion 2: the summary rows do not change which tasks the pick starts or their order", async () => {
  const tasks = FIVE();
  const h = harness(tasks, contextFor(tasks, SCORES, AGES), 3);
  let picks: unknown[] = [];
  try {
    await h.ready;
    assert.ok(h.summaries().length > 0, "the summary was written on this tick");
    picks = h.rows.filter(r => r.step === "dispatch.pick_scored").map(r => [r.extra?.task, r.extra?.rank]);
  } finally { await h.finish(); }
  const plan: Plan = { tasks, byId: new Map(tasks.map(t => [t.id, t])) };
  const selector = runnableCandidates(plan, () => false, 3, { dispatchValueContext: contextFor(tasks, SCORES, AGES) });
  assert.deepEqual(h.started, selector.map(t => t.id), "the selector alone, with no daemon and no observer, starts the same three");
  assert.deepEqual(picks.map(p => (p as unknown[])[0]), selector.map(t => t.id));
});
