/**
 * W1-T20045 — two piles filled the live log with rows no live reader asks for: rulings kept for the record, which are written after
 * a merge and asked for during one day, and the mover's list of refused records, one row of 221 KB on 2026-12-30.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { appendLedger, retainedStepEnd, rotateLedger } from "#src/lib/ledger.js";
import { OPENED_OUTSIDE_A_RUN, RISK_RECORD_WINDOW_MS } from "#src/lib/ledger-carry.js";
import { readLedgerUnionRecords } from "#src/lib/ledger-union.js";
import { createPlanTaskMover, PLAN_MOVE_STAND_DOWN, runPlanTaskMoveTick, type MovePin } from "#src/lib/plan-task-move-janitor.js";
import { type ClosedPrFact, handedOffHeadJudgmentPool, mergedRiskStops, recordMergedRulings } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const PLAN_MOVE_REFUSALS = "plan.move.refusals";
const NOW = Date.parse("2026-12-30T12:00:00Z");
const HEAD = "d4".repeat(20);
const url = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
const ruling = (n: number, ageMs: number, over: Row = {}): Row => ({ ts: new Date(NOW - ageMs).toISOString(), run_id: "R", task_id: "SWEEP", step: "risk_judge.recorded",
  action: "proceed", pr_url: url(n), pr_number: n, head_sha: HEAD, handoff: "pr_open_yield", ...over });
const merged = (n: number, ageMs: number): ClosedPrFact =>
  ({ prNumber: n, prUrl: url(n), state: "merged", at: new Date(NOW - ageMs).toISOString(), headSha: HEAD, authorLogin: "a-person" }) as ClosedPrFact;

function log(t: TestContext, rows: Row[]) {
  const ledgerPath = join(ownedFixtureDir(t, "recorded-rulings").dir, "ledger.ndjson");
  writeFileSync(ledgerPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const rotate = () => assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 1, now: () => new Date(NOW) }).rotated, true);
  const kept = (step = "risk_judge.recorded") => readLedgerLines(ledgerPath).filter((row) => row.step === step);
  return { ledgerPath, rotate, kept };
}

test("W1-T20045: a ruling for the record leaves the live log after its window, unless its stop still waits for an outcome", async (t) => {
  const waiting = { action: "escalate", handoff: OPENED_OUTSIDE_A_RUN };
  const f = log(t, [
    ruling(1, RISK_RECORD_WINDOW_MS + 1), ruling(2, 3 * RISK_RECORD_WINDOW_MS, { action: "escalate" }), ruling(3, 3 * RISK_RECORD_WINDOW_MS, waiting),
    ruling(4, 3 * RISK_RECORD_WINDOW_MS, waiting), { ts: new Date(NOW - 1000).toISOString(), run_id: "S", task_id: "SWEEP", step: "risk_judge.stop_outcome", pull_request: "craigoley/remudero#4" },
    ruling(5, RISK_RECORD_WINDOW_MS), ruling(6, 0),
  ]);
  f.rotate();
  assert.deepEqual(f.kept().map((row) => row.pr_number), [3, 5, 6]);
  assert.equal(retainedStepEnd("risk_judge.recorded"), "age");
  const everywhere = await readLedgerUnionRecords(dirname(f.ledgerPath), { step: ["risk_judge.recorded"] });
  assert.deepEqual(everywhere.map((row) => row.pr_number).sort(), [1, 2, 3, 4, 5, 6], "the archives keep every ruling");
});

test("W1-T20045: after a rotation the live readers rule on nothing twice and miss no stop, up to the last moment of their window", async (t) => {
  // A ruling for the record is written after its merge, so at the edge of the window it is as old as the merge itself.
  const ages = [RISK_RECORD_WINDOW_MS, RISK_RECORD_WINDOW_MS - 1, RISK_RECORD_WINDOW_MS / 2, 0];
  const f = log(t, ages.map((age, i) => ruling(i + 1, age, { action: "escalate", reasons: ["the retry never ends"] })));
  const closed = ages.map((age, i) => merged(i + 1, age));
  const asked = async () => {
    const judged: unknown[] = [];
    await recordMergedRulings(closed, (async (pr: { prNumber: number }) => { judged.push(pr.prNumber); return { action: "proceed" }; }) as never,
      { ledgerPath: f.ledgerPath, modeOf: () => "record", log: () => {}, clock: fixedClock(NOW) }, handedOffHeadJudgmentPool({ limit: 9 }));
    return { judged, stops: mergedRiskStops(closed, f.ledgerPath, fixedClock(NOW)).map((stop) => stop.prNumber) };
  };
  const before = await asked();
  assert.deepEqual(before, { judged: [], stops: [1, 2, 3, 4] });
  f.rotate();
  assert.deepEqual(await asked(), before);
  // Positive control: a merge whose ruling is gone is ruled on again.
  closed.push(merged(9, 0));
  assert.deepEqual((await asked()).judged, [9]);
});

test("W1-T20045: the mover's stand-down keeps its counts in the live log, and only the archives keep its list", async (t) => {
  const refusals = Array.from({ length: 300 }, (_, i) => ({ id: `W1-T${i}`, reason: i % 3 === 0 ? "owned" : "not_open" }));
  const pin: MovePin = { ops: { repository: "fixture/ops", checkoutDir: "/nonexistent" }, publicRepository: "fixture/remudero", publicCommit: "a".repeat(40), opsCommit: "b".repeat(40), key: "k" };
  const on = { outcome: "on", repository: "fixture/ops", checkoutDir: "" } as const;
  const mover = createPlanTaskMover({ readSwitch: () => ({ move: on, dispatch: on }), readOpsCatalog: () => "ok", readHeads: async () => pin,
    move: async () => ({ status: 0, out: { step: "none", refused: refusals.length, refusals } }), readPull: async () => ({ state: "OPEN" }), onMain: async () => true });
  const f = log(t, []);
  await runPlanTaskMoveTick({ opsDispatchHold: undefined, log: (step, data) => appendLedger(f.ledgerPath, { run_id: "M", task_id: "MOVE", step, ...data }) }, mover);
  assert.deepEqual(f.kept(PLAN_MOVE_REFUSALS)[0]?.refusals, refusals);
  f.rotate();
  assert.deepEqual(f.kept(PLAN_MOVE_REFUSALS), []);
  const [standDown, ...more] = f.kept(PLAN_MOVE_STAND_DOWN);
  assert.equal(more.length, 0);
  assert.equal(standDown?.reason, "nothing_to_move");
  assert.deepEqual(standDown?.refused_by_reason, { not_open: 200, owned: 100 });
  assert.equal("refusals" in standDown!, false);
  const everywhere = await readLedgerUnionRecords(dirname(f.ledgerPath), { step: [PLAN_MOVE_REFUSALS] });
  assert.deepEqual(everywhere.map((row) => row.refusals), [refusals]);
});
