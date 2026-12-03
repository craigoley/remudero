import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";

type OpsScope = { outcome: "found"; files: readonly string[] } | { outcome: "unreadable" };
type OpsReader = (taskId: string, mergeBase: string, root: string) => OpsScope | Promise<OpsScope>;
// @ts-expect-error The script is outside the repository's TypeScript project.
const { main, readOpsScopeAtMergeBase } = await import("#scripts/acceptance-author-gate.mjs") as {
  main: (argv: string[], options: { root: string; readOpsScope?: (taskId: string, mergeBase: string, root: string) => OpsScope | Promise<OpsScope> }) => Promise<void>;
  readOpsScopeAtMergeBase: (taskId: string, mergeBase: string, root: string, stateDir: string, api?: (path: string) => Promise<unknown>) => Promise<OpsScope>;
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
  commitAt(repo.dir, "base", "2026-01-04T00:00:00Z");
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

function sharedCatalog(f: ReturnType<typeof fixture>, text: string | undefined) {
  const stateDir = join(f.root, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "fixture/ops", kinds: ["task"] }));
  const prefix = "repos/fixture/ops";
  const commit = "a".repeat(40), rootTree = "b".repeat(40), planTree = "c".repeat(40), shardTree = "d".repeat(40);
  const responses = new Map<string, unknown>();
  const tree = (path: string, sha: string) => ({ path, sha, type: "tree", mode: "040000" });
  const blob = (path: string, value: string) => {
    const bytes = Buffer.from(value);
    const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    responses.set(`${prefix}/git/blobs/${sha}`, { sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
    return { path, sha, type: "blob", mode: "100644" };
  };
  responses.set(prefix, { id: 14831, full_name: "fixture/ops", default_branch: "main" });
  responses.set(`${prefix}/git/commits/${commit}`, { sha: commit, tree: { sha: rootTree } });
  responses.set(`${prefix}/git/trees/${rootTree}`, { sha: rootTree, truncated: false, tree: [tree("plan", planTree)] });
  responses.set(`${prefix}/git/trees/${planTree}`, { sha: planTree, truncated: false,
    tree: [blob("tasks.yaml", "[]\n"), ...(text === undefined ? [] : [tree("tasks.d", shardTree)])] });
  if (text !== undefined) responses.set(`${prefix}/git/trees/${shardTree}`, {
    sha: shardTree, truncated: false, tree: [blob(`${taskId}-fixture.yaml`, text)],
  });
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path === `${prefix}/git/ref/heads/main`) return { object: { type: "commit", sha: commit } };
    if (path.startsWith(`${prefix}/commits?`)) return text === undefined ? [] : [{ sha: commit }];
    assert.ok(responses.has(path), `unexpected shared ops catalog read: ${path}`);
    return responses.get(path);
  };
  return { stateDir, api, calls };
}

async function check(t: TestContext, f: ReturnType<typeof fixture>, readOpsScope?: OpsReader) {
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const error = t.mock.method(console, "error", (line: string) => { lines.push(line); });
  const previousCode = process.exitCode;
  try {
    await main(["--event-path", f.event], { root: f.root, readOpsScope });
    return { code: process.exitCode, lines };
  } finally {
    log.mock.restore();
    error.mock.restore();
    process.exitCode = previousCode;
  }
}

test("W1-T14974 criterion 1: the ops record at the merge base bounds the PR diff", async t => {
  const f = fixture(t);
  const result = await check(t, f, (id, mergeBase, root) => {
    assert.equal(id, taskId);
    assert.equal(mergeBase, f.ancestor);
    assert.equal(root, f.root);
    return { outcome: "found", files: ["a"] };
  });
  assert.equal(result.code, 1, result.lines.join("\n"));
  assert.match(result.lines.join("\n"), /canonical-task-scope-exceeded.*scope: "b"\./);
});

test("W1-T14974 criterion 2: public scope wins and unreadable ops scope is named once", async t => {
  let opsReads = 0;
  const publicTask = await check(t, fixture(t, true), () => {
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
    const result = await check(t, f, readOpsScope);
    assert.equal(result.code, 0);
    assert.equal(result.lines.length, 1);
    assert.match(result.lines[0], new RegExp(`\\b${taskId}\\b.*scope unenforced: ops record unreadable`));
    assert.doesNotMatch(result.lines[0], /private checkout diagnostic/);
  }
});

test("W1-T14974 criterion 1: a shared catalog filing is enforced when the local ops tracking ref predates it", async t => {
  const f = fixture(t);
  const ops = gitRepo({ scope: t, seedCommit: false });
  const shardDir = join(ops.dir, "plan", "tasks.d");
  mkdirSync(shardDir, { recursive: true });
  writeFileSync(join(ops.dir, "plan", "tasks.yaml"), "[]\n");
  const shard = join(shardDir, `${taskId}-fixture.yaml`);
  ops.git("add", ".");
  commitAt(ops.dir, "empty ops catalog", "2026-01-01T00:00:00Z");
  ops.git("update-ref", "refs/remotes/origin/main", "HEAD");
  // The source's verified shared snapshot has the filed record, while this host's tracking ref does not.
  writeFileSync(shard, record("a", "W1-T1"));
  ops.git("add", ".");
  commitAt(ops.dir, "file task", "2026-01-03T00:00:00Z");
  const catalog = sharedCatalog(f, record("a", "W1-T1"));
  mkdirSync(join(f.root, "repos"), { recursive: true });
  symlinkSync(ops.dir, join(f.root, "repos", "ops"));
  const result = await check(t, f, (id, ancestor, root) =>
    readOpsScopeAtMergeBase(id, ancestor, root, catalog.stateDir, catalog.api));
  assert.equal(result.code, 1, result.lines.join("\n"));
  assert.match(result.lines.join("\n"), /canonical-task-scope-exceeded.*scope: "b"\./);
  assert.ok(catalog.calls.some(path => path.startsWith("repos/fixture/ops/commits?")), "the production catalog reader selects history at the public merge base");
  assert.deepEqual(ops.git("ls-tree", "-r", "--name-only", "refs/remotes/origin/main").split("\n")
    .includes(`plan/tasks.d/${taskId}-fixture.yaml`), false);
});

test("W1-T14974 criterion 2: an unavailable shared historical snapshot is named as unenforced", async t => {
  const f = fixture(t);
  const catalog = sharedCatalog(f, undefined);
  const result = await check(t, f, (id, ancestor, root) =>
    readOpsScopeAtMergeBase(id, ancestor, root, catalog.stateDir, catalog.api));
  assert.equal(result.code, 0);
  assert.equal(result.lines.length, 1);
  assert.match(result.lines[0], new RegExp(`\\b${taskId}\\b.*scope unenforced: ops record unreadable`));
  assert.ok(catalog.calls.some(path => path.startsWith("repos/fixture/ops/commits?")), "the shared source verifies historical presence before returning unreadable");
});

test("an unconfigured ops destination is unreadable, not verified absent", async t => {
  const f = fixture(t);
  const result = await readOpsScopeAtMergeBase(taskId, f.ancestor, f.root, join(f.root, "empty-state"));
  assert.deepEqual(result, { outcome: "unreadable" });
});
