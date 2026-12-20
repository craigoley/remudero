// @source-text-subject: the subject is the committed dependency lock.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T17161 Stryker locks minimatch at least 11.0.8", () => {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version: string }>;
  };
  assert.ok(lock.packages["node_modules/@stryker-mutator/core"], "the lock must contain Stryker");
  const minimatch = lock.packages["node_modules/@stryker-mutator/core/node_modules/minimatch"]
    ?? lock.packages["node_modules/minimatch"];
  assert.ok(minimatch, "Stryker must resolve minimatch");
  assert.match(minimatch.version, /^\d+\.\d+\.\d+$/, "minimatch must resolve to a stable numeric version");
  const [major, minor, patch] = minimatch.version.split(".").map(Number);
  assert.ok(major > 11 || (major === 11 && (minor > 0 || patch >= 8)),
    `Stryker resolves minimatch ${minimatch.version}; expected at least 11.0.8`);
});
