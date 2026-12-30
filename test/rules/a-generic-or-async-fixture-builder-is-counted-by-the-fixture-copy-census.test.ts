// @census-reads: test/ scripts/fixture-copy-census.mjs scripts/fixture-copy-baseline.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
// @ts-ignore the executable .mjs module has no declaration file.
import * as census from "#scripts/fixture-copy-census.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const declarations = [
  ["ledgerHelperNames", "function withLedger() {}", "function withLedger<T>(name: string, fn: (ledgerPath: string) => T): T { return fn(name); }"],
  ["ledgerHelperNames", "async function withIsolatedLedger() {}", "async function withIsolatedLedger<T>(fn: () => Promise<T>) { return fn(); }"],
  ["ledgerHelperNames", "function seedLedger() {}", "function seedLedger<T extends Record<string, unknown>>(rows: T[]) { return rows; }"],
  ["fakeGithubBuilderNames", "const githubJson = (args: string[]) => {}", "const githubJson = async (args: string[]) => {}"],
  ["repoBuilderFunctionNames", "const makeRepo = (x: string) => x", "const makeRepo = <T,>(x: T) => x"],
  ["ledgerHelperNames", "const ledgerOf = (x: string) => x", "const ledgerOf = async <T>(x: T): Promise<T> => x"],
] as const;

const count = (text: string) => census.countFixtureCopiesInTexts([["builder.test.ts", text]]);

test("W1-T15279 criterion 1: generic and async builders count like their plain declarations", () => {
  for (const [signature, plain, declaration] of declarations) {
    const expected = count(plain);
    assert.equal(expected[signature], 1, plain);
    assert.deepEqual(count(declaration), expected, declaration);
    if (signature === "fakeGithubBuilderNames") assert.equal(expected.fakeGithubBuilderFiles, 1);
  }
});

test("W1-T15279 criterion 2: literal text, generic calls, aliases and call results do not count", () => {
  const empty = count("");
  for (const [, , declaration] of declarations) {
    assert.deepEqual(count(`const text = ${JSON.stringify(declaration)};\nconst template = \`${declaration}\`;`), empty, declaration);
  }
  assert.deepEqual(count([
    'withLedger<string>("x", fn);',
    "await withIsolatedLedger<number>(fn);",
    "type LedgerFn<T> = (x: T) => T;",
    "const ledgerPath = tmpLedgerPath<string>();",
    "const ledgerDir = await makeLedgerDir<string>();",
  ].join("\n")), empty);
});

test("W1-T15279 criterion 3: real-tree additions have generic or async declaration sites and fit the baseline", () => {
  const namesBySignature = {
    repoBuilderFunctionNames: "Repo(?!rt)|Checkout|Clone|Worktree|Bare",
    fakeGithubBuilderNames: "[Gg]it[Hh]ub",
    ledgerHelperNames: "[Ll]edger",
  } as const;
  const texts = (census.listFixtureCopyFiles(REPO_ROOT) as string[]).map((path) => (
    [path, readFileSync(join(REPO_ROOT, "test", path), "utf8")] as [string, string]
  ));
  assert.ok(texts.length > 0, "the census reads real suites");
  const code = texts.map(([, text]) => census.codeOnlyText(text) as string);
  const live = census.countFixtureCopiesInTexts(texts);
  const baseline = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/fixture-copy-baseline.json"), "utf8"));
  assert.deepEqual(census.fixtureCopyViolations(live, baseline), []);

  for (const [signature, word] of Object.entries(namesBySignature)) {
    const name = `([a-zA-Z]*(?:${word})[A-Za-z]*)`;
    const plain = new RegExp(String.raw`function\s+${name}\s*\(|const\s+${name}\s*(?::[^=\n]+)?=\s*\([^)]*\)\s*(?::[^=\n]+)?=>`, "g");
    const widened: RegExp = census.builderDeclarationRe(word);
    const before = new Set<string>();
    const after = new Set<string>();
    const widenedForms = new Set<string>();
    for (const text of code) {
      for (const match of text.matchAll(plain)) {
        const builder = match[1] ?? match[2];
        if (!/^scan[A-Z]/.test(builder)) before.add(builder);
      }
      for (const match of text.matchAll(widened)) {
        const hasNewForm = match[1]
          ? /^function\s+[A-Za-z]+\s*</.test(match[0])
          : /^const\s+[A-Za-z]+\s*(?::[^=\n]+)?=\s*(?:async\s*[<(]|<)/.test(match[0]);
        const builder = match[1] ?? match[2];
        after.add(builder);
        if (hasNewForm) widenedForms.add(builder);
      }
    }
    assert.ok(before.size > 0, `${signature} has plain declarations on this tree`);
    assert.equal(live[signature], after.size, signature);
    for (const builder of before) assert.ok(after.has(builder), `${signature} lost plain builder ${builder}`);
    for (const builder of after) {
      if (!before.has(builder)) assert.ok(widenedForms.has(builder), `${signature} added ${builder} without a generic or async declaration`);
    }
  }
});
