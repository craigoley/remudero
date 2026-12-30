// @census-reads: test/ scripts/fixture-copy-census.mjs scripts/fixture-copy-baseline.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
// @ts-ignore the executable .mjs module has no declaration file.
import * as census from "#scripts/fixture-copy-census.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const count = (text: string) => census.countFixtureCopiesInTexts([["builder.test.ts", text]]);

test("W1-T19947 criterion 1: a function-form scan-named Worktrees reader is not counted as a repository builder", () => {
  assert.equal(count("function scanWorktrees() { return []; }").repoBuilderFunctionNames, 0);
});

test("W1-T19947 criterion 2: a const-arrow scan-named Repo reader is not counted as a repository builder", () => {
  assert.equal(count("const scanRepo = () => [];").repoBuilderFunctionNames, 0);
});

test("W1-T19947 criterion 3: a scan-named ledger reader is not counted as a ledger helper", () => {
  assert.equal(count("function scanLedgerRows() { return []; }").ledgerHelperNames, 0);

  const githubReader = count("const scanGitHub = () => [];");
  assert.equal(githubReader.fakeGithubBuilderNames, 0);
  assert.equal(githubReader.fakeGithubBuilderFiles, 0);
});

test("W1-T19947 criterion 4: a scanner-prefixed Worktrees builder keeps counting as a repository builder", () => {
  assert.equal(count("function scannerWorktrees() {}").repoBuilderFunctionNames, 1);
  assert.equal(count("const scannerWorktrees = () => {};\nconst scanWorktrees = () => [];").repoBuilderFunctionNames, 1);
});

test("W1-T19947 criterion 5: makeWorktree, cloneRepo and ledgerOf keep counting in their families", () => {
  assert.equal(count("function makeWorktree() {}").repoBuilderFunctionNames, 1);
  assert.equal(count("const cloneRepo = () => {};").repoBuilderFunctionNames, 1);
  assert.equal(count("function ledgerOf() {}").ledgerHelperNames, 1);
  const mixed = count([
    "function makeWorktree() {}",
    "const cloneRepo = () => {};",
    "function ledgerOf() {}",
    "function scanWorktrees() { return []; }",
    "const scanRepo = () => [];",
    "function scanLedgerRows() { return []; }",
  ].join("\n"));
  assert.equal(mixed.repoBuilderFunctionNames, 2);
  assert.equal(mixed.ledgerHelperNames, 1);
});

test("W1-T19947 criterion 6: the real test population stays within the fixture-copy baseline", () => {
  const texts = (census.listFixtureCopyFiles(REPO_ROOT) as string[]).map((name) =>
    [name, readFileSync(join(REPO_ROOT, "test", name), "utf8")] as const
  );
  assert.ok(texts.length > 0, "the census reads real test suites");
  const baseline = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/fixture-copy-baseline.json"), "utf8"));
  const facts = new Map();
  const live = census.countFixtureCopiesInTexts(texts, facts);
  assert.deepEqual(census.fixtureCopyViolations(live, baseline), []);

  const withReader = census.countFixtureCopiesInTexts([
    ...texts,
    ["source-reader.test.ts", "function scanLedgerRows() { return []; }"],
  ], facts);
  assert.deepEqual(withReader, live);
});
