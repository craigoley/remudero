import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error diff-class is an executable .mjs module outside tsconfig.
import { censusSuiteFiles, importedWalkerWalksArea, testOnlyRun } from "#scripts/diff-class.mjs";

test("W1-T20328 criterion 1: a test-only change selects a suite that loads its walker by a computed import", () => {
  const changed = "test/a-board-commit-carries-the-lines-it-already-holds.test.ts";
  const run = testOnlyRun([changed]);
  assert.equal(run.mode, "files");
  assert.equal(run.files[0], changed);
  assert.ok(run.files.includes("test/ci/gates/every-fixture-the-staleness-scan-listed-ages-from-the-clock.test.ts"));

  const testDir = join(REPO_ROOT, "test", "ci", "suites");
  for (const source of [
    "await import(pathToFileURL(resolve(__dirname, '../../../scripts/fixture-copy-census.mjs')).href)",
    "const walkerPath = join(__dirname, '../../..', 'scripts', 'fixture-copy-census.mjs')\n" +
      "await import(pathToFileURL(walkerPath).href)",
    'const walkerPath = resolve(REPO_ROOT, "scripts/fixture-copy-census.mjs");\n' +
      "await import(pathToFileURL(walkerPath).href)",
  ]) {
    assert.equal(importedWalkerWalksArea(source, testDir, REPO_ROOT, new Set(["test/"])), true, source);
  }
});

test("W1-T20328 criterion 2: the files of the change that broke main select the temp folder allowlist suite", () => {
  // The three paths from core #25772 (ca926ce1b9).
  const run = testOnlyRun([
    "test/recon-gaps-relayed.test.ts",
    "test/recon-mount-routing.test.ts",
    "test/run-task.test.ts",
  ]);
  assert.equal(run.mode, "files");
  assert.ok(run.files.includes("test/mkdtemp-allowlist-rekey.test.ts"));
});

test("W1-T20328 criterion 3: a computed import of a module that does not walk adds no suite", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}computed-walker-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "scripts", "label.mjs"), 'export const area = "test";');
  writeFileSync(join(root, "test", "label.test.ts"), 'await import(pathToFileURL(join(REPO_ROOT, "scripts", "label.mjs")).href);');
  writeFileSync(join(root, "scripts", "docs.mjs"), 'export const walk = (root) => fs.readdirSync(join(root, "docs"));');
  writeFileSync(join(root, "test", "docs.test.ts"), 'await import(pathToFileURL(join(REPO_ROOT, "scripts", "docs.mjs")).href);');

  assert.deepEqual(censusSuiteFiles(["test/changed.test.ts"], root), []);
});

test("W1-T20457 criterion 1: a computed-import walker of the test population selects its suite through censusSuiteFiles", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}computed-walker-selects-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "scripts", "census-population-lister.mjs"),
    'export function listTestPopulation(root) { return execFileSync("git", ["-C", root, "ls-files", "test/"]).toString(); }');
  writeFileSync(join(root, "test", "walks-the-population.test.ts"),
    'const { listTestPopulation } = await import(pathToFileURL(resolve(__dirname, "../scripts/census-population-lister.mjs")).href);\n' +
    'listTestPopulation(REPO_ROOT);');

  assert.ok(censusSuiteFiles(["test/changed.test.ts"], root).includes("test/walks-the-population.test.ts"));
});

test("W1-T20457 criterion 2: a computed import of a non-walking module adds no suite while the changed test exists", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}computed-walker-guard-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "test", "changed.test.ts"), "// changed test fixture");
  writeFileSync(join(root, "scripts", "docs.mjs"), 'export const walk = (root) => fs.readdirSync(join(root, "docs"));');
  writeFileSync(join(root, "test", "docs.test.ts"),
    'await import(pathToFileURL(join(REPO_ROOT, "scripts", "docs.mjs")).href);');

  assert.deepEqual(censusSuiteFiles(["test/changed.test.ts"], root), []);
});

test("W1-T20457 criterion 3: a literal relative import of a walking module still selects its suite", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}literal-walker-selects-`));
  const walkerSpecifier = "../scripts/census-population-lister.mjs";
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "scripts", "census-population-lister.mjs"),
    'export function listTestPopulation(root) { return execFileSync("git", ["-C", root, "ls-files", "test/"]).toString(); }');
  writeFileSync(join(root, "test", "walks-the-population.test.ts"),
    `import { listTestPopulation } from "${walkerSpecifier}";\n` +
    'listTestPopulation(REPO_ROOT);');

  assert.ok(censusSuiteFiles(["test/changed.test.ts"], root).includes("test/walks-the-population.test.ts"));
});
