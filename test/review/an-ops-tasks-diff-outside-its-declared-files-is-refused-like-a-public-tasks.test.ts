import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { reviewCommand, runReview, opsReviewRecordForHead, opsScopeDecisionDigest, readOpsScopeForReview, type OpsMergeBaseScope, type OpsReviewRecord, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { judgeReview } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type OpsScope = OpsMergeBaseScope;
type OpsReader = (taskId: string, mergeBase: string, root: string) => OpsScope | Promise<OpsScope>;
// @ts-expect-error The script is outside the repository's TypeScript project.
const { main } = await import("#scripts/acceptance-author-gate.mjs") as {
  main: (argv: string[], options: { root: string; readOpsScope?: (taskId: string, mergeBase: string, root: string) => OpsScope | Promise<OpsScope> }) => Promise<void>;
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
  return { stateDir, api, calls, prefix, commit, responses };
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

// The gate's merge-base read failing (here: a base sha the checkout does not hold, as on a shallow clone) leaves an ops
// task's scope unread: the gate neither throws nor reads an ops record against no merge base, and names the scope as
// unenforced while the PR passes — never a silent pass and never a refusal of its own.
/** A fixture whose payload names a base sha the repository does not hold: git merge-base fails. */
function fixtureWithoutMergeBase(t: TestContext, publicRecord = false) {
  const f = fixture(t, publicRecord);
  const event = JSON.parse(readFileSync(f.event, "utf8")) as { pull_request: { base: { sha: string } } };
  event.pull_request.base.sha = "f".repeat(40);
  writeFileSync(f.event, JSON.stringify(event));
  return f;
}

test("W1-T14974 criterion 2: a merge base the gate cannot compute is named as an unenforced scope, never a throw, a refusal or a silent pass", async t => {
  const f = fixtureWithoutMergeBase(t);
  let opsReads = 0;
  const result = await check(t, f, () => {
    opsReads++;
    return { outcome: "found", files: ["a"] };
  });
  assert.equal(opsReads, 0, "no merge base, no ops record to read");
  assert.equal(result.code, 0, result.lines.join("\n"));
  assert.deepEqual(result.lines.filter(line => /REFUSED|canonical-task-scope/.test(line)), []);
  assert.equal(result.lines.length, 1, result.lines.join("\n"));
  assert.match(result.lines[0], new RegExp(`^acceptance-author-gate: OK .*\\b${taskId}\\b.*scope unenforced: ops record unreadable`));
});

test("W1-T14974 criterion 2: a public task with no computable merge base keeps origin/main's unreadable-scope refusal", async t => {
  let opsReads = 0;
  const result = await check(t, fixtureWithoutMergeBase(t, true), () => {
    opsReads++;
    return { outcome: "found", files: ["a", "b"] };
  });
  assert.equal(opsReads, 0);
  assert.equal(result.code, 1, result.lines.join("\n"));
  assert.match(result.lines.join("\n"), /REFUSED \(canonical-task-scope-unreadable\)/);
  assert.doesNotMatch(result.lines.join("\n"), /scope unenforced/);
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
    readOpsScopeForReview(id, ancestor, root, catalog.stateDir, catalog.api));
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
    readOpsScopeForReview(id, ancestor, root, catalog.stateDir, catalog.api));
  assert.equal(result.code, 0);
  assert.equal(result.lines.length, 1);
  assert.match(result.lines[0], new RegExp(`\\b${taskId}\\b.*scope unenforced: ops record unreadable`));
  assert.ok(catalog.calls.some(path => path.startsWith("repos/fixture/ops/commits?")), "the shared source verifies historical presence before returning unreadable");
});

test("an unconfigured ops destination is unreadable, not verified absent", async t => {
  const f = fixture(t);
  const result = await readOpsScopeForReview(taskId, f.ancestor, f.root, join(f.root, "empty-state"), undefined);
  assert.deepEqual(result, { outcome: "unreadable" });
});

