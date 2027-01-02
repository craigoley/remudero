import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T20674 criterion 1: a combined cap-test run registers each criterion once", () => {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: "" };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [
    "--test", "--test-reporter=tap", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts",
    "test/routing/inbox-draft-turn-cap-criterion-1.test.ts",
    "test/routing/inbox-draft-turn-cap-criterion-2.test.ts",
  ], { cwd: REPO_ROOT, env, encoding: "utf8" });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^# tests 2$/m, result.stdout);
  const titles = Array.from(result.stdout.matchAll(/^ok \d+ - (.+)$/gm), ([, title]) => title);
  assert.equal(titles.length, 2, result.stdout);
  assert.equal(new Set(titles).size, 2, result.stdout);
});
