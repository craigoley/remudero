import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readOpsScopeForReview } from "#src/cli/commands/review.js";
import { opsCatalogBlobCacheDir, opsCatalogLastGoodFile, readLastGoodOpsCatalogSnapshot, readOpsCatalogSnapshotAsync, type OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/**
 * A review's merge-base scope read (W1-T14974) goes through the shared ops catalog reader with an api that answers the
 * ref read with ops main as of the merge base's time. These fixtures serve that read from a real git repository shaped
 * like ops main (plan/tasks.yaml, shards under plan/tasks.d, siblings the reader skips), so every tree and blob sha is
 * git's own, and count each git/blobs GET at the api seam.
 */

const REPOSITORY = "fixture/ops";
const REPOSITORY_ID = 168680;
const PREFIX = `repos/${REPOSITORY}`;
const TASK = "W1-T900868";
const FILED_LATER = "W1-T900869";

function commitAt(dir: string, subject: string, date: string) {
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", subject, "--date", date], {
    env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name,
      GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email },
  });
}

function shard(id: string, title: string, files: string[], status = "queued") {
  return `- id: ${id}
  title: "${title}"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: low
  priority: 0.5
  status: ${status}
  attempts: 0
  origin: "operator-session#fixture"
  files:
${files.map((file) => `    - ${file}`).join("\n")}
  acceptance:
    - claim: "${title} holds for every input the fixture names"
      proof: "grep: ${id} criterion 1: in test/review/fixture-${id.toLowerCase()}.test.ts"
    - claim: "invariant:unchanged — every other reader answers as before"
      proof: "grep: ${id} criterion 2: in test/review/fixture-${id.toLowerCase()}.test.ts"
      kind: guard
  design: |
    INVARIANT unchanged: every other reader answers as before.
    1. Change the one reader the title names.
  note: |
    Fixture record in the shape ops main holds.
`;
}

const TASK_FILES_AT_MERGE_BASE = ["src/lib/fixture-reader.ts", "test/review/fixture-reader.test.ts"];
const TASK_FILES_NOW = [...TASK_FILES_AT_MERGE_BASE, "src/lib/fixture-writer.ts"];

/**
 * Ops main: one commit before the public merge base, one after it. The later commit amends the task's own record
 * (widening its files:), changes another record's status and files a new task, as ops main moves during a review.
 */
function fixture(t: TestContext) {
  const ops = gitRepo({ scope: t, seedCommit: false, kind: "w16868-ops" });
  const write = (rel: string, text: string) => {
    mkdirSync(join(ops.dir, rel, ".."), { recursive: true });
    writeFileSync(join(ops.dir, rel), text);
  };
  write("plan/tasks.yaml", "[]\n");
  write("plan/alert-policy.yaml", "alerts: []\n");
  write("plan/decisions.d/d-0001-fixture.yaml", "- id: D-0001\n  title: fixture decision\n");
  const taskShard = `plan/tasks.d/${TASK.toLowerCase()}-a-review-reads-its-merge-base-scope.yaml`;
  write(taskShard, shard(TASK, "A review reads its merge-base scope", TASK_FILES_AT_MERGE_BASE));
  for (let n = 801; n <= 806; n++) {
    write(`plan/tasks.d/w1-t900${n}-fixture-record-${n}.yaml`, shard(`W1-T900${n}`, `Fixture record ${n}`, [`src/lib/fixture-${n}.ts`]));
  }
  commitAt(ops.dir, "plan: file fixture records", "2026-01-02T00:00:00Z");
  const atMergeBase = ops.git("rev-parse", "HEAD");
  write(taskShard, shard(TASK, "A review reads its merge-base scope", TASK_FILES_NOW));
  write("plan/tasks.d/w1-t900803-fixture-record-803.yaml", shard("W1-T900803", "Fixture record 803", ["src/lib/fixture-803.ts"], "merged"));
  write(`plan/tasks.d/${FILED_LATER.toLowerCase()}-filed-after-the-merge-base.yaml`, shard(FILED_LATER, "Filed after the merge base", ["src/lib/later.ts"]));
  commitAt(ops.dir, "plan: amend and file", "2026-01-06T00:00:00Z");
  const now = ops.git("rev-parse", "HEAD");

  const pub = gitRepo({ scope: t, seedCommit: false, kind: "w16868-public" });
  writeFileSync(join(pub.dir, "README.md"), "fixture\n");
  commitAt(pub.dir, "base", "2026-01-04T00:00:00Z");
  const mergeBase = pub.git("rev-parse", "HEAD");

  const stateDir = ownedFixtureDir(t, "w16868-state").dir;
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: ["task"] }));
  return { ops, atMergeBase, now, root: pub.dir, mergeBase, stateDir, remote: remote(ops) };
}

