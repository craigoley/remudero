import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { reservationHolderBranch } from "#src/lib/task-id-reservation.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const filingBranch = "filing-branch";

function fixture(t: TestContext) {
  const origin = gitRepo({ bare: true, scope: t });
  const work = gitRepo({ branch: filingBranch, scope: t });
  mkdirSync(join(work.dir, "plan"));
  writeFileSync(join(work.dir, "plan", "tasks.yaml"), "[]\n");
  work.git("add", "plan/tasks.yaml");
  work.git("commit", "--quiet", "-m", "seed plan");
  work.addRemote("origin", origin.dir);
  work.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
  return { origin, work };
}

function mint(cwd: string, args: string[] = []) {
  const cli = pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href;
  const script = `
    import { nextTaskIdCommand } from ${JSON.stringify(cli)};
    process.exitCode = await nextTaskIdCommand(process.argv.slice(1), {}, {
      openPrTexts: () => [], destinationStateDir: () => undefined,
    });
  `;
  return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", script, "--", "--reserve", ...args], {
    cwd, encoding: "utf8", timeout: 120_000,
    env: {
      ...process.env,
      HOME: cwd,
      GITHUB_HEAD_REF: undefined,
      GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
      GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
      GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
      GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
    },
  });
}

test("W1-T15036 criterion 1: a detached mint with no --branch refuses and reserves nothing", (t) => {
  const { origin, work } = fixture(t);
  work.git("switch", "--quiet", "--detach");

  const result = mint(work.dir);
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr || result.stdout);
  assert.match(result.stderr, /^### rmd next-task-id --reserve: REFUSED\n  no branch to hold this id; pass --branch <name>$/m);
  assert.equal(result.stdout, "");
  assert.equal(work.git("for-each-ref", "refs/rmd-id/"), "");
  assert.equal(origin.git("for-each-ref", "refs/rmd-id/"), "");
});

test("W1-T15036 criterion 2: a named branch still reserves with its holder", (t) => {
  const { origin, work } = fixture(t);
  const named = mint(work.dir);
  assert.ifError(named.error);
  assert.equal(named.status, 0, named.stderr);
  assert.equal(reservationHolderBranch(origin.git("log", "-1", "--format=%B", "refs/rmd-id/W1-T1")), filingBranch);

  work.git("switch", "--quiet", "--detach");
  const refused = mint(work.dir);
  assert.ifError(refused.error);
  assert.equal(refused.status, 2, refused.stderr || refused.stdout);

  const explicit = mint(work.dir, ["--branch", "explicit-filing-branch"]);
  assert.ifError(explicit.error);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(reservationHolderBranch(origin.git("log", "-1", "--format=%B", "refs/rmd-id/W1-T2")), "explicit-filing-branch");
});
