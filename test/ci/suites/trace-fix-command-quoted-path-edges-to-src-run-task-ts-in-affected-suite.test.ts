import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { selectAffectedSuites } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const suite = "test/fix.test.ts";
const fix = "src/cli/commands/fix.ts";
const prompt = "src/lib/prompt-render.ts";
const gate = "src/lib/preopen-gate.ts";

test("W1-T19875 criterion 1: fix command quoted-path edges reach run-task", () => {
  // @source-text-subject: the selector consumes production module text as graph input.
  // Isolate the preopen route so the separate measurement-cadence read cannot satisfy the proof.
  const files = new Map([fix, prompt, gate].map(path => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  files.set(suite, 'import "../src/cli/commands/fix.js";');
  const selected = selectAffectedSuites(["src/run-task.ts"], { files, pathReaders: [] });
  assert.equal(selected.fullRun, false);
  assert.ok(selected.suites.includes(suite));
});

test("W1-T19875 criterion 2: ordinary import edges still select affected suites", () => {
  const files = new Map([
    [suite, 'import "../src/cli/commands/fix.js";'],
    [fix, 'import "../../lib/preopen-gate.js";'],
    [gate, "export const gate = 1;"],
  ]);
  const selected = selectAffectedSuites([gate], { files, pathReaders: [] });
  assert.equal(selected.fullRun, false);
  assert.ok(selected.suites.includes(suite));
});
