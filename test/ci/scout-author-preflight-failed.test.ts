import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { authorPushEligibility, completeTestResult, concludeAuthorRun, testSummary } from "#scripts/preflight-author.mjs";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T19987: the symptom is still recorded when its failure occurs", (t) => {
  const root = ownedFixtureDir(t, "scout-author-failure").dir;
  const ledger = writeLedger([], { dir: join(root, "state") });
  const file = join(root, "failing.test.mjs");
  writeFileSync(file, `import { test } from "node:test";
test("a real author test failure", () => { throw new Error("controlled regression"); });
`);
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], {
    cwd: root, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "" },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  const summary = testSummary(`${result.stdout}\n${result.stderr}`);
  assert.equal(summary?.fail, 1, result.stdout);
  assert.equal(summary.cancelled, 0);
  assert.equal(completeTestResult(result), false);

  const receipt = {
    verdict: "failed", startedAt: new Date().toISOString(), headSha: "a".repeat(40),
    selection: "over-capacity", selectedArm: "affected-narrow",
    steps: [
      { name: "census-precheck", ok: true },
      { name: "static-preflight", ok: true },
      { name: "affected-tests-subset", ok: completeTestResult(result), testSummary: summary },
    ],
  };
  Object.assign(receipt, authorPushEligibility(receipt));
  t.mock.method(console, "error", () => {});
  const exit = concludeAuthorRun(receipt, {
    announce: false, headRef: "run-W1-T19987-1798632212251", ledger: () => ({ root }),
  });
  assert.equal(exit, 1);
  const rows = readFileSync(ledger.path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 1, "the real bounded ledger writer appends exactly one verdict");
  assert.equal(rows[0].step, "author_preflight.failed");
  assert.equal(rows[0].verdict, "failed");
  assert.equal(rows[0].task_id, "W1-T19987");
  assert.equal(rows[0].first_step, "affected-tests-subset");
  assert.equal(rows[0].head_sha, receipt.headSha);
  assert.equal(rows[0].exit_code, 1);
  assert.equal(rows[0].push_eligible, false);
});
