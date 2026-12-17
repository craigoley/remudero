import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-ignore executable census gate module
import { CENSUS_SNAPSHOT_ENV, censusSnapshotReaderContext } from "#scripts/census-precheck.mjs";

// @census-reads: none — each reader context uses its own fixture tree.
const MANIFEST = "package.json";

function readerTree(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-snapshot-context-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "snapshot.json");
  const writeSnapshot = (mergeBase: string) => writeFileSync(path, JSON.stringify({
    version: 1, root: dir, mergeBase, headPaths: [MANIFEST], basePaths: [], baseBlobs: {}, mainBlobs: {},
  }));
  const writeManifest = (name: string) => writeFileSync(join(dir, MANIFEST), JSON.stringify({ name }));
  writeManifest("head");
  writeSnapshot("base");
  const context = (pathValue = process.env.PATH) => censusSnapshotReaderContext(dir, [process.execPath], {
    env: { PATH: pathValue, [CENSUS_SNAPSHOT_ENV]: path },
  });
  return { dir, context, writeManifest, writeSnapshot };
}

test("the snapshot reader context changes when a tree file it names changes", (t) => {
  const { context, writeManifest, writeSnapshot } = readerTree(t);
  const initial = context();
  assert.equal(context(), initial);
  writeManifest("edited");
  const editedTree = context();
  assert.notEqual(editedTree, initial);
  writeSnapshot("another base");
  assert.notEqual(context(), editedTree);
});

test("the snapshot reader context reads the tree without spawning git", (t) => {
  const { dir, context, writeManifest } = readerTree(t);
  const shims = join(dir, "shims");
  const marker = join(dir, "git-ran");
  mkdirSync(shims);
  writeFileSync(join(shims, "git"), `#!/bin/sh\n: > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  const prior = process.env.PATH;
  process.env.PATH = shims;
  try {
    const initial = context(shims);
    assert.match(initial, /^[0-9a-f]{64}$/);
    writeManifest("changed-on-disk");
    assert.notEqual(context(shims), initial);
    assert.equal(existsSync(marker), false);
    assert.equal(spawnSync("git", ["--version"], { env: { PATH: shims } }).status, 0);
    assert.equal(existsSync(marker), true, "the control reaches the git shim");
  } finally {
    if (prior === undefined) delete process.env.PATH; else process.env.PATH = prior;
  }
});
