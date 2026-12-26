/**
 * W1-T19192: `rmd census-membership` counted sandbox placeholders (char devices, fifos) as changes the builder made.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { censusMembershipCommand } from "#test/helpers/run-task-test.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

function put(repo: GitRepo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}

function base(t: TestContext): GitRepo {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "census-placeholder" });
  put(repo, "src/lib/kept.ts", "export const kept = 1;\n");
  put(repo, "test/kept.test.ts", "export {};\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "base");
  repo.git("branch", "base");
  return repo;
}

function ask(repo: GitRepo): string {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
  try {
    censusMembershipCommand(["--base", "base"], { repoRoot: repo.dir, spawn: () => ({ status: 1, stdout: "", stderr: "" }), readers: () => [] });
    return lines.join("\n");
  } finally {
    Object.assign(console, { log, error });
  }
}

test("W1-T19192: reproduces and resolves the recurring rmd census-membership problem (missing)", (t) => {
  const repo = base(t);
  execFileSync("mkfifo", [join(repo.dir, ".placeholder")]);
  put(repo, "src/lib/kept.ts", "export const kept = 2;\n");
  rmSync(join(repo.dir, "test/kept.test.ts"));
  const said = ask(repo);
  assert.match(said, /^rmd census-membership — 2 changed path\(s\) against base, 2 of them not committed$/m);
  assert.doesNotMatch(said, /placeholder/);
});

test("W1-T19192: existing successful use of rmd census-membership is preserved", (t) => {
  const repo = base(t);
  put(repo, "test/new.test.ts", "export {};\n");
  assert.match(ask(repo), /^rmd census-membership — 1 changed path\(s\) against base, 1 of them not committed$/m);
});