/** The catalog blobs (the monolith and each shard) a commit names, by git's own ls-tree. */
function catalogBlobs(ops: GitRepo, commit: string): Set<string> {
  const shas = new Set<string>();
  const listed = ops.git("ls-tree", commit, "plan/tasks.yaml") + "\n" + ops.git("ls-tree", `${commit}:plan/tasks.d`);
  for (const line of listed.split("\n")) {
    const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(line);
    if (match && (match[2]!.endsWith(".yaml") || match[2]!.endsWith(".yml"))) shas.add(match[1]!);
  }
  return shas;
}

/**
 * The GitHub REST answers the catalog reader asks for, read from the ops repository: the repository, its branch ref,
 * the commits?until= history answer, commits, trees and base64 blobs wrapped at 60 columns, as GitHub sends them.
 * `api()` makes a new closure each time, as a new process's api is, so no blob is kept in memory across reads.
 */
function remote(ops: GitRepo) {
  const blobGets: string[] = [];
  const paths: string[] = [];
  let failing: string | undefined;
  const answer = (path: string): unknown => {
    if (path === PREFIX) return { id: REPOSITORY_ID, full_name: REPOSITORY, default_branch: "main" };
    if (path === `${PREFIX}/git/ref/heads/main`) return { ref: "refs/heads/main", object: { type: "commit", sha: ops.git("rev-parse", "main") } };
    if (path.startsWith(`${PREFIX}/commits?`)) {
      const params = new URLSearchParams(path.slice(path.indexOf("?") + 1));
      const sha = ops.git("log", "-1", "--format=%H", `--until=${params.get("until")}`, params.get("sha")!);
      return sha === "" ? [] : [{ sha }];
    }
    let match = /\/git\/commits\/([a-f0-9]{40})$/.exec(path);
    if (match) return { sha: match[1], tree: { sha: ops.git("rev-parse", `${match[1]}^{tree}`) } };
    match = /\/git\/trees\/([a-f0-9]{40})$/.exec(path);
    if (match) {
      const tree = ops.git("ls-tree", match[1]!).split("\n").filter(Boolean).map((line) => {
        const [meta, name] = line.split("\t");
        const [mode, type, sha] = meta!.split(" ");
        return { path: name, mode, type, sha };
      });
      return { sha: match[1], truncated: false, tree };
    }
    match = /\/git\/blobs\/([a-f0-9]{40})$/.exec(path);
    if (match) {
      const bytes = execFileSync("git", ["-C", ops.dir, "cat-file", "blob", match[1]!]);
      const content = (bytes.toString("base64").match(/.{1,60}/g) ?? []).join("\n") + "\n";
      return { sha: match[1], size: bytes.length, encoding: "base64", content };
    }
    throw new Error(`HTTP 404: ${path}`);
  };
  return {
    blobGets, paths,
    failOn(path: string | undefined) { failing = path; },
    reset() { blobGets.length = 0; paths.length = 0; },
    api(): OpsCatalogApi {
      return async (path) => {
        paths.push(path);
        if (path === failing) throw new Error("HTTP 502: Bad Gateway");
        if (/\/git\/blobs\/[a-f0-9]{40}$/.test(path)) blobGets.push(path.slice(path.lastIndexOf("/") + 1));
        return answer(path);
      };
    },
  };
}

type Fixture = ReturnType<typeof fixture>;
/** The `rmd review` path: readOpsScopeForReview hands the gate's readOpsScopeAtMergeBase the modules it links. */
const scopeAt = (f: Fixture, taskId = TASK, stateDir: string = f.stateDir) =>
  readOpsScopeForReview(taskId, f.mergeBase, f.root, stateDir, f.remote.api());

