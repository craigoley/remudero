// @census-reads: hooks/pre-commit src/lib/porcelain-status.ts — the hook and harness placeholder rules must agree.
// @source-text-subject: criterion 5 compares the placeholder names in the shell and TypeScript sources.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ROOT_NAMES = [
  ".bash_profile", ".bashrc", ".gitconfig", ".gitmodules", ".idea", ".mcp.json", ".profile", ".ripgreprc", ".vscode",
  ".zprofile", ".zshrc",
];

function installHook(t: TestContext): GitRepo {
  const repo = gitRepo({ scope: t, kind: "w1-t19942" });
  const hooks = join(repo.dir, ".git", "task-hooks");
  mkdirSync(hooks);
  copyFileSync(join(REPO_ROOT, "hooks/pre-commit"), join(hooks, "pre-commit"));
  chmodSync(join(hooks, "pre-commit"), 0o755);
  repo.git("config", "core.hooksPath", hooks);
  return repo;
}

function stage(repo: GitRepo, path: string, content = ""): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), content);
  repo.git("add", "--", path);
}

function assertRefused(repo: GitRepo, names: string[]): void {
  const before = repo.git("rev-parse", "HEAD");
  assert.throws(() => repo.git("commit", "-qm", "chore: fixture"), (error: unknown) => {
    const failure = error as { status: number; stderr: string };
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /pre-commit refused: empty sandbox placeholder/);
    for (const name of names) assert.ok(failure.stderr.includes(name), `refusal names ${name}: ${failure.stderr}`);
    return true;
  });
  assert.equal(repo.git("rev-parse", "HEAD"), before, "nothing was committed");
}

test("W1-T19942 criterion 1: an empty staged .bashrc alone is refused and named", (t) => {
  const repo = installHook(t);
  stage(repo, ".bashrc");
  assert.equal(repo.git("diff", "--cached", "--name-only"), ".bashrc");
  assertRefused(repo, [".bashrc"]);
  // A shell can edit the working file after staging; only the index blob decides the commit.
  writeFileSync(join(repo.dir, ".bashrc"), "# unstaged content\n");
  assertRefused(repo, [".bashrc"]);
  assert.equal(repo.git("cat-file", "-s", ":.bashrc"), "0");
});

test("W1-T19942 criterion 2: each placeholder root name and an empty .claude child is refused", async (t) => {
  const names = [...ROOT_NAMES, ".claude/settings.json", ".claude/with space", ".claude/with\na newline"];
  for (const name of names) {
    await t.test(name, (child) => {
      const repo = installHook(child);
      stage(repo, name);
      assertRefused(repo, [name]);
    });
  }
  const repo = installHook(t);
  for (const name of names) stage(repo, name);
  assertRefused(repo, names);
});

test("W1-T19942 criterion 3: an empty file outside the placeholder set still commits", (t) => {
  const repo = installHook(t);
  const names = [".claude/templates/.gitkeep", "empty.txt", "nested/.bashrc", ".bashrc.backup"];
  for (const name of names) stage(repo, name);
  const before = repo.git("rev-parse", "HEAD");
  repo.git("commit", "-qm", "chore: ordinary empty files");
  assert.notEqual(repo.git("rev-parse", "HEAD"), before);
  for (const name of names) assert.equal(repo.git("cat-file", "-s", `HEAD:${name}`), "0");
});

test("W1-T19942 criterion 4: a placeholder name with content still commits", (t) => {
  const repo = installHook(t);
  const content = "# user configuration\n";
  const names = [...ROOT_NAMES, ".claude/settings.json"];
  for (const name of names) stage(repo, name, content);
  // The converse index/worktree mismatch must also preserve the staged content.
  writeFileSync(join(repo.dir, ".bashrc"), "");
  repo.git("commit", "-qm", "chore: user configuration");
  for (const name of names) {
    assert.equal(execFileSync("git", ["show", `HEAD:${name}`], { cwd: repo.dir, encoding: "utf8" }), content);
  }
  repo.git("rm", "--", ".zshrc");
  symlinkSync("empty-target", join(repo.dir, ".zshrc"));
  writeFileSync(join(repo.dir, "empty-target"), "");
  repo.git("add", "--", ".zshrc", "empty-target");
  repo.git("commit", "-qm", "chore: symlink configuration");
  assert.match(repo.git("ls-tree", "HEAD", ".zshrc"), /^120000 blob /);
  assert.equal(repo.git("show", "HEAD:.zshrc"), "empty-target");
});

test("W1-T19942 criterion 5: the hook's placeholder names match porcelain-status.ts", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/porcelain-status.ts"), "utf8");
  const declaration = /const SANDBOX_PLACEHOLDER_ROOT_NAMES[^=]*= new Set\(\[([\s\S]*?)\]\)/.exec(source);
  assert.ok(declaration, "the harness declares its placeholder root names");
  const harnessNames = [...declaration[1]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
  const hook = readFileSync(join(REPO_ROOT, "hooks/pre-commit"), "utf8");
  const rootCase = /^\s*(\.[\w.|]+)\) ;;$/m.exec(hook);
  assert.ok(rootCase, "the hook declares its placeholder root names");
  assert.deepEqual(rootCase[1]!.split("|").sort(), [...harnessNames].sort());
  assert.deepEqual([...ROOT_NAMES].sort(), [...harnessNames].sort(), "the behaviour tests cover the complete list");
  assert.ok(hook.includes(String.raw`^\.claude/[^/]+$`), "the hook limits .claude placeholders to direct children");
});

test("W1-T19942 criterion 6: a staged leftover conflict marker is still refused with file and line", (t) => {
  const repo = installHook(t);
  stage(repo, "notes.md", `intro\n${"<".repeat(7)} HEAD\nmine\n${"=".repeat(7)}\ntheirs\n${">".repeat(7)} branch\n`);
  const before = repo.git("rev-parse", "HEAD");
  assert.throws(() => repo.git("commit", "-qm", "chore: notes"), (error: unknown) => {
    const failure = error as { status: number; stderr: string };
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /pre-commit refused: a conflict marker is staged/);
    assert.match(failure.stderr, /notes\.md:2: leftover conflict marker/);
    return true;
  });
  assert.equal(repo.git("rev-parse", "HEAD"), before, "nothing was committed");
});
