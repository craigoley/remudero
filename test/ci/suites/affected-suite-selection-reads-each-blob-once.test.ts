/**
 * W1-T16891: affected-suite selection reads each blob once, by sha.
 *
 * OBSERVED 2026-12-14 on the core host: every affected-suite selection read all 7,758 tracked files under src/,
 * scripts/, bin/ and test/ (117 MB on disk) into a fresh map, once per concurrent build, on the daemon loop; a heap
 * profile at a 12-12 12:56Z daemon heap spike named readFileSync <- trackedCodeFiles at 326 MB. Measured locally, one
 * read takes ~6.5 s and +200 MB of heap.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readAffectedSuitesInput } from "#src/lib/affected-suites.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

/** One listing of `root`: its files and how many it read from disk. */
function listing(root: string): { files: ReadonlyMap<string, string>; reads: number | undefined } {
  const input = readAffectedSuitesInput(root, []);
  return { files: input.files, reads: input.diskReads };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
}

function fixture(): { root: string; main: string; second: string } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}blob-once-`));
  const main = join(root, "main");
  mkdirSync(join(main, "src"), { recursive: true });
  mkdirSync(join(main, "test"), { recursive: true });
  git(root, ["init", "-q", "-b", "main", main]);
  git(main, ["config", "user.email", "remudero-test@example.invalid"]);
  git(main, ["config", "user.name", "remudero test"]);
  writeFileSync(join(main, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(main, "src", "b.ts"), "export const b = 2;\n");
  writeFileSync(join(main, "test", "a.test.ts"), "import { a } from \"#src/a.js\";\n");
  writeFileSync(join(main, "src", "notes.md"), "not code\n");
  git(main, ["add", "-A"]);
  git(main, ["commit", "-q", "-m", "fixture"]);
  const second = join(root, "second");
  git(main, ["worktree", "add", "-q", "--detach", second]);
  return { root, main, second };
}

test("W1-T16891 criterion 1: a second listing of trees that share blobs reads none of them from disk", () => {
  const { root, main, second } = fixture();
  try {
    const { files: first, reads } = listing(main);
    assert.equal(reads, 3, "the first listing reads each code file once; notes.md is not code");
    assert.deepEqual([...first.keys()].sort(), ["src/a.ts", "src/b.ts", "test/a.test.ts"]);
    const { files: again, reads: secondReads } = listing(second);
    assert.equal(secondReads, 0, "another worktree at the same commit reads nothing");
    assert.deepEqual([...again], [...first], "and sees the same contents");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16891 criterion 2: an edited or deleted working-tree file is read from disk, never from a held blob", () => {
  const { root, main, second } = fixture();
  try {
    listing(main);
    writeFileSync(join(second, "src", "a.ts"), "export const a = 99;\n");
    unlinkSync(join(second, "src", "b.ts"));
    const { files, reads } = listing(second);
    assert.equal(files.get("src/a.ts"), "export const a = 99;\n", "the uncommitted edit, not the index blob");
    assert.equal(files.has("src/b.ts"), false, "a deleted file imports nothing, as before");
    assert.equal(reads, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16891 criterion 3: a blob changed by a commit is read again and held in place of the old one", () => {
  const { root, main } = fixture();
  try {
    listing(main);
    writeFileSync(join(main, "src", "b.ts"), "export const b = 3;\n");
    git(main, ["commit", "-q", "-am", "change b"]);
    const { files, reads } = listing(main);
    assert.equal(files.get("src/b.ts"), "export const b = 3;\n");
    assert.equal(reads, 1, "only the new blob is read");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
