import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { opsReviewRecordForHead, reviewCommand, runReview, type OpsReviewRecord, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { readLastGoodOpsCatalogSnapshot, readOpsCatalogSnapshotAsync } from "#src/lib/ops-catalog-source.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/**
 * W1-T20451: a repair reviews its own work through the same runReview as `rmd review`, but never says that its task record
 * is current, so a corrected record did not count there (core #25652: one head passed in the review lane, then failed here).
 */
const taskId = "W1-T920451";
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

const declaring = (...files: string[]) => reviewedRecord.replace("files: [src/a.ts]", `files: [${files.join(", ")}]`);
const A = "src/a.ts", B = "src/b.ts", C = "src/c.ts";

/** Ops main holds `now`, and held `then` at the PR's merge base. `refuse` makes each later read of ops main's tip fail. */
function opsMain(repository: string, now: string, then: string) {
  const base = `repos/${repository}`, hash = (value: string) => createHash("sha1").update(value).digest("hex");
  const catalogs = new Map([now, then].map((catalog) => [hash(`commit ${catalog}`), catalog]));
  const ref = `${base}/git/ref/heads/main`, calls: string[] = [];
  const state = { refuse: false };
  const api = async (path: string): Promise<unknown> => {
    calls.push(path);
    if (path === ref && state.refuse) throw new Error("HTTP 502");
    if (path === base) return { id: 20451, full_name: repository, default_branch: "main" };
    if (path === ref) return { object: { type: "commit", sha: hash(`commit ${now}`) } };
    if (path.startsWith(`${base}/commits?`)) return [{ sha: hash(`commit ${then}`) }];
    for (const [commit, catalog] of catalogs) {
      const tree = hash(`root ${catalog}`), plan = hash(`plan ${catalog}`), blob = hash(`blob ${Buffer.byteLength(catalog)}\0${catalog}`);
      if (path === `${base}/git/commits/${commit}`) return { sha: commit, tree: { sha: tree } };
      if (path === `${base}/git/trees/${tree}`) return { sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] };
      if (path === `${base}/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] };
      if (path === `${base}/git/blobs/${blob}`) return { sha: blob, encoding: "base64", size: Buffer.byteLength(catalog), content: Buffer.from(catalog).toString("base64") };
    }
    assert.fail(`unexpected ops catalog read: ${path}`);
  };
  return { api, state, tipReads: () => calls.filter((path) => path === ref).length };
}

const modified = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;

/** The production review of one head, called as a repair calls it: its task is the record as filed, and nothing says how
 *  old that copy is. `refuse` refuses every read of ops main made from inside the review. */
async function repairReview(t: TestContext, o: { now: string; changed: string[]; refuse?: boolean; marked?: boolean }) {
  const root = ownedFixtureDir(t, "w20451-root").dir;
  mkdirSync(join(root, "repos"));
  mkdirSync(join(root, "state"));
  const subject = originWithClone(join(root, "repos", "subject"), { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [A]: "READY\n", [B]: "extra\n", [C]: "extra\n" } }).clone;
  const head = subject.git("rev-parse", "HEAD"), prUrl = "https://github.com/fixture/subject/pull/42";
  const repository = "fixture-private/ops", stateDir = join(root, "state");
  const ops = opsMain(repository, o.now, reviewedRecord);
  if (o.refuse) {
    // The host keeps the corrected record from an earlier read: a lookup that cannot reach ops main is answered by it.
    await readOpsCatalogSnapshotAsync({ repository }, ops.api, { stateDir });
    const kept = await readLastGoodOpsCatalogSnapshot({ repository }, ops.api, { stateDir });
    assert.deepEqual(kept.outcome === "ok" && kept.plan?.byId.get(taskId)?.files, [A, B], "the kept snapshot holds the correction");
  }
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository, kinds: [] }));
  const view = { number: 42, state: "open", merged: false, html_url: prUrl, body: `Remudero-Task: ${taskId}`,
    head: { ref: `run-${taskId}-1`, sha: head }, updated_at: new Date().toISOString() };
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "pr diff", stdout: o.changed.map((path) => modified(path, path === A ? "READY" : "extra")).join("") },
    { when: "pulls/42", stdout: JSON.stringify(view) },
    { when: "api", stdout: "{}" },
  ]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    reviewWorktreeAsync: { fetch: () => {} }, acceptedReviewAttemptId: () => undefined, liveWorkerRunIds: new Set<string>(),
    reviewWorkerLockId: (runId: string) => runId,
    reviewSubjectGit: (_dir: string, args: string[]) => args[0] === "config" ? "https://github.com/fixture/subject.git" : subject.git(...args),
    readHeadShaRest: () => head, reviewPostedDescription: () => "fixture status description", reviewerClockBoundMs: () => 60_000,
  } as unknown as ReviewCommandHost;
  const lines: string[] = [], oldPath = process.env.PATH;
  const log = t.mock.method(console, "log", (line: string) => { lines.push(String(line)); });
  const error = t.mock.method(console, "error", (line: string) => { lines.push(String(line)); });
  let readsBefore = -1;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  try {
    await reviewCommand(host, "42", ["--repo", "subject"], {
      loadConfig: () => ({ root }) as never,
      resolveOwnerRepo: () => ({ owner: "fixture", repo: "controller" }), fetchView: () => view,
      fetchHead: () => {}, taskLookup: { api: ops.api },
      materialize: () => ({ worktreePath: subject.dir }) as never,
      withMaterialized: async (_path, _repo, body) => body(), buildBaseProof: async () => undefined as never,
      reviewerCodeFreshness: () => ({ status: "unreadable", reason: "fixture has no deployment identity" }),
      readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      runReview: async (args) => {
        const { opsRecordIsCurrent, ...unmarked } = args;
        readsBefore = ops.tipReads();
        ops.state.refuse = o.refuse === true;
        return runReview(host, { ...unmarked, ...(o.marked ? { opsRecordIsCurrent } : { task: { ...args.task, files: [A] } }),
          reviewerCodeFreshness: undefined, spawnReviewer: true,
          reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 10, contextBudget: 120000 },
          reviewerSpawnWorker: async () => ({ sessionId: "w20451-reviewer", text: "REVIEW_VERDICT 1: PASS", blocks: [],
            stderr: "", exit: { kind: "exit", code: 0 }, costUsd: 0, numTurns: 1, permissionDenials: [], childEnvKeys: [],
            model: "sonnet", effort: "medium", provider: "claude", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false, subtype: "success", isError: false, apiError: false }) as WorkerResult,
          readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused" });
      },
    });
  } finally {
    log.mock.restore();
    error.mock.restore();
    process.env.PATH = oldPath;
  }
  const rows = readLedgerLines(join(root, "state", "ledger.ndjson")) as unknown as Array<Record<string, unknown>>;
  const read = opsReviewRecordForHead(rows as never, prUrl, head);
  const record = read.status === "found" ? (read as { record: OpsReviewRecord }).record : undefined;
  assert.ok(record, lines.join("\n"));
  assert.ok(readsBefore > 0, "the command read ops main before the review");
  return { state: record.state, refusals: record.criteria.filter((criterion) => !criterion.met).map((criterion) => criterion.reason),
    corrected: rows.filter((row) => row.step === "review.posted").map((row) => row.scope_corrected_files),
    tipReads: ops.tipReads() - readsBefore, said: lines.join("\n") };
}

function assertRefused(run: Awaited<ReturnType<typeof repairReview>>, path: string, label: string): void {
  assert.equal(run.state, "failure", `${label}: ${run.said}`);
  assert.equal(run.refusals.length, 1, label);
  assert.match(run.refusals[0]!, /canonical-task-scope-exceeded/, label);
  assert.ok(run.refusals[0]!.includes(`"${path}"`), `${label}: ${run.refusals[0]}`);
  assert.deepEqual(run.corrected, [undefined], `${label}: no correction is claimed`);
}

test("W1-T20451 criterion 1: a review whose caller did not mark its record current counts the corrected record on ops main", async (t) => {
  const run = await repairReview(t, { now: declaring(A, B), changed: [A, B] });
  assert.equal(run.state, "success", run.said);
  assert.deepEqual(run.refusals, []);
  assert.deepEqual(run.corrected, [[B]], "the verdict's row names the corrected path");
});

test("W1-T20451 criterion 2: invariant:unproven-correction-still-refuses — an unread, kept or partial record refuses the diff", async (t) => {
  assertRefused(await repairReview(t, { now: reviewedRecord, changed: [A, B] }), B, "never corrected");
  assertRefused(await repairReview(t, { now: declaring(A, B), changed: [A, B, C] }), C, "one changed path left out");
  assertRefused(await repairReview(t, { now: declaring(A, B), changed: [A, B], refuse: true }), B, "ops main cannot be read now, and a kept snapshot holds the correction");
});

test("W1-T20451 criterion 3: invariant:admitted-diff-reads-nothing-more — an admitted diff or a marked record costs no catalog read", async (t) => {
  const inside = await repairReview(t, { now: declaring(A, B), changed: [A] });
  assert.equal(inside.state, "success", inside.said);
  assert.equal(inside.tipReads, 0, "the merge-base record admits the diff");
  const marked = await repairReview(t, { now: declaring(A, B), changed: [A, B], marked: true });
  assert.equal(marked.state, "success", marked.said);
  assert.equal(marked.tipReads, 0, "the caller's own fresh record answers");
});
