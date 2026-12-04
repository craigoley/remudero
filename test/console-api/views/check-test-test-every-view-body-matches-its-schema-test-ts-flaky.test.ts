import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T10249: check:test:test/every-view-body-matches-its-schema.test.ts:flaky is prevented, not retried", () => {
  // PR #12892's coverage run 39212061178 rejected the real HTTP response:
  // $.data.counts.kept: sent, never declared. The same assertion failed on retry.
  // The fix that landed in #12892 declares the field in InboxCounts.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  env.NODE_V8_COVERAGE = "";
  const run = spawnSync(process.execPath, [
    "--import", "tsx",
    "--import", "./test/setup/tmp-hygiene.ts",
    "--test", "--test-reporter=tap",
    "--test-name-pattern", "^every registered view body validates against its declared schema$",
    "test/every-view-body-matches-its-schema.test.ts",
  ], { cwd: REPO_ROOT, env, encoding: "utf8" });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^ok 1 - every registered view body validates against its declared schema$/m);
  assert.match(run.stdout, /^# tests 1$/m);
  assert.match(run.stdout, /^# fail 0$/m);
});
