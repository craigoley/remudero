import assert from "node:assert/strict";
import { test } from "node:test";
import { passingTitle, runRound, sibling, source, typedTest } from "#test/helpers/fix-preflight-round.js";

const blocked = ".github/workflows/needed.yml";
const outcome = `NEEDS_SCOPE ${blocked}`;

test("W1-T20212: fix.commit_refused no longer recurs", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => fx.writeSource("stored", 2)], { outcome });
  assert.equal(run.prompts.length, 2, "the retained scope repair gets its own diagnostic turn");
  assert.ok(run.prompts[1]!.includes(`${sibling} :: adoption scan > ${passingTitle}`));
  assert.equal(run.rows.filter(row => row.step === "fix.dispatch").length, 1);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.affected_suite_self_heal").map(row => row.outcome), ["healed"]);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.notEqual(run.remoteHead(), run.start);
  assert.equal(run.result.reason, "workflow scope need escalated");
  assert.match(run.repo.git("show", `${run.remoteHead()}:${source}`), /revision = 2/);
  assert.deepEqual(run.repo.git("diff", "--name-only", run.start, run.remoteHead()).split("\n"), [source]);
});

test("W1-T20212: the symptom is still recorded when its failure occurs", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => fx.writeSource("lost", 2)], { outcome });
  assert.equal(run.prompts.length, 2);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.affected_suite_self_heal").map(row => row.outcome), ["still-red"]);
  const refusals = run.rows.filter(row => row.step === "fix.commit_refused");
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0]?.reason, "affected-suite-red");
  assert.equal(refusals[0]?.detail, `${sibling} :: adoption scan > ${passingTitle}`);
  assert.equal(refusals[0]?.candidate_head_sha, run.repo.git("rev-parse", "HEAD"));
});

test("W1-T20212: a repair turn cannot publish the requested scope path", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => {
    fx.writeSource("stored", 2);
    fx.write(blocked, "{}\n");
  }], { outcome });
  assert.equal(run.prompts.length, 2);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.deepEqual(run.repo.git("diff", "--name-only", run.start, run.remoteHead()).split("\n"), [source]);
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused"), false);
});

test("W1-T20212: a worker-owned repair carrying the requested path stays private", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => {
    fx.writeSource("stored", 2);
    fx.write(blocked, "name: changed\n");
  }], { outcome, workerOwned: true, staged: ["src", "test", ".github"], seed: { [blocked]: "name: original\n" } });
  assert.equal(run.prompts.length, 2);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
  assert.match(run.repo.git("show", `HEAD:${blocked}`), /changed/);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused").map(row => row.reason), ["affected-suite-red"]);
});

test("W1-T20212: the retained candidate's typecheck cannot clear a different repair commit", async t => {
  const run = await runRound(t, [fx => {
    fx.writeSource("lost", 1);
    fx.write(blocked, "name: pending\n");
  }, fx => {
    fx.writeSource("stored", 2);
    fx.write(typedTest, "export const reviewed: string = 42;\n");
  }], { outcome });
  assert.equal(run.prompts.length, 2);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused").map(row => row.reason), ["typecheck-red"]);
});
