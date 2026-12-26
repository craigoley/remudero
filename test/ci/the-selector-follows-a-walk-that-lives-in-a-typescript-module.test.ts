import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { readAffectedListings, readAffectedListingsAsync } from "#src/lib/affected-suites.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// @ts-expect-error diff-class is an executable .mjs module outside tsconfig.
import { callsHelperWalker, censusSuiteFiles, unresolvedImports } from "#scripts/diff-class.mjs";

const ARCHIVE_CENSUS = "test/ledger/every-ledger-archive-reader-declares-what-it-does-with-cold-archives.test.ts";

// Spliced so this file does not itself read as the walker its fixtures spell.
const LIST = "readdir" + "Sync";
const NEAR = "./near.js", QUOTED = "../src/quoted.js", GONE = "../src/gone.js";
const WALKER = [
  `const files = (dir: string) => ${LIST}(dir).map(String);`,
  'export function sites(root: string) {\n  return ["src", "scripts"].flatMap((dir) => files(root + "/" + dir));\n}',
  "export function census(root: string) {\n  if (sites(root).length > 0) throw new Error(root);\n}",
  "export const wordCount = (text: string) => text.length;",
].join("\n");

function tree(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}ts-walker-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["src/lib", "scripts", "test"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "src/lib/walk.ts"), WALKER);
  return { root, testDir: join(root, "test") };
}

test("W1-T19248: the archive census that 24511 broke is selected for its diff", () => {
  assert.ok(censusSuiteFiles(["src/lib/panel-graph.ts"]).includes(ARCHIVE_CENSUS));
  assert.equal(censusSuiteFiles(["docs/x.md"]).includes(ARCHIVE_CENSUS), false, "its walk reads no docs");
});

test("W1-T19248: only a source walk over the repository itself selects a suite", (t) => {
  const { root, testDir } = tree(t);
  const src = new Set(["src/", "src/lib/"]);
  const reaches = (names: string, call: string, spec = "#src/lib/walk.js", areas = src) =>
    callsHelperWalker(`import { ${names} } from "${spec}";\n${call};\n`, testDir, root, areas);
  assert.equal(reaches("sites", "sites(REPO_ROOT)"), true);
  assert.equal(reaches("census as holds", "holds(repoRoot())"), true, "a caller of the walk walks too");
  assert.equal(reaches("census", "census(process.cwd())", "../src/lib/walk.js"), true);
  assert.equal(reaches("census", "census(fixture.dir)"), false, "a walk over a fixture reads no changed file");
  assert.equal(reaches("wordCount", "wordCount(REPO_ROOT)"), false, "this function lists nothing");
  assert.equal(reaches("census", "// census(REPO_ROOT)"), false, "a comment calls nothing");
  assert.equal(reaches("census", "census(REPO_ROOT)", undefined, new Set(["docs/"])), false);
  assert.equal(reaches("census", "census(REPO_ROOT)", "#src/lib/absent.js"), false);

  writeFileSync(join(root, "scripts/walk.mts"), WALKER);
  assert.equal(reaches("census", "census(REPO_ROOT)", "#scripts/walk.mjs"), true, "x.mjs is x.mts on disk");
});

test("W1-T19248: a runner that lists the test folder joins no test-only diff", (t) => {
  const { root, testDir } = tree(t);
  writeFileSync(join(root, "src/lib/runner.ts"), WALKER.replace('["src", "scripts"]', '["test"]'));
  const suite = 'import { census } from "#src/lib/runner.js";\ncensus(REPO_ROOT);\n';
  assert.equal(callsHelperWalker(suite, testDir, root, new Set(["test/"])), false);
});

test("W1-T19248: an import the selector finds no file for is counted and named", (t) => {
  const { root, testDir } = tree(t);
  const suite = [
    "// import quoted in a comment",
    'import { test } from "node:test";',
    'import { sites } from "#src/lib/walk.js";',
    'import type { Gone } from "#src/lib/gone.js";',
    `import { near } from "${NEAR}";`,
    "const FIXTURE = `",
    `import { x } from "${QUOTED}";`,
    "`;",
  ].join("\n");
  assert.deepEqual(unresolvedImports(suite, testDir, root), ["#src/lib/gone.js", NEAR]);

  writeFileSync(join(testDir, "lost.test.ts"), suite);
  // A suite the diff itself edits is not listed, but its lost imports are told all the same.
  for (const changed of ["src/lib/walk.ts", "test/lost.test.ts"]) {
    const unresolved = new Map<string, string[]>();
    censusSuiteFiles([changed], root, unresolved);
    assert.deepEqual([...unresolved], [["test/lost.test.ts", ["#src/lib/gone.js", NEAR]]], changed);
  }
});

test("W1-T19248: the job log shows the count of unresolved imports", async (t) => {
  const { root, testDir } = tree(t);
  const said: string[] = [];
  t.mock.method(console, "error", (line: string) => said.push(line));
  writeFileSync(join(testDir, "found.test.ts"), 'import { sites } from "#src/lib/walk.js";\nsites(REPO_ROOT);\n');
  assert.deepEqual(readAffectedListings(root, ["src/lib/walk.ts"]), ["test/found.test.ts"]);
  assert.deepEqual(said.splice(0), ["diff-class: census unresolved_imports=0"]);

  writeFileSync(join(testDir, "lost.test.ts"), `import { gone } from "${GONE}";\ngone();\n`);
  assert.deepEqual(await readAffectedListingsAsync(root, ["src/lib/walk.ts"]), ["test/found.test.ts"]);
  assert.deepEqual(said, ["diff-class: census unresolved_imports=1: test/lost.test.ts (../src/gone.js)"]);
});
