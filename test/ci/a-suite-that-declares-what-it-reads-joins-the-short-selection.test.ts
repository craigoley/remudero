import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { affectedSelectionOrFull, readAffectedSuitesInput, selectAffectedSuites } from "#src/lib/affected-suites.js";
import { CENSUS_READS_MARKER, declaredReadWalks, discoverSourceTextReaders } from "#src/lib/source-text-readers.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// What core PR 24555 changed under src/. Its short run left out the census it broke, and main went red.
const PR_24555 = ["autonomy", "measurement-cadence", "rule-efficacy", "verdict-calibration"].map((name) => `src/lib/${name}.ts`);
const BROKEN_CENSUS = "test/a-union-read-of-an-unretained-step-is-refused.test.ts";

const SUITE = "test/a-reader.test.ts";
const chosen = (suiteText: string, changed: string): string | undefined => {
  const selection = selectAffectedSuites([changed], {
    files: new Map([[SUITE, suiteText], ["src/lib/alpha.ts", "export const alpha = 1;\n"], ["src/lib/beta.ts", "export const beta = 1;\n"]]),
    pathReaders: [],
    symbolSuites: [],
  });
  assert.equal(selection.fullRun, false, selection.reasons.join("; "));
  const inShortRun = selection.narrow?.includes(SUITE) === true;
  assert.equal(inShortRun, selection.suites.includes(SUITE), "the short run and the floor agree");
  return inShortRun ? selection.reasons.find((reason) => reason.includes(SUITE)) : undefined;
};
const declares = (reads: string) => `// ${CENSUS_READS_MARKER} ${reads}\nexport {};\n`;

test("W1-T19282: the census that 24555 broke is in the short selection for its diff", () => {
  const selection = affectedSelectionOrFull(PR_24555, () => readAffectedSuitesInput(REPO_ROOT, PR_24555, { symbolSuites: [] }));
  assert.equal(selection.fullRun, false, selection.reasons.join("; "));
  assert.ok(selection.narrow?.includes(BROKEN_CENSUS));
});

test("W1-T19282: a declared file, folder or pattern selects its suite, and the reason names the file", () => {
  for (const reads of ["src/lib/alpha.ts", "src/", "src/lib/*.ts — why", "learnings/ src/lib/alpha.ts", "../src/lib/alpha.ts, docs/"]) {
    assert.match(chosen(declares(reads), "src/lib/alpha.ts") ?? "", /declares that it reads src\/lib\/alpha\.ts/, reads);
  }
});

test("W1-T19282: a suite that declares another file, no file, or nothing stays out", () => {
  assert.equal(chosen(declares("src/lib/beta.ts"), "src/lib/alpha.ts"), undefined);
  assert.equal(chosen(declares("none — src/lib/alpha.ts is only quoted"), "src/lib/alpha.ts"), undefined);
  assert.equal(chosen(declares("src/lib/beta.ts — unlike src/lib/alpha.ts"), "src/lib/alpha.ts"), undefined, "a path in the reason is no read");
  assert.equal(chosen(`export const text = "${CENSUS_READS_MARKER} src/";\n`, "src/lib/alpha.ts"), undefined, "a string declares nothing");
  assert.equal(chosen("export {};\n", "src/lib/alpha.ts"), undefined);
});

test("W1-T19282: the walks read from a suite's text alone are those the whole tree gives", () => {
  let declared = 0;
  for (const reader of discoverSourceTextReaders(REPO_ROOT)) {
    const text = readFileSync(join(REPO_ROOT, reader.testFile), "utf8");
    const walks = declaredReadWalks(text);
    declared += walks.length > 0 ? 1 : 0;
    assert.deepEqual(walks.filter((walk) => !reader.walks.includes(walk)), [], reader.testFile);
  }
  assert.ok(declared >= 100, `only ${declared} suites declare a read`);
});
