import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reservationHolderBranch } from "#src/lib/task-id-reservation.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { nextTaskIdCommand } from "#test/helpers/run-task-test.js";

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
  work.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  work.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  setProcessEnv(t, { HOME: work.dir, GITHUB_HEAD_REF: undefined });
  return { origin, work };
}

async function mint(t: TestContext, cwd: string, args: string[] = []) {
  const stdout = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  try {
    const status = await nextTaskIdCommand(["--reserve", ...args], {}, {
      repoRoot: cwd,
      runGit: (argv) => spawnSync("git", argv, { cwd, encoding: "utf8" }),
      openPrTexts: () => [],
      destinationStateDir: () => undefined,
    });
    return {
      status,
      stdout: stdout.mock.calls.map(({ arguments: values }) => values.join(" ")).join("\n"),
      stderr: stderr.mock.calls.map(({ arguments: values }) => values.join(" ")).join("\n"),
    };
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
}

test("W1-T15036 criterion 1: a detached mint with no --branch refuses and reserves nothing", async (t) => {
  const { origin, work } = fixture(t);
  work.git("switch", "--quiet", "--detach");

  const result = await mint(t, work.dir);
  assert.equal(result.status, 2, result.stderr || result.stdout);
  assert.match(result.stderr, /^### rmd next-task-id --reserve: REFUSED\n  no branch to hold this id; pass --branch <name>$/m);
  assert.equal(result.stdout, "");
  assert.equal(work.git("for-each-ref", "refs/rmd-id/"), "");
  assert.equal(origin.git("for-each-ref", "refs/rmd-id/"), "");
});

test("W1-T15036 criterion 2: a named branch still reserves with its holder", async (t) => {
  const { origin, work } = fixture(t);
  const named = await mint(t, work.dir);
  assert.equal(named.status, 0, named.stderr);
  assert.equal(reservationHolderBranch(origin.git("log", "-1", "--format=%B", "refs/rmd-id/W1-T1")), filingBranch);

  work.git("switch", "--quiet", "--detach");
  const refused = await mint(t, work.dir);
  assert.equal(refused.status, 2, refused.stderr || refused.stdout);

  const explicit = await mint(t, work.dir, ["--branch", "explicit-filing-branch"]);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(reservationHolderBranch(origin.git("log", "-1", "--format=%B", "refs/rmd-id/W1-T2")), "explicit-filing-branch");
});
