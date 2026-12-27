import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function runPrecheck(t: TestContext, tempPath: string, args: string[] = []) {
  const { dir } = ownedFixtureDir(t, "census-papercut");
  const snapshot = join(dir, "snapshot.json");
  writeFileSync(snapshot, JSON.stringify({
    version: 1, root: dir, mergeBase: "base",
    headPaths: [], basePaths: [], baseBlobs: {}, mainBlobs: {},
  }));
  const result = spawnSync(process.execPath, [
    join(REPO_ROOT, "scripts/census-precheck.mjs"), "--root", dir, ...args,
  ], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      NODE_OPTIONS: "",
      RMD_CENSUS_COUNTS_LOG: undefined,
      RMD_CENSUS_SNAPSHOT: snapshot,
      TMPDIR: join(dir, tempPath),
      TSX_DISABLE_CACHE: "",
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("W1-T19317: reproduces and resolves the recurring scripts/census-precheck.mjs problem (crashed)", (t) => {
  for (const tempPath of ["snapshot.json", "missing"]) {
    assert.match(runPrecheck(t, tempPath, ["--counts-only"]), /census-precheck: counts OK — 0 changed file\(s\)/);
  }
});

test("W1-T19317: existing successful use of scripts/census-precheck.mjs is preserved", (t) => {
  assert.match(runPrecheck(t, "."), /census-precheck: OK — 0 changed file\(s\)/);
});
