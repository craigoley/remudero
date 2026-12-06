// W1-T16035 invariant green-rounds-unchanged: a commit that typechecks and keeps every affected suite as green as at the
// start head pushes exactly as on origin/main; a suite already red at the start head never refuses the round.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runRound } from "#test/helpers/fix-preflight-round.js";

test("criterion 3: a green round pushes its commit on top of the start head with no refusal", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)]);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.notEqual(run.remoteHead(), run.start);
  assert.equal(run.repo.git("rev-parse", `${run.remoteHead()}^`), run.start);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
  const [preflight] = run.preflightRows;
  assert.deepEqual([preflight?.outcome, preflight?.suites], ["passed", 1], JSON.stringify(preflight));
});

test("criterion 3: a suite already red at the start head never refuses the round", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { redAtStart: true });
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.notEqual(run.remoteHead(), run.start);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
});

test("criterion 3: an exhausted affected-suite budget is logged and the push proceeds, never hanging", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { budgetMs: 0 });
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  const [preflight] = run.preflightRows;
  assert.deepEqual([preflight?.outcome, preflight?.reason], ["skipped", "affected-suite budget exhausted (0ms)"]);
});
