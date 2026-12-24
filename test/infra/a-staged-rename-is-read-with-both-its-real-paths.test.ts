import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { porcelainChangedPaths, porcelainStatusEntries, stagedDeletionPaths } from "#src/lib/porcelain-status.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const BODY = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
const write = (dir: string, path: string, body: string): void => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), body);
};
/** git's own bytes: `gitRepo().git` trims, and a first record can start with a space. */
const status = (repo: ReturnType<typeof gitRepo>): string =>
  `${repo.git("-c", "status.renames=copies", "status", "--porcelain", "-z", "--untracked-files=all")}`;

test("W1-T18516: a rename and a copy are read from git's own status with their real paths", (t) => {
  const repo = gitRepo({ kind: "porcelain-status" });
  t.after(() => repo.cleanup());
  for (const path of ["test/a b/old.ts", "src/source.ts", "src/gone.ts", "src/edited.ts"]) write(repo.dir, path, `${path}\n${BODY}`);
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "seed");
  repo.git("mv", "test/a b/old.ts", "test/a b/new.ts");
  write(repo.dir, "src/copy.ts", `src/source.ts\n${BODY}`);
  write(repo.dir, "src/source.ts", `src/source.ts\n${BODY}more\n`);
  repo.git("add", "-A");
  repo.git("rm", "--quiet", "src/gone.ts");
  write(repo.dir, "src/edited.ts", "edited\n");
  write(repo.dir, "notes.md", "new\n");
  const raw = status(repo);
  const byPath = new Map(porcelainStatusEntries(raw).map((entry) => [entry.path, entry]));
  assert.deepEqual(byPath.get("test/a b/new.ts"), { code: "R ", path: "test/a b/new.ts", source: "test/a b/old.ts" });
  assert.deepEqual(byPath.get("src/copy.ts"), { code: "C ", path: "src/copy.ts", source: "src/source.ts" });
  assert.deepEqual(porcelainChangedPaths(raw).sort(),
    ["notes.md", "src/copy.ts", "src/edited.ts", "src/gone.ts", "src/source.ts", "test/a b/new.ts", "test/a b/old.ts"]);
  assert.deepEqual([...stagedDeletionPaths(raw, repo.dir)].sort(), ["src/gone.ts", "test/a b/old.ts"]);
  write(repo.dir, "test/a b/old.ts", "a new file at the old path\n");
  assert.deepEqual([...stagedDeletionPaths(status(repo), repo.dir)], ["src/gone.ts"], "a path that is on disk again is still added");
});

test("W1-T18516: a status with no rename or copy is read exactly as before", () => {
  const raw = " M src/a.ts\0M  src/b.ts\0MM src/c.ts\0A  src/d.ts\0D  src/e.ts\0 D src/f.ts\0UU src/g.ts\0?? R notes.md\0!! out.log\0";
  const before = raw.split("\0").filter((entry) => entry.length >= 4).map((entry) => entry.slice(3));
  assert.deepEqual(porcelainChangedPaths(raw), before);
  assert.deepEqual(porcelainChangedPaths(""), []);
});