/** The read the daemon and serve make of current ops main: the default store and its last good record. */
async function defaultRead(f: Fixture) {
  const snapshot = await readOpsCatalogSnapshotAsync({ repository: REPOSITORY }, f.remote.api(), { stateDir: f.stateDir });
  assert.equal(snapshot.outcome, "ok", JSON.stringify(snapshot));
  assert.equal(snapshot.binding?.commit, f.now);
  return snapshot;
}

const blobDir = (f: Fixture) => opsCatalogBlobCacheDir(f.stateDir, REPOSITORY_ID);
const sorted = (shas: Iterable<string>) => [...shas].sort();
function storeFiles(f: Fixture): Map<string, string> {
  const dir = blobDir(f);
  return new Map(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name)).toString("hex")]));
}
const gitBlobSha = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

test("W1-T16868 criterion 1: a second merge-base scope read fetches no blob, and one over the default store fetches only the blobs that differ at the merge base", async (t) => {
  const f = fixture(t);
  const atMergeBase = catalogBlobs(f.ops, f.atMergeBase), now = catalogBlobs(f.ops, f.now);
  const differing = [...atMergeBase].filter((sha) => !now.has(sha));
  // Positive controls: the catalog at the merge base has many blobs, and some of them are not in current main's.
  assert.ok(atMergeBase.size >= 8, `catalog at the merge base names ${atMergeBase.size} blobs`);
  assert.ok(differing.length >= 2 && differing.length < atMergeBase.size, `differing blobs: ${differing.length}`);

  assert.deepEqual(await scopeAt(f), { outcome: "found", files: TASK_FILES_AT_MERGE_BASE });
  assert.deepEqual(sorted(f.remote.blobGets), sorted(atMergeBase), "the first read fetches every blob of the merge-base catalog");
  f.remote.reset();
  assert.deepEqual(await scopeAt(f), { outcome: "found", files: TASK_FILES_AT_MERGE_BASE });
  assert.ok(f.remote.paths.some((path) => path.includes("/git/trees/")), "the second read did read the catalog");
  assert.deepEqual(f.remote.blobGets, [], "the second read fetches no blob");

  // A store the default read of current ops main left (its blobs and last good record), as the host's is.
  const g = fixture(t);
  await defaultRead(g);
  g.remote.reset();
  assert.deepEqual(await scopeAt(g), { outcome: "found", files: TASK_FILES_AT_MERGE_BASE });
  assert.deepEqual(sorted(g.remote.blobGets), sorted(differing), "only the blobs the store does not hold are fetched");
});

test("W1-T16868 criterion 2: a merge-base read removes no blob of the default store and leaves its last good record as the default read wrote it", async (t) => {
  const f = fixture(t);
  const first = await defaultRead(f);
  const before = storeFiles(f);
  assert.deepEqual(sorted(before.keys()), sorted(catalogBlobs(f.ops, f.now)), "the default read keeps current main's blobs");
  const recordFile = opsCatalogLastGoodFile(f.stateDir, REPOSITORY);
  const record = readFileSync(recordFile, "utf8");
  const lastGoodBefore = await readLastGoodOpsCatalogSnapshot({ repository: REPOSITORY }, f.remote.api(), { stateDir: f.stateDir });
  assert.equal(lastGoodBefore.outcome, "ok");

  assert.deepEqual(await scopeAt(f), { outcome: "found", files: TASK_FILES_AT_MERGE_BASE });
  assert.deepEqual(await scopeAt(f, FILED_LATER), { outcome: "absent" });

  const after = storeFiles(f);
  for (const [name, bytes] of before) assert.equal(after.get(name), bytes, `blob ${name} is kept unchanged`);
  assert.equal(readFileSync(recordFile, "utf8"), record, "the last good record is not rewritten");
  const lastGood = await readLastGoodOpsCatalogSnapshot({ repository: REPOSITORY }, f.remote.api(), { stateDir: f.stateDir });
  assert.equal(lastGood.outcome, "ok");
  assert.ok(lastGood.outcome === "ok" && lastGoodBefore.outcome === "ok");
  assert.equal(lastGood.binding?.commit, f.now, "the last good snapshot is still current main's");
  assert.equal(lastGood.identityDigest, first.identityDigest);
  assert.deepEqual(lastGood.binding, lastGoodBefore.binding);

  f.remote.reset();
  const again = await defaultRead(f);
  assert.equal(again.identityDigest, first.identityDigest);
  assert.ok(f.remote.paths.some((path) => path.includes("/git/trees/")), "the default read did read the catalog");
  assert.deepEqual(f.remote.blobGets, [], "the default read after a merge-base read fetches no blob");
});

