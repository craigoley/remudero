import assert from "node:assert/strict";
import { test } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import type { Plan } from "#src/lib/plan.js";
import { restartCycleRow } from "#src/lib/restart-cycle.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const epoch = Date.now();
const at = (ms: number) => new Date(epoch + ms).toISOString();
type Row = Record<string, unknown>;
const row = (ms: number, step: string, fields: Row = {}): Row => ({ ts: at(ms), step, ...fields });

function fixture(handedOff = false): Row[] {
  return [
    row(0, "daemon.boot", { run_id: "old" }),
    row(50, "review.posted", { pr: 9 }),
    row(100, "daemon.freshness_decision", { action: "restart", reason: "upper_age", old_sha: "old",
      new_sha: "new", stale_since_ms: epoch + 80 }),
    row(120, "review.skipped_stale_reviewer_code", { pr: 1 }),
    row(130, "review.reviewer", { run_id: "refused", worker_duration_ms: 20 }),
    row(140, "review.post_refused", { run_id: "refused", pr: 2, reviewer_code_freshness: "stale" }),
    row(150, "daemon.admission_held", { reason: "restart decided" }),
    row(200, "review.posted", { pr: 9 }),
    row(250, "daemon.freshness_drain.completed", { waited_on: [
      { what: "review", kind: "review", pr: 3, admitted_at_ms: epoch + 100, abandoned: true },
      { what: "detached", kind: "fix-dispatch", task_id: "FIX", admitted_at_ms: epoch + 150, abandoned: true },
    ] }),
    row(300, "daemon.freshness_exit", { phases_ms: { drain: 150, total: 200 } }),
    row(301, "daemon_selfrestart_for_freshness", { old_sha: "old", new_sha: "new", stale_since_ms: epoch + 80 }),
    ...(handedOff ? [row(310, "daemon.handoff_yielded", { standby_run_id: "new" })] : []),
    row(400, "daemon.boot", { run_id: "new", head_sha: "loaded" }),
    ...(handedOff ? [row(440, "daemon.standby_promoted", { prepare_ms: 900 })] : []),
    row(450, "daemon.boot_phases"),
    row(500, "review.posted", { pr: 1 }),
    row(550, "review.posted", { pr: 2 }),
  ];
}

function cycle(rows = fixture()) {
  const result = restartCycleRow(rows, epoch + 400);
  assert.ok(result);
  return result;
}

test("a restart cycle row states the dispatch pause it cost", async () => {
  const result = cycle();
  assert.equal(result.pause_ms, 100);
  assert.equal(result.verdict_gap_ms, 300);
  assert.equal(result.cost_ms, 400);
  const noVerdict = cycle(fixture().filter(r => r.step !== "review.posted"));
  assert.equal(noVerdict.pause_ms, 100);
  assert.equal(noVerdict.cost_ms, null);
  for (const handedOff of [false, true]) {
    const rows = fixture(handedOff).filter(r => Date.parse(String(r.ts)) <= epoch + 400);
    const emitted: Row[] = [];
    let ticks = 0;
    const empty: Plan = { tasks: [], byId: new Map() };
    await runDaemon(empty, {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(epoch + 400 + ticks * 100),
      readLedgerLines: () => rows.map(r => JSON.stringify(r)),
      refreshMerged: () => () => false,
      checkStop: () => ticks > 2 ? "fixture done" : undefined,
      runOne: async () => { throw new Error("empty plan must not dispatch"); },
      log: (step, fields = {}) => {
        if (step === "daemon.tick" && ++ticks === 2) rows.push(...fixture(handedOff).filter(r => Date.parse(String(r.ts)) > epoch + 400));
        if (step === "daemon.restart_cycle") emitted.push(fields);
      },
      sleep: async () => {},
    }, { pollIntervalMs: 1 });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].pause_ms, handedOff ? 140 : 100);
    assert.equal(emitted[0].cost_ms, handedOff ? 440 : 400);
    assert.equal(emitted[0].restart_cost_ms, 550);
  }
});

test("a handed-off restart cycle row states its pause as the yield to the first tick", () => {
  const result = cycle(fixture(true));
  assert.equal(result.pause_ms, 140);
  assert.equal(result.pause_ms, result.yield_to_first_tick_ms);
  assert.equal(result.cost_ms, 440);
  const noTick = cycle(fixture(true).filter(r => r.step !== "daemon.boot_phases"));
  assert.equal(noTick.handed_off, true);
  assert.equal(noTick.pause_ms, null);
  assert.equal(noTick.cost_ms, null);
});

test("restart_cost_ms keeps the verdict gap plus gave-up age the row already reported", () => {
  for (const handedOff of [false, true]) {
    const result = cycle(fixture(handedOff));
    assert.equal(result.gave_up_age_ms, 250);
    assert.equal(result.verdict_gap_ms, 300);
    assert.equal(result.restart_cost_ms, 550);
    assert.equal(result.waiting_cost_ms, 810);
    assert.equal(result.cost_ms, handedOff ? 440 : 400);
    assert.notEqual(result.cost_ms, result.restart_cost_ms);
    const noDrain = cycle(fixture(handedOff).filter(r => r.step !== "daemon.freshness_drain.completed"));
    assert.equal(noDrain.gave_up_age_ms, null);
    assert.equal(noDrain.restart_cost_ms, null);
    assert.equal(noDrain.cost_ms, result.cost_ms);
  }
});

