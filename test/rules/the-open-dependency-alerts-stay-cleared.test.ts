import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T17161 every locked minimatch is at least 11.0.8", () => {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8"));
  const entries = Object.entries(lock.packages) as [string, { version?: string }][];
  const minimatches = entries.filter(([path]) => path.endsWith("/node_modules/minimatch")
    || path === "node_modules/minimatch");
  assert.ok(minimatches.length > 0, "the lock must contain minimatch resolutions");
  for (const [path, entry] of minimatches) {
    assert.equal(typeof entry.version, "string", `${path} must resolve a version`);
    assert.match(entry.version!, /^\d+\.\d+\.\d+$/, `${path} must resolve a stable release`);
    const [major, minor, patch] = entry.version!.split(".").map(Number);
    assert.ok(major! > 11 || (major === 11 && (minor! > 0 || patch! >= 8)),
      `${path} resolves vulnerable minimatch ${entry.version}`);
  }
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(manifest.overrides.minimatch, "11.0.8",
    "npm must keep transitive consumers on the reviewed patched release");
});
