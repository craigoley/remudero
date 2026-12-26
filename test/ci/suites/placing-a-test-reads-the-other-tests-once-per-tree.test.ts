import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { loadPlacementData, placePaths, populationFor } from "#src/lib/test-placement.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** `label` keeps one test's texts apart from the other's: scans are kept for the whole process. */
const importOf = (module: string, label: string): string => `import { run } from "#${"src"}/lib/${module}.js";\n// ${label}\n`;

/** A checkout holding the repository's own placement map and three tests, two of them through one helper. */
function checkout(t: TestContext, label: string): { root: string; write: (path: string, text: string) => void } {
  const root = mkdtempSync(join(tmpdir(), "rmd-placement-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const file of ["subsystem-map.json", "test-folders.tsv"].map((name) => `scripts/test-placement/${name}`)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(REPO_ROOT, file), join(root, file));
  }
  write("test/helpers/board.ts", importOf("sweep", label));
  write("test/one.test.ts", `import { board } from "#${"test"}/helpers/board.js";\n// one ${label}\n`);
  write("test/two.test.ts", `import { board } from "#${"test"}/helpers/board.js";\n// two ${label}\n`);
  write("test/three.test.ts", importOf("clock", label));
  return { root, write };
}

test("placing a test at a tree already read opens no other test", (t) => {
  const { root } = checkout(t, "once");
  const first = placePaths(root, ["test/three.test.ts"], "tree-read-once");
  // Opening this one throws EISDIR, so a second read of the whole suite cannot pass unseen.
  symlinkSync(join(root, "test/helpers"), join(root, "test/unreadable.test.ts"));
  assert.throws(() => placePaths(root, ["test/three.test.ts"], "tree-not-read-yet"), { code: "EISDIR" }, "positive control: a new tree reads every test");
  assert.deepEqual(placePaths(root, ["test/three.test.ts"], "tree-read-once"), first);
});

test("the next tree scans only the texts the last tree did not have, and still follows a changed helper", (t) => {
  const { root, write } = checkout(t, "next");
  const data = loadPlacementData(root);
  const read = (tree: string): { scanned: string[]; modules: (path: string) => string[] } => {
    const scanned: string[] = [];
    const { features } = populationFor(root, data, tree, (text) => scanned.push(text));
    return { scanned, modules: (path) => features.get(path)!.imports.map((i) => i.module).sort() };
  };
  const first = read("scan-tree-1");
  assert.equal(first.scanned.length, 4, "three tests and the helper two of them share");
  assert.deepEqual(first.modules("test/one.test.ts"), ["helper:board", "sweep"]);
  assert.deepEqual(read("scan-tree-2").scanned, [], "the same texts under another tree are not scanned again");

  write("test/helpers/board.ts", importOf("daemon", "changed"));
  const changed = read("scan-tree-3");
  assert.deepEqual(changed.scanned, [importOf("daemon", "changed")], "only the changed text is scanned");
  assert.deepEqual(changed.modules("test/one.test.ts"), ["daemon", "helper:board"]);
  assert.deepEqual(changed.modules("test/two.test.ts"), ["daemon", "helper:board"]);
  assert.deepEqual(changed.modules("test/three.test.ts"), ["clock"]);
});
