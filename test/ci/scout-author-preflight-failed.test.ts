import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { authorPushEligibility, completeTestResult, concludeAuthorRun, testSummary } from "#scripts/preflight-author.mjs";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T19987: the symptom is still recorded when its failure occurs", (t) => {
  const { dir: root } = ownedFixtureDir(t, "scout-author-failure");
  mkdirSync(join(root, "state"));
  const file = join(root, "failure.test.mjs");
  writeFileSync(file, 'import { test } from "node:test"; test("a real author test failure", () => { throw new Error("regression"); });\n');
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], {
    encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "" },
  });
  assert.equal(result.status, 1, result.stderr);
  const summary = testSummary(result.stdout);
  assert.equal(summary.fail, 1);
  assert.equal(summary.cancelled, 0);
  assert.equal(completeTestResult(result), false);

  const receipt = {
    startedAt: new Date().toISOString(), dryRun: false, verdict: "failed",
    selection: "over-capacity", selectedArm: "affected-narrow",
    steps: [
      { name: "census-precheck", ok: true },
      { name: "static-preflight", ok: true },
      { name: "affected-tests-subset", ok: completeTestResult(result), testSummary: summary },
    ],
  };
  const exitCode = concludeAuthorRun({ ...receipt, ...authorPushEligibility(receipt) }, {
    announce: false, headRef: "run-W1-T19987-1798613816628", ledger: () => ({ root }), log: () => {},
  });
  assert.equal(exitCode, 1);
  const rows = readFileSync(ledgerPathFor({ root }), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 1, "the default bounded child writes exactly one ledger row");
  assert.equal(rows[0].step, "author_preflight.failed");
  assert.equal(rows[0].task_id, "W1-T19987");
  assert.equal(rows[0].first_step, "affected-tests-subset");
  assert.equal(rows[0].exit_code, 1);
  assert.equal(rows[0].push_eligible, false);
});
