import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T20041: existing successful use of scripts/census-precheck.mjs is preserved", (t) => {
  const { dir } = ownedFixtureDir(t, "census-missing-preservation");
  const snapshot = join(dir, "snapshot.json");
  writeFileSync(snapshot, JSON.stringify({
    version: 1, root: dir, mergeBase: "base",
    headPaths: [], basePaths: [], baseBlobs: {}, mainBlobs: {},
  }));

  for (const args of [[], ["--counts-only"], ["--counts-only", "--uncommitted"]]) {
    const result = spawnSync(process.execPath, [
      "scripts/census-precheck.mjs", "--root", dir, ...args,
    ], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        NODE_V8_COVERAGE: undefined,
        RMD_CENSUS_COUNTS_LOG: undefined,
        RMD_CENSUS_SNAPSHOT: snapshot,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, args.length
      ? /census-precheck: counts OK — 0 changed file\(s\)/
      : /census-precheck: OK — 0 changed file\(s\)/);
  }
});
