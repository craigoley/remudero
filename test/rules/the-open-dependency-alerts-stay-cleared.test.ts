import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T17161 Stryker locks patched minimatch without overriding dotgitignore", () => {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(manifest.overrides["@stryker-mutator/core"]?.minimatch, "11.0.8");
  assert.equal(Object.hasOwn(manifest.overrides, "minimatch"), false,
    "a global override breaks dotgitignore's makeRe caller");
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version?: string }>;
  };
  assert.ok(lock.packages["node_modules/@stryker-mutator/core"], "the lock must contain Stryker");
  const strykerMinimatch = [
    "node_modules/@stryker-mutator/core/node_modules/minimatch",
    "node_modules/@stryker-mutator/node_modules/minimatch",
    "node_modules/minimatch",
  ].map((path) => lock.packages[path]).find((entry) => entry !== undefined);
  assert.equal(strykerMinimatch?.version, "11.0.8");
});