test("W1-T16868 criterion 3: a merge-base read answers found, absent and unreadable exactly as before", async (t) => {
  const f = fixture(t);
  await defaultRead(f);
  // Found: the record as it stood at the merge base, not current main's amended files:.
  assert.deepEqual(await scopeAt(f), { outcome: "found", files: TASK_FILES_AT_MERGE_BASE });
  // Filed after the merge base: absent, though current main and its last good snapshot hold it.
  assert.deepEqual(await scopeAt(f, FILED_LATER), { outcome: "absent" });

  // Refused at the merge base: unreadable, though the last good snapshot of current main holds the task.
  const lastGood = await readLastGoodOpsCatalogSnapshot({ repository: REPOSITORY }, f.remote.api(), { stateDir: f.stateDir });
  assert.ok(lastGood.outcome === "ok" && lastGood.plan?.byId.get(TASK) !== undefined, "positive control: current main's snapshot holds the task");
  f.remote.failOn(`${PREFIX}/git/commits/${f.atMergeBase}`);
  f.remote.reset();
  assert.deepEqual(await scopeAt(f), { outcome: "unreadable" });
  assert.ok(f.remote.paths.includes(`${PREFIX}/git/commits/${f.atMergeBase}`), "the refused read reached the merge-base commit");
  f.remote.failOn(undefined);

  // No plan destination: unreadable, and no GitHub read at all.
  const bare = ownedFixtureDir(t, "w16868-no-destination").dir;
  f.remote.reset();
  assert.deepEqual(await scopeAt(f, TASK, bare), { outcome: "unreadable" });
  assert.deepEqual(f.remote.paths, []);
});

test("W1-T16868 criterion 4: a stored blob whose bytes do not hash to its name or are not UTF-8 is removed, fetched and never trusted", async (t) => {
  const f = fixture(t);
  await defaultRead(f);
  const dir = blobDir(f);
  const taskShard = (commit: string) => f.ops.git("ls-tree", `${commit}:plan/tasks.d`).split("\n")
    .find((line) => line.endsWith(`${TASK.toLowerCase()}-a-review-reads-its-merge-base-scope.yaml`))!.split(/\s+/)[2]!;
  const oldTask = taskShard(f.atMergeBase), newTask = taskShard(f.now);
  assert.notEqual(oldTask, newTask);
  // Current main's (wider) record under the merge-base record's name: valid UTF-8 that does not hash to the name.
  writeFileSync(join(dir, oldTask), readFileSync(join(dir, newTask)));
  // A record both commits share, its bytes made invalid UTF-8.
  const shared = [...catalogBlobs(f.ops, f.atMergeBase)].find((sha) => sha !== oldTask && catalogBlobs(f.ops, f.now).has(sha)
    && execFileSync("git", ["-C", f.ops.dir, "cat-file", "blob", sha]).toString().includes("W1-T900801"))!;
  assert.ok(shared, "positive control: a record both commits share");
  writeFileSync(join(dir, shared), Buffer.concat([readFileSync(join(dir, shared)), Buffer.from([0xff, 0xfe])]));

  f.remote.reset();
  assert.deepEqual(await scopeAt(f), { outcome: "found", files: TASK_FILES_AT_MERGE_BASE });
  assert.ok(f.remote.blobGets.includes(oldTask), "the mismatched blob is fetched");
  assert.ok(f.remote.blobGets.includes(shared), "the non-UTF-8 blob is fetched");
  for (const sha of [oldTask, shared]) {
    const path = join(dir, sha);
    assert.ok(!existsSync(path) || gitBlobSha(readFileSync(path)) === sha, `the store holds no untrue bytes for ${sha}`);
  }
});
