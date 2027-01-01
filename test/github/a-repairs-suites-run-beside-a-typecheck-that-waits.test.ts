import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { TypecheckRun } from "#src/lib/merge-probe.js";
import { passingTitle, runRound, sibling } from "#test/helpers/fix-preflight-round.js";

const passes: TypecheckRun = { status: 0, output: "", timedOut: false };
const typeError = "test/fix-lane/fix-types.test.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.";

/** A suite that says it started and then stays busy, so a round that waits for it to end takes as long. */
const slowSuite = (busyMs: number) => ({ "test/fix-lane/a-slow-sibling.test.ts": `import assert from "node:assert";
import { test } from "node:test";
import { revision } from "#src/cli/commands/fix.js";
test("the slow sibling", async () => {
  if (revision > 0) await new Promise(done => setTimeout(done, ${busyMs}));
  assert.ok(revision >= 0);
});\n` });

/** Runs one round whose typecheck stands in line until `release` is called. */
function waitingTypecheck(answer: TypecheckRun) {
  let release = () => {};
  const line = new Promise<void>(done => { release = done; });
  return { release, typecheck: async () => { await line; return answer; } };
}

async function until(condition: () => boolean, t: TestContext): Promise<void> {
  while (!condition()) {
    t.signal.throwIfAborted();
    await new Promise(done => setTimeout(done, 20));
  }
}

test("W1-T20608 criterion 1: the affected suites start while the typecheck still waits, and the push waits for both", { timeout: 120_000 }, async t => {
  const waiting = waitingTypecheck(passes);
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const round = runRound(t, [fx => fx.writeSource("stored", 1)], { typecheck: waiting.typecheck, suitesOverlapAfterMs: 0, rows });
  await until(() => rows.some(row => row.step === "fix.preflight_started"), t);
  assert.equal(rows.some(row => row.step === "fixture.push"), false, "nothing is pushed before the typecheck answers");
  waiting.release();
  const run = await round;
  assert.equal(run.pushes.length, 1);
  assert.equal(run.preflightRows[0]?.outcome, "passed");
  assert.equal(typeof run.preflightRows[0]?.typecheck_overlap_ms, "number");
});

test("W1-T20608 criterion 2: a red typecheck that answers late still refuses the commit and stops the suites", { timeout: 120_000 }, async t => {
  const waiting = waitingTypecheck({ status: 2, output: typeError, timedOut: false });
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const round = runRound(t, [fx => fx.writeSource("stored", 1)],
    { typecheck: waiting.typecheck, suitesOverlapAfterMs: 0, rows, seed: slowSuite(600_000) });
  await until(() => rows.some(row => row.step === "fix.preflight_started"), t);
  waiting.release();
  const run = await round;
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.match(String(refusal?.detail), /TS2322/);
  assert.deepEqual(run.pushes, []);
});

test("W1-T20608 criterion 2: a red suite beside a passing typecheck refuses with the same detail as before", { timeout: 120_000 }, async t => {
  const waiting = waitingTypecheck(passes);
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const round = runRound(t, [fx => fx.writeSource("lost", 1)], { typecheck: waiting.typecheck, suitesOverlapAfterMs: 0, rows });
  await until(() => rows.some(row => row.step === "fix.preflight_started"), t);
  waiting.release();
  const run = await round;
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${sibling} :: adoption scan > ${passingTitle}`]);
  assert.deepEqual(run.pushes, []);
});

test("W1-T20608 criterion 2: a typecheck that could not run leaves the same skipped answer, whatever the suites were doing", { timeout: 120_000 }, async t => {
  const waiting = waitingTypecheck({ status: null, output: "", timedOut: true });
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const round = runRound(t, [fx => fx.writeSource("stored", 1)],
    { typecheck: waiting.typecheck, suitesOverlapAfterMs: 0, rows, seed: slowSuite(600_000) });
  await until(() => rows.some(row => row.step === "fix.preflight_started"), t);
  waiting.release();
  const run = await round;
  assert.deepEqual([run.preflightRows[0]?.outcome, run.preflightRows[0]?.reason], ["skipped", "typecheck timed out"]);
  assert.equal(run.pushes.length, 1);
});

test("W1-T20608 criterion 3: a typecheck that answers at once runs before any suite, and no overlap is recorded", { timeout: 120_000 }, async t => {
  const order: string[] = [];
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { rows,
    typecheck: async () => { order.push(rows.some(row => row.step === "fix.preflight_started") ? "after" : "before"); return passes; } });
  assert.deepEqual(order, ["before"]);
  assert.equal(run.preflightRows[0]?.outcome, "passed");
  assert.equal("typecheck_overlap_ms" in run.preflightRows[0]!, false);
});
