import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { opsReviewRecordForHead, reviewCommand, runReview, type OpsReviewRecord, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { reviewPlacementAdmitted } from "#src/lib/review.js";
import { admittedOutsideScope } from "#src/lib/review-scope-admission.js";
import { readLedgerLines } from "#src/lib/status.js";
import { placePaths } from "#src/lib/test-placement.js";
import type { WorkerResult } from "#src/lib/worker.js";
// @ts-expect-error a plain .mjs script with no declaration file.
import { canonicalScopeRefusal } from "#scripts/acceptance-author-gate.mjs";
import { ghShim } from "#test/helpers/gh-shim.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/**
 * W1-T17883: each case is one real `rmd review` of an ops-catalog task over a real checkout and its real git diff. The
 * task declares its new test in a sketch folder; the folder a case ships it in is what the placement engine computes.
 */
const TASK = "W1-T917883";
const NAME = "fixture-feature.test.ts";
const SKETCH = `test/declared-sketch/${NAME}`;
const MARKER = "FIXTURE-MARKER-ONE";
const BODY = `import { sameTestFile } from "#src/lib/test-path-resolver.js";\nexport const answer = ["${MARKER}", sameTestFile("a", "a")];\n`;
const CRITERIA = [
  { claim: "the ready marker is present", proof: "grep: READY in src/a.ts" },
  { claim: "the new test is present", proof: `grep: ${MARKER} in ${SKETCH}` },
];
const recordOf = (criteria: typeof CRITERIA, files: readonly string[]) => `- id: ${TASK}
  title: Fixture ops implementation
  repo: remudero
  depends_on: []
  type: implement
  priority: 0
  risk: low
  budget_usd: 0.25
  files: [${files.join(", ")}]
  design: fixture design narrative
  acceptance:
${criteria.map(({ claim, proof }) => `    - claim: ${claim}\n      proof: "${proof}"\n`).join("")}`;
const RECORD = recordOf(CRITERIA, ["src/a.ts", SKETCH]);

/** The ops catalog's GitHub API: `record` on main, and `filed` in its history as of the PR's merge base. */
function opsApi(record: string, filed = record) {
  const base = "repos/fixture-private/ops-17883";
  const hash = (value: string) => createHash("sha1").update(value).digest("hex");
  const answers: Record<string, unknown> = { [base]: { id: 42, full_name: "fixture-private/ops-17883", default_branch: "main" } };
  const commitOf = (text: string): string => {
    const [commit, tree, plan] = [hash(`commit ${text}`), hash(`tree ${text}`), hash(`plan ${text}`)];
    const blob = hash(`blob ${Buffer.byteLength(text)}\0${text}`);
    Object.assign(answers, {
      [`${base}/git/commits/${commit}`]: { sha: commit, tree: { sha: tree } },
      [`${base}/git/trees/${tree}`]: { sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] },
      [`${base}/git/trees/${plan}`]: { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] },
      [`${base}/git/blobs/${blob}`]: { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") },
    });
    return commit;
  };
  answers[`${base}/git/ref/heads/main`] = { object: { type: "commit", sha: commitOf(record) } };
  const filedCommit = commitOf(filed);
  return async (path: string): Promise<unknown> => {
    if (path.startsWith(`${base}/commits?`)) return [{ sha: filedCommit }];
    assert.ok(path in answers, `unexpected ops catalog read: ${path}`);
    return answers[path];
  };
}

interface Shipped { root: string; dir: string; git: (...args: string[]) => string; folder: string; diff: string }

