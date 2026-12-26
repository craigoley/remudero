// W1-T15954: a shell-less fix round names `DELETE_FILE: <path>`; the harness removes it before its own commit, inside the round's scope only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { renderFixPrompt } from "#src/lib/prompt-render.js";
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

/** A repo tracking src/old.ts, src/keep.ts and docs/other.md, then one fix round's harness commit over it. */
async function round(report: string, edit: (repo: string) => void, declaredPaths: string[] = ["src/"]) {
  const repo = gitRepo({ kind: "w1-t15954-fix-deletion" }).dir;
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "docs"), { recursive: true });
  for (const file of ["src/old.ts", "src/keep.ts", "docs/other.md"]) writeFileSync(join(repo, file), `${file}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "chore: seed");
  const before = git(repo, "rev-parse", "HEAD");
  edit(repo);
  const refusals: string[] = [];
  await harnessCommitForShellLessWorker({
    harnessOwnsGit: true, commitCount: 0, report, worktreePath: repo, declaredPaths, prTaskId: "W1-T100",
    log: () => {}, say: () => {}, onRefusal: (reason) => refusals.push(reason),
  }, { ahead: () => 1 });
  return { repo, before, refusals, head: git(repo, "rev-parse", "HEAD"),
    changed: git(repo, "diff", "--name-status", `${before}..HEAD`).split("\n").filter(Boolean) };
}

test("W1-T15954 criterion 1: a fix round applies an explicitly declared file deletion before harness commit", async () => {
  const done = await round("REPORT\nDELETE_FILE: src/old.ts\nCOMMIT_MESSAGE: fix: drop the stale module", () => {});
  assert.deepEqual(done.refusals, []);
  assert.notEqual(done.head, done.before, "the harness committed");
  assert.deepEqual(done.changed, ["D\tsrc/old.ts"]);
  assert.equal(existsSync(join(done.repo, "src/old.ts")), false);
  assert.equal(existsSync(join(done.repo, "src/keep.ts")), true);
});

test("W1-T15954 criterion 2: a fix round refuses deletion outside its authorized file scope", async () => {
  for (const wanted of ["docs/other.md", "../outside.md", "/etc/hostname", "src/../docs/other.md", "src"]) {
    const done = await round(`REPORT\nDELETE_FILE: src/old.ts\nDELETE_FILE: ${wanted}\nCOMMIT_MESSAGE: fix: drop files`, () => {});
    assert.equal(done.head, done.before, `${wanted}: nothing was committed`);
    assert.equal(done.refusals.length, 1, wanted);
    assert.match(done.refusals[0]!, /DELETE_FILE outside the authorized file scope/);
    assert.match(done.refusals[0]!, new RegExp(wanted.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")));
    assert.equal(existsSync(join(done.repo, "src/old.ts")), true, `${wanted}: the in-scope file survives an all-or-nothing refusal`);
    assert.equal(existsSync(join(done.repo, "docs/other.md")), true, wanted);
  }
});

test("W1-T15954 criterion 3: a fix round still commits ordinary edits when no deletion is requested", async () => {
  const done = await round("REPORT\nCOMMIT_MESSAGE: fix: edit the kept module", (repo) => writeFileSync(join(repo, "src/keep.ts"), "edited\n"));
  assert.deepEqual(done.refusals, []);
  assert.deepEqual(done.changed, ["M\tsrc/keep.ts"]);
  assert.equal(existsSync(join(done.repo, "src/old.ts")), true);
});

test("W1-T15954: a report outside a fix round (no PR task, no round head) deletes nothing", async () => {
  const repo = gitRepo({ kind: "w1-t15954-implement" }).dir;
  writeFileSync(join(repo, "README.md"), "edited\n");
  await harnessCommitForShellLessWorker({
    harnessOwnsGit: true, commitCount: 0, report: "REPORT\nDELETE_FILE: README.md\nCOMMIT_MESSAGE: fix: edit", worktreePath: repo,
    declaredPaths: ["README.md"], log: () => {}, say: () => {},
  }, { ahead: () => 1 });
  assert.equal(existsSync(join(repo, "README.md")), true);
});

test("W1-T15954: renderFixPrompt tells a shell-less fix round how to request a scoped deletion", () => {
  const prompt = renderFixPrompt({ task: { id: "W1-T15954", title: "delete a file", files: ["src/old.ts"] },
    round: 1, branch: "run-W1-T15954-1", evidence: { ciFailures: [] }, harnessCommits: true });
  assert.match(prompt, /To delete a file, you cannot run rm: report one anchored `DELETE_FILE: <repo-relative path>` line per file\./);
  assert.match(prompt, /The harness deletes it before committing, only for a path inside this round's declared files; any other path refuses the commit\./);
});
