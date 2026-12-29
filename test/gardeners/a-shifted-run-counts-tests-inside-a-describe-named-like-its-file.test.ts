import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { runSuiteShifted, runSuitesShifted } from "#src/lib/gate-gardener.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function fixture(t: TestContext, source: (file: string) => string): string {
  const dir = mkdtempSync(join(REPO_ROOT, "test/.tmp-w1-t19803-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = relative(REPO_ROOT, join(dir, "named-like-file.test.mjs"));
  writeFileSync(join(REPO_ROOT, file), source(file));
  return file;
}

test("W1-T19803: a shifted run of a file whose only describe is named like the file reaches a verdict", (t) => {
  const file = fixture(t, (path) => `
import { describe, it } from "node:test";
describe(${JSON.stringify(path)}, () => {
  it("the named child passes", () => {});
});
`);
  assert.deepEqual(runSuiteShifted(REPO_ROOT, file, 2, { measure: true }), {
    passed: true, pass: 1, tests: 1, failing: [],
  });
  assert.deepEqual(runSuitesShifted(REPO_ROOT, [file], 2).get(file), {
    passed: true, pass: 1, tests: 1, failing: [],
  });
});

test("W1-T19803: a file that reports only its own wrapper still reaches no verdict", (t) => {
  const file = fixture(t, () => "export {};\n");
  assert.throws(() => runSuiteShifted(REPO_ROOT, file, 2), /no named tests in TAP verdict/);
  const result = runSuitesShifted(REPO_ROOT, [file], 2).get(file);
  assert.ok(result && "error" in result);
  assert.match(result.error.message, /no named tests in TAP verdict/);
});
