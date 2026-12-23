import assert from "node:assert/strict";
import { test } from "node:test";

import { runRound, source } from "#test/helpers/fix-preflight-round.js";

test("W1-T16578: fix_refusal:affected-suite-red is prevented, not retried", async t => {
  // A healthy candidate clears preflight and publishes without creating a commit refusal.
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)]);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused" && row.reason === "affected-suite-red"), false);
  assert.ok(run.prompts.length === 1, `unexpected repeat worker dispatch for ${source}`);
});

test("W1-T16578: a failure the remedy does not heal still gets its fix round", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1)], { redAtStart: true });
  assert.equal(run.prompts.length, 1);
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused" && row.reason === "affected-suite-red"), true);
});
