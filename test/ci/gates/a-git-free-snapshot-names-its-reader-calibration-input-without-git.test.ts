import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { FAST_GATE_CENSUS_REMEASURE_MARGIN } from "#src/lib/ci-parity.js";
import { gitRepo } from "#test/helpers/git-repo.js";
// @ts-ignore executable gate module.
import { CENSUS_SNAPSHOT_ENV, censusSnapshotReaderContext, runCensusSuitesViaChild } from "#scripts/census-precheck.mjs";

// @census-reads: none — every tree here is an isolated fixture.
const FILE = "test/reader.test.ts";
const PASS = "TAP version 13\nok 1 - reader works\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n";
const POLICY = { floorMs: 1000, multiple: 4, remeasureMargin: FAST_GATE_CENSUS_REMEASURE_MARGIN };
const priority = { wrap: (file: string, args: string[]) => ({ file, args }) };

/** A tree with no .git anywhere, a census-root file, and a snapshot file naming it. */
function snapshotTree(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t15787-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "test"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, FILE), 'import { test } from "node:test";\ntest("reader works", () => {});\n');
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
  const snapshotPath = join(dir, "snapshot.json");
  const writeSnapshot = (mergeBase: string) => writeFileSync(snapshotPath,
    JSON.stringify({ version: 1, root: dir, mergeBase, headPaths: [FILE], basePaths: [], baseBlobs: {}, mainBlobs: {} }));
  writeSnapshot("base");
  const options = { env: { PATH: process.env.PATH ?? "", [CENSUS_SNAPSHOT_ENV]: snapshotPath } };
  const context = () => censusSnapshotReaderContext(dir, ["node", "--test", FILE], options);
  return { dir, snapshotPath, writeSnapshot, context };
}

/** A git on PATH that records each spawn, then runs the real one. */
function loggingGit(t: TestContext) {
  const outside = mkdtempSync(join(tmpdir(), "rmd-w1-t15787-git-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const shims = join(outside, "shims"), log = join(outside, "git-spawns");
  mkdirSync(shims, { recursive: true });
  const real = ["/usr/bin/git", "/usr/local/bin/git", "/bin/git"].find((p) => existsSync(p)) ?? "git";
  writeFileSync(join(shims, "git"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexec ${real} "$@"\n`);
  chmodSync(join(shims, "git"), 0o755);
  const prior = process.env.PATH;
  process.env.PATH = `${shims}:${prior ?? ""}`;
  t.after(() => { if (prior === undefined) delete process.env.PATH; else process.env.PATH = prior; });
  return { log, spawned: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}

test("W1-T15787 criterion 1: a snapshot reader context digests with git absent from PATH", (t) => {
  const { dir, context, snapshotPath } = snapshotTree(t);
  const shims = join(dir, "shims"), marker = join(dir, "git-was-spawned");
  mkdirSync(shims);
  writeFileSync(join(shims, "git"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });
  const prior = process.env.PATH; process.env.PATH = shims;
  const priorSnapshot = process.env[CENSUS_SNAPSHOT_ENV]; process.env[CENSUS_SNAPSHOT_ENV] = snapshotPath;
  try {
    assert.match(context(), /^[0-9a-f]{64}$/);
    // The reader's own dispatch takes the same git-free path when the environment names a snapshot.
    let calls = 0;
    const failing = runCensusSuitesViaChild({ root: dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
      now: (() => { const ticks = [0, 9000, 9001, 9002, 18002]; return () => ticks.shift()!; })(),
      run: () => { calls++; return { status: 0, stdout: PASS }; } });
    assert.deepEqual(failing, []);
    assert.ok(calls >= 2, "the calibration ran its children over the git-free context");
  } finally {
    if (prior === undefined) delete process.env.PATH; else process.env.PATH = prior;
    if (priorSnapshot === undefined) delete process.env[CENSUS_SNAPSHOT_ENV]; else process.env[CENSUS_SNAPSHOT_ENV] = priorSnapshot;
  }
  assert.equal(existsSync(marker), false, "a git process was spawned");
});

test("W1-T15787 criterion 2: a non-snapshot run keeps the git reader context", (t) => {
  const repo = gitRepo({ kind: "reader-context" });
  t.after(() => repo.cleanup());
  mkdirSync(join(repo.dir, "test"));
  writeFileSync(join(repo.dir, FILE), 'import { test } from "node:test";\ntest("reader works", () => {});\n');
  repo.git("add", "."); repo.git("commit", "--quiet", "-m", "reader input");
  const git = loggingGit(t);
  const priorSnapshot = process.env[CENSUS_SNAPSHOT_ENV]; delete process.env[CENSUS_SNAPSHOT_ENV];
  t.after(() => { if (priorSnapshot !== undefined) process.env[CENSUS_SNAPSHOT_ENV] = priorSnapshot; });
  const ticks = [0, 9000, 9001, 9002, 18002];
  const failing = runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    now: () => ticks.shift()!, run: () => ({ status: 0, stdout: PASS }) });
  assert.deepEqual(failing, []);
  const spawned = git.spawned();
  for (const read of ["rev-parse HEAD", "ls-files --stage -z", "diff --binary HEAD", "ls-files --others --exclude-standard -z"]) {
    assert.ok(spawned.includes(read), `git ${read} was not read:\n${spawned}`);
  }
});

test("W1-T15787 criterion 3: a snapshot reader context changes when a census-root file changes and not otherwise", (t) => {
  const { dir, context } = snapshotTree(t);
  mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  const first = context();
  assert.equal(context(), first, "an unchanged tree keeps its context");
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 2;\n");
  const second = context();
  assert.notEqual(second, first);
  assert.equal(context(), second);
  writeFileSync(join(dir, "test", "added.test.ts"), "export {};\n");
  const third = context();
  assert.notEqual(third, second, "a file added under a census root changes it");
  writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 2;\n");
  assert.equal(context(), third, "node_modules is not part of the digest");
  writeFileSync(join(dir, "README-outside.md"), "outside every census root\n");
  assert.equal(context(), third, "a file outside the census roots is not part of the digest");
});

test("W1-T15787 criterion 4: a snapshot reader context changes when the snapshot file changes", (t) => {
  const { context, writeSnapshot } = snapshotTree(t);
  const first = context();
  assert.equal(context(), first);
  writeSnapshot("another-base");
  assert.notEqual(context(), first);
});
