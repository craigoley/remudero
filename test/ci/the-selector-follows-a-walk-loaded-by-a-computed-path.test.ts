import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// @ts-expect-error diff-class is an executable .mjs module outside tsconfig.
import { callsLoadedWalker, testOnlyRun } from "#scripts/diff-class.mjs";

const TEMP_NAMES_CENSUS = "test/mkdtemp-allowlist-rekey.test.ts";

// Spliced so this file does not itself read as the walker and the suites its fixtures spell.
const LIST = "readdir" + "Sync";
const LOAD = "await " + "import(";
const WALKER = [
  `export function scan(root) {\n  return ${LIST}(join(root, "test"));\n}`,
  "export function census(root) {\n  return scan(root).length;\n}",
  "export const wordCount = (text) => text.length;",
].join("\n");

function tree(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}loaded-walker-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "test"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "scripts/walk.mjs"), WALKER);
  return root;
}

test("W1-T20327: the test-only diff that turned main red runs the census of temp folder names", () => {
  // Core 25772's own file list.
  const changed = ["test/recon-gaps-relayed.test.ts", "test/recon-mount-routing.test.ts", "test/run-task.test.ts"];
  const run = testOnlyRun(changed) as { mode: string; files: string[] };
  assert.equal(run.mode, "files");
  assert.ok(run.files.includes(TEMP_NAMES_CENSUS));
});

test("W1-T20327: a walk loaded by a computed path selects the suite in each spelling the tests use", (t) => {
  const root = tree(t);
  const reaches = (suite: string) => callsLoadedWalker(suite, root, new Set(["test/"]));
  const script = 'const SCRIPT = join(REPO_ROOT, "scripts", "walk.mjs");\n';
  assert.equal(reaches(`${script}const mod = (${LOAD}pathToFileURL(SCRIPT).href)) as Shape;\nmod.scan(REPO_ROOT);`), true);
  assert.equal(reaches(`${script}const mod = ${LOAD}pathToFileURL(SCRIPT).href);\nmod.census(REPO_ROOT);`), true, "a caller of the walk walks too");
  assert.equal(reaches(`${script}const URL_OF = pathToFileURL(SCRIPT).href;\nconst { scan: walk } = ${LOAD}URL_OF);\nwalk(repoRoot());`), true);
  assert.equal(reaches(`const { scan } = ${LOAD}new URL("../scripts/walk.mjs", import.meta.url).href);\nscan(process.cwd());`), true);
  assert.equal(reaches(`const { scan } = ${LOAD}["#scripts", "walk.mjs"].join("/"));\nscan(REPO_ROOT);`), true);
});

test("W1-T20327: a suite that runs the loaded walk over its own fixture, or not at all, is not selected", (t) => {
  const root = tree(t);
  const load = `const mod = ${LOAD}pathToFileURL(join(REPO_ROOT, "scripts", "walk.mjs")).href);\n`;
  const reaches = (suite: string, areas = ["test/"]) => callsLoadedWalker(suite, root, new Set(areas));
  assert.equal(reaches(`${load}mod.scan(fixture.root);`), false, "a fixture holds no changed file");
  assert.equal(reaches(`${load}mod.wordCount(REPO_ROOT);`), false, "this function lists nothing");
  assert.equal(reaches(`${load}// mod.scan(REPO_ROOT)`), false, "a comment calls nothing");
  assert.equal(reaches(`${load}mod.scan(REPO_ROOT);`, ["docs/"]), false, "the walk reads no docs");
  assert.equal(reaches(`const mod = ${LOAD}somewhere);\nmod.scan(REPO_ROOT);`), false, "the path spells no module");
  assert.equal(reaches(`${load.replace("walk.mjs", "gone.mjs")}mod.scan(REPO_ROOT);`), false, "the module is not on disk");
  assert.equal(reaches('import { scan } from "#scripts/walk.mjs";\nscan(REPO_ROOT);'), false, "a written specifier is another arm's");
});
