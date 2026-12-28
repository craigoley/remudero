import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T7741: a commit that grows a census count is refused at commit", (t) => {
  const repo = gitRepo({ kind: "commit-census" });
  t.after(() => repo.cleanup());
  for (const dir of ["hooks", "scripts", "src/lib", "test"]) mkdirSync(join(repo.dir, dir), { recursive: true });
  copyFileSync(join(REPO_ROOT, "hooks/pre-commit"), join(repo.dir, "hooks/pre-commit"));
  chmodSync(join(repo.dir, "hooks/pre-commit"), 0o755);
  symlinkSync(join(REPO_ROOT, "scripts/census-precheck.mjs"), join(repo.dir, "scripts/census-precheck.mjs"));
  copyFileSync(join(REPO_ROOT, "src/lib/rule-suites.ts"), join(repo.dir, "src/lib/rule-suites.ts"));
  writeFileSync(join(repo.dir, "src/first.ts"), 'export const home = ".remudero/";\n');
  writeFileSync(join(repo.dir, "src/second.ts"), "export const value = 1;\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "fixture base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("config", "core.hooksPath", "hooks");
  const commit = () => spawnSync("git", ["commit", "-qm", "fixture change"], {
    cwd: repo.dir, encoding: "utf8", env: {
      ...process.env,
      GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
      GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
      GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
      GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
    },
  });
  const before = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "src/second.ts"), 'export const home = ".remudero/";\n');
  repo.git("add", "src/second.ts");
  const refused = commit();
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /house-layout: \.remudero\/ now in 2 non-test src files, up from 1/);
  assert.equal(repo.git("rev-parse", "HEAD"), before, "refusal happens before a commit exists");
  assert.equal(repo.git("diff", "--cached", "--name-only"), "src/second.ts", "the hook preserves staged edits");

  writeFileSync(join(repo.dir, "src/second.ts"), "export const value = 2;\n");
  repo.git("add", "src/second.ts");
  const repaired = commit();
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
  assert.match(repaired.stdout + repaired.stderr, /census-precheck: counts OK/);
  assert.notEqual(repo.git("rev-parse", "HEAD"), before);

  for (const path of ["test/leaf.test.ts", "src/leaf.mjs"]) {
    writeFileSync(join(repo.dir, path), "export const leaf = 1;\n");
    repo.git("add", path);
    const checked = commit();
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    assert.match(checked.stdout + checked.stderr, /census-precheck: counts OK/, `${path} runs the count`);
  }

  for (const path of ["notes.md", "scripts/settings.json", "test/settings.json", "src/settings.json", "scripts/leaf.mjs"]) {
    writeFileSync(join(repo.dir, path), "{}\n");
    repo.git("add", path);
    const skipped = commit();
    assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
    assert.equal(skipped.stdout + skipped.stderr, "", `${path} starts no census`);
  }

  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  writeFileSync(join(repo.dir, "src/second.ts"), "export const value = 3;\n");
  repo.git("add", "src/second.ts");
  const noBase = commit();
  assert.equal(noBase.status, 0, noBase.stdout + noBase.stderr);
  assert.match(noBase.stderr, /census-precheck could not measure \(exit 2\); allowing commit/);

  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo.dir, "scripts/clock-signature-baseline.json"), "invalid JSON\n");
  writeFileSync(join(repo.dir, "src/second.ts"), "export const value = 4;\n");
  repo.git("add", "scripts/clock-signature-baseline.json", "src/second.ts");
  const unmeasured = commit();
  assert.equal(unmeasured.status, 0, unmeasured.stdout + unmeasured.stderr);
  assert.match(unmeasured.stderr, /census-precheck: could not measure/);
  assert.match(unmeasured.stderr, /census-precheck could not measure \(exit 2\); allowing commit/);
});
