import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { retroPrompt } from "#src/run-task.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const source = readFileSync(join(REPO_ROOT, "src/run-task.ts"), "utf8");

// @source-text-subject: retroPrompt is worker-facing prose and this test pins its exact scope and stop instructions.
test("retro prompt permits plan task shards in scope", () => {
  for (const shellLess of [false, true]) {
    const prompt = retroPrompt("gather", "calibration", "RETRO-123", shellLess);
    assert.match(prompt, /edit ONLY MASTER-PLAN\.md\s+and records under plan\/proposals\.d\/ or task shards under plan\/tasks\.d\//);
    assert.match(prompt, /A task may be\s+filed as a new plan\/tasks\.d\/<id>-<slug>\.yaml shard/);
    assert.doesNotMatch(prompt, /create a task/i);
    assert.match(prompt, /do not\s+hand-edit plan\/tasks\.yaml/);
  }
});

test("retro commit instructions include task shards", () => {
  assert.match(retroPrompt("gather", "calibration", "RETRO-123", false),
    /git add MASTER-PLAN\.md \(plus any plan\/proposals\.d\/ record or plan\/tasks\.d\/ shard you wrote\)/);
  assert.match(retroPrompt("gather", "calibration", "RETRO-123", true),
    /git add MASTER-PLAN\.md \(plus any plan\/proposals\.d\/ record or\s+plan\/tasks\.d\/ shard you wrote\)/);
  assert.match(source, /declaredPaths: \["MASTER-PLAN\.md", "plan\/proposals\.d", "plan\/tasks\.d"\]/);
});

test("retro prompt preserves task filing scope and stop constraints", () => {
  const prompt = retroPrompt("gather", "calibration", "RETRO-123", true);
  assert.match(prompt, /Produce a PLAN-ONLY sync PR — edit ONLY MASTER-PLAN\.md\s+and records under plan\/proposals\.d\/ or task shards under plan\/tasks\.d\//);
  assert.match(prompt, /Task shards remain within this plan-only edit scope/);
  assert.match(prompt, /Do NOT push, open or edit a PR, or change branches/);
  assert.doesNotMatch(prompt, /Do NOT[^\n]*create a task/i);
});
