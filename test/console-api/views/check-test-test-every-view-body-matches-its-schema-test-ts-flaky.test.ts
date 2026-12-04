import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T10249: check:test:test/every-view-body-matches-its-schema.test.ts:flaky is prevented, not retried", () => {
  // On e408120d27 the version-2 case failed in fixture cleanup with ENOTEMPTY.
  // On the retry the same case, and every other case in the file, passed.
  const recordedCase = "a version 2 view body refuses every clock stamp version 1 carried in data";
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  env.NODE_V8_COVERAGE = "";
  const run = spawnSync(process.execPath, [
    "--import", "tsx",
    "--import", "./test/setup/tmp-hygiene.ts",
    "--test", "--test-reporter=tap",
    "--test-name-pattern", `^${recordedCase}$`,
    "test/every-view-body-matches-its-schema.test.ts",
  ], { cwd: REPO_ROOT, env, encoding: "utf8" });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(run.stdout.split("\n").includes(`ok 1 - ${recordedCase}`), run.stdout);
  assert.match(run.stdout, /^# tests 1$/m);
  assert.match(run.stdout, /^# fail 0$/m);
});
