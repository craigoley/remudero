// @census-reads: package-lock.json test/helpers/repo-root.ts test/rules/the-open-dependency-alerts-stay-cleared.test.ts — locked versions, the root helper and this suite.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T17161 Stryker's locked minimatch is at least 11.0.8", () => {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version?: string }>;
  };
  assert.ok(lock.packages["node_modules/@stryker-mutator/core"], "Stryker must be locked");
  const path = [
    "node_modules/@stryker-mutator/core/node_modules/minimatch",
    "node_modules/@stryker-mutator/node_modules/minimatch",
    "node_modules/minimatch",
  ].find((candidate) => lock.packages[candidate]);
  assert.ok(path, "Stryker must resolve a locked minimatch");
  const entry = lock.packages[path];
  const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(entry.version ?? "");
  assert.ok(version, `${path} must resolve a stable version: ${entry.version}`);
  const [major, minor, patch] = version.slice(1).map(Number);
  assert.ok(major > 11 || (major === 11 && (minor > 0 || patch >= 8)),
    `${path} resolves vulnerable minimatch ${entry.version}; require >=11.0.8`);
});
