/**
 * A build and a fix round each write a census snapshot of the merge base before the worker starts. It named every file to git
 * by path, twice: once for its size and once for its text. Git then walked the tree some 31,000 times, more than half of the
 * time the snapshot took. The tree listing already names each file's object and size.
 *
 * @not-a-rule-suite: it tests one writer's git reads on a fixture repository and walks no tracked population.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeFixCensusSnapshotAsync } from "#test/helpers/run-task-test.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";

test("a census snapshot asks git for each file by its object, after one listing of each tree", async (t) => {
  const repo = gitRepo({ scope: t, kind: "census-by-object" });
  const files: Record<string, string> = { "src/a.ts": "export const a = 1;\n", "src/same.ts": "export const a = 1;\n",
    "src/empty.ts": "", "test/two words.test.ts": "// é 🐾\n", "scripts/run.sh": "#!/bin/sh\n", "scripts/x-baseline.json": '{"x":1}\n' };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo.dir, dirname(path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  chmodSync(join(repo.dir, "scripts/run.sh"), 0o755);
  symlinkSync("a.ts", join(repo.dir, "src/link.ts"));
  repo.git("add", "--", "src", "scripts", "test");
  repo.git("commit", "--quiet", "-m", "fixture: census tree");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const reads: Array<{ args: string[]; input: string }> = [];
  const path = await writeFixCensusSnapshotAsync(repo.dir, () => {}, async (root, args, options) => {
    reads.push({ args, input: String(options?.input ?? "") });
    return hostWorktreeGitAsync(root, args, options);
  });
  const objects = reads.filter(({ args }) => args[0] === "cat-file");
  assert.ok(objects.length > 0 && objects.every(({ args }) => args[1] === "--batch"), "no read asks for a size alone");
  for (const { input } of objects) assert.match(input, /^(?:[a-f0-9]{40}\n)+$/, "every file is named by its object");
  assert.equal(reads.filter(({ args }) => args[0] === "ls-tree").length, 2, "the merge base and main's baselines");
  // Every file keeps its own text: an executable, a link's target, an empty file, and two paths that share one object.
  const snapshot = JSON.parse(readFileSync(path!, "utf8")) as { basePaths: string[]; baseBlobs: Record<string, string>; mainBlobs: Record<string, string> };
  assert.deepEqual(snapshot.baseBlobs, { ...files, "src/link.ts": "a.ts" });
  assert.deepEqual(snapshot.basePaths, Object.keys(snapshot.baseBlobs));
  assert.deepEqual(snapshot.mainBlobs, { "scripts/x-baseline.json": '{"x":1}\n' });
});

test("a census snapshot whose tree listing cannot be read is not written with files missing", async (t) => {
  const repo = gitRepo({ scope: t, kind: "census-bad-listing" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/a.ts"), "export const a = 1;\n");
  repo.git("add", "--", "src");
  repo.git("commit", "--quiet", "-m", "fixture: one census file");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const reasons: string[] = [];
  const log = (_step: string, extra?: Record<string, unknown>) => { reasons.push(String(extra?.reason)); };
  assert.equal(await writeFixCensusSnapshotAsync(repo.dir, log, async (root, args, options) =>
    args[0] === "ls-tree" ? "src/a.ts\n" : hostWorktreeGitAsync(root, args, options)), undefined);
  assert.match(reasons.join("\n"), /census tree listing unreadable: src\/a\.ts/);
});
