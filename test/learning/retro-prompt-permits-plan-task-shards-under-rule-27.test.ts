import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const source = readFileSync(join(REPO_ROOT, "src/run-task.ts"), "utf8");
const promptSource = source.slice(source.indexOf("export function retroPrompt("), source.indexOf("/**\n * Injectable exec seam for {@link readUsageSnapshot}"));

// @source-text-subject: retroPrompt is worker-facing prose and this test pins its exact scope and stop instructions.
test("retro prompt permits plan task shards in scope", () => {
  assert.match(promptSource, /Produce a PLAN-ONLY sync PR — edit ONLY MASTER-PLAN\.md/);
  assert.match(promptSource, /"and the proposal records under plan\/proposals\.d\/ or task shards under plan\/tasks\.d\/\."/);
  assert.match(promptSource, /filed as a new plan\/tasks\.d\/<id>-<slug>\.yaml shard/);
  assert.doesNotMatch(promptSource, /Do NOT[^\n]*create a task/i);
  assert.match(promptSource, /hand-edit plan\/tasks\.yaml/);
});

test("retro commit instructions include task shards", () => {
  assert.match(promptSource, /git add MASTER-PLAN\.md \(plus any plan\/proposals\.d\/ record or plan\/tasks\.d\/ shard you wrote\) && commit with a concise message;/);
  assert.match(promptSource, /plan\/tasks\.d\/ shard you wrote\) && commit with a concise message;/);
  assert.match(promptSource, /if your surface is shell-less, do NOT run git commands/);
  assert.match(source, /declaredPaths: \["MASTER-PLAN\.md", "plan\/proposals\.d", "plan\/tasks\.d"\]/);
});

test("retro prompt preserves task filing scope and stop constraints", () => {
  assert.match(promptSource, /Task shards remain within this plan-only edit scope/);
  assert.match(promptSource, /Do NOT push, open or edit a PR, or change branches/);
  assert.doesNotMatch(promptSource, /Do NOT[^\n]*create a task/i);
});
