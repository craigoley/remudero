/**
 * W1-T18546: a suite that reads source files it names by a path relative to itself, outside the read call, is selected when
 * one of them changes. The short run left test/ledger-rotation.test.ts out of #23573 because its list of files was not seen.
 *
 * @source-text-subject: source text is the selector's input. The last case hands it a suite of this repository.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { buildAffectedSuitesGraph, selectAffectedSuites } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const READS = 'for (const rel of LIST) readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");\n';
/** Kept out of the import text below, because no new test may hold a relative import (W1-T9864). */
const WALK = '"../scripts/walk.mjs"';
const files = new Map(Object.entries({
  "src/lib/status.ts": "export const status = 1;\n",
  "src/lib/other.ts": "export const other = 1;\n",
  "scripts/walk.mjs": "export const walk = 1;\n",
  "test/lists.test.ts": `const LIST = [\n  "../src/lib/status.ts", // why it is read\n  "../src/lib/gone.ts",\n];\n${READS}`,
  "test/deep/er/lists.test.ts": `const LIST = ["../../../src/lib/status.ts", '../../../scripts/walk.mjs'];\n${READS}`,
  "test/comment.test.ts": `// "../src/lib/status.ts" is only named here\nconst LIST = [];\n${READS}`,
  "test/imports.test.ts": `import { walk } from ${WALK};\nconst again = await import(\n  ${WALK});\n`,
}));
/** Both selections of a change to `path`. No symbol is named, so a suite is in the short one only by its path. */
const select = (path: string) => {
  const { suites, narrow, reasons } = selectAffectedSuites([path], { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT });
  return { suites, narrow, reasons };
};

test("W1-T18546 criterion 1: a suite that lists a source file by a relative path is in both selections when that file changes", () => {
  const readers = ["test/deep/er/lists.test.ts", "test/lists.test.ts"];
  const { suites, narrow, reasons } = select("src/lib/status.ts");
  assert.deepEqual(narrow, readers);
  assert.deepEqual(suites, readers);
  assert.deepEqual(reasons, readers.map((suite) => `${suite}: names a changed file by path`));
  assert.deepEqual(select("src/lib/other.ts").narrow, [], "a file no suite names selects none");
});

test("W1-T18546 criterion 2: an import by a relative path adds nothing, and a named path is no edge of the import graph", () => {
  assert.deepEqual(select("scripts/walk.mjs").narrow, ["test/deep/er/lists.test.ts"]);
  assert.deepEqual(select("scripts/walk.mjs").suites, ["test/deep/er/lists.test.ts", "test/imports.test.ts"]);
  const { importers, namedDependencies } = buildAffectedSuitesGraph(files, [], { root: REPO_ROOT });
  assert.equal(importers.get("src/lib/status.ts"), undefined);
  assert.deepEqual([...namedDependencies.get("test/lists.test.ts")!], ["src/lib/status.ts"], "a path no file has is dropped");
});

test("W1-T18546 criterion 3: the suite a short run left out of #23573 is selected for the file that pull request changed", () => {
  const suite = "test/ledger-rotation.test.ts";
  const real = new Map([["src/lib/status.ts", ""], [suite, readFileSync(join(REPO_ROOT, suite), "utf8")]]);
  const input = { files: real, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
  assert.deepEqual(selectAffectedSuites(["src/lib/status.ts"], input).narrow, [suite]);
});
