import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import "#src/lib/live-analytics-snapshot-cache.js";
import * as daemon from "#src/lib/daemon.js";
import * as starvation from "#src/lib/dispatch-starvation.js";
import type { DispatchValueContext } from "#src/lib/dispatch-value.js";
import { runnableCandidates } from "#src/lib/drain.js";
import { fixedClock } from "#src/lib/clock.js";
import { appendLedger, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { readReleaseLedgerLines } from "#src/lib/operator-release.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { assertLintClean } from "#src/lib/task-linter.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { dispatchValueContextForSelection, prefetchedDispatchFilingReader, readDispatchFilingSnapshotAsync } from "#test/helpers/run-task-test.js";

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-11-29T12:00:00Z");
const waits = [1, 2, 3, 4].map(hours => hours * HOUR);

function task(id: string, priority: number): Task {
  const entry: Task = {
    id, title: id, priority, repo: "remudero", type: "implement", verify: "auto", risk: "high",
    band_meaning: "span", status: "queued", attempts: 0, origin: "architect",
    files: [`src/${id}.ts`], depends_on: [],
    acceptance: [{ claim: "a long wait is named", proof: "unit test: W1-T15198 learned wait fixture" }],
  };
  assertLintClean(entry);
  return entry;
}

function observerInput(wait: number) {
  const picked = task("W1-T8001", 1);
  const passedOver = task("W1-T8002", 2);
  return {
    eligible: [picked, passedOver], picked: [picked], nowMs: NOW,
    readySinceById: new Map([[passedOver.id, NOW - wait]]), lastRowDayById: new Map<string, string>(),
  };
}

test("W1-T15198 criterion 1: use the sweep learner for earlier pick waits", () => {
  const enough = [...waits, ...waits, HOUR, 100 * HOUR];
  for (const settledMs of [waits, enough, [0]]) {
    assert.deepEqual(daemon.starvationWaitBound(settledMs), daemon.learnedSweepBound({ fallbackMs: 0, settledMs }));
  }
  assert.deepEqual(daemon.starvationWaitBound(enough), { boundMs: 12 * HOUR, basis: "observed_passes", samples: 10 });
  assert.equal(daemon.starvationWaitBound([]), undefined);
});

test("W1-T15198 criterion 2: name a 33-hour wait after picks that waited one to four hours", () => {
  const input = observerInput(33 * HOUR);
  const bound = daemon.starvationWaitBound(waits);
  assert.deepEqual(starvation.observeDispatchStarvation({ ...input, bound }), [{
    task: "W1-T8002", rank: 2, eligible_count: 2, ready_since: new Date(NOW - 33 * HOUR).toISOString(),
    waited_days: 1.4, priority: 2, outranked_by: ["W1-T8001"],
    bound_ms: 12 * HOUR, basis: "settled_max_fallback", samples: 4,
  }]);
});

test("W1-T15198 criterion 3: wait for evidence and name only tasks strictly past the bound", () => {
  assert.deepEqual(starvation.observeDispatchStarvation({ ...observerInput(8 * 24 * HOUR), bound: undefined }), []);
  const bound = daemon.starvationWaitBound(waits);
  for (const wait of [11 * HOUR, 12 * HOUR]) {
    assert.deepEqual(starvation.observeDispatchStarvation({ ...observerInput(wait), bound }), []);
  }
});

function pickFixture() {
  const tasks = [task("W1-T8001", 1), task("W1-T8002", 2), task("W1-T8003", 3)];
  const plan: Plan = { tasks, byId: new Map(tasks.map(entry => [entry.id, entry])) };
  const context: DispatchValueContext = {
    scoreByClass: new Map(), openDependentFanoutByTaskId: new Map(),
    stridePassByTaskId: new Map([[tasks[0].id, 2], [tasks[1].id, 1], [tasks[2].id, 3]]),
    costOfDelayInputsByTaskId: new Map(([[tasks[1].id, 4 * HOUR], [tasks[2].id, 33 * HOUR]] as const).map(([id, age]) => [id, {
      filing_age_ms: age, priority_head_start: 1, median_wait_ms: HOUR, urgency: 1, starts: 0, dependent_value: 0,
    }])),
  };
  return { plan, context };
}

async function runPick(plan: Plan, context: DispatchValueContext | NonNullable<daemon.DaemonDeps["buildDispatchValueContext"]>, bootLines: readonly string[] = [],
  readRestartHistory?: () => readonly string[], pickLedger?: string, nowMs = NOW,
  options: { laneCount: number; max: number; mergedIds?: readonly string[] } = { laneCount: 2, max: 2 }) {
  const started: string[] = [];
  const merged = new Set(options.mergedIds);
  const rows: Array<Record<string, unknown>> = [];
  await daemon.runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs),
    buildDispatchValueContext: typeof context === "function" ? context : () => context,
    readLedgerLines: () => bootLines,
    ...(readRestartHistory ? { readRestartHistory } : {}),
    refreshMerged: () => id => merged.has(id),
    runOne: async id => {
      started.push(id);
      merged.add(id);
      return { taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 };
    },
    sleep: async () => {},
    log: (step, payload) => {
      rows.push({ ts: new Date(nowMs).toISOString(), step, ...payload });
      if (pickLedger && step === "dispatch.pick_scored") {
        appendLedger(pickLedger, { run_id: "first-daemon", task_id: "DAEMON", step, lane: "daemon", ...payload },
          { clock: fixedClock(nowMs) });
      }
    },
  }, options);
  return {
    started,
    picks: rows.filter(row => row.step === "dispatch.pick_scored"),
    starved: rows.filter(row => row.step === starvation.DISPATCH_STARVED_STEP),
    unpicked: rows.flatMap(row => (row.unpicked ?? []) as Array<{ id: string; wait_ms: number | null }>),
  };
}

