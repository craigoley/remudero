import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { scanUnreachedExports } from "#src/lib/reachability.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// The scan runs on the daemon's main loop during a review. It walked and read the whole checkout once per added export,
// tests included, though a test never counts as a caller.

/** Scans a diff that adds `exports` (file to names) over a checkout of `files`, and returns what the scan read, in order. */
function scan(t: TestContext, files: Record<string, string>, exports: Record<string, string[]>, alsoChanged: string[] = []) {
  const dir = ownedFixtureDir(t, "export-scan").dir;
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const diff = [
    ...Object.entries(exports).flatMap(([file, names]) => [
      `diff --git a/${file} b/${file}`, `+++ b/${file}`, "@@", ...names.map((name) => `+export function ${name}(): void {}`)]),
    ...alsoChanged.flatMap((file) => [`diff --git a/${file} b/${file}`, `+++ b/${file}`, "@@", "+// changed"]),
  ].join("\n");
  const reads: string[] = [];
  const result = scanUnreachedExports(diff, dir, (root, rel) => {
    reads.push(rel);
    return readFileSync(join(root, rel), "utf8");
  });
  return { ...result, reads };
}

const define = (...names: string[]): string => names.map((name) => `export function ${name}(): void {}\n`).join("");

test("the unused-export scan reads each file once however many exports a diff adds", (t) => {
  const { unreached, examined, reads } = scan(t, {
    "src/a.ts": define("one", "two"),
    "src/b.ts": define("three"),
    "src/c.ts": "nothing here\n",
    "src/d.ts": "two();\n",
  }, { "src/a.ts": ["one", "two"], "src/b.ts": ["three"] });
  assert.deepEqual(unreached, [{ name: "one", file: "src/a.ts" }, { name: "three", file: "src/b.ts" }]);
  assert.equal(examined, 3);
  assert.deepEqual([...reads].sort(), ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
});

test("the unused-export scan never reads a test file, and a test is still not a caller", (t) => {
  const { unreached, reads } = scan(t, {
    "src/a.ts": define("one"),
    "test/a.test.ts": "one();\n",
    "src/__tests__/helper.ts": "one();\n",
  }, { "src/a.ts": ["one"] });
  assert.deepEqual(unreached, [{ name: "one", file: "src/a.ts" }]);
  assert.deepEqual(reads, ["src/a.ts"]);

  const both = scan(t, {
    "src/a.ts": define("one"),
    "test/helpers/b.ts": `${define("two")}one();\n`,
  }, { "src/a.ts": ["one"], "test/helpers/b.ts": ["two"] });
  assert.deepEqual(both.reads, ["src/a.ts"], "nor one that adds an export itself");
  assert.deepEqual(both.unreached, [{ name: "one", file: "src/a.ts" }]);
});

test("the unused-export scan does not report an export that a test file adds", (t) => {
  const { unreached, examined } = scan(t, {
    "test/helpers/b.ts": define("two"),
    "test/b.test.ts": "two();\n",
  }, { "test/helpers/b.ts": ["two"] });
  assert.deepEqual(unreached, []);
  assert.equal(examined, 0);
});

test("the unused-export scan reads the diff's own files first and stops once every export has a caller", (t) => {
  const { unreached, reads } = scan(t, {
    "src/a.ts": define("one"),
    "src/b.ts": "unrelated\n",
    "src/z.ts": "one();\n",
  }, { "src/a.ts": ["one"] }, ["src/z.ts"]);
  assert.deepEqual(unreached, []);
  assert.deepEqual(reads, ["src/a.ts", "src/z.ts"], "src/b.ts is not read");
});

test("the unused-export scan reads only the defining file when that file already uses the export", (t) => {
  const { unreached, reads } = scan(t, {
    "src/a.ts": `${define("one")}one();\n`,
    "src/b.ts": "unrelated\n",
  }, { "src/a.ts": ["one"] });
  assert.deepEqual(unreached, []);
  assert.deepEqual(reads, ["src/a.ts"]);
});

test("the unused-export scan counts an export another added export's file calls", (t) => {
  const { unreached } = scan(t, {
    "src/a.ts": define("one"),
    "src/b.ts": `${define("two")}one();\n`,
  }, { "src/a.ts": ["one"], "src/b.ts": ["two"] });
  assert.deepEqual(unreached, [{ name: "two", file: "src/b.ts" }]);
});
