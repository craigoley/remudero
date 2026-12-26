// @source-text-subject: every tracked test file — where its top-level awaits stand relative to its first test.
// @census-reads: test/**/*.test.ts packages/**/*.test.ts
//
// CI's tiers and the reviewer run test files with --test-force-exit. Node then ends a file as soon as no registered test
// is running. While the file waits at a top-level await, the tests below it are not registered yet, so they can be dropped
// with `# fail 0`: one file reported 13 to 55 of its 55 tests in nine local runs on Node 24.24.0. A proof run by title has
// nothing running at that await, so a review can't pass one that names a later test (#24262).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { parse, type AnyNode } from "acorn";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** node:test exports that register no test, so an await below them drops nothing. */
const REGISTERS_NOTHING = new Set(["mock", "before", "after", "beforeEach", "afterEach"]);

function javascriptOf(source: string): string {
  try {
    return stripTypeScriptTypes(source);
  } catch {
    return stripTypeScriptTypes(source, { mode: "transform" }); // a parameter property has no strip-only form
  }
}

const childrenOf = (node: AnyNode): AnyNode[] => Object.values(node).flat()
  .filter((value): value is AnyNode => typeof (value as AnyNode | null)?.type === "string");

/** What `node` runs while the module loads: a function's body is left out, since it runs later or not at all. */
function* evaluatedAtLoad(node: AnyNode): Generator<AnyNode> {
  yield node;
  if (/Function/.test(node.type)) return;
  for (const child of childrenOf(node)) yield* evaluatedAtLoad(child);
}

function calledName(node: AnyNode): string | undefined {
  let at = node;
  while (at.type === "CallExpression" || at.type === "MemberExpression") at = at.type === "CallExpression" ? at.callee : at.object;
  return at.type === "Identifier" ? at.name : undefined;
}

/** The lines of the top-level awaits that stand below the first statement that registers a test. */
function lateAwaits(source: string): number[] {
  const { body } = parse(javascriptOf(source), { ecmaVersion: "latest", sourceType: "module", locations: true });
  const registrars = new Set(body.flatMap((node) => node.type === "ImportDeclaration" && node.source.value === "node:test"
    ? node.specifiers.filter((it) => it.type !== "ImportSpecifier" || it.imported.type !== "Identifier" || !REGISTERS_NOTHING.has(it.imported.name))
      .map((it) => it.local.name)
    : []));
  const late: number[] = [];
  let registered = false;
  for (const statement of body) {
    const nodes = [...evaluatedAtLoad(statement)];
    if (registered) {
      const found = nodes.find((node) => node.type === "AwaitExpression" || (node.type === "ForOfStatement" && node.await));
      if (found) late.push(found.loc!.start.line);
    }
    registered ||= nodes.some((node) => node.type === "CallExpression" && registrars.has(calledName(node) ?? ""));
  }
  return late;
}

function lateAwaitFindings(files: readonly string[], read: (file: string) => string): string[] {
  return files.flatMap((file) => {
    const source = read(file);
    return source.includes("await") ? lateAwaits(source).map((line) => `${file}:${line}`) : [];
  });
}

test("late-await criterion 1: no tracked test file awaits at the top level below its first test", () => {
  const files = execFileSync("git", ["ls-files", "test", "packages"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\n").filter((file) => file.endsWith(".test.ts"));
  assert.ok(files.includes("test/expiring-fixture-census.test.ts"), "control: the walk reaches a file that had one");
  assert.deepEqual(lateAwaitFindings(files, (file) => readFileSync(join(REPO_ROOT, file), "utf8")), [],
    "a forced exit can drop every test below these lines and report no failure: move the await above the file's first test");
});

test("late-await criterion 2: a late await is named by file and line in each form", () => {
  const head = 'import { test as check, describe } from "node:test";\n';
  const forms: Record<string, string> = {
    "import.test.ts": `${head}check("a", () => {});\nconst { b } = await import("node:os");\ncheck("b", () => b());\n`,
    "cast.test.ts": `${head}describe("a", () => {});\nconst c = (await import("node:path")) as { c: () => void };\n`,
    "awaited-test.test.ts": `${head}await check("a", () => {});\nawait check("b", () => {});\n`,
    "for-await.test.ts": `${head}for (const n of ["a"]) check(n, () => {});\nfor await (const n of names()) check(n, () => {});\n`,
    "block.test.ts": `${head}check.skip("a", () => {});\nif (process.env.CI) {\n  await ready();\n}\n`,
    "property.test.ts": `${head}check("a", () => {});\nclass P { constructor(readonly p: number) {} }\nawait ready(new P(1));\n`,
  };
  assert.deepEqual(lateAwaitFindings(Object.keys(forms), (file) => forms[file]!).map((found) => found.replace(/^property.*/, "property.test.ts")), [
    "import.test.ts:3", "cast.test.ts:3", "awaited-test.test.ts:3", "for-await.test.ts:3", "block.test.ts:4", "property.test.ts",
  ]);
});

test("late-await criterion 3: an early await and an await inside a function are accepted", () => {
  const accepted = [
    'import { before, mock, test } from "node:test";',
    "const early = await load();",
    "before(async () => { await early(); });",
    "mock.method(console, 'log', () => {});",
    "const alsoEarly = await load();",
    'test("a", async () => { await early(); });',
    "async function helper() { for await (const x of early) await x; }",
    "class Fixture { async open() { await helper(); } }",
    'test("b", async (t) => { await t.test("nested", async () => { await helper(); }); });',
    'const text = "await in a string"; // await in a comment',
  ].join("\n");
  assert.deepEqual(lateAwaits(accepted), []);
});