test("W1-T15198 criterion 4: a boot restores the bound from the waits the pick actually wrote", async () => {
  const { plan, context } = pickFixture();
  const cold = await runPick(plan, context);
  assert.deepEqual(cold.picks.map(row => [row.task, row.ready_wait_ms]), [["W1-T8002", 4 * HOUR], ["W1-T8001", undefined]]);
  assert.equal(Object.hasOwn(cold.picks[1], "ready_wait_ms"), false);
  assert.deepEqual(cold.starved, [], "the first pick is evidence for later picks");

  const bootLines = cold.picks.map(row => JSON.stringify(row));
  const restarted = await runPick(plan, context, bootLines);
  assert.deepEqual(restarted.starved.map(row => [row.task, row.bound_ms, row.basis, row.samples]), [
    ["W1-T8003", 12 * HOUR, "settled_max_fallback", 1],
  ]);
});

async function productionFallback(t: TestContext, expedited = false, firstAgeHours = expedited ? 60 : 4) {
  const { plan } = pickFixture();
  if (expedited) plan.tasks[0].expedite = "operator requested the next lane";
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}production-ready-wait-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const planPath = join(stateDir, "tasks.yaml");
  const ages: Array<[string, number]> = [[plan.tasks[0].id, firstAgeHours], [plan.tasks[2].id, 33]];
  if (expedited) ages.push([plan.tasks[1].id, 4]);
  const history = ages.map(([id, hours]) => `filing:${(NOW - hours * HOUR) / 1000}\n+- id: ${id}\n`).join("");
  const filing = prefetchedDispatchFilingReader(path => readDispatchFilingSnapshotAsync(path, async (_cwd, args) => {
    if (args.includes("--show-toplevel")) return stateDir;
    if (args.includes("--is-shallow-repository")) return "false";
    if (args[0] === "rev-parse") return "a".repeat(40);
    assert.equal(args[0], "log");
    return history;
  }));
  assert.equal((await filing.refresh(planPath)).kind, "ready");
  // The real union's newest row fixes calibration time; no historical starts can calibrate a schedule.
  writeFileSync(join(stateDir, "ledger.ndjson"), JSON.stringify({
    ts: new Date(NOW).toISOString(), step: "verdict.merged", task_id: "W1-T8999",
  }) + "\n");
  const logs: Array<{ step: string; reasons?: unknown }> = [];
  const select: NonNullable<daemon.DaemonDeps["buildDispatchValueContext"]> = (current, merged) =>
    dispatchValueContextForSelection(current, merged, stateDir, (step, extra) => logs.push({ step, ...extra }), planPath, undefined, filing);
  const withoutDates: typeof select = (current, merged) => dispatchValueContextForSelection(current, merged,
    stateDir, () => {}, planPath, undefined, () => ({ kind: "refused", reasons: ["missing-filing-history"] }));
  const context = select(plan, () => false);
  assert.equal(context?.costOfDelayFallback, true);
  assert.equal(context.stridePassByTaskId, undefined);
  assert.deepEqual(logs.find(row => row.step === "dispatch.cost_of_delay.fallback")?.reasons, ["no-wait-evidence"]);
  return { plan, select, withoutDates };
}

