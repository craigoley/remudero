/**
 * THE CENSUS CHECK STARTS GIT ONLY FOR WHAT THE CHECKOUT CANNOT ANSWER.
 *
 * Four of its suites are joined by a walk over the import graph at the merge base. Each module met was one `git show`, so a
 * branch that added a single import started 3,340 programs. The reader takes the checkout's copy when its bytes hash to the blob the
 * merge base records. The cases below are the ways a checkout can hold something else under the same path.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { mergeBaseReader } from "#scripts/census-precheck.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { git } from "#scripts/lib/git.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";

const at = (name: string): string => `src/${name}.ts`;
const TEXT = "export const value = 1;\n";

/** Every way a path can hold another text than the merge base, or none, while git's own list of changes may not say so. */
const EDITS: Record<string, (file: string, run: (...args: string[]) => string) => void> = {
  "edited": (file) => writeFileSync(file, "edited\n"),
  "same-length": (file) => writeFileSync(file, TEXT.replace("1", "2")),
  "staged": (file, run) => { writeFileSync(file, "staged\n"); run("add", file); },
  "untracked": (file, run) => { run("rm", "--quiet", "--cached", file); writeFileSync(file, "untracked\n"); },
  "deleted": (file) => rmSync(file),
  "recreated": (file) => { rmSync(file); writeFileSync(file, "recreated\n"); },
  "a-link": (file) => { rmSync(file); symlinkSync("untouched-target.ts", file); },
  "a-directory": (file) => { rmSync(file); mkdirSync(file); },
  "assume-unchanged": (file, run) => { run("update-index", "--assume-unchanged", file); writeFileSync(file, "hidden\n"); },
  "skip-worktree": (file, run) => { run("update-index", "--skip-worktree", file); writeFileSync(file, "hidden\n"); },
};

function fixture() {
  const repo = gitRepo({ kind: "census-base-reader" });
  mkdirSync(join(repo.dir, "src"));
  const run = (...args: string[]): string => {
    const res = git(args, { cwd: repo.dir });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  for (const name of [...Object.keys(EDITS), "untouched", "executable"]) writeFileSync(join(repo.dir, at(name)), TEXT);
  writeFileSync(join(repo.dir, "src/untouched-target.ts"), "the target\n");
  writeFileSync(join(repo.dir, "src/ünusual \"name\".ts"), TEXT);
  symlinkSync("untouched-target.ts", join(repo.dir, "src/link-at-base.ts"));
  run("add", "-A");
  run("commit", "--quiet", "-m", "base");
  return { dir: repo.dir, run, mergeBase: run("rev-parse", "HEAD").trim() };
}

test("W1-T19670: a file whose bytes are the merge base's own is read from the checkout, without starting git", () => {
  const { dir, mergeBase } = fixture();
  chmodSync(join(dir, at("executable")), 0o755);
  const read = mergeBaseReader({ root: dir, mergeBase, run: () => assert.fail("git was started for an unchanged file") });
  for (const name of ["untouched", "executable", "ünusual \"name\""]) assert.equal(read(at(name)), TEXT);
});

test("W1-T19670: a path that holds anything else in the checkout still reads what git holds at the merge base", () => {
  const { dir, run, mergeBase } = fixture();
  for (const [name, edit] of Object.entries(EDITS)) edit(join(dir, at(name)), run);
  writeFileSync(join(dir, "src/added.ts"), TEXT);
  const asked: string[] = [];
  const read = mergeBaseReader({ root: dir, mergeBase, run: (args: string[], opts: { cwd: string }) => {
    asked.push(args[1].slice(mergeBase.length + 1));
    return git(args, opts);
  } });
  const paths = Object.keys(EDITS).map(at);
  for (const path of [...paths, ...paths]) assert.equal(read(path), TEXT, path);
  assert.equal(read("src/link-at-base.ts"), "untouched-target.ts", "a link's text at the merge base is its target");
  assert.equal(read("src/added.ts"), null, "a file the branch adds had no text at the merge base");
  assert.deepEqual(asked, [...paths, "src/link-at-base.ts", "src/added.ts"], "each of them is asked of git, once");
});