test("every existing restart cycle field keeps its value and null semantics", () => {
  const expected = {
    kind: "freshness", first_material_change_at: at(80), decided_at: at(100), exit_at: at(300), started_at: at(400),
    first_verdict_at: at(500), trigger: "upper_age", old_sha: "old", new_sha: "loaded", phases_ms: { drain: 150, total: 200 },
    reviews_not_started: 1, reviews_refused_after_finish: 1, refused_review_ms: 20, admissions_held: 1,
    gave_up: {
      reviews: [{ what: "review", kind: "review", pr: 3, admitted_at_ms: epoch + 100, abandoned: true, age_ms: 150 }],
      fix_rounds: [{ what: "detached", kind: "fix-dispatch", task_id: "FIX", admitted_at_ms: epoch + 150, abandoned: true, age_ms: 100 }],
    },
    gave_up_age_ms: 250, verdicts_posted: 2, verdict_gap_ms: 300, review_wait_ms: 790,
    waiting_cost_ms: 810, restart_cost_ms: 550, missing_parts: [], handed_off: false, blocked_on_loaded_code_ms: 0,
  };
  for (const handedOff of [false, true]) {
    const handoff = handedOff ? { handed_off: true, standby_ready_ms: 900, yield_to_first_tick_ms: 140 } : {};
    const original = { ...expected, ...handoff };
    const variants: { name: string; rows: Row[]; changes?: Row; pause: number | null; cost: number | null }[] = [
      { name: "complete", rows: fixture(handedOff), pause: handedOff ? 140 : 100, cost: handedOff ? 440 : 400 },
      { name: "no verdict", rows: fixture(handedOff).filter(r => r.step !== "review.posted"), changes: {
        first_verdict_at: null, verdicts_posted: 0, verdict_gap_ms: null, review_wait_ms: null,
        waiting_cost_ms: null, restart_cost_ms: null,
        missing_parts: ["first_verdict_at", "review_wait_ms", "verdict_gap_ms"],
      }, pause: handedOff ? 140 : 100, cost: null },
      { name: "no drain", rows: fixture(handedOff).filter(r => r.step !== "daemon.freshness_drain.completed"), changes: {
        gave_up: { reviews: null, fix_rounds: null }, gave_up_age_ms: null, restart_cost_ms: null,
        missing_parts: ["gave_up_age_ms"],
      }, pause: handedOff ? 140 : 100, cost: handedOff ? 440 : 400 },
      { name: "no first tick", rows: fixture(handedOff).filter(r => r.step !== "daemon.boot_phases"),
        changes: handedOff ? { yield_to_first_tick_ms: null } : {}, pause: handedOff ? null : 100, cost: handedOff ? null : 400 },
      { name: "no material time or decision", rows: fixture(handedOff).filter(r =>
        r.step !== "daemon.freshness_decision" && r.step !== "daemon_selfrestart_for_freshness"), changes: {
        first_material_change_at: null, decided_at: null, trigger: null, old_sha: null, verdicts_posted: 3,
        missing_parts: ["first_material_change_at", "decided_at"],
      }, pause: handedOff ? 140 : 100, cost: handedOff ? 440 : 400 },
      { name: "no reviewer duration", rows: fixture(handedOff).map(r =>
        r.step === "review.reviewer" ? { ...r, worker_duration_ms: undefined } : r), changes: {
        refused_review_ms: null, waiting_cost_ms: null, missing_parts: ["refused_review_ms"],
      }, pause: handedOff ? 140 : 100, cost: handedOff ? 440 : 400 },
    ];
    if (handedOff) {
      variants.push({ name: "no standby prepare time", rows: fixture(true).map(r =>
        r.step === "daemon.standby_promoted" ? { ...r, prepare_ms: undefined } : r),
        changes: { standby_ready_ms: null }, pause: 140, cost: 440 });
    }
    for (const variant of variants) {
      const result = cycle(variant.rows);
      const { pause_ms, cost_ms, ...existing } = result;
      assert.equal(pause_ms, variant.pause, variant.name);
      assert.equal(cost_ms, variant.cost, variant.name);
      assert.deepEqual(existing, { ...original, ...variant.changes }, variant.name);
    }
  }
  for (const missingStep of ["daemon.handoff_yielded", "daemon.standby_promoted"]) {
    const result = cycle(fixture(true).filter(r => r.step !== missingStep));
    const { pause_ms, cost_ms, ...existing } = result;
    assert.equal(pause_ms, 100);
    assert.equal(cost_ms, 400);
    assert.deepEqual(existing, expected, missingStep);
  }
  assert.equal(restartCycleRow(fixture().filter(r => r.step !== "daemon.freshness_exit"), epoch + 400), null);
});
