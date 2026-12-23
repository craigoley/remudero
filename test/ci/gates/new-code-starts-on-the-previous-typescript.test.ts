import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createScanner, loadScanner, SyntaxKind } from "#src/lib/typescript-scanner.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** A tree whose only package is a stand-in typescript that exports its scanner under `subpath` alone. */
function treeWithScannerAt(subpath: string): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-scanner-name-"));
  const pkg = join(root, "node_modules", "typescript");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "typescript", type: "module", exports: { [subpath]: "./ast.js" } }));
  writeFileSync(join(pkg, "ast.js"), `export const createScanner = () => ${JSON.stringify(subpath)}; export const SyntaxKind = {};\n`);
  return root;
}

/** Copies `file` alone into the tree and prints `expression` of what it exports, as `loaded`. */
function runIn(root: string, file: string, expression: string) {
  const copy = join(root, "module" + file.slice(file.lastIndexOf(".")));
  copyFileSync(join(REPO_ROOT, file), copy);
  return spawnSync(process.execPath, ["--input-type=module", "-e", `const loaded = await import(process.argv[1]); console.log(${expression})`, copy], { cwd: root, encoding: "utf8" });
}

for (const subpath of ["./unstable/ast", "./ast"]) {
  test(`W1-T18433: the daemon's scanner loads from a package that has only ${subpath}`, () => {
    const root = treeWithScannerAt(subpath);
    try {
      const scanner = runIn(root, "src/lib/typescript-scanner.ts", "loaded.createScanner()");
      assert.equal(scanner.stdout.trim(), subpath, scanner.stderr);
      // The merge verdict imports this counter while the daemon starts, so it must load as well.
      const census = runIn(root, "scripts/fixture-copy-census.mjs", "typeof loaded.countFixtureCopies");
      assert.equal(census.stdout.trim(), "function", census.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("W1-T18433: any other load failure is thrown, not hidden", () => {
  const asked: string[] = [];
  const missing = Object.assign(new Error("no typescript"), { code: "MODULE_NOT_FOUND" });
  assert.throws(() => loadScanner((name) => { asked.push(name); throw missing; }), missing);
  assert.deepEqual(asked, ["typescript/ast"]);
});

test("W1-T18433: the installed package still gives a working scanner", () => {
  const scanner = createScanner(true);
  scanner.setText("const a = 1;");
  assert.equal(scanner.scan(), SyntaxKind.ConstKeyword);
});

test("W1-T18433: no file under src names a typescript subpath in a static import", () => {
  const { stdout } = spawnSync("git", ["grep", "-nE", "from [\"']typescript/", "--", "src"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(stdout, "");
});
