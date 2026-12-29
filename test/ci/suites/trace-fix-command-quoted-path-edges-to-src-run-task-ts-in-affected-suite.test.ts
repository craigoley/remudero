import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { selectAffectedSuites } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const suite = "test/fix.test.ts";
const fix = "src/cli/commands/fix.ts";
const report = "src/lib/report-commands.ts";
const digest = "src/lib/digest.ts";
const cadence = "src/lib/measurement-cadence.ts";
const gate = "src/lib/preopen-gate.ts";
const suiteImport = 'import "#src/cli/commands/fix.js";';

test("W1-T19875 criterion 1: fix command quoted-path edges reach run-task", () => {
  // @source-text-subject: the selector consumes production module text as graph input.
  // @census-reads: src/cli/commands/fix.ts src/lib/report-commands.ts src/lib/digest.ts src/lib/measurement-cadence.ts
  // Isolate the production route that reads the entry source for the verb census.
  const files = new Map([fix, report, digest, cadence].map(path => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  files.set(suite, suiteImport);
  const selected = selectAffectedSuites(["src/run-task.ts"], { files, pathReaders: [] });
  assert.equal(selected.fullRun, false);
  assert.ok(selected.suites.includes(suite));
});

test("W1-T19875 criterion 2: ordinary import edges still select affected suites", () => {
  const files = new Map([
    [suite, suiteImport],
    [fix, 'import "#src/lib/preopen-gate.js";'],
    [gate, "export const gate = 1;"],
  ]);
  const selected = selectAffectedSuites([gate], { files, pathReaders: [] });
  assert.equal(selected.fullRun, false);
  assert.ok(selected.suites.includes(suite));
});
