// @census-reads: package-lock.json — the locked minimatch and semver versions this rule checks.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8")) as {
  packages: Record<string, { version: string }>;
};
const minimatches = Object.entries(lock.packages)
  .filter(([path]) => /(^|\/)node_modules\/minimatch$/.test(path));

function versionParts(version: string): number[] {
  assert.match(version, /^\d+\.\d+\.\d+$/, "a checked package must lock a stable numeric version");
  return version.split(".").map(Number);
}

test("W1-T17161 no locked minimatch is in a vulnerable range", () => {
  assert.ok(minimatches.some(([, entry]) => versionParts(entry.version)[0] >= 7),
    "positive control: the lock must include Stryker's modern minimatch");
  for (const [path, entry] of minimatches) {
    const [major, minor, patch] = versionParts(entry.version);
    assert.ok(major < 7 || major > 11 || (major === 11 && (minor > 0 || patch >= 8)),
      `${path}@${entry.version} must be below 7.0.0 or at least 11.0.8`);
  }
});

test("no locked minimatch is in the range GHSA-p9q2-3w37-w9wr names", () => {
  const elevens = minimatches.map(([path, entry]) => ({ path, version: versionParts(entry.version) }))
    .filter(({ version }) => version[0] === 11);
  assert.ok(elevens.length > 0, "positive control: the lock must include a minimatch 11");
  for (const { path, version: [major, minor, patch] } of elevens) {
    assert.ok(minor > 0 || patch >= 25, `${path}@${major}.${minor}.${patch} must be at least 11.0.25`);
  }
});

test("W1-T17161 a minimatch below the vulnerable ranges keeps its version", () => {
  const unaffected = minimatches
    .filter(([, entry]) => versionParts(entry.version)[0] < 7)
    .map(([path, entry]) => [path, versionParts(entry.version)]);
  assert.deepEqual(unaffected, [
    ["node_modules/dotgitignore/node_modules/minimatch", [3, 1, 5]],
  ]);
});

test("W1-T19440 criterion 1: no locked semver is in a range GHSA-rfgr-cjwv-66j6 names", () => {
  const semvers = Object.entries(lock.packages).filter(([path]) => /(^|\/)node_modules\/semver$/.test(path))
    .map(([path, entry]) => ({ path, version: versionParts(entry.version) }));
  assert.deepEqual([...new Set(semvers.map(({ version }) => version[0]))].sort(), [6, 7], "both major lines must be checked");
  for (const { path, version: [major, minor, patch] } of semvers) {
    const patched = major === 6 ? minor > 3 || (minor === 3 && patch >= 2) : minor > 8 || (minor === 8 && patch >= 6);
    assert.ok(patched, `${path}@${major}.${minor}.${patch} must be at least 6.3.2 or 7.8.6`);
  }
});
