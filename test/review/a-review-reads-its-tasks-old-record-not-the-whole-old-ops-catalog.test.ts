/**
 * W1-T17779: a review asks which files its task's record declared at the pull request's merge base. It read the whole ops
 * catalog of that time for one record, and the blob store keeps only current versions, so every record amended since cost
 * one GitHub read. Real git repositories answer for GitHub, and each GET is recorded.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { opsScopeAtPrMergeBase } from "#src/cli/commands/review.js";
import { readOpsCatalogSnapshotAsync, type OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const REPOSITORY = "example/ops-fixture";
const PREFIX = `repos/${REPOSITORY}`;
const TASK = "W1-T900001";
const FILED_LATER = "W1-T900002";
const FILES_THEN = ["src/lib/fixture-reader.ts"];
const AMENDED = 40;

const shard = (id: string, files: readonly string[], status = "queued") =>
  `- id: ${id}\n  title: "Fixture ${id}"\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: low\n  status: ${status}\n` +
  `  attempts: 0\n  files:\n${files.map((file) => `    - ${file}`).join("\n")}\n  acceptance:\n` +
  `    - claim: "${id} holds"\n      proof: "unit test: ${id} criterion 1"\n`;

const commitAt = (repo: GitRepo, message: string, date: string) => {
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  repo.git("add", "-A");
  execFileSync("git", ["-C", repo.dir, "commit", "-q", "-m", message], { env: { ...process.env, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } });
};

/** Ops main before and after the public merge base: the later commit amends the task's record and forty others, and files
 *  one task. `extra` is written before the merge base. The state dir holds a store the default read of ops main filled. */
async function fixture(t: TestContext, extra: Record<string, string> = {}) {
  const ops = gitRepo({ scope: t, seedCommit: false, kind: "w17779-ops" });
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(ops.dir, rel)), { recursive: true });
    writeFileSync(join(ops.dir, rel), text);
  };
  const others = Array.from({ length: AMENDED }, (_, index) => `W1-T${900_100 + index}`);
  write("plan/tasks.yaml", "[]\n");
  write("plan/alert-policy.yaml", "alerts: []\n");
  write("plan/decisions.d/d-0001-fixture.yaml", "- id: D-0001\n  title: fixture decision\n");
  write(`plan/tasks.d/${TASK}-a-reader.yaml`, shard(TASK, FILES_THEN));
  for (const id of others) write(`plan/tasks.d/${id.toLowerCase()}-other.yaml`, shard(id, [`src/lib/${id}.ts`]));
  for (const [rel, text] of Object.entries(extra)) write(rel, text);
  commitAt(ops, "plan: file", "2026-01-02T00:00:00Z");
  const then = ops.git("rev-parse", "HEAD").trim();
  write(`plan/tasks.d/${TASK}-a-reader.yaml`, shard(TASK, [...FILES_THEN, "src/lib/fixture-writer.ts"]));
  for (const id of others) write(`plan/tasks.d/${id.toLowerCase()}-other.yaml`, shard(id, [`src/lib/${id}.ts`], "merged"));
  write(`plan/tasks.d/${FILED_LATER}-filed-later.yaml`, shard(FILED_LATER, ["src/lib/later.ts"]));
  commitAt(ops, "plan: amend and file", "2026-01-06T00:00:00Z");

  const pub = gitRepo({ scope: t, seedCommit: false, kind: "w17779-public" });
  writeFileSync(join(pub.dir, "README.md"), "fixture\n");
  commitAt(pub, "base", "2026-01-04T00:00:00Z");
  pub.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const head = pub.git("rev-parse", "HEAD").trim();

  const root = ownedFixtureDir(t, "w17779-root").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: ["task"] }));

  const gets: string[] = [];
  let spoil: (path: string, answer: unknown) => unknown = (_path, answer) => answer;
  const treeOf = (commit: string) => ops.git("rev-parse", `${commit}^{tree}`).trim();
  const answer = (path: string): unknown => {
    if (path === PREFIX) return { id: 1777, full_name: REPOSITORY, default_branch: "main" };
    if (path === `${PREFIX}/git/ref/heads/main`) return { object: { type: "commit", sha: ops.git("rev-parse", "main").trim() } };
    if (path.startsWith(`${PREFIX}/commits?`)) {
      const until = new URLSearchParams(path.slice(path.indexOf("?") + 1)).get("until");
      const commit = ops.git("log", "-1", "--format=%H", `--until=${until}`, "main").trim();
      return [{ sha: commit }];
    }
    const [, kind, sha] = /\/git\/(commits|trees|blobs)\/([a-f0-9]{40})$/.exec(path) ?? [];
    if (kind === "commits") return { sha, tree: { sha: treeOf(sha!) } };
    if (kind === "trees") {
      const tree = ops.git("ls-tree", sha!).trim().split("\n").map((line) => {
        const [meta, name] = line.split("\t");
        const [mode, type, entry] = meta!.split(" ");
        return { path: name, mode, type, sha: entry };
      });
      return { sha, truncated: false, tree };
    }
    if (kind === "blobs") {
      const bytes = execFileSync("git", ["-C", ops.dir, "cat-file", "blob", sha!]);
      return { sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") };
    }
    throw new Error(`HTTP 404: ${path}`);
  };
  // A new closure each time, as a new process's api is, so no verified blob is kept in memory across reads.
  const api = (): OpsCatalogApi => async (path) => { gets.push(path); return spoil(path, answer(path)); };
  const now = await readOpsCatalogSnapshotAsync({ repository: REPOSITORY }, api(), { stateDir });
  assert.equal(now.outcome, "ok", "the store holds ops main's current versions");
  gets.length = 0;
  return {
    gets, spoilWith(next: typeof spoil) { spoil = next; },
    blobAt: (rel: string) => ops.git("rev-parse", `${then}:${rel}`).trim(),
    blobs: () => gets.filter((path) => path.includes("/git/blobs/")).map((path) => path.slice(-40)),
    scope: (taskId: string) => opsScopeAtPrMergeBase(taskId, head, pub.dir, root, api()),
  };
}

