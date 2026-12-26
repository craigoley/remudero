/**
 * W1-T19195: `rmd census-membership` GAVE BUILDERS A WRONG ANSWER.
 *
 * It read the change from commits alone. A builder is told to ask it before the first push, and one that had not yet
 * committed heard "joins no known census" about a change that joins several.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { censusMembershipCommand } from "#test/helpers/run-task-test.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

function write(repo: GitRepo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}

/** A checkout level with its base: one source file, one suite, one page. */
function checkout(t: TestContext): GitRepo {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "census-answer" });
  write(repo, "src/lib/kept.ts", "export const kept = 1;\n");
  write(repo, "test/kept.test.ts", "export {};\n");
  write(repo, "docs/page.md", "page\n");
  write(repo, ".gitignore", "*.log\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "base");
  repo.git("branch", "base");
  return repo;
}

function ask(repo: GitRepo, ...flags: string[]): { code: number; said: string } {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
  try {
    const code = censusMembershipCommand(["--base", "base", ...flags], {
      repoRoot: repo.dir, spawn: () => ({ status: 1, stdout: "", stderr: "" }), readers: () => [],
    });
    return { code, said: lines.join("\n") };
  } finally {
    Object.assign(console, { log, error });
  }
}

test("W1-T19195: reproduces and resolves the recurring rmd census-membership problem (wrong-answer)", (t) => {
  const repo = checkout(t);
  write(repo, "src/lib/kept.ts", "export const kept = 2;\n");
  write(repo, "test/new.test.ts", "export {};\n");
  write(repo, "src/lib/run.log", "ignored\n");
  const { code, said } = ask(repo);
  assert.equal(code, 0);
  assert.match(said, /^rmd census-membership — 2 changed path\(s\) against base, 2 of them not committed$/m);
  assert.match(said, /src\/lib\/kept\.ts\n +-> /, "an edit that is not committed joins its censuses");
  assert.match(said, /test\/new\.test\.ts\n +-> /, "so does a file git does not track yet");
  assert.doesNotMatch(said, /joins no known census|run\.log/);

  // The file list a caller runs is the same before and after the commit.
  const before = ask(repo, "--files").said;
  assert.match(before, /^test\/.+\.test\.ts$/m);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "change");
  assert.equal(ask(repo, "--files").said, before);

  // A path that is committed and edited again counts once.
  write(repo, "src/lib/kept.ts", "export const kept = 3;\n");
  assert.match(ask(repo).said, /— 2 changed path\(s\) against base, 1 of them not committed$/m);
});

test("W1-T19195: existing successful use of rmd census-membership is preserved", (t) => {
  const repo = checkout(t);
  assert.match(ask(repo).said, /^rmd census-membership — 0 changed path\(s\) against base\n +joins no known census \(\d+ modelled\)/);
  write(repo, "docs/page.md", "another page\n");
  rmSync(join(repo.dir, "test/kept.test.ts"));
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "change");
  const { said } = ask(repo);
  assert.match(said, /^rmd census-membership — 2 changed path\(s\) against base$/m, "a committed change reads as before");
  assert.match(said, /test\/kept\.test\.ts\n +-> /);
});
