// @source-text-subject: the dependency lock itself determines the versions scanners audit.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T17161 Stryker locks minimatch at least 11.0.8", () => {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version?: string }>;
  };
  const entry = lock.packages["node_modules/@stryker-mutator/core/node_modules/minimatch"]
    ?? lock.packages["node_modules/minimatch"];
  assert.ok(entry, "Stryker must resolve minimatch in the lock");
  assert.match(entry.version ?? "", /^\d+\.\d+\.\d+$/, "minimatch must pin a stable version");
  const [major, minor, patch] = entry.version!.split(".").map(Number);
  assert.ok(major! > 11 || (major === 11 && (minor! > 0 || patch! >= 8)),
    `Stryker resolves vulnerable minimatch ${entry.version}; require at least 11.0.8`);
});
