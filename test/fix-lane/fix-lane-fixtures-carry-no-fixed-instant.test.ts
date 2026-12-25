/**
 * W1-T15757: a fix-lane fixture that pins a fixed date-time ages past a staleness threshold as the real clock
 * moves on. The two fixtures below derive their instants from the live clock; this guard keeps it so.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const FIXTURES = [
  "test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts",
  "test/fix-lane/a-fix-child-writes-how-long-each-step-before-its-admission-took.test.ts",
];

/** A quoted ISO-8601 date-time literal, e.g. "2026-11-14T16:54:00.000Z". */
const QUOTED_INSTANT = /["'`]\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[^"'`]*["'`]/;

function codeLines(path: string): string[] {
  return readFileSync(join(REPO_ROOT, path), "utf8").split("\n").filter((l) => !l.trimStart().startsWith("//"));
}

test("fix-lane fixtures carry no fixed instant in code", () => {
  for (const path of FIXTURES) {
    const lines = codeLines(path);
    assert.ok(lines.length > 10, `${path} was read`);
    const offenders = lines.filter((l) => QUOTED_INSTANT.test(l));
    assert.deepEqual(offenders, [], `${path} pins a fixed instant`);
  }
  assert.ok(QUOTED_INSTANT.test('const at = "2026-11-14T16:54:00.000Z";'), "the pattern sees a fixed instant");
});
