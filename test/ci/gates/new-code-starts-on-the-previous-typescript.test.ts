import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import * as installed from "typescript/ast";
import { createScanner, SyntaxKind } from "#src/lib/typescript-scanner.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const { CHILD_ENTRIES, WORKER_ENTRIES, buildChildEntries } = createRequire(import.meta.url)("#scripts/build-child-entries.mjs") as {
  CHILD_ENTRIES: readonly { name: string; source: string }[];
  WORKER_ENTRIES: readonly string[];
  buildChildEntries(options: { root: string; outDir: string; entries: readonly unknown[]; workers: readonly unknown[] }): Promise<unknown>;
};

/** A tree whose only package is a stand-in typescript that exports its scanner under `subpath` alone, from the real file's path. */
function treeWithScannerAt(subpath: string): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-scanner-name-"));
  const pkg = join(root, "node_modules", "typescript");
  mkdirSync(join(pkg, "dist", "ast"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "typescript", type: "module", exports: { [subpath]: "./dist/ast/index.js" } }));
  writeFileSync(join(pkg, "dist", "ast", "index.js"), `export const createScanner = () => ${JSON.stringify(subpath)}; export const SyntaxKind = {};\n`);
  return root;
}

/** Copies `file` alone to its own path in the tree and prints `expression` of what it exports, as `loaded`. */
function runIn(root: string, file: string, expression: string) {
  const copy = join(root, file);
  mkdirSync(dirname(copy), { recursive: true });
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
  const root = mkdtempSync(join(tmpdir(), "rmd-scanner-none-"));
  try {
    for (const file of ["src/lib/typescript-scanner.ts", "scripts/fixture-copy-census.mjs"]) {
      const { status, stderr } = runIn(root, file, "loaded");
      assert.notEqual(status, 0, file);
      assert.match(stderr, /ERR_MODULE_NOT_FOUND/, file);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

test("W1-T18506: the scanner under tsx is the package's own module, not a rewritten copy", () => {
  // tsx rewrites an ES module that is loaded with `require`; that copy is over 15 times slower and never the same function.
  assert.equal(createScanner, installed.createScanner);
  assert.equal(SyntaxKind, installed.SyntaxKind);
  const { stdout } = spawnSync("git", ["grep", "-nE", "(require|load)\\w*\\([\"']typescript/", "--", "src", "scripts"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(stdout, "", "no source file loads the scanner with require");
});

test("W1-T18506: every bundled entry starts without a TypeScript name that the older package lacks", async () => {
  // Reads the builder's own lists, so an entry added later is covered. A bundle hoists the static imports of every module
  // it holds, also of a script that src only loads later with import(), so one such import stops the whole process.
  const sources = [...CHILD_ENTRIES.map((entry) => entry.source), ...WORKER_ENTRIES];
  const { metafile } = await build({
    absWorkingDir: REPO_ROOT, entryPoints: sources, outdir: "unwritten", write: false, metafile: true,
    bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
  });
  const outputs = Object.values(metafile.outputs);
  assert.equal(outputs.length, sources.length);
  const imported = outputs.flatMap((output) => output.imports.map((entry) => entry.path));
  assert.ok(imported.includes("@swc/core"), "the bundles' package imports were read");
  assert.deepEqual(imported.filter((path) => path.startsWith("typescript")), []);
});

test("W1-T18506: a bundle's source map names only files that exist", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "rmd-bundle-map-"));
  try {
    await buildChildEntries({ root: REPO_ROOT, outDir, entries: CHILD_ENTRIES.filter((entry) => entry.name === "run-child"), workers: [] });
    const { sources } = JSON.parse(readFileSync(join(outDir, "run-child.mjs.map"), "utf8")) as { sources: string[] };
    assert.ok(sources.some((source) => source.endsWith("typescript/dist/ast/scanner.js")), "the bundle holds the scanner");
    assert.deepEqual(sources.filter((source) => !existsSync(resolve(outDir, source))), []);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