// The gate's CLI loads its catalog modules with `require`. In a process that already holds the src graph as ESM that
// compiles the graph again as CommonJS and plants `src/lib/<define:import.meta>` in coverage, which fails the shard
// union of a narrowed coverage run. So the CLI's own loader runs only in this child, with coverage off.
test("W1-T14974 criterion 1: the gate CLI's own catalog loader reads the record under tsx", t => {
  const f = fixture(t);
  const catalog = sharedCatalog(f, record("a"));
  const gate = pathToFileURL(join(REPO_ROOT, "scripts", "acceptance-author-gate.mjs")).href;
  const code = `import { readOpsScopeAtMergeBase } from ${JSON.stringify(gate)};
const [prefix, commit, responses, root, mergeBase, stateDir] = JSON.parse(process.argv[1]);
const served = new Map(responses);
const api = async path => path === prefix + "/git/ref/heads/main" ? { object: { type: "commit", sha: commit } }
  : path.startsWith(prefix + "/commits?") ? [{ sha: commit }] : served.get(path);
console.log(JSON.stringify(await readOpsScopeAtMergeBase(${JSON.stringify(taskId)}, mergeBase, root, stateDir, api)));
`;
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code,
    JSON.stringify([catalog.prefix, catalog.commit, [...catalog.responses], f.root, f.ancestor, catalog.stateDir])],
  { cwd: REPO_ROOT, env: { ...process.env, NODE_V8_COVERAGE: "" }, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr.slice(-800));
  assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").at(-1)!), { outcome: "found", files: ["a"] });
});

// `rmd review` runs from the run-task child-entry bundle under plain node (scripts/build-child-entries.mjs), where the
// gate's runtime require of a .ts path finds no tsx loader: the reader then threw ERR_MODULE_NOT_FOUND, which the review
// lane names as an unenforced scope, so a readable ops record was never enforced on the host. The review lane's reader
// (readOpsScopeForReview) hands the gate the catalog modules it links statically.
test("W1-T14974 criterion 1: the review lane's merge-base ops reader reads the record from a child-entry bundle under plain node", async t => {
  const build = createRequire(import.meta.url)(join(REPO_ROOT, "scripts", "build-child-entries.mjs")) as {
    buildChildEntries(opts: { root: string; entries: { name: string; source: string }[]; workers: string[]; outDir: string }): Promise<unknown>;
  };
  const f = fixture(t);
  const catalog = sharedCatalog(f, record("a"));
  const { dir } = ownedFixtureDir(t, "w14974-bundle");
  const entry = join(dir, "read-ops-scope.mjs");
  // A path, not a file: URL, which esbuild would leave external for node to load from source at runtime.
  writeFileSync(entry, `import { readOpsScopeForReview } from ${JSON.stringify(join(REPO_ROOT, "src", "cli", "commands", "review.ts"))};
const [prefix, commit, responses, root, mergeBase, stateDir] = JSON.parse(process.argv[2]);
const served = new Map(responses);
const api = async path => path === prefix + "/git/ref/heads/main" ? { object: { type: "commit", sha: commit } }
  : path.startsWith(prefix + "/commits?") ? [{ sha: commit }] : served.get(path);
console.log("SCOPE " + JSON.stringify(await readOpsScopeForReview(${JSON.stringify(taskId)}, mergeBase, root, stateDir, api)));
`);
  const out = join(dir, "bundle");
  mkdirSync(out);
  // Child-entry builds externalize packages, so the bundle needs node_modules at runtime.
  symlinkSync(join(REPO_ROOT, "node_modules"), join(out, "node_modules"), "dir");
  await build.buildChildEntries({ root: REPO_ROOT, entries: [{ name: "read-ops-scope", source: entry }], workers: [], outDir: out });
  const bundled = readFileSync(join(out, "read-ops-scope.mjs"), "utf8");
  for (const linked of [/function readOpsScopeFromSharedCatalog\b/, /function findTaskInCatalogs\b/, /function instanceStateDir\b/]) {
    assert.match(bundled, linked, "the reader and its catalog modules are linked into the bundle, not loaded from source");
  }
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: "" };
  delete env.NODE_OPTIONS;
  // A plain node child: no tsx loader and no --import flags, as the bundled review runs.
  const run = spawnSync(process.execPath, [join(out, "read-ops-scope.mjs"),
    JSON.stringify([catalog.prefix, catalog.commit, [...catalog.responses], f.root, f.ancestor, catalog.stateDir])],
  { cwd: dir, env, encoding: "utf8" });
  const answer = run.stdout.split("\n").find(line => line.startsWith("SCOPE "));
  assert.ok(answer, `the bundled reader answered: ${run.stdout.slice(-400)} ${run.stderr.slice(-800)}`);
  assert.deepEqual(JSON.parse(answer.slice("SCOPE ".length)), { outcome: "found", files: ["a"] });
});

