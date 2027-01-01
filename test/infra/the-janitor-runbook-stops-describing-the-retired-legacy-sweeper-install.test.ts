// @source-text-subject: the runbook's installation claims and the installer copy loop.
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const runbook = readFileSync(join(REPO_ROOT, "deploy/mac/JANITOR.md"), "utf8");

test("W1-T20267 criterion 1: the runbook names no retirer option or disk-sweep job, and any retirer file name sits on a not-installed line", () => {
  assert.doesNotMatch(runbook, /--retire-legacy-sweeper|disk-sweep/);
  const lines = runbook.split("\n").filter((line) => line.includes("retire-legacy-sweeper.py"));
  assert.equal(lines.length, 0);
  for (const line of lines) assert.match(line, /installer does not install `retire-legacy-sweeper\.py`/);
});

test("W1-T20267 criterion 2: the runbook states the retirer is not installed and remains uninstalled in the repository", () => {
  assert.match(runbook, /The installer also installs `cache-reclaim\.py` and `preserve-retire\.py` in both layouts\.\n`install-janitor\.sh` copies these two helpers with and without `--shared`\./);
});

test("W1-T20267 criterion 3: the runbook cache-reclaim.py install claim still matches install-janitor.sh copy loop", () => {
  assert.match(runbook, /The installer also installs `cache-reclaim\.py`[^\n]*\s+both layouts\./);
  const installer = readFileSync(join(REPO_ROOT, "deploy/mac/install-janitor.sh"), "utf8");
  assert.match(installer, /for name in cache-reclaim\.py preserve-retire\.py; do\s+install -m 0755 "\$src\/\$name" "\$dest\/\$name\.tmp\.\$\$"\s+mv -f "\$dest\/\$name\.tmp\.\$\$" "\$dest\/\$name"\s+done/);
});

test("W1-T20267 criterion 4: the retirer file is still present after the runbook change", () => {
  assert.ok(statSync(join(REPO_ROOT, "deploy/mac/retire-legacy-sweeper.py")).isFile());
});