test("W1-T15198 production fallback supplies the picked task's ready wait", async t => {
  const { plan, select } = await productionFallback(t);
  const run = await runPick(plan, select);
  assert.deepEqual(run.picks.map(row => [row.task, row.ready_wait_ms]), [["W1-T8001", 4 * HOUR], ["W1-T8002", undefined]]);
  assert.equal(Object.hasOwn(run.picks[1], "ready_wait_ms"), false, "an undated task remains unmeasured");
  assert.deepEqual(run.starved, [], "a cold boot has no earlier pick wait to learn from");
  assert.deepEqual(run.unpicked.map(row => [row.id, row.wait_ms]), [["W1-T8003", 33 * HOUR]], "the frontier summary dates the passed-over task too");

  plan.tasks[0].depends_on = ["W1-T8999"];
  const dependency = task("W1-T8999", 4);
  plan.tasks.push(dependency);
  plan.byId.set(dependency.id, dependency);
  const merge = JSON.stringify({ ts: new Date(NOW - 2 * HOUR).toISOString(), step: "verdict.merged", task_id: "W1-T8999" });
  const dependent = await runPick(plan, select, [merge], undefined, undefined, NOW,
    { laneCount: 2, max: 2, mergedIds: ["W1-T8999"] });
  assert.equal(dependent.picks[0].ready_wait_ms, 2 * HOUR, "the last dependency merge bounds readiness");

  const future = await productionFallback(t, false, -1);
  const undatable = await runPick(future.plan, future.select);
  assert.equal(Object.hasOwn(undatable.picks[0], "ready_wait_ms"), false, "a future git timestamp supplies no wait");
});

test("W1-T15198 production ready-time fallback preserves the bound across restart", async t => {
  const coldFixture = await productionFallback(t);
  const cold = await runPick(coldFixture.plan, coldFixture.select);
  assert.deepEqual(daemon.dispatchPickWaits(cold.picks.map(row => JSON.stringify(row)), daemon.SWEEP_BOUND_WINDOW), [4 * HOUR]);
  const freshFixture = await productionFallback(t);
  const restartAt = NOW + HOUR;
  const restarted = await runPick(freshFixture.plan, freshFixture.select, cold.picks.map(row => JSON.stringify(row)),
    undefined, undefined, restartAt);
  assert.deepEqual(restartedStarved(restarted), [["W1-T8003", 12 * HOUR, "settled_max_fallback", 1]]);
  assert.equal(restarted.picks[0].ready_wait_ms, 5 * HOUR, "absolute filing time survives stale calibration evidence");
  assert.equal(restarted.starved[0].ready_since, new Date(NOW - 33 * HOUR).toISOString());
});

test("W1-T15198 production ready-time evidence leaves pick order unchanged", async t => {
  const priorExpedited = JSON.stringify({ ts: new Date(NOW - HOUR).toISOString(), step: "daemon.iteration", expedited: true });
  for (const expedited of [false, true]) {
    const { plan, select, withoutDates } = await productionFallback(t, expedited);
    for (const laneCount of [1, 2]) {
      const options = { laneCount, max: 2 };
      const baseline = await runPick(plan, withoutDates, [priorExpedited], undefined, undefined, NOW, options);
      const observed = await runPick(plan, select, [priorExpedited], undefined, undefined, NOW, options);
      const expected = expedited && laneCount === 1 ? ["W1-T8002", "W1-T8001"] : ["W1-T8001", "W1-T8002"];
      assert.deepEqual(baseline.started, expected);
      assert.deepEqual(observed.started, baseline.started);
      assert.deepEqual(observed.picks.map(row => row.task), baseline.picks.map(row => row.task));
      assert.equal(baseline.picks.every(row => !Object.hasOwn(row, "ready_wait_ms")), true);
      assert.equal(observed.picks[0].ready_wait_ms, (expedited && laneCount === 2 ? 60 : 4) * HOUR);
    }
  }
});

const restartedStarved = (run: Awaited<ReturnType<typeof runPick>>) =>
  run.starved.map(row => [row.task, row.bound_ms, row.basis, row.samples]);

