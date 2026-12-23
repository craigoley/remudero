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
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => fx.writeSource("stored", 2)], { redAtStart: true });
  assert.equal(run.prompts.length, 2);
  assert.ok(run.prompts[1]!.includes(`${sibling} :: adoption scan > ${passingTitle}`));
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused" && row.reason === "affected-suite-red"), true);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
});
