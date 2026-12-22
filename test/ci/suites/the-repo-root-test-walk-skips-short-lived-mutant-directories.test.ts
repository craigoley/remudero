/**
 * W1-T17827 acceptance: the root-helper codemod's walk of test/ never enters a `mutants-*` shadow checkout. OBSERVED
 * 2026-12-22 on #23088: another rule suite removed its shadow mid-walk, and rule-checks went red with ENOENT.
 */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
// @ts-expect-error the codemod is an executable JavaScript module
import { testFiles } from "#scripts/test-repo-root-codemod.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function plant(root: string, files: string[]): void {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "");
  }
}

test("W1-T17827 criterion 1: the test-file walk never enters a mutant shadow directory", (t) => {
  const root = ownedFixtureDir(t, "codemod-walk").dir;
  plant(root, ["test/a.test.ts", "test/nested/b.test.ts", "test/mutants-planted/test/c.test.ts"]);
  // The shadow is listed, then gone: any read inside one fails as it does in CI.
  const entered: string[] = [];
  const vanishing = (directory: string, options: { withFileTypes: true }) => {
    entered.push(directory);
    if (directory.includes("mutants-")) throw Object.assign(new Error(`ENOENT: scandir '${directory}'`), { code: "ENOENT" });
    return readdirSync(directory, options);
  };
  assert.throws(() => vanishing(join(root, "test", "mutants-planted"), { withFileTypes: true }), /ENOENT/, "positive control");
  entered.length = 0;
  assert.deepEqual(testFiles(root, vanishing), ["test/a.test.ts", "test/nested/b.test.ts"]);
  assert.deepEqual(entered, [join(root, "test"), join(root, "test", "nested")]);
});

test("W1-T17827 invariant: every test file outside a mutant shadow is still listed", (t) => {
  const root = ownedFixtureDir(t, "codemod-walk").dir;
  const listed = ["test/a.test.ts", "test/mutants.test.ts", "test/mutants/c.test.ts", "test/nested/deep/b.test.ts"];
  plant(root, [...listed, "test/helpers/h.test.ts", "test/fixtures/f.test.ts", "test/nested/plain.ts"]);
  assert.deepEqual(testFiles(root), listed);
});
