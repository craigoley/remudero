// W1-T14420: a fix round's commit carries the PR's own anchored Remudero-Task trailer, whatever the worker's report says.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { prOwnTaskId } from "#src/cli/commands/fix.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { harnessCommitForShellLessWorker } from "#test/helpers/run-task-commit-seam.js";

const IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name, GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
  GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name, GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
};
const saved: Record<string, string | undefined> = {};
// The code under test shells git with the inherited environment, so the identity must be ambient.
before(() => {
  for (const [key, value] of Object.entries(IDENTITY)) { saved[key] = process.env[key]; process.env[key] = value; }
});
after(() => {
  for (const key of Object.keys(IDENTITY)) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});

const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

/** One fix round's harness commit in a fresh repo; returns the committed message and the branch before and after. */
async function round(report: string, prTaskId: string | undefined) {
  const repo = gitRepo({ kind: "w1-t14420-fix-trailer" }).dir;
  const before = git(repo, "rev-parse", "HEAD");
  const count = git(repo, "rev-list", "--count", "HEAD");
  writeFileSync(join(repo, "README.md"), "edited by the fix round\n");
  await harnessCommitForShellLessWorker({
    harnessOwnsGit: true, commitCount: 0, report, worktreePath: repo, declaredPaths: ["README.md"],
    ...(prTaskId === undefined ? {} : { prTaskId }), log: () => {}, say: () => {},
  }, { ahead: () => 1 });
  return { repo, before, count: Number(count), message: git(repo, "log", "-1", "--format=%B"),
    after: git(repo, "rev-parse", "HEAD"), parent: git(repo, "rev-parse", "HEAD~1"), total: Number(git(repo, "rev-list", "--count", "HEAD")) };
}
const trailerLines = (message: string) => message.split("\n").filter((line) => line.startsWith("Remudero-Task:"));

test("W1-T14420 criterion 1: a fix round whose report omits the trailer commits the PR's own Remudero-Task trailer", async () => {
  const done = await round("REPORT\nCOMMIT_MESSAGE: fix: repair the check", "W1-T100");
  assert.deepEqual(trailerLines(done.message), ["Remudero-Task: W1-T100"]);
  assert.match(done.message, /^fix: repair the check$/m);
});

test("W1-T14420 criterion 2: a fix round never invents a Remudero-Task trailer when the PR carries none or two conflicting ones", async () => {
  assert.equal(prOwnTaskId("no trailer here", ["fix: a commit\n\nbody"]), undefined, "none in the body or the history");
  assert.equal(prOwnTaskId("Remudero-Task: W1-T1\nRemudero-Task: W1-T2", []), undefined, "two conflicting in the body");
  assert.equal(prOwnTaskId("", ["feat: a\n\nRemudero-Task: W1-T1", "feat: b\n\nRemudero-Task: W1-T2"]), undefined,
    "two conflicting in the history");
  assert.equal(prOwnTaskId("Remudero-Task: W1-T1\nRemudero-Task: W1-T2", ["Remudero-Task: W1-T1"]), undefined,
    "a conflicting body never falls through to the history");
  assert.equal(prOwnTaskId("prose", ["feat: a\n\nRemudero-Task: W1-T7", "fix: b\n\nRemudero-Task: W1-T7"]), "W1-T7",
    "one id repeated in the history is one id");
  assert.equal(prOwnTaskId("Remudero-Task: W1-T5", ["Remudero-Task: W1-T7"]), "W1-T5", "the body is read first");
  const done = await round("REPORT\nCOMMIT_MESSAGE: fix: repair the check", undefined);
  assert.deepEqual(trailerLines(done.message), [], "no id known, so none is written");
});

test("W1-T14420 criterion 3: a worker-reported Remudero-Task id never overrides the PR's own trailer", async () => {
  const done = await round("REPORT\nCOMMIT_MESSAGE: fix: repair the check\nRemudero-Task: W1-T999", "W1-T100");
  assert.deepEqual(trailerLines(done.message), ["Remudero-Task: W1-T100"]);
  assert.doesNotMatch(done.message, /W1-T999/);
  const alone = await round("REPORT\nCOMMIT_MESSAGE: fix: repair the check\nRemudero-Task: W1-T999", undefined);
  assert.deepEqual(trailerLines(alone.message), ["Remudero-Task: W1-T999"], "with no PR id the report's line is kept as before");
});

test("W1-T14420 criterion 4: a fix round whose message already carries the trailer adds no second line", async () => {
  const done = await round("REPORT\nCOMMIT_MESSAGE: fix: repair the check\nRemudero-Task: W1-T100", "W1-T100");
  assert.deepEqual(trailerLines(done.message), ["Remudero-Task: W1-T100"]);
});

test("W1-T14420 criterion 5: the fix-round trailer is added without amending the branch tip", async () => {
  const done = await round("REPORT\nCOMMIT_MESSAGE: fix: repair the check", "W1-T100");
  assert.equal(done.parent, done.before, "the old tip is the new commit's parent");
  assert.equal(done.total, done.count + 1, "one commit was added, none replaced");
  assert.notEqual(done.after, done.before);
});
