/**
 * W1-T19378 — renamed from test/worker/run-task/papercut-8920d9fb809d077d.test.ts, whose basename collided with the
 * CI proof at test/ci/papercut-8920d9fb809d077d.test.ts (W1-T9860: every test basename is unique). Both tests are kept.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { discoverSourceTextReaders } from "#src/lib/source-text-readers.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { censusMembershipCommand } from "#test/helpers/run-task-test.js";

const source = "src/subject.ts";
const reader = "test/subject-reader.test.ts";
const candidate = "test/future-census.test.ts";

function checkout(t: TestContext): string {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "census-clean-diff" });
  mkdirSync(join(repo.dir, "src"));
  mkdirSync(join(repo.dir, "test"));
  writeFileSync(join(repo.dir, source), "export const value = 1;\n");
  writeFileSync(join(repo.dir, reader), `// @census-reads: ${source}\n`);
  writeFileSync(join(repo.dir, candidate), 'const files = globSync("src/**/*.ts");\n');
  repo.git("add", "src", "test");
  repo.git("commit", "-q", "-m", "base");
  return repo.dir;
}

test("W1-T19378: a clean --base HEAD diff answers without scanning for source-text readers", (t) => {
  const repoRoot = checkout(t);
  const log = t.mock.method(console, "log", () => {});
  let scans = 0;

  assert.equal(censusMembershipCommand(["--base", "HEAD"], {
    repoRoot,
    readers: () => {
      scans++;
      return discoverSourceTextReaders(repoRoot);
    },
  }), 0);

  // Count the expensive repository scan directly so load on the CI host cannot change the result.
  assert.equal(scans, 0, "a clean diff cannot join a source-text reader");
  const lines = log.mock.calls.map(({ arguments: [line] }) => line);
  assert.match(lines.join("\n"), /^rmd census-membership — 0 changed path\(s\) against HEAD$/m);
  assert.ok(lines.some((line) => String(line).includes(`? ${candidate} walks`)), "clean diffs still report repository-wide candidates");
});

test("W1-T19378: a changed source path still discovers the reader that names it", (t) => {
  const repoRoot = checkout(t);
  writeFileSync(join(repoRoot, source), "export const value = 2;\n");
  const log = t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  let scans = 0;

  assert.equal(censusMembershipCommand(["--base", "HEAD", "--files"], {
    repoRoot,
    readers: () => {
      scans++;
      return discoverSourceTextReaders(repoRoot);
    },
  }), 0);

  assert.equal(scans, 1, "a changed path still runs the reader scan exactly once");
  const files = log.mock.calls.map(({ arguments: [line] }) => line);
  assert.ok(files.includes(reader), "the real reader scan places a reader for an uncommitted edit");
  assert.ok(!files.includes(candidate), "unmodelled candidates stay off stdout");
  assert.ok(error.mock.calls.some(({ arguments: [line] }) => line === `unmodelled: ${candidate}`));
});
