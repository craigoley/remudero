import assert from "node:assert/strict";
import { test } from "node:test";
import { RETRO_ACCEPTANCE_BLOCK_GRAMMAR, retroPrompt } from "#src/lib/retro-prompt.js";

test("W1-T15436 criterion 1: retroPrompt is importable from its dedicated module and preserves its prompt contract", () => {
  const shellLess = retroPrompt("gather", "calibration", "RETRO-123", true);
  const withShell = retroPrompt("gather", "calibration", "RETRO-123");

  // Shell-less behavior: only the fallback form tells a shell-less surface to leave git to the harness.
  assert.match(shellLess, /if your surface is shell-less, do NOT run git commands/);
  assert.match(shellLess, /COMMIT_MESSAGE: <type>\(<scope>\): <subject>/);
  assert.doesNotMatch(withShell, /shell-less/);

  // Settled Rule 27 decision: proposal records are written and automatic filing is permitted.
  for (const text of [shellLess, withShell]) {
    assert.match(text, /rule 27 PERMITS\s+automatic filing/);
    assert.match(text, /proposal RECORDS/);
    assert.doesNotMatch(text, /PROPOSALS ONLY/);
    assert.match(text, /Remudero-Task: RETRO-123/);
    for (const line of RETRO_ACCEPTANCE_BLOCK_GRAMMAR) assert.ok(text.includes(line), `missing grammar line: ${line.trim()}`);
  }
});
