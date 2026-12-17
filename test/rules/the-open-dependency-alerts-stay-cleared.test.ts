import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T17161 Stryker resolves minimatch at least 11.0.8 without overriding dotgitignore", () => {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const { packages } = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8"));
  assert.deepEqual(manifest.overrides["@stryker-mutator/core"], { minimatch: "11.0.8" });
  assert.equal(manifest.overrides.minimatch, undefined);
  assert.equal(manifest.overrides.dotgitignore, undefined);

  let parent = "node_modules/@stryker-mutator/core";
  let resolved;
  while (true) {
    resolved = packages[posix.join(parent, "node_modules/minimatch")];
    if (resolved || parent === ".") break;
    parent = posix.dirname(parent);
  }
  assert.ok(resolved, "the real Stryker dependency must resolve in the lock");
  assert.match(resolved.version, /^\d+\.\d+\.\d+$/);
  const [major, minor, patch] = resolved.version.split(".").map(Number);
  assert.ok(major > 11 || major === 11 && (minor > 0 || patch >= 8), resolved.version);
  assert.equal(resolved.resolved, `https://registry.npmjs.org/minimatch/-/minimatch-${resolved.version}.tgz`);
  assert.match(resolved.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/);
});

test("W1-T17161 the release dependency still applies gitignore patterns after the scoped bump", () => {
  const require = createRequire(join(REPO_ROOT, "package.json"));
  const releaseRequire = createRequire(require.resolve("commit-and-tag-version/package.json"));
  const dotgitignore = releaseRequire("dotgitignore");
  const directory = mkdtempSync(join(tmpdir(), "rmd-dependency-ignore-"));
  try {
    writeFileSync(join(directory, ".gitignore"), "*.log\n/build/**\n!important.log\n");
    const matcher = dotgitignore({ cwd: directory });
    assert.equal(matcher.ignore("debug.log"), true);
    assert.equal(matcher.ignore("nested/debug.log"), true);
    assert.equal(matcher.ignore("build/output.js"), true);
    assert.equal(matcher.ignore("important.log"), false);
    assert.equal(matcher.ignore("package.json"), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
