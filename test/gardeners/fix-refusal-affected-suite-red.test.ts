import assert from "node:assert/strict";
import { test } from "node:test";

import { passingTitle, runRound, sibling } from "#test/helpers/fix-preflight-round.js";

test("W1-T16578: fix_refusal:affected-suite-red is prevented, not retried", async t => {
  // Separate node invocations share the candidate's local cache. The baseline stays green;
  // the candidate reproduces the same failure twice before the cache recovers.
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { seed: {
    [sibling]: `import { strictEqual } from "node:assert";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { revision } from "#src/cli/commands/fix.js";
test(${JSON.stringify(passingTitle)}, () => {
  if (revision < 1) return;
  const cache = ".suite-attempts";
  const attempts = existsSync(cache) ? readFileSync(cache, "utf8").length : 0;
  appendFileSync(cache, "x");
  strictEqual(attempts >= 2, true, "candidate cache has not recovered");
});\n`,
  } });
  assert.deepEqual(run.preflightRows.map(row => row?.healed), [[sibling]], JSON.stringify(run.preflightRows));
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused" && row.reason === "affected-suite-red"), false);
  assert.equal(run.prompts.length, 1, "healing must avoid a second worker dispatch");
});

test("W1-T16578: a failure the remedy does not heal still gets its fix round", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => fx.writeSource("lost", 2), fx => fx.writeSource("stored", 3)],
    { redAtStart: true });
  assert.equal(run.rows.filter(row => row.step === "fix.dispatch").length, 2);
  assert.ok(run.prompts[2]!.includes(`${sibling} :: adoption scan > ${passingTitle}`));
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused" && row.reason === "affected-suite-red"), true);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
});

const selfHeals = (rows: Array<Record<string, unknown> & { step: string }>) =>
  rows.filter(row => row.step === "fix.affected_suite_self_heal").map(row => row.outcome);

// The recorded round: the writer reports FIXED with a commit that turns a test red every time it runs.
test("W1-T19175: fix_refusal:affected-suite-red is prevented, not retried", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => fx.writeSource("stored", 2)]);
  assert.deepEqual(selfHeals(run.rows), ["healed"]);
  assert.equal(run.rows.filter(row => row.step === "fix.dispatch").length, 1);
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused"), false);
  assert.ok(run.prompts[1]!.includes("(affected-suite-red)"));
  assert.ok(run.prompts[1]!.includes(`${sibling} :: adoption scan > ${passingTitle}`));
  assert.equal(run.result.strikes, 1);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.match(run.repo.git("show", `${run.remoteHead()}:src/cli/commands/fix.ts`), /"stored"/);
});

test("W1-T19175: a failure the remedy does not heal still gets its fix round", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => fx.writeSource("lost", 2), fx => fx.writeSource("stored", 3)]);
  assert.deepEqual(selfHeals(run.rows), ["still-red"]);
  assert.equal(run.rows.filter(row => row.step === "fix.dispatch").length, 2);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused").map(row => row.reason), ["affected-suite-red"]);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
});

test("W1-T19175: a repair whose re-check cannot run the red suite keeps the refusal", async t => {
  // Revision 2 kills the test runner itself, so the re-check ends with no answer about the refused test.
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => fx.writeSource("lost", 2), fx => fx.writeSource("stored", 3)],
    { seed: {
      [sibling]: `import { strictEqual } from "node:assert";
import { describe, test } from "node:test";
import { revision, stamp } from "#src/cli/commands/fix.js";
if (Number(revision) === 2) process.kill(process.ppid, "SIGKILL");
describe("adoption scan", () => {
  test(${JSON.stringify(passingTitle)}, () => strictEqual(stamp, "stored"));
});\n`,
    } });
  assert.deepEqual(selfHeals(run.rows), ["still-red"]);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused").map(row => row.reason), ["affected-suite-red"]);
  assert.equal(run.rows.filter(row => row.step === "fix.dispatch").length, 2);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
});