test("W1-T17779 criterion 1: the scope of a task whose record was amended since the merge base costs one record read and at most seven reads, with forty other records amended too", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.scope(TASK), { outcome: "found", files: FILES_THEN });
  assert.deepEqual(f.blobs(), [f.blobAt(`plan/tasks.d/${TASK}-a-reader.yaml`)]);
  assert.ok(f.gets.length <= 7, `${f.gets.length} reads: ${f.gets.join(" ")}`);
});

test("W1-T17779 criterion 2: a task filed after the merge base is absent there, and no other task's record is read to prove it", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.scope(FILED_LATER), { outcome: "absent" });
  assert.deepEqual(f.blobs(), [f.blobAt("plan/tasks.yaml")], "only the monolith, which could hold the task too");
});

test("W1-T17779 criterion 3: invariant:whole-catalog-still-answers — when the listing or the one record cannot settle it, the whole catalog of that time answers", async (t) => {
  await t.test("a shard whose name gives no owner holds the task", async (st) => {
    const f = await fixture(st, { "plan/tasks.d/legacy-notes.yaml": shard("W1-T900003", ["src/lib/legacy.ts"]) });
    assert.deepEqual(await f.scope("W1-T900003"), { outcome: "found", files: ["src/lib/legacy.ts"] });
    assert.ok(f.blobs().length >= AMENDED, "the versions the store lacks were read");
  });
  await t.test("the monolith holds the task", async (st) => {
    const f = await fixture(st, { "plan/tasks.yaml": shard("W1-T900004", ["src/lib/monolith.ts"]) });
    assert.deepEqual(await f.scope("W1-T900004"), { outcome: "found", files: ["src/lib/monolith.ts"] });
  });
  await t.test("the one record's bytes do not hash to its name", async (st) => {
    const f = await fixture(st);
    const record = f.blobAt(`plan/tasks.d/${TASK}-a-reader.yaml`);
    let spoiled = 0;
    f.spoilWith((path, answer) => path.endsWith(record) && spoiled++ === 0
      ? { ...(answer as object), content: Buffer.from(shard(TASK, ["src/lib/forged.ts"])).toString("base64") } : answer);
    assert.deepEqual(await f.scope(TASK), { outcome: "found", files: FILES_THEN });
    assert.equal(spoiled, 2, "the forged answer was refused and the record read again");
  });
  await t.test("GitHub refuses every read", async (st) => {
    const f = await fixture(st);
    f.spoilWith(() => { throw new Error("HTTP 502: Bad Gateway"); });
    assert.deepEqual(await f.scope(TASK), { outcome: "unreadable" });
  });
});

test("W1-T18960 criterion 1: a shard named by its bare id keeps every task's scope at one record read, its own included", async (t) => {
  const bare = "W1-T900005";
  const f = await fixture(t, { [`plan/tasks.d/${bare}.yaml`]: shard(bare, ["src/lib/bare.ts"]) });
  assert.deepEqual(await f.scope(TASK), { outcome: "found", files: FILES_THEN });
  assert.deepEqual(f.blobs(), [f.blobAt(`plan/tasks.d/${TASK}-a-reader.yaml`)]);
  f.gets.length = 0;
  assert.deepEqual(await f.scope(bare), { outcome: "found", files: ["src/lib/bare.ts"] });
  assert.deepEqual(f.blobs(), [f.blobAt(`plan/tasks.d/${bare}.yaml`)]);
  f.gets.length = 0;
  assert.deepEqual(await f.scope(FILED_LATER), { outcome: "absent" });
  assert.deepEqual(f.blobs(), [f.blobAt("plan/tasks.yaml")]);
});

test("W1-T18960 criterion 2: a shard whose name gives no owner does not send a task with its own named shard to the whole catalog", async (t) => {
  const f = await fixture(t, { "plan/tasks.d/legacy-notes.yaml": shard("W1-T900003", ["src/lib/legacy.ts"]) });
  assert.deepEqual(await f.scope(TASK), { outcome: "found", files: FILES_THEN });
  assert.deepEqual(f.blobs(), [f.blobAt(`plan/tasks.d/${TASK}-a-reader.yaml`)]);
});

test("W1-T18960 criterion 3: a task that no shard name gives is still looked for in the whole catalog while a shard with no owner exists", async (t) => {
  const f = await fixture(t, { "plan/tasks.d/legacy-notes.yaml": shard("W1-T900003", ["src/lib/legacy.ts"]) });
  assert.deepEqual(await f.scope("W1-T900003"), { outcome: "found", files: ["src/lib/legacy.ts"] });
  assert.ok(f.blobs().length >= AMENDED, "the versions the store lacks were read");
});