test("W1-T15198 criterion 4: a restart after rotation and a quiet week restores the last measured pick", async t => {
  const { plan, context } = pickFixture();
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}starved-wait-rotation-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const live = join(dir, "ledger.ndjson");
  const noise = Array.from({ length: 300 }, (_, i) =>
    JSON.stringify({ ts: new Date(NOW - 2 * HOUR).toISOString(), step: "ci.polling", detail: `noise-${i}-${"x".repeat(70)}` }));
  writeFileSync(live, noise.join("\n") + "\n");

  const cold = await runPick(plan, context, [], undefined, live);
  assert.deepEqual(cold.picks.map(row => row.ready_wait_ms), [4 * HOUR, undefined]);
  assert.deepEqual(cold.starved, []);
  const undatedPicks = Array.from({ length: MAX_RETAINED_LINES_PER_STEP }, (_, i) =>
    JSON.stringify({ ts: new Date(NOW + i + 1).toISOString(), step: "dispatch.pick_scored", task: `undated-${i}` }));
  appendFileSync(live, undatedPicks.join("\n") + "\n");
  assert.equal(rotateLedger(live, { ceilingBytes: 8000, smoothingWindowMs: 0, now: () => new Date(NOW + 1000) }).rotated, true);

  const restartAt = NOW + daemon.RESTART_HISTORY_WINDOW_MS + HOUR;
  const history = daemon.readRestartHistoryLines(dir, restartAt);
  assert.deepEqual(daemon.dispatchPickWaits(history, daemon.SWEEP_BOUND_WINDOW), []);
  const restarted = await runPick(plan, context, readReleaseLedgerLines(live), () => history, undefined, restartAt);
  assert.deepEqual(restartedStarved(restarted), [["W1-T8003", 12 * HOUR, "settled_max_fallback", 1]]);
});

test("W1-T15198 criterion 4: a pick both boot reads hold counts once, and an unreadable union keeps the live seed", async () => {
  const { plan, context } = pickFixture();
  const cold = await runPick(plan, context);
  const bootLines = cold.picks.map(row => JSON.stringify(row));
  const reserialised = () => cold.picks.map(row => JSON.stringify(Object.fromEntries(Object.entries(row).reverse())));
  const both = await runPick(plan, context, bootLines, reserialised);
  assert.deepEqual(restartedStarved(both), [["W1-T8003", 12 * HOUR, "settled_max_fallback", 1]]);
  const unreadable = await runPick(plan, context, bootLines, () => { throw new Error("archive unreadable"); });
  assert.deepEqual(restartedStarved(unreadable), [["W1-T8003", 12 * HOUR, "settled_max_fallback", 1]]);
});

test("W1-T15198 criterion 4: the boot seed keeps the newest valid waits in ledger timestamp order", () => {
  const row = (ts: string, ready_wait_ms: unknown) => JSON.stringify({ ts, step: "dispatch.pick_scored", ready_wait_ms });
  const lines = [row(new Date(NOW).toISOString(), 0), row(new Date(NOW - HOUR).toISOString(), HOUR),
    row(new Date(NOW - 2 * HOUR).toISOString(), 2 * HOUR), row(new Date(NOW).toISOString(), -1),
    row(new Date(NOW).toISOString(), "4"), row("unreadable", HOUR), '{"step":"dispatch.pick_scored","ready_wait_ms":'];
  assert.deepEqual(daemon.dispatchPickWaits(lines, 2), [HOUR, 0]);
});

test("W1-T15198 criterion 5: the learned bound only changes the pick telemetry", async () => {
  const { plan, context } = pickFixture();
  const cold = await runPick(plan, context);
  const warm = await runPick(plan, context, cold.picks.map(row => JSON.stringify(row)));
  const baseline = runnableCandidates(plan, () => false, 2, { dispatchValueContext: context }).map(entry => entry.id);
  assert.deepEqual(baseline, ["W1-T8002", "W1-T8001"]);
  assert.deepEqual(cold.started, baseline);
  assert.deepEqual(warm.started, baseline);
  assert.deepEqual(warm.picks, cold.picks);
  assert.deepEqual(warm.picks.map(row => [row.task, row.rank, row.ready_wait_ms]), [
    ["W1-T8002", 1, 4 * HOUR], ["W1-T8001", 2, undefined],
  ]);
  assert.deepEqual(warm.starved.map(row => row.task), ["W1-T8003"]);
  assert.deepEqual(cold.starved, []);
});