/** A subject checkout whose head changes src/a.ts and adds `added(folder)`: path to content. */
function ship(t: TestContext, added: (folder: string) => Record<string, string>): Shipped {
  const root = mkdtempSync(join(tmpdir(), "rmd-placed-test-review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["repos", "state"]) mkdirSync(join(root, dir));
  const { clone } = originWithClone(join(root, "repos", "subject"), { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", "src/a.ts": "old\n", "test/existing/base.test.ts": "export const base = 1;\n",
  } });
  clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(clone.dir, path)), { recursive: true });
    writeFileSync(join(clone.dir, path), text);
  };
  cpSync(join(REPO_ROOT, "scripts", "test-placement"), join(clone.dir, "scripts", "test-placement"), { recursive: true });
  clone.git("add", "scripts");
  clone.git("commit", "-qm", "placement data");
  clone.git("push", "-q", "origin", "HEAD:main");
  clone.git("fetch", "-q", "origin");
  write("test/probe/probe.test.ts", BODY);
  const folder = placePaths(clone.dir, ["test/probe/probe.test.ts"], clone.git("rev-parse", "HEAD^{tree}").trim())[0]!.placement.folder;
  rmSync(join(clone.dir, "test/probe"), { recursive: true, force: true });
  write("src/a.ts", "READY\n");
  const files = added(folder);
  for (const [path, text] of Object.entries(files)) write(path, text);
  clone.git("add", "src/a.ts", ...Object.keys(files));
  clone.git("commit", "-qm", "implementation");
  return { root, dir: clone.dir, git: (...args) => clone.git(...args), folder, diff: `${clone.git("diff", "origin/main...HEAD")}\n` };
}

