import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";

type OpsScope = { outcome: "found"; files: readonly string[] } | { outcome: "unreadable" };
type OpsReader = (taskId: string, mergeBase: string, root: string) => OpsScope;
// @ts-expect-error The script is outside the repository's TypeScript project.
const { main, readOpsScopeAtMergeBase } = await import("#scripts/acceptance-author-gate.mjs") as {
  main: (argv: string[], options: { root: string; readOpsScope?: OpsReader }) => void;
  readOpsScopeAtMergeBase: (taskId: string, mergeBase: string, root: string, stateDir: string) => OpsScope;
};

const taskId = "W1-T900974";
const record = (files: string, dependencies = "") => `- id: ${taskId}
  title: Fixture implementation
  repo: remudero
  type: implement
  status: queued
  verify: auto
  risk: low
  depends_on: [${dependencies}]
  files: [${files}]
`;

function commitAt(root: string, subject: string, date: string) {
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  execFileSync("git", ["commit", "-qm", subject, "--date", date], {
    cwd: root,
    env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name,
      GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email },
  });
}

function fixture(t: TestContext, publicRecord = false) {
  const repo = gitRepo({ scope: t, seedCommit: false });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), publicRecord ? record("a") : "[]\n");
  writeFileSync(join(repo.dir, "a"), "base");
  repo.git("add", ".");
  commitAt(repo.dir, "base", "2026-01-02T00:00:00Z");
  const ancestor = repo.git("rev-parse", "HEAD");
  repo.git("switch", "-qc", "implementation");
  writeFileSync(join(repo.dir, "a"), "head");
  writeFileSync(join(repo.dir, "b"), "head");
  repo.git("add", ".");
  repo.git("commit", "-qm", "implementation");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("switch", "-q", "main");
  repo.git("commit", "--allow-empty", "-qm", "target advances");
  const event = join(repo.dir, ".git", "event.json");
  writeFileSync(event, JSON.stringify({ pull_request: {
    body: "## Acceptance\n\n- claim: implementation\n  proof: unit test: fixture implementation\n",
    base: { sha: repo.git("rev-parse", "HEAD") },
    head: { sha: head, ref: `run-${taskId}-12345678` },
  } }));
  repo.git("switch", "-q", "implementation");
  return { root: repo.dir, ancestor, event };
}

function check(t: TestContext, f: ReturnType<typeof fixture>, readOpsScope?: OpsReader) {
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const error = t.mock.method(console, "error", (line: string) => { lines.push(line); });
  const previousCode = process.exitCode;
  try {
    main(["--event-path", f.event], { root: f.root, readOpsScope });
    return { code: process.exitCode, lines };
  } finally {
    log.mock.restore();
    error.mock.restore();
    process.exitCode = previousCode;
  }
}

test("W1-T14974 criterion 1: the ops record at the merge base bounds the PR diff", t => {
  const f = fixture(t);
  const result = check(t, f, (id, mergeBase, root) => {
    assert.equal(id, taskId);
    assert.equal(mergeBase, f.ancestor);
    assert.equal(root, f.root);
    return { outcome: "found", files: ["a"] };
  });
  assert.equal(result.code, 1, result.lines.join("\n"));
  assert.match(result.lines.join("\n"), /canonical-task-scope-exceeded.*scope: "b"\./);
});

test("W1-T14974 criterion 2: public scope wins and unreadable ops scope is named once", t => {
  let opsReads = 0;
  const publicTask = check(t, fixture(t, true), () => {
    opsReads++;
    return { outcome: "found", files: ["a", "b"] };
  });
  assert.equal(opsReads, 0);
  assert.equal(publicTask.code, 1);
  assert.match(publicTask.lines.join("\n"), /canonical-task-scope-exceeded.*scope: "b"\./);

  const f = fixture(t);
  for (const readOpsScope of [
    (): OpsScope => ({ outcome: "unreadable" }),
    () => { throw new Error("private checkout diagnostic"); },
  ]) {
    const result = check(t, f, readOpsScope);
    assert.equal(result.code, 0);
    assert.equal(result.lines.length, 1);
    assert.match(result.lines[0], new RegExp(`\\b${taskId}\\b.*scope unenforced: ops record unreadable`));
    assert.doesNotMatch(result.lines[0], /private checkout diagnostic/);
  }
});

test("the configured ops checkout supplies committed scope from before a later amendment", t => {
  const f = fixture(t);
  const ops = gitRepo({ scope: t, seedCommit: false });
  const stateDir = join(f.root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(f.root, "repos"));
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "fixture/ops", kinds: [] }));
  const shardDir = join(ops.dir, "plan", "tasks.d");
  mkdirSync(shardDir, { recursive: true });
  writeFileSync(join(ops.dir, "plan", "tasks.yaml"), "[]\n");
  const shard = join(shardDir, `${taskId}-fixture.yaml`);
  const commit = (files: string, date: string) => {
    writeFileSync(shard, record(files, "W1-T1"));
    ops.git("add", ".");
    commitAt(ops.dir, "scope", date);
  };
  commit("a", "2026-01-01T00:00:00Z");
  commit("a, b", "2026-01-03T00:00:00Z");
  ops.git("update-ref", "refs/remotes/origin/main", "HEAD");
  renameSync(ops.dir, join(f.root, "repos", "ops"));

  const result = check(t, f, (id, ancestor, root) => readOpsScopeAtMergeBase(id, ancestor, root, stateDir));
  assert.equal(result.code, 1, result.lines.join("\n"));
  assert.match(result.lines.join("\n"), /canonical-task-scope-exceeded.*scope: "b"\./);
});
