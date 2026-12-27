import assert from "node:assert/strict";
import { test } from "node:test";

import { affectedSelectionOrFull, readAffectedSuitesInput, selectAffectedSuites } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// Starts the CLI as a child process and requires an empty home directory. Core PR 24866 added a package import at the top of
// a module that every start loads; its short run left this suite out, and main went red.
const CLI_START = "test/read-only-inspection.test.ts";
const PR_24866 = ["src/lib/measurement-cadence.ts", "test/a-mention-is-not-a-caller.test.ts"];

const shortRunHasIt = (changed: string, suite = CLI_START): boolean => {
  const selection = selectAffectedSuites([changed], {
    files: new Map([[suite, "export {};\n"], ["src/lib/alpha.ts", "export const alpha = 1;\n"], ["scripts/tool.mjs", "export {};\n"]]),
    pathReaders: [],
    symbolSuites: [],
  });
  assert.equal(selection.fullRun, false, selection.reasons.join("; "));
  return selection.narrow?.includes(suite) === true;
};

test("W1-T19482 criterion 1: the short selection for 24866's files holds the suite it broke", () => {
  const selection = affectedSelectionOrFull(PR_24866, () => readAffectedSuitesInput(REPO_ROOT, PR_24866, { symbolSuites: [] }));
  assert.equal(selection.fullRun, false, selection.reasons.join("; "));
  assert.ok(selection.narrow?.includes(CLI_START));
});

test("W1-T19482 criterion 2: a change under src selects the suite that starts the CLI, and a script change does not", () => {
  assert.equal(shortRunHasIt("src/lib/alpha.ts"), true);
  assert.equal(shortRunHasIt("scripts/tool.mjs"), false);
  assert.equal(shortRunHasIt("src/lib/alpha.ts", "test/another.test.ts"), false, "no other suite joins");
});
