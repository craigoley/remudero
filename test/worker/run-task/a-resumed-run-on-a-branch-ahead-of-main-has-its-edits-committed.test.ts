/**
 * W1-T16762: a continued or resumed run starts on a branch that already holds commits. Its new edits are committed by the
 * harness as a fresh run's are. Every fixture is a real git repository and the real commit step runs.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { harnessCommitForShellLessWorker } from "#test/helpers/run-task-commit-seam.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";

type Row = { step: string } & Record<string, unknown>;
type Input = Parameters<typeof harnessCommitForShellLessWorker>[0];
const REPORT = "REPORT\nCOMMIT_MESSAGE: feat(a): finish the resumed work";

/** A run branch `ahead` commits past origin/main, with one declared file, `src/a.ts`. */
function runBranch(t: test.TestContext, ahead: number) {
  const repo = gitRepo({ scope: t, kind: "resumed-run" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), content);
  };
  const save = (subject: string) => { repo.git("add", "-A"); repo.git("commit", "-qm", subject); };
  write("src/a.ts", "export const a = 0;\n");
  save("chore: seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "-b", "run");
  for (let n = 1; n <= ahead; n++) {
    write("src/a.ts", `export const a = ${n};\n`);
    save(`wip: checkpoint ${n}`);
  }
  const rows: Row[] = [];
  const said: string[] = [];
  const refusals: string[] = [];
  const shas: string[] = [];
  const commit = (over: Partial<Input> = {}) => harnessCommitForShellLessWorker({
    harnessOwnsGit: true, commitCount: ahead, report: REPORT, worktreePath: repo.dir, declaredPaths: ["src/a.ts"],
    log: (step, extra) => { rows.push({ step, ...extra }); }, say: (line) => { said.push(line); },
    onRefusal: (reason) => { refusals.push(reason); }, onCommit: (sha) => { shas.push(sha); }, ...over,
  });
  const committedPaths = () => repo.git("show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
  return { repo, write, save, commit, rows, said, refusals, shas, committedPaths, head: repo.git("rev-parse", "HEAD") };
}

test("harnessCommitForShellLessWorker commits pending edits when the branch is already ahead of main", async (t) => {
  const run = runBranch(t, 2);
  run.write("src/a.ts", "export const a = 'resumed';\n");
  run.write("scratch.txt", "left behind\n");

  assert.equal(await run.commit(), 3, "the count is read again after the commit");
  assert.equal(run.repo.git("rev-parse", "HEAD^"), run.head, "one commit on top of the earlier work");
  assert.equal(run.repo.git("log", "-1", "--format=%s"), "feat(a): finish the resumed work");
  assert.deepEqual(run.committedPaths(), ["src/a.ts"], "an undeclared scratch file is not committed");
  assert.equal(run.repo.git("status", "--porcelain"), "?? scratch.txt");
  assert.deepEqual(run.shas, [run.repo.git("rev-parse", "HEAD")]);
  assert.deepEqual(run.refusals, []);
  assert.equal(run.rows.at(-1)?.step, "implement.harness_commit");
  assert.deepEqual(run.rows.at(-1)?.undeclared, ["scratch.txt"]);
});

test("harnessCommitForShellLessWorker still commits pending edits on a branch with zero commits ahead", async (t) => {
  const run = runBranch(t, 0);
  run.write("src/a.ts", "export const a = 'fresh';\n");

  assert.equal(await run.commit(), 1);
  assert.deepEqual(run.committedPaths(), ["src/a.ts"]);
  assert.deepEqual(run.rows.map((row) => row.step), ["implement.harness_commit"]);
  assert.deepEqual(run.refusals, []);
});

test("harnessCommitForShellLessWorker makes no commit and returns the count for an ahead branch with a clean tree", async (t) => {
  const run = runBranch(t, 2);

  assert.equal(await run.commit(), 2);
  assert.equal(run.repo.git("rev-parse", "HEAD"), run.head);
  assert.deepEqual([run.rows, run.said, run.refusals, run.shas], [[], [], [], []], "a clean branch is not a refusal");
});

test("harnessCommitForShellLessWorker reports a refusal and returns the prior count for an ahead branch", async (t) => {
  const run = runBranch(t, 2);
  // A worker that committed its own work and left only a scratch file: nothing is staged and the count stands.
  run.write("scratch.txt", "left behind\n");
  assert.equal(await run.commit(), 2);
  assert.match(run.refusals[0]!, /outside its declared files/);

  // No commit subject: the edits stay in the worktree, and both the row and the operator line say so.
  run.write("src/a.ts", "export const a = 'unsaved';\n");
  assert.equal(await run.commit({ report: "REPORT\nno subject" }), 2);
  assert.match(run.refusals[1]!, /no anchored COMMIT_MESSAGE line/);

  assert.equal(run.repo.git("rev-parse", "HEAD"), run.head);
  assert.equal(run.repo.git("diff", "--cached", "--name-only"), "");
  assert.deepEqual(run.rows.map((row) => [row.step, row.prior_commits, row.reason]),
    run.refusals.map((reason) => ["implement.harness_commit_refused", 2, reason]));
  assert.equal(run.said.length, 2);
  for (const [n, line] of run.said.entries()) assert.ok(line.includes(run.refusals[n]!) && /stay uncommitted/.test(line), line);
});

test("a refusal on a branch with zero commits ahead keeps its row and adds no operator line", async (t) => {
  const run = runBranch(t, 0);
  run.write("scratch.txt", "left behind\n");
  assert.equal(await run.commit(), 0);
  assert.equal(run.refusals.length, 1);
  assert.equal("prior_commits" in run.rows[0]!, false);
  assert.deepEqual(run.said, []);
});

test("an ahead branch whose worktree status cannot be read keeps its count and names the failed read", async (t) => {
  const run = runBranch(t, 2);
  run.write("src/a.ts", "export const a = 'unread';\n");
  assert.equal(await run.commit({ leftEdits: () => { throw new Error("index is locked"); } }), 2);
  assert.equal(run.repo.git("rev-parse", "HEAD"), run.head);
  assert.equal(run.rows.length, 1);
  assert.match(String(run.rows[0]?.reason), /could not read the worktree status.*index is locked/);
  assert.deepEqual(run.refusals, [run.rows[0]?.reason]);
});

test("a fix round whose worker already committed is left alone, with its leftover edits", async (t) => {
  const run = runBranch(t, 1);
  run.write("src/a.ts", "export const a = 'leftover';\n");
  assert.equal(await run.commit({ prTaskId: async () => "W1-T1" }), 1);
  assert.equal(run.repo.git("rev-parse", "HEAD"), run.head);
  assert.deepEqual([run.rows, run.said, run.refusals], [[], [], []]);
});

/** The run branch restored with main's merge open: `src/a.ts` conflicts and `docs-of-main.txt` merged cleanly. */
function openMerge(t: test.TestContext) {
  const run = runBranch(t, 1);
  run.repo.git("checkout", "-q", "-b", "moved-main", "refs/remotes/origin/main");
  run.write("src/a.ts", "export const a = 'main';\n");
  run.write("docs-of-main.txt", "main's own file\n");
  run.save("feat: main moves");
  const main = run.repo.git("rev-parse", "HEAD");
  run.repo.git("update-ref", "refs/remotes/origin/main", main);
  run.repo.git("checkout", "-q", "run");
  assert.throws(() => run.repo.git("merge", "--no-ff", "--no-commit", main), "the merge must conflict");
  return { ...run, main, mergeHead: () => existsSync(join(run.repo.dir, ".git", "MERGE_HEAD")) };
}

test("a restored checkpoint with an open merge of main is completed as a two-parent commit", async (t) => {
  const run = openMerge(t);
  run.write("src/a.ts", "export const a = 'both';\n");

  assert.equal(await run.commit(), 2, "the checkpoint and the merge");
  assert.equal(run.repo.git("log", "-1", "--format=%P"), `${run.head} ${run.main}`);
  assert.equal(run.mergeHead(), false);
  assert.equal(run.repo.git("status", "--porcelain"), "");
  assert.equal(run.repo.git("show", "HEAD:src/a.ts"), "export const a = 'both';");
  assert.equal(run.repo.git("show", "HEAD:docs-of-main.txt"), "main's own file", "main's undeclared file is in the merge");
});

test("a restored checkpoint whose merge still holds conflict markers is refused and stays open", async (t) => {
  const run = openMerge(t);
  assert.equal(await run.commit(), 1);
  assert.match(run.refusals[0]!, /leftover conflict markers in src\/a\.ts/);
  assert.equal(run.repo.git("rev-parse", "HEAD"), run.head);
  assert.equal(run.mergeHead(), true);
});
