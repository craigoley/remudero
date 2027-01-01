// @source-text-subject: the runbook's installer paragraph and installer usage claims.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const runbook = readFileSync(join(REPO_ROOT, "deploy/mac/JANITOR.md"), "utf8");

test("W1-T20492 criterion 1: the runbook names neither the legacy retirer nor its installer flag", () => {
  assert.doesNotMatch(runbook, /retire-legacy-sweeper/);
});

test("W1-T20492 criterion 2: the installer paragraph names cache-reclaim.py and preserve-retire.py as the helpers it copies", () => {
  const paragraph = runbook.split("\n\n").find((block) => block.startsWith("The installer also installs "));
  assert.ok(paragraph, "the installer paragraph is present");
  assert.match(paragraph, /installs `cache-reclaim\.py` and `preserve-retire\.py` in both layouts\./);
  const installer = readFileSync(join(REPO_ROOT, "deploy/mac/install-janitor.sh"), "utf8");
  assert.match(installer, /for name in cache-reclaim\.py preserve-retire\.py; do/);
});

test("W1-T20492 criterion 3: the runbook still documents the installer usage and that installs change no schedule", () => {
  assert.match(runbook, /bash deploy\/mac\/install-janitor\.sh --shared`/);
  assert.match(runbook, /`--shared-root PATH` installs/);
  assert.match(runbook, /`--code-only` changes no crontab line, no launchd job/);
  assert.match(runbook, /it does not\s+change schedules\./);
  assert.match(runbook, /Neither command changes a schedule\./);
});
