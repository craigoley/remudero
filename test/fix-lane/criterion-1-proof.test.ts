// W1-T16035 criterion 1: a fix round whose commit leaves tsc red is refused before push with typecheck-red.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runRound, typedTest } from "#test/helpers/fix-preflight-round.js";

test("criterion 1: a TS2322 test-file error is refused as typecheck-red and nothing is pushed", async t => {
  const run = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")]);
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.match(String(refusal.detail), /test\/fix-lane\/fix-types\.test\.ts.*TS2322/);
  assert.equal(refusal.candidate_head_sha, run.repo.git("rev-parse", "HEAD"));
  assert.equal(run.result.strikes, 1);
});

test("criterion 1: a TS2345 argument error (the same class) is refused the same way", async t => {
  const run = await runRound(t, [fx => fx.write(typedTest,
    "const take = (value: string): string => value;\nexport const reviewed = take(42);\n")]);
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.match(String(refusal.detail), /test\/fix-lane\/fix-types\.test\.ts.*TS2345/);
});

test("criterion 1: the typecheck refusal comes after the census check, like a census refusal", async t => {
  const run = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")]);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.ok(refusal, "a refusal was logged");
  const census = run.rows.findIndex(row => row.step === "fix.census_check");
  assert.ok(census >= 0 && census < run.rows.indexOf(refusal));
});

test("criterion 1: a commit that typechecks is pushed, as on origin/main", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)]);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
});
