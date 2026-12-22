/**
 * W1-T16891: affected-suite selection reads each blob once, by sha.
 *
 * OBSERVED 2026-12-14 on the core host: every affected-suite selection read all 7,758 tracked files under src/,
 * scripts/, bin/ and test/ (117 MB on disk) into a fresh map, once per concurrent build, on the daemon loop; a heap
 * profile at a 12-12 12:56Z daemon heap spike named readFileSync <- trackedCodeFiles at 326 MB. Measured locally, one
 * read takes ~6.5 s and +200 MB of heap.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readAffectedSuitesInput } from "#src/lib/affected-suites.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

/** One listing of `root`: its files and how many it read from disk. */
function listing(root: string): { files: ReadonlyMap<string, string>; reads: number | undefined } {
  const input = readAffectedSuitesInput(root, []);
  return { files: input.files, reads: input.diskReads };
}

function fixture(): { main: string; second: string; commit: (...args: string[]) => string; cleanup: () => void } {
  const repo = gitRepo({ kind: "blob-once", seedCommit: false });
  const main = repo.dir;
  mkdirSync(join(main, "src"), { recursive: true });
  mkdirSync(join(main, "test"), { recursive: true });
  // Text no other fixture has: blobs are held process-wide by content, so a shared test process may hold a common one.
  writeFileSync(join(main, "src", "a.ts"), "export const a = 1; // blob-once\n");
  writeFileSync(join(main, "src", "b.ts"), "export const b = 2; // blob-once\n");
  writeFileSync(join(main, "test", "a.test.ts"), "import { a } from \"#src/a.js\"; // blob-once\n");
  writeFileSync(join(main, "src", "notes.md"), "not code\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "fixture");
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}blob-once-second-`));
  const second = repo.addWorktree(join(root, "second"), "second").dir;
  return { main, second, commit: (...args: string[]) => repo.git(...args), cleanup: () => { repo.cleanup(); rmSync(root, { recursive: true, force: true }); } };
}

test("W1-T16891 criterion 1: a second listing of trees that share blobs reads none of them from disk", () => {
  const { main, second, cleanup } = fixture();
  try {
    const { files: first, reads } = listing(main);
    assert.equal(reads, 3, "the first listing reads each code file once; notes.md is not code");
    assert.deepEqual([...first.keys()].sort(), ["src/a.ts", "src/b.ts", "test/a.test.ts"]);
    const { files: again, reads: secondReads } = listing(second);
    assert.equal(secondReads, 0, "another worktree at the same commit reads nothing");
    assert.deepEqual([...again], [...first], "and sees the same contents");
  } finally {
    cleanup();
  }
});

test("W1-T16891 criterion 2: an edited or deleted working-tree file is read from disk, never from a held blob", () => {
  const { main, second, cleanup } = fixture();
  try {
    listing(main);
    writeFileSync(join(second, "src", "a.ts"), "export const a = 99;\n");
    unlinkSync(join(second, "src", "b.ts"));
    const { files, reads } = listing(second);
    assert.equal(files.get("src/a.ts"), "export const a = 99;\n", "the uncommitted edit, not the index blob");
    assert.equal(files.has("src/b.ts"), false, "a deleted file imports nothing, as before");
    assert.equal(reads, 2);
  } finally {
    cleanup();
  }
});

test("W1-T16891 criterion 3: a blob changed by a commit is read again and held in place of the old one", () => {
  const { main, commit, cleanup } = fixture();
  try {
    listing(main);
    writeFileSync(join(main, "src", "b.ts"), "export const b = 3;\n");
    commit("commit", "-q", "-am", "change b");
    const { files, reads } = listing(main);
    assert.equal(files.get("src/b.ts"), "export const b = 3;\n");
    assert.equal(reads, 1, "only the new blob is read");
  } finally {
    cleanup();
  }
});