// The review lane: the production `rmd review` reads the ops record through findTaskInCatalogs (the configured plan
// destination and the ops catalog API), never an injected task, and judges the PR diff against its files:.
const reviewedRecord = `- id: ${taskId}
  title: Fixture ops implementation
  repo: remudero
  depends_on: []
  type: implement
  priority: 0
  risk: low
  budget_usd: 0.25
  files: [src/a.ts]
  design: fixture design narrative
  acceptance:
    - claim: the ready marker is present
      proof: "grep: READY in src/a.ts"
`;

/** The ops catalog api: `text` is ops main now; `atMergeBase` is ops main as of the PR merge base (null: no history). */
function opsCatalogApi(text: string | undefined, atMergeBase: string | null = text ?? null) {
  // A refused read has its own repository: a readable fixture's snapshot is this process's last good one for its name.
  const repository = text === undefined ? "fixture-private/ops-refused" : "fixture-private/ops", base = `repos/${repository}`;
  const hash = (value: string) => createHash("sha1").update(value).digest("hex");
  const catalogs = new Map<string, string>();
  const commitOf = (catalog: string) => { const commit = hash(`commit ${catalog}`); catalogs.set(commit, catalog); return commit; };
  const head = commitOf(text ?? ""), historical = atMergeBase === null ? undefined : commitOf(atMergeBase);
  const historyQueries: URLSearchParams[] = [];
  const api = async (path: string): Promise<unknown> => {
    if (text === undefined) throw new Error("ops catalog read refused");
    if (path === base) return { id: 42, full_name: repository, default_branch: "main" };
    if (path === `${base}/git/ref/heads/main`) return { object: { type: "commit", sha: head } };
    if (path.startsWith(`${base}/commits?`)) {
      historyQueries.push(new URLSearchParams(path.slice(path.indexOf("?") + 1)));
      return historical === undefined ? [] : [{ sha: historical }];
    }
    for (const [commit, catalog] of catalogs) {
      const tree = hash(`root ${catalog}`), plan = hash(`plan ${catalog}`);
      const blob = hash(`blob ${Buffer.byteLength(catalog)}\0${catalog}`);
      if (path === `${base}/git/commits/${commit}`) return { sha: commit, tree: { sha: tree } };
      if (path === `${base}/git/trees/${tree}`) return { sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] };
      if (path === `${base}/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] };
      if (path === `${base}/git/blobs/${blob}`) return { sha: blob, encoding: "base64", size: Buffer.byteLength(catalog), content: Buffer.from(catalog).toString("base64") };
    }
    assert.fail(`unexpected ops catalog read: ${path}`);
  };
  return { repository, api, historyQueries };
}

const modified = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;

/** One real `rmd review` of an ops task's head whose PR diff names `changed`, with the catalog record `text` (null: refused). */
async function reviewOpsHead(t: TestContext, changed: string[], text: string | null = reviewedRecord,
  atMergeBase: string | null = text, prior?: { root: string; subject: ReturnType<typeof originWithClone>["clone"] }) {
  const root = prior?.root ?? mkdtempSync(join(tmpdir(), "rmd-ops-scope-review-"));
  if (prior === undefined) {
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "repos"));
    mkdirSync(join(root, "state"));
  }
  const subject = prior?.subject ?? originWithClone(join(root, "repos", "subject"), { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", "src/a.ts": "READY\n", "src/b.ts": "extra\n",
  } }).clone;
  const head = subject.git("rev-parse", "HEAD"), prUrl = "https://github.com/fixture/subject/pull/42";
  const ops = opsCatalogApi(text ?? undefined, atMergeBase);
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: ops.repository, kinds: [] }));
  const view = { number: 42, state: "open", merged: false, html_url: prUrl, body: `Remudero-Task: ${taskId}`,
    head: { ref: `run-${taskId}-1`, sha: head }, updated_at: new Date().toISOString() };
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "pr diff", stdout: changed.map(path => modified(path, path === "src/a.ts" ? "READY" : "extra")).join("") },
    { when: "pulls/42", stdout: JSON.stringify(view) },
    { when: "api", stdout: "{}" },
  ]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    reviewWorktreeAsync: { fetch: () => {} }, acceptedReviewAttemptId: () => undefined, liveWorkerRunIds: new Set<string>(),
    reviewWorkerLockId: (runId: string) => runId,
    reviewSubjectGit: (_dir: string, args: string[]) => args[0] === "config" ? "https://github.com/fixture/subject.git" : subject.git(...args),
    readHeadShaRest: () => head, reviewPostedDescription: () => "fixture status description", reviewerClockBoundMs: () => 60_000,
  } as unknown as ReviewCommandHost;
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => { lines.push(String(line)); });
  const error = t.mock.method(console, "error", (line: string) => { lines.push(String(line)); });
  let code: number;
  try {
    code = await reviewCommand(host, "42", ["--repo", "subject"], {
      loadConfig: () => ({ root }) as never,
      resolveOwnerRepo: () => ({ owner: "fixture", repo: "controller" }), fetchView: () => view,
      fetchHead: () => {}, taskLookup: { api: ops.api },
      materialize: () => ({ worktreePath: subject.dir }) as never,
      withMaterialized: async (_path, _repo, body) => body(), buildBaseProof: async () => undefined as never,
      reviewerCodeFreshness: () => ({ status: "unreadable", reason: "fixture has no deployment identity" }),
      readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      runReview: async args => runReview(host, { ...args, reviewerCodeFreshness: undefined, spawnReviewer: true,
        reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 10, contextBudget: 120000 },
        reviewerSpawnWorker: async () => ({ sessionId: "ops-scope-reviewer", text: "REVIEW_VERDICT 1: PASS", blocks: [],
          stderr: "", exit: { kind: "exit", code: 0 }, costUsd: 0, numTurns: 1, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", provider: "claude", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false, subtype: "success", isError: false, apiError: false }) as WorkerResult,
        readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused" }),
    }) as number;
  } finally {
    log.mock.restore();
    error.mock.restore();
    process.env.PATH = oldPath;
  }
  const rows = readLedgerLines(join(root, "state", "ledger.ndjson"));
  const read = opsReviewRecordForHead(rows, prUrl, head);
  const record = read.status === "found" ? (read as { record: OpsReviewRecord }).record : undefined;
  return { code, lines, rows, record, published: readFileSync(join(shim.dir, "calls.log"), "utf8"), ops, root, subject,
    headCommitTime: subject.git("show", "-s", "--format=%cI", head) };
}

test("W1-T14974 criterion 1: the review lane refuses an ops task's diff outside its catalog files:", async t => {
  const run = await reviewOpsHead(t, ["src/a.ts", "src/b.ts"]);
  assert.equal(run.code, 1, run.lines.join("\n"));
  assert.equal(run.record?.state, "failure", run.lines.join("\n"));
  const scope = run.record!.criteria.filter(criterion => !criterion.met);
  assert.equal(scope.length, 1, JSON.stringify(run.record!.criteria));
  assert.match(scope[0]!.reason, new RegExp(`canonical-task-scope-exceeded.*${taskId} changes paths outside .*"src/b\\.ts"`));
  assert.doesNotMatch(scope[0]!.reason, /"src\/a\.ts"/, "the declared path is not named");
  assert.ok(run.record!.criteria.some(criterion => criterion.claim === "the ready marker is present" && criterion.met));
  assert.ok(run.published.includes("remudero-review=failure"), "the failure reaches the PR");
  assert.ok(!run.published.includes("canonical-task-scope-exceeded"), "an ops PR shows no reason; the host record keeps it");
});

test("W1-T14974 criterion 1: the review lane passes an ops task's diff inside its catalog files:", async t => {
  const run = await reviewOpsHead(t, ["src/a.ts"]);
  assert.equal(run.code, 0, run.lines.join("\n"));
  assert.equal(run.record?.state, "success", run.lines.join("\n"));
  assert.ok(run.record!.criteria.every(criterion => criterion.met), JSON.stringify(run.record!.criteria));
  assert.doesNotMatch(run.lines.join("\n"), /canonical-task-scope/);
});

test("W1-T14974 criterion 2: an ops record the review lane cannot read keeps the metadata hold, never a scope verdict", async t => {
  const run = await reviewOpsHead(t, ["src/a.ts", "src/b.ts"], null);
  assert.equal(run.code, 2, run.lines.join("\n"));
  assert.ok(run.lines.some(line => line.includes("task catalog unreadable")), run.lines.join("\n"));
  assert.ok(run.rows.some(row => row.step === "review.catalog.unreadable"), "the unread catalog is ledgered");
  assert.equal(run.record, undefined, "no verdict record is written");
  assert.doesNotMatch(`${run.lines.join("\n")}\n${run.published}`, /canonical-task-scope|remudero-review=(failure|success)/);
});

test("W1-T14974 criterion 1: the review lane judges the ops record at the merge base, not a later amendment", async t => {
  // The ops record at the PR merge base declares [src/a.ts]; an amendment since then widened ops main, but not to src/b.ts.
  // One that declares every changed path is used at once instead (W1-T18401).
  const amended = reviewedRecord.replace("files: [src/a.ts]", "files: [src/a.ts, src/c.ts]");
  const run = await reviewOpsHead(t, ["src/a.ts", "src/b.ts"], amended, reviewedRecord);
  assert.equal(run.code, 1, run.lines.join("\n"));
  assert.equal(run.record?.state, "failure", run.lines.join("\n"));
  const scope = run.record!.criteria.filter(criterion => !criterion.met);
  assert.equal(scope.length, 1, JSON.stringify(run.record!.criteria));
  assert.match(scope[0]!.reason, new RegExp(`canonical-task-scope-exceeded.*${taskId} changes paths outside .*"src/b\\.ts"`));
  // The shared reader selected ops history at the merge base's commit time (here the head is the merge base).
  assert.deepEqual(run.ops.historyQueries.map(query => [query.get("sha"), query.get("until")]), [["main", run.headCommitTime]]);
});

test("W1-T14974 criterion 2: an ops record the review lane cannot read at the merge base is named, never a refusal", async t => {
  const run = await reviewOpsHead(t, ["src/a.ts", "src/b.ts"], reviewedRecord, null);
  assert.equal(run.code, 0, run.lines.join("\n"));
  assert.equal(run.record?.state, "success", run.lines.join("\n"));
  assert.ok(run.lines.some(line => line === `rmd review: ${taskId} scope unenforced: ops record unreadable at the merge base`),
    run.lines.join("\n"));
  assert.doesNotMatch(`${run.lines.join("\n")}\n${run.published}`, /canonical-task-scope/);
});

test("W1-T14974 criterion 1: a retry after the merge-base ops record becomes readable judges it, never replaying the unenforced pass", async t => {
  const unenforced = await reviewOpsHead(t, ["src/a.ts", "src/b.ts"], reviewedRecord, null);
  assert.equal(unenforced.record?.state, "success", unenforced.lines.join("\n"));
  // The same head, diff and ledger; only the ops history at the merge base is now readable.
  const retry = await reviewOpsHead(t, ["src/a.ts", "src/b.ts"], reviewedRecord, reviewedRecord, unenforced);
  assert.equal(retry.code, 1, retry.lines.join("\n"));
  const record = opsReviewRecordForHead(retry.rows, "https://github.com/fixture/subject/pull/42", retry.subject.git("rev-parse", "HEAD"));
  assert.equal(record.status, "found");
  const judged = (record as { record: OpsReviewRecord }).record;
  assert.equal(judged.state, "failure", retry.lines.join("\n"));
  assert.ok(judged.criteria.some(criterion => !criterion.met && /canonical-task-scope-exceeded/.test(criterion.reason)),
    JSON.stringify(judged.criteria));
});

test("W1-T17029 criterion 1: an ops record filed after the merge base bounds the diff by the record the review judges", async t => {
  // Ops main at the merge base has no record for the task (a hand-built branch cut before its filing merged); ops main now does.
  const run = await reviewOpsHead(t, ["src/a.ts", "src/b.ts"], reviewedRecord, "[]\n");
  assert.equal(run.code, 1, run.lines.join("\n"));
  assert.equal(run.record?.state, "failure", run.lines.join("\n"));
  const scope = run.record!.criteria.filter(criterion => !criterion.met);
  assert.equal(scope.length, 1, JSON.stringify(run.record!.criteria));
  assert.match(scope[0]!.reason, new RegExp(`canonical-task-scope-exceeded.*${taskId} changes paths outside .*"src/b\\.ts"`));
  assert.ok(run.lines.includes(`rmd review: ${taskId} ops record absent at the merge base: its diff is bounded by the record this review judges`),
    run.lines.join("\n"));
  assert.doesNotMatch(run.lines.join("\n"), /scope unenforced/);
});

test("W1-T17029 criterion 2: a later-filed record's diff inside its files passes; an unreadable merge-base read stays unenforced", async t => {
  const inside = await reviewOpsHead(t, ["src/a.ts"], reviewedRecord, "[]\n");
  assert.equal(inside.code, 0, inside.lines.join("\n"));
  assert.equal(inside.record?.state, "success", inside.lines.join("\n"));
  const unreadable = await reviewOpsHead(t, ["src/a.ts", "src/b.ts"], reviewedRecord, null);
  assert.equal(unreadable.record?.state, "success", unreadable.lines.join("\n"));
  assert.ok(unreadable.lines.includes(`rmd review: ${taskId} scope unenforced: ops record unreadable at the merge base`));
});

test("W1-T14974 criterion 2: the merge-base scope read is part of an ops review's decision digest; no read keeps it unchanged", () => {
  const base = "v2:fixture-decision";
  const digests = [
    opsScopeDecisionDigest(base, { outcome: "unreadable" }),
    opsScopeDecisionDigest(base, { outcome: "absent" }),
    opsScopeDecisionDigest(base, { outcome: "found", files: ["src/a.ts"] }),
    opsScopeDecisionDigest(base, { outcome: "found", files: ["src/a.ts", "src/b.ts"] }),
  ];
  assert.equal(new Set([base, ...digests]).size, 5, "each scope outcome is its own decision");
  assert.equal(opsScopeDecisionDigest(base, { outcome: "found", files: ["src/b.ts", "src/a.ts"] }), digests[3], "file order is not a decision");
  assert.equal(opsScopeDecisionDigest(base, undefined), base, "a public task's digest is exactly origin/main's");
});

test("W1-T14974 criterion 1: a canonical scope refusal in the evidence is one unmet criterion of the verdict", () => {
  const criteria = [{ claim: "the threshold is corrected", proof: "policy threshold corrected and verified" }];
  const evidence = { diff: modified("src/a.ts", "READY") + modified("src/b.ts", "extra"),
    report: "REPORT\n- policy threshold corrected and verified.\nPR_URL: https://github.com/o/r/pull/7",
    planLint: { ran: true as const, label: "fixture", checked: 1, violations: [] } };
  const inScope = judgeReview(criteria, evidence);
  assert.equal(inScope.state, "success", "the control: the same evidence without a refusal passes");
  const refused = judgeReview(criteria, { ...evidence, canonicalScopeRefusal: {
    defect: "canonical-task-scope-exceeded", message: `${taskId} changes paths outside its declared scope: "src/b.ts".` } });
  assert.equal(refused.state, "failure");
  const unmet = refused.criteria.filter(criterion => !criterion.met);
  assert.deepEqual(unmet.map(criterion => [criterion.claim, criterion.reason]), [["the diff stays inside the task's declared files",
    `canonical-task-scope-exceeded: ${taskId} changes paths outside its declared scope: "src/b.ts".`]]);
});
