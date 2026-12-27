// W1-T16035 criterion 2: a commit that turns red a test green at the start head is refused with affected-suite-red.
import assert from "node:assert/strict";
import { test } from "node:test";

import { passingTitle, runRound, sibling, source } from "#test/helpers/fix-preflight-round.js";

test("criterion 2: a green sibling test turned red is refused as affected-suite-red naming suite and test", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1)]);
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "affected-suite-red");
  assert.equal(refusal.detail, `${sibling} :: adoption scan > ${passingTitle}`);
  assert.equal(run.result.strikes, 1);
});

test("criterion 2: the next strike's prompt carries the refused suite and test", async t => {
  // W1-T19175: each red commit first gets one repair turn in its own session; here that turn commits nothing.
  const unrepaired = () => {};
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), unrepaired, fx => fx.writeSource("lost", 2), unrepaired]);
  assert.equal(run.prompts.length, 4);
  assert.equal(run.rows.filter(row => row.step === "fix.dispatch").length, 2);
  assert.ok(run.prompts[2]!.includes(`${sibling} :: adoption scan > ${passingTitle}`));
});

test("criterion 2: tests cancelled by a throwing hook count as a regression", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { hookFailsAfterStart: true });
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "affected-suite-red");
  assert.match(String(refusal.detail), /adoption scan/);
});

test("criterion 2: a source change that stops a green suite loading is a whole-file regression", async t => {
  const run = await runRound(t, [fx => fx.write(source,
    `export const stamp: string = "stored";\nexport const revision = 1;\nif (revision > 0) throw new Error("no longer loads");\n`)]);
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${sibling} :: (whole file)`]);
});
