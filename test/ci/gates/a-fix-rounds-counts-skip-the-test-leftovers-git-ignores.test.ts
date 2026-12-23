/**
 * W1-T18415: a stopped test run leaves `test/mutants-*` or `test/.tmp-*` behind. Git ignores both, so a branch never
 * commits them, and a census that reads the folders from disk must not count them as the branch's own files.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { CENSUS_SNAPSHOT_ENV, censusSnapshotPaths } from "#scripts/census-precheck.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { FIXTURE_COPY_SIGNATURES, isIgnoredTestDir, listFixtureCopyFiles } from "#scripts/fixture-copy-census.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SUBCOMMAND = "init";
/** A suite that builds its repository by hand, which the fixture-copy census counts. */
const HAND_BUILT = `import { execFileSync } from "node:child_process";\nexecFileSync("git", [${JSON.stringify(SUBCOMMAND)}, "-q"]);\n`;

/** A clean round: its tree, and the snapshot the harness would hand the check, are the merge base. */
function round(t: TestContext) {
  const repo = gitRepo({ kind: "ignored-test-leftovers", seedCommit: false });
  t.after(() => repo.cleanup());
  const texts: Record<string, string> = {
    "test/held.test.ts": HAND_BUILT,
    "scripts/fixture-copy-baseline.json": JSON.stringify(Object.fromEntries(FIXTURE_COPY_SIGNATURES.map((name: string) => [name, 1]))),
  };
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const [path, text] of Object.entries(texts)) write(path, text);
  const snapshot = { version: 1, root: repo.dir, mergeBase: "base-sha", headPaths: Object.keys(texts),
    basePaths: Object.keys(texts), baseBlobs: texts, mainBlobs: {} };
  const snapshotFile = join(repo.dir, "snapshot.json");
  writeFileSync(snapshotFile, JSON.stringify(snapshot));
  const counts = () => {
    const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/census-precheck.mjs"), "--counts-only", "--root", repo.dir],
      { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, [CENSUS_SNAPSHOT_ENV]: snapshotFile, NODE_TEST_CONTEXT: undefined } });
    assert.ifError(result.error);
    return { status: result.status, text: result.stdout + result.stderr };
  };
  return { dir: repo.dir, snapshot, write, counts };
}

test("W1-T18415: a copy of the suites in an ignored test folder is not counted as the branch's growth", (t) => {
  const r = round(t);
  const clean = r.counts();
  assert.equal(clean.status, 0, clean.text);
  r.write("test/.tmp-stopped-run-x/copy.test.ts", HAND_BUILT);
  r.write("test/mutants-abc123/copy.test.ts", HAND_BUILT);
  assert.deepEqual(listFixtureCopyFiles(r.dir), ["held.test.ts"]);
  assert.deepEqual(censusSnapshotPaths(r.snapshot).filter((p: string) => p.startsWith("test/")), ["test/held.test.ts"]);
  const leftovers = r.counts();
  assert.equal(leftovers.status, 0, leftovers.text);
});

test("W1-T18415: a new hand-built suite in any other test folder still refuses the round", (t) => {
  for (const path of ["test/fix-lane/copy.test.ts", "test/sub/mutants-abc123/copy.test.ts"]) {
    const r = round(t);
    r.write(path, HAND_BUILT);
    const refused = r.counts();
    assert.equal(refused.status, 1, refused.text);
    assert.match(refused.text, /fixture-copy: gitInitSites 2 > baseline 1/);
  }
});

test("W1-T18415: git ignores exactly the test folders a census skips", () => {
  for (const [name, skipped] of [["mutants-x", true], [".tmp-x", true], ["fix-lane", false], ["tmp-x", false], ["a-mutants-x", false]] as const) {
    const ignored = spawnSync("git", ["check-ignore", "-q", "--no-index", `test/${name}/copy.test.ts`], { cwd: REPO_ROOT });
    assert.equal(ignored.status, skipped ? 0 : 1, `git on ${name}`);
    assert.equal(isIgnoredTestDir(name), skipped, `the census on ${name}`);
  }
});