async function review(t: TestContext, shipped: Shipped, record = RECORD, filed = record) {
  const { root } = shipped, head = shipped.git("rev-parse", "HEAD").trim(), prUrl = "https://github.com/fixture/subject/pull/42";
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: "fixture-private/ops-17883", kinds: [] }));
  const view = { number: 42, state: "open", merged: false, html_url: prUrl, body: `Remudero-Task: ${TASK}`,
    head: { ref: `run-${TASK}-1`, sha: head }, updated_at: new Date().toISOString() };
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" }, { when: "pr diff", stdout: shipped.diff },
    { when: "pulls/42", stdout: JSON.stringify(view) }, { when: "api", stdout: "{}" },
  ]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    reviewWorktreeAsync: { fetch: () => {} }, acceptedReviewAttemptId: () => undefined, liveWorkerRunIds: new Set<string>(),
    reviewWorkerLockId: (runId: string) => runId,
    reviewSubjectGit: (_dir: string, args: string[]) => args[0] === "config" ? "https://github.com/fixture/subject.git" : shipped.git(...args),
    readHeadShaRest: () => head, reviewPostedDescription: () => "fixture status description", reviewerClockBoundMs: () => 60_000,
  } as unknown as ReviewCommandHost;
  const lines: string[] = [];
  const spies = (["log", "error"] as const).map((name) => t.mock.method(console, name, (line: string) => { lines.push(String(line)); }));
  try {
    await reviewCommand(host, "42", ["--repo", "subject"], {
      loadConfig: () => ({ root }) as never,
      resolveOwnerRepo: () => ({ owner: "fixture", repo: "controller" }), fetchView: () => view,
      fetchHead: () => {}, taskLookup: { api: opsApi(record, filed) },
      materialize: () => ({ worktreePath: shipped.dir }) as never,
      withMaterialized: async (_path, _repo, body) => body(), buildBaseProof: async () => undefined as never,
      reviewerCodeFreshness: () => ({ status: "unreadable", reason: "fixture has no deployment identity" }),
      readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      runReview: async args => runReview(host, { ...args, reviewerCodeFreshness: undefined, spawnReviewer: true,
        reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 10, contextBudget: 120000 },
        reviewerSpawnWorker: async () => ({ sessionId: "placed-test-reviewer", text: "REVIEW_VERDICT 1: PASS\nREVIEW_VERDICT 2: PASS", blocks: [],
          stderr: "", exit: { kind: "exit", code: 0 }, costUsd: 0, numTurns: 1, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", provider: "claude", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false, subtype: "success", isError: false, apiError: false }) as WorkerResult,
        readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused" }),
    });
  } finally {
    for (const spy of spies) spy.mock.restore();
    process.env.PATH = oldPath;
  }
  const read = opsReviewRecordForHead(readLedgerLines(join(root, "state", "ledger.ndjson")), prUrl, head);
  assert.equal(read.status, "found", lines.join("\n"));
  const { criteria, state } = (read as { record: OpsReviewRecord }).record;
  return { state, said: lines.join("\n"), scope: criteria.filter((c) => c.reason.includes("canonical-task-scope")).map((c) => c.reason),
    unmet: criteria.filter((c) => !c.met).map((c) => c.reason) };
}

test("W1-T17883 criterion 1: a declared test in its computed folder draws no scope refusal", async t => {
  const shipped = ship(t, (folder) => ({ [`test/${folder}/${NAME}`]: BODY }));
  const home = `test/${shipped.folder}/${NAME}`;
  assert.notEqual(home, SKETCH, "the test really moved");
  const { state, unmet, said } = await review(t, shipped);
  assert.deepEqual(unmet, []);
  assert.equal(state, "success");
  assert.ok(said.includes(`declared test admitted in its computed folder: ${home} stands for ${SKETCH}`), said);
});

test("W1-T17883 criterion 2: invariant:other-paths-still-refused — every other undeclared path is still refused by name", async t => {
  const beside = ship(t, (folder) => ({ [`test/${folder}/${NAME}`]: BODY, [`test/${folder}/other-feature.test.ts`]: BODY,
    "src/undeclared.ts": "export const extra = 1;\n" }));
  const mixed = await review(t, beside);
  assert.equal(mixed.state, "failure");
  assert.deepEqual(mixed.scope, [`canonical-task-scope-exceeded: ${TASK} changes paths outside its merge-base scope: ` +
    `"src/undeclared.ts", "test/${beside.folder}/other-feature.test.ts". Merge a separate scope amendment before changing those paths.`]);
  const elsewhere = await review(t, ship(t, () => ({ [`test/not-the-computed-folder/${NAME}`]: BODY })));
  assert.equal(elsewhere.state, "failure");
  assert.equal(elsewhere.scope.length, 1);
  assert.match(elsewhere.scope[0]!, /outside its merge-base scope: "test\/not-the-computed-folder\/fixture-feature\.test\.ts"\./);
});

test("W1-T17883 criterion 3: invariant:placement-unread-admits-nothing — an unread placement admits no path", async t => {
  const shipped = ship(t, (folder) => ({ [`test/${folder}/${NAME}`]: BODY }));
  const home = `test/${shipped.folder}/${NAME}`;
  // The computed folder cannot be read: the checkout has lost the placement data.
  rmSync(join(shipped.dir, "scripts", "test-placement"), { recursive: true, force: true });
  const unplaced = await review(t, shipped);
  assert.equal(unplaced.state, "failure");
  assert.ok(unplaced.scope[0]?.includes(`"${home}"`), JSON.stringify(unplaced));
  // The base tree cannot be read: the same files with no git beside them.
  const files = ["src/a.ts", SKETCH], diffPaths = ["src/a.ts", home];
  const bare = mkdtempSync(join(tmpdir(), "rmd-placed-test-no-git-"));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  mkdirSync(dirname(join(bare, home)), { recursive: true });
  writeFileSync(join(bare, home), readFileSync(join(shipped.dir, home)));
  const placedTests = reviewPlacementAdmitted(shipped.diff, bare, files, CRITERIA);
  const { paths, notes } = await admittedOutsideScope({ files, diffPaths, mergeBase: "base", headSha: "head", placedTests,
    git: async () => { throw new Error("no git here"); } });
  assert.deepEqual([[...paths], notes], [[], []]);
  assert.match(canonicalScopeRefusal(TASK, { outcome: "found", files }, diffPaths, false).message, new RegExp(NAME));
});

/** W1-T19000: a record that names its new test by title alone, so `files:` holds no test path. */
const TITLE = "the fixture feature answers ready";
const TITLED = recordOf([CRITERIA[0]!, { claim: "the feature answers ready", proof: `unit test: ${TITLE}` }], ["src/a.ts"]);
const titledTest = (title: string) => `import { test } from "node:test";\n\ntest("${title}", () => {});\n`;

test("W1-T19000: a new test that declares the title of the task's own proof draws no scope refusal", async t => {
  const path = "test/feature/names-its-proof.test.ts";
  const { scope, said } = await review(t, ship(t, () => ({ [path]: titledTest(TITLE) })), TITLED);
  assert.deepEqual(scope, []);
  assert.ok(said.includes(`new test admitted by the proof title it declares: ${path}`), said);
});

test("W1-T19000: a new test file with any other title is still refused", async t => {
  const { state, scope } = await review(t, ship(t, () => ({
    "test/feature/names-its-proof.test.ts": titledTest(TITLE),
    "test/feature/another-title.test.ts": titledTest("something the record never asked for"),
    "test/feature/title-in-a-comment.test.ts": `// test("${TITLE}", () => {});\n${titledTest("a title only a comment holds")}`,
    "src/undeclared.ts": titledTest(TITLE),
  })), TITLED);
  assert.equal(state, "failure");
  assert.deepEqual(scope, [`canonical-task-scope-exceeded: ${TASK} changes paths outside its merge-base scope: "src/undeclared.ts", ` +
    `"test/feature/another-title.test.ts", "test/feature/title-in-a-comment.test.ts". Merge a separate scope amendment before changing those paths.`]);
});

test("W1-T19000: an existing test that a build edits to hold the proof title is still refused", async t => {
  const path = "test/existing/base.test.ts";
  const { state, scope } = await review(t, ship(t, () => ({ [path]: titledTest(TITLE) })), TITLED);
  assert.equal(state, "failure");
  assert.equal(scope.length, 1);
  assert.ok(scope[0]!.includes(`"${path}"`), scope[0]);
});

/** W1-T20655: core #26127. The record was corrected to declare the refused source file, and the diff also holds the task's own test
 *  in its computed folder. The corrected record leaves that path out, as the filed one did, and both admit it by rule. */
const ADDED = "src/undeclared.ts", OTHER = "src/other.ts";
const SOURCE = { [ADDED]: "export const extra = 1;\n" };
const corrected = recordOf(CRITERIA, ["src/a.ts", SKETCH, ADDED]);

test("W1-T20655 criterion 1: a corrected record counts at once when the only path it leaves out is a test the review admits by its own rules", async t => {
  const placed = await review(t, ship(t, (folder) => ({ [`test/${folder}/${NAME}`]: BODY, ...SOURCE })), corrected, RECORD);
  assert.deepEqual(placed.scope, [], "the declared test in its computed folder");
  assert.equal(placed.state, "success", placed.said);
  assert.ok(placed.said.includes(`bounded by the corrected record on ops main, which now declares ${ADDED}`), placed.said);

  const titled = await review(t, ship(t, () => ({ "test/feature/names-its-proof.test.ts": titledTest(TITLE), ...SOURCE })),
    TITLED.replace("files: [src/a.ts]", `files: [src/a.ts, ${ADDED}]`), TITLED);
  assert.deepEqual(titled.scope, [], "a new test that declares the title of the task's own proof");
});

test("W1-T20655 criterion 2: invariant:an-unadmitted-path-still-refuses — a path neither record declares nor a rule admits keeps the filed record in charge", async t => {
  const extra = await review(t, ship(t, (folder) => ({ [`test/${folder}/${NAME}`]: BODY, ...SOURCE, [OTHER]: "export const other = 1;\n" })), corrected, RECORD);
  assert.equal(extra.state, "failure");
  assert.deepEqual(extra.scope, [`canonical-task-scope-exceeded: ${TASK} changes paths outside its merge-base scope: "${OTHER}", "${ADDED}". ` +
    "Merge a separate scope amendment before changing those paths."]);

  const misplaced = await review(t, ship(t, () => ({ [`test/not-the-computed-folder/${NAME}`]: BODY, ...SOURCE })), corrected, RECORD);
  assert.equal(misplaced.state, "failure");
  assert.equal(misplaced.scope.length, 1);
  for (const path of [ADDED, `test/not-the-computed-folder/${NAME}`]) assert.ok(misplaced.scope[0]!.includes(`"${path}"`), misplaced.scope[0]);

  const uncorrected = await review(t, ship(t, (folder) => ({ [`test/${folder}/${NAME}`]: BODY, ...SOURCE })));
  assert.equal(uncorrected.scope.length, 1, "no correction was made");
  assert.ok(!uncorrected.said.includes("bounded by the corrected record"), uncorrected.said);
});
