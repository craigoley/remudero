import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { medianFixRoundMs, recycleWaitAdmission } from "#src/lib/daemon.js";
import { detachSweepAction } from "#src/lib/sweep.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-23T20:41:55.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const row = (fields: Record<string, unknown>) => JSON.stringify(fields);

/** A round's id as the fix lane writes it: the run, the round's number, and the time the round started. */
const roundId = (task: string, startMs: number) => `work-fix-dispatch-${task}-${startMs - 4 * MIN}-ab12:1:${startMs}`;
const done = (task: string, endMs: number, lengthMs: number) =>
  row({ ts: iso(endMs), step: "fix.done", round_id: roundId(task, endMs - lengthMs) });

/** The ledger 25 minutes after a rotation. Three 40-minute rounds began before it, so only the 10-minute one has both rows. */
const long = [done("W1-T1", T0 - 20 * MIN, 40 * MIN), done("W1-T2", T0 - 15 * MIN, 39 * MIN), done("W1-T3", T0 - 10 * MIN, 41 * MIN)];
const slice = [
  ...long,
  row({ ts: iso(T0 - 12 * MIN), step: "fix.dispatch", round_id: roundId("W1-T4", T0 - 15 * MIN), elapsed_ms: 3 * MIN }),
  done("W1-T4", T0 - 5 * MIN, 10 * MIN),
];

test("W1-T18513 criterion 1: a fix round that began before the ledger's first row is measured from its own end row", () => {
  assert.equal(medianFixRoundMs(long), 40 * MIN, "no start row is needed");
  assert.equal(medianFixRoundMs(slice), 39.5 * MIN);
});

test("W1-T18513 criterion 2: a waiting restart predicts a running fix round from the long rounds", async (t: TestContext) => {
  let end!: () => void;
  const running = new Promise<void>((resolve) => { end = resolve; });
  detachSweepAction(running, { actionKind: "fix-dispatch", taskId: "W1-T9", startedAtMs: T0 - 5 * MIN });
  t.after(async () => { end(); await running; });
  const rows: Array<Record<string, unknown>> = [];
  const admit = recycleWaitAdmission({ ledgerLines: slice, nowMs: () => T0, lengthsMs: { review: 20 * MIN } },
    (step, extra = {}) => { rows.push({ step, ...extra }); });
  assert.equal(admit("review", "light"), true, "the review ends before the round, which has about half an hour left");
  assert.equal(rows[0]?.run_kind, "fix");
  assert.ok(Number(rows[0]?.predicted_left_ms) >= 30 * MIN, JSON.stringify(rows));
});

test("W1-T18513 criterion 3: invariant:a-row-without-its-own-start-is-paired, a round id without a start time counts from its dispatch row", () => {
  const plain = (step: string, ms: number, extra: Record<string, unknown> = {}) => row({ ts: iso(ms), step, round_id: "run-a:1", ...extra });
  assert.equal(medianFixRoundMs([plain("fix.dispatch", T0 - 6 * MIN, { elapsed_ms: MIN }), plain("fix.done", T0)]), 7 * MIN);
  assert.equal(medianFixRoundMs([plain("fix.done", T0)]), undefined, "with neither, nothing is measured");
});
