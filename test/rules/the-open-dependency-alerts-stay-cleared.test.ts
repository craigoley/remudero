// @census-reads: package.json package-lock.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T17161 Stryker locks patched minimatch 11.0.8", () => {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8"));
  assert.equal(lock.packages["node_modules/minimatch"].version, "11.0.8");
  assert.equal(lock.packages["node_modules/@stryker-mutator/core/node_modules/minimatch"], undefined,
    "Stryker must use the upgraded hoisted minimatch");
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(manifest.overrides["@stryker-mutator/core"].minimatch, "11.0.8");
});

test("W1-T17161 the minimatch upgrade preserves Stryker and dotgitignore matching", async () => {
  const require = createRequire(import.meta.url);
  const { createMatcher } = require("dotgitignore/lib/dotignore.js");
  const ignore = createMatcher("*.log\n!keep.log\n/build\n");
  assert.equal(ignore.shouldIgnore("nested/debug.log"), true);
  assert.equal(ignore.shouldIgnore("keep.log"), false);
  assert.equal(ignore.shouldIgnore("build"), true);
  assert.equal(ignore.shouldIgnore("src/app.ts"), false);

  const coreEntry = require.resolve("@stryker-mutator/core");
  const strykerRequire = createRequire(coreEntry);
  assert.equal(strykerRequire("minimatch/package.json").version, "11.0.8",
    "Stryker must load the patched minimatch at runtime");
  const core = dirname(coreEntry);
  const { FileMatcher } = await import(pathToFileURL(join(core, "config/file-matcher.js")).href);
  const matcher = new FileMatcher("src/**/*.ts");
  assert.equal(matcher.matches("src/lib/example.ts"), true);
  assert.equal(matcher.matches("test/example.test.ts"), false);
});
