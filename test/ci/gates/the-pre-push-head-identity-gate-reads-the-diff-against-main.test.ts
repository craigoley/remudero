import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function filing(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "head-identity-base", branch: "chore/file-task" });
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(join(repo.dir, "plan"));
  writeFileSync(join(repo.dir, "plan/task.yaml"), "title: example\n");
  repo.git("add", "plan/task.yaml");
  repo.git("commit", "-qm", "chore(plan): file W1-T10296");
  const old = repo.git("rev-parse", "HEAD");
  mkdirSync(join(repo.dir, "hooks"));
  copyFileSync(join(REPO_ROOT, "hooks/pre-push"), join(repo.dir, "hooks/pre-push"));
  mkdirSync(join(repo.dir, "scripts"));
  symlinkSync(join(REPO_ROOT, "scripts/head-identity-gate.mjs"), join(repo.dir, "scripts/head-identity-gate.mjs"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", RMD_PREPUSH_GATES: "1" };
  delete env.GITHUB_BASE_REF;
  const hook = () => spawnSync("sh", [join(repo.dir, "hooks/pre-push")], {
    cwd: repo.dir, env, encoding: "utf8",
    input: `refs/heads/chore/file-task ${repo.git("rev-parse", "HEAD")} refs/heads/chore/file-task ${old}\n`,
  });
  return { repo, env, hook };
}

test("W1-T10296: a plan-only filing push is admitted locally without GITHUB_BASE_REF", (t) => {
  const { repo, env, hook } = filing(t);
  writeFileSync(join(repo.dir, "plan/task.yaml"), "title: updated\n");
  repo.git("commit", "-qam", "chore(plan): file W1-T10296 update");
  const result = hook();
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /head-identity-gate: OK/);
  assert.doesNotMatch(result.stderr, /head-identity-gate would REFUSE|identity LOST/);

  // CI keeps its environment fallback when no explicit flag is supplied.
  const ci = spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "scripts/head-identity-gate.mjs"), "--head-ref", "chore/file-task"], {
    cwd: repo.dir, env: { ...env, GITHUB_BASE_REF: "main" }, encoding: "utf8",
  });
  assert.equal(ci.status, 0, ci.stderr);
  assert.match(ci.stdout, /head-identity-gate: OK/);
});

test("W1-T10296: a filing subject over a code diff is still refused at push", (t) => {
  const { repo, hook } = filing(t);
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/change.ts"), "export const changed = true;\n");
  repo.git("add", "src/change.ts");
  repo.git("commit", "-qm", "chore(plan): file W1-T10296 update");
  const result = hook();
  assert.equal(result.error, undefined);
  assert.match(result.stderr, /head-identity-gate: REFUSED/);
  assert.match(result.stderr, /diff touches code: src\/change.ts/);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /REFUSED — this push turns an admitted head/);
});
