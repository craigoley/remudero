import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { copySourceIntoLane } from "#src/lib/architect-source-copy.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T18526: the source copy hides itself from git once and is removed with its worktree", async (t) => {
  const root = ownedFixtureDir(t, "source-copy").dir, view = join(root, "view");
  mkdirSync(join(view, "code"), { recursive: true });
  mkdirSync(join(view, "node_modules"));
  writeFileSync(join(view, ".git"), "gitdir: elsewhere\n");
  writeFileSync(join(view, "code", "a.ts"), "export {};\n", { mode: 0o444 });
  symlinkSync("code/a.ts", join(view, "a-link.ts"));
  const repo = gitRepo({ scope: t });
  writeFileSync(join(repo.dir, "seed"), "x"); repo.git("add", "-A"); repo.git("commit", "--quiet", "-m", "chore: seed");
  const git = async (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const exclude = join(repo.dir, ".git", "info", "exclude");
  for (const [n, before] of [[1, undefined], [2, "kept-line"]] as const) {
    if (before === undefined) rmSync(join(repo.dir, ".git", "info"), { recursive: true, force: true }); else writeFileSync(exclude, before);
    const lane = join(root, `lane-${n}`);
    repo.git("worktree", "add", "--quiet", "--detach", lane);
    const copy = await copySourceIntoLane(view, lane, git);
    assert.deepEqual(readdirSync(copy).sort(), ["a-link.ts", "code"], "the git link and the dependencies are left out");
    assert.equal(readFileSync(join(copy, "code", "a.ts"), "utf8"), "export {};\n");
    assert.equal(statSync(join(copy, "code", "a.ts")).mode & 0o222, 0);
    assert.ok(lstatSync(join(copy, "a-link.ts")).isSymbolicLink());
    assert.equal(await git(lane, ["status", "--porcelain", "--untracked-files=all"]), "");
    assert.equal(readFileSync(exclude, "utf8"), n === 1 ? "/public-source/\n" : "kept-line\n/public-source/\n");
    assert.notEqual(statSync(join(copy, "code", "a.ts")).ino, statSync(join(view, "code", "a.ts")).ino, "a real copy, so no change to it reaches the original");
    repo.git("worktree", "remove", "--force", lane);
    assert.ok(!existsSync(lane), "the plain removal takes the copy too");
    assert.equal(readFileSync(join(view, "code", "a.ts"), "utf8"), "export {};\n", "the removal leaves the original");
    assert.equal(statSync(join(view, "code", "a.ts")).mode & 0o777, 0o444, "nor does the removal change its mode");
  }
  const lane = join(root, "lane-3");
  repo.git("worktree", "add", "--quiet", "--detach", lane);
  await copySourceIntoLane(view, lane, git);
  assert.equal(readFileSync(exclude, "utf8"), "kept-line\n/public-source/\n", "a second copy adds no second rule");
  rmSync(exclude); mkdirSync(exclude);
  await assert.rejects(copySourceIntoLane(view, join(root, "lane-3"), git), /EISDIR/);
});
