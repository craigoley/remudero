import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { retroPrompt } from "#src/lib/retro-prompt.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: the paths the retro run declares are a literal inside its command, which no import reaches.
const source = readFileSync(join(REPO_ROOT, "src/run-task.ts"), "utf8");
/** Both prompts a worker can get: with its own shell, and for a surface that has none. */
const prompts = [false, true].map((shellLess) => retroPrompt("GATHER", "CALIBRATION", "RETRO-1", shellLess));

test("retro prompt permits plan task shards in scope", () => {
  for (const prompt of prompts) {
    assert.match(prompt, /Produce a PLAN-ONLY sync PR — edit ONLY MASTER-PLAN\.md/);
    assert.match(prompt, /^and the proposal records under plan\/proposals\.d\/ or task shards under plan\/tasks\.d\/\.$/m);
    assert.match(prompt, /filed as a new plan\/tasks\.d\/<id>-<slug>\.yaml shard/);
    assert.doesNotMatch(prompt, /Do NOT[^\n]*create a task/i);
    assert.match(prompt, /hand-edit plan\/tasks\.yaml/);
  }
});

test("retro commit instructions include task shards", () => {
  const [withShell, shellLess] = prompts;
  assert.match(withShell!, /git add MASTER-PLAN\.md \(plus any plan\/proposals\.d\/ record or plan\/tasks\.d\/ shard you wrote\) && commit with a concise message;/);
  assert.match(shellLess!, /plan\/tasks\.d\/ shard you wrote\) && commit with a concise message;/);
  assert.match(shellLess!, /if your surface is shell-less, do NOT run git commands/);
  assert.match(source, /declaredPaths: \["MASTER-PLAN\.md", "plan\/proposals\.d", "plan\/tasks\.d"\]/);
});

test("retro prompt preserves task filing scope and stop constraints", () => {
  for (const prompt of prompts) {
    assert.match(prompt, /Task shards remain within this plan-only edit scope/);
    assert.match(prompt, /Do NOT push, open or edit a PR, or change branches/);
    assert.doesNotMatch(prompt, /Do NOT[^\n]*create a task/i);
  }
});
