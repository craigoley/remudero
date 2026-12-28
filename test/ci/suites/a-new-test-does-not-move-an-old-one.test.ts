import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { placePaths } from "#src/lib/test-placement.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** In the reviewed map, scripts/test-placement/test-folders.tsv. */
const REVIEWED = "a-slow-lane-death-names-its-unit.test.ts";
const REVIEWED_NEIGHBOUR = "sweep.test.ts";
const importOf = (module: string): string => `import { run } from "#${"src"}/lib/${module}.js";\n`;

/** A checkout holding the repository's own placement map and the reviewed test, which reaches sweep twice as hard as review. */
function checkout(t: TestContext, reviewedPath: string): { root: string; write: (path: string, text: string) => void } {
  const root = mkdtempSync(join(tmpdir(), "rmd-placement-growth-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const name of ["subsystem-map.json", "test-folders.tsv"]) {
    const file = join("scripts/test-placement", name);
    write(file, "");
    cpSync(join(REPO_ROOT, file), join(root, file));
  }
  write(reviewedPath, `import { a, b, c, d } from "#${"src"}/lib/sweep.js";\nimport type { Row } from "#${"src"}/lib/review.js";\n`);
  write(`test/${REVIEWED_NEIGHBOUR}`, importOf("clock"));
  return { root, write };
}

const folderOf = (root: string, path: string, tree: string): string => placePaths(root, [path], tree)[0]!.placement.folder;

for (const [where, path] of [["at its old path", `test/${REVIEWED}`], ["after it moved into a folder", `test/sweep/${REVIEWED}`]] as const) {
  test(`new tests on a module do not move a reviewed test ${where}`, (t) => {
    const { root, write } = checkout(t, path);
    const before = folderOf(root, path, `growth-before-${where}`);
    assert.equal(before, "sweep");
    for (let i = 0; i < 40; i++) write(`test/new-sweep-suite-${i}.test.ts`, importOf("sweep"));
    assert.equal(folderOf(root, path, `growth-after-${where}`), before, "forty new sweep tests must not make sweep count for less");
  });
}

test("a tree with no reviewed test still weighs its modules over its own tests", (t) => {
  const { root, write } = checkout(t, "test/not-reviewed.test.ts");
  rmSync(join(root, "test", REVIEWED_NEIGHBOUR));
  for (let i = 0; i < 40; i++) write(`test/new-sweep-suite-${i}.test.ts`, importOf("sweep"));
  assert.equal(folderOf(root, "test/not-reviewed.test.ts", "growth-none-reviewed"), "review", "the common module counts for less");
});
